// Analyse du Markdown pour l'édition directe (mode « Richtext ») : éléments en
// ligne avec leurs marques (`**`, `[`…`](url)`, `<u>`…) et préfixes de bloc
// (`# `, `> `, `- `, `1. `, `- [ ] `). Partagé par l'affichage (livePreview),
// le comportement d'édition (richEdit) et les commandes (format).
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Line } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { decodeHrefPipes, inTableCell, wikiBar } from "./syntax";

export type InlineFormat = "bold" | "italic" | "strike" | "highlight" | "code" | "wikilink" | "underline";
/** Type d'un élément en ligne reconnu : format, lien Markdown ou couleur (`<span style="color:…">`). */
export type InlineKind = InlineFormat | "link" | "color";

/** Marques écrites par les commandes de mise en forme. */
export const WRAP: Record<InlineFormat, [string, string]> = {
  bold: ["**", "**"],
  italic: ["*", "*"],
  strike: ["~~", "~~"],
  highlight: ["==", "=="],
  code: ["`", "`"],
  wikilink: ["[[", "]]"],
  underline: ["<u>", "</u>"],
};

/**
 * Formats dont le contenu ne peut ni commencer ni finir par une espace
 * (`**a **` n'est pas du gras en CommonMark) : l'édition déplace ces espaces
 * hors des marques.
 */
export const SPACE_SENSITIVE: ReadonlySet<InlineKind> = new Set(["bold", "italic", "strike", "highlight"]);

export interface InlineEl {
  kind: InlineKind;
  from: number;
  to: number;
  /** Marque d'ouverture (cachée en mode riche). */
  open: [number, number];
  /** Marque de fermeture (cachée en mode riche ; pour un lien : `](url)`). */
  close: [number, number];
  /** Couleur (`kind === "color"`). */
  color?: string;
  /** Destination brute (`kind === "link"`) ou cible (`kind === "wikilink"`). */
  href?: string;
}

/** Couleurs acceptées dans `<span style="color:…">` (rien qui puisse sortir de l'attribut). */
export const COLOR_RE = /^(#[0-9a-f]{3,8}|[a-z]{3,24}|rgba?\(\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*(,\s*[\d.]+%?\s*)?\)|var\(--[\w-]+\))$/i;
const SPAN_OPEN_RE = /^<span\s+style\s*=\s*"\s*color\s*:\s*([^";]+?)\s*;?\s*"\s*>$/i;
const U_OPEN_RE = /^<u>$/i;
const U_CLOSE_RE = /^<\/u>$/i;
const SPAN_CLOSE_RE = /^<\/span>$/i;

/** Balise ouvrante écrite pour une couleur. */
export const colorOpen = (color: string) => `<span style="color:${color}">`;
export const COLOR_CLOSE = "</span>";

const EMPH: Record<string, { kind: InlineFormat; mark: string }> = {
  Emphasis: { kind: "italic", mark: "EmphasisMark" },
  StrongEmphasis: { kind: "bold", mark: "EmphasisMark" },
  Strikethrough: { kind: "strike", mark: "StrikethroughMark" },
  Highlight: { kind: "highlight", mark: "HighlightMark" },
  InlineCode: { kind: "code", mark: "CodeMark" },
};

const LEAF_BLOCK = /^(Paragraph|ATXHeading\d|SetextHeading\d|TableCell|TableHeader|TableRow)$/;
/** Élargissement maximal autour de la plage demandée (lignes), même dans un très long paragraphe. */
const MAX_LINES = 40;

type Tag = { from: number; to: number; parent: number };

/** Balise `<u>` / `<span …>` (ouvrante ou fermante) dans un texte. */
const HTML_INLINE_TAG = /<\/?(?:u|span)\b[^<>]*>/gi;
const tagCache = new WeakMap<EditorState, Map<number, Tag[]>>();

/**
 * Balises `<u>` / `<span>` d'un bloc feuille : repérées par un balayage du
 * texte (pas de l'arbre : rapide même sur 5 000 lignes), confirmées dans
 * l'arbre (`HTMLTag` : rien dans du code) ; mis en cache par état.
 */
function blockTags(state: EditorState, from: number, to: number): Tag[] {
  let per = tagCache.get(state);
  if (!per) tagCache.set(state, (per = new Map()));
  let hit = per.get(from);
  if (hit) return hit;
  hit = [];
  const tree = syntaxTree(state);
  for (const m of state.doc.sliceString(from, to).matchAll(HTML_INLINE_TAG)) {
    const pos = from + m.index;
    let n: SyntaxNode | null = tree.resolve(pos, 1);
    while (n && n.name !== "HTMLTag" && n.from === pos) n = n.parent;
    if (n?.name === "HTMLTag" && n.from === pos) hit.push({ from: n.from, to: n.to, parent: n.parent?.from ?? -1 });
  }
  per.set(from, hit);
  return hit;
}

/**
 * Bloc feuille (paragraphe, titre, cellule…) qui contient `pos`, borné à
 * `MAX_LINES` lignes de part et d'autre ; hors bloc feuille : la ligne.
 * `block` : le bloc entier, quand il a été tronqué.
 */
function leafBlock(state: EditorState, pos: number, side: -1 | 1): { from: number; to: number; block?: { from: number; to: number } } {
  const doc = state.doc;
  let node: SyntaxNode | null = syntaxTree(state).resolve(pos, side);
  while (node && !LEAF_BLOCK.test(node.name)) node = node.parent;
  const line = doc.lineAt(pos);
  if (!node) return { from: line.from, to: line.to };
  const lo = doc.line(Math.max(1, line.number - MAX_LINES)).from;
  const hi = doc.line(Math.min(doc.lines, line.number + MAX_LINES)).to;
  const cut = node.from < lo || node.to > hi;
  return { from: Math.max(node.from, lo), to: Math.min(node.to, hi), block: cut ? { from: node.from, to: node.to } : undefined };
}

const cache = new WeakMap<EditorState, Map<string, InlineEl[]>>();

/**
 * Éléments en ligne qui touchent `[from, to]` (plage élargie aux blocs feuilles
 * qui la contiennent, bornée ; mis en cache par état). Bloc tronqué : ses
 * balises `<u>` / `<span>` hors de la plage sont quand même appariées
 * (repérées dans le texte, sans analyser tout le bloc). Les images (`![…](…)`)
 * n'en font pas partie : ce sont des blocs (voir livePreview).
 */
export function inlineElements(state: EditorState, from: number, to: number): InlineEl[] {
  const la = leafBlock(state, from, 1);
  const lb = leafBlock(state, to, -1);
  const a = Math.min(from, la.from);
  const b = Math.max(to, lb.to);
  let per = cache.get(state);
  if (!per) cache.set(state, (per = new Map()));
  const k = `${a}:${b}`;
  let hit = per.get(k);
  if (!hit) {
    const extra: Tag[] = [];
    if (la.block) extra.push(...blockTags(state, la.block.from, la.block.to));
    if (lb.block && lb.block.from !== la.block?.from) extra.push(...blockTags(state, lb.block.from, lb.block.to));
    per.set(k, (hit = scanInline(state, a, b, extra)));
  }
  return hit;
}

function scanInline(state: EditorState, a: number, b: number, extra: Tag[]): InlineEl[] {
  const doc = state.doc;
  const from = a;
  const out: InlineEl[] = [];
  const tags: Tag[] = [];
  syntaxTree(state).iterate({
    from: Math.min(a, from),
    to: b,
    enter: (node) => {
      const name = node.name;
      const em = EMPH[name];
      if (em) {
        const marks = node.node.getChildren(em.mark);
        if (marks.length >= 2) {
          const o = marks[0];
          const c = marks[marks.length - 1];
          out.push({ kind: em.kind, from: node.from, to: node.to, open: [o.from, o.to], close: [c.from, c.to] });
        }
        return name !== "InlineCode";
      }
      if (name === "Image") return false;
      if (name === "Link") {
        const marks = node.node.getChildren("LinkMark");
        if (marks.length >= 2) {
          const url = node.node.getChild("URL");
          out.push({
            kind: "link",
            from: node.from,
            to: node.to,
            open: [marks[0].from, marks[0].to],
            close: [marks[1].from, node.to],
            // `[x](a\|b)` dans une cellule : adresse `a|b` (ouverte et affichée sans le `\`).
            href: url ? decodeHrefPipes(doc.sliceString(url.from, url.to), inTableCell(node.node)) : "",
          });
        }
        return;
      }
      if (name === "WikiLink") {
        const raw = doc.sliceString(node.from, node.to);
        const { bar, targetEnd } = wikiBar(raw); // `\|` dans une cellule : le `\` est dans la marque cachée
        const openTo = bar > 2 && bar < raw.length - 3 ? node.from + bar + 1 : node.from + 2;
        out.push({
          kind: "wikilink",
          from: node.from,
          to: node.to,
          open: [node.from, openTo],
          close: [node.to - 2, node.to],
          href: raw.slice(2, bar > 2 ? targetEnd : raw.length - 2),
        });
        return false;
      }
      if (name === "HTMLTag") {
        tags.push({ from: node.from, to: node.to, parent: node.node.parent?.from ?? -1 });
        return false;
      }
    },
  });
  if (extra.length) {
    // Balises de tout le bloc tronqué (hors plage comprises), sans doublon.
    const seen = new Set(tags.map((t) => t.from));
    for (const t of extra) if (!seen.has(t.from)) tags.push(t);
    tags.sort((x, y) => x.from - y.from);
  }
  // Balises `<u>` / `<span style="color:…">` : appariées dans le même bloc (pile par type).
  const stack: { type: "u" | "span"; from: number; to: number; parent: number; color?: string }[] = [];
  for (const t of tags) {
    const text = doc.sliceString(t.from, t.to);
    const span = SPAN_OPEN_RE.exec(text);
    if (U_OPEN_RE.test(text)) stack.push({ type: "u", ...t });
    else if (span) {
      if (COLOR_RE.test(span[1])) stack.push({ type: "span", ...t, color: span[1] });
      else stack.push({ type: "span", ...t, color: undefined });
    } else if (U_CLOSE_RE.test(text) || SPAN_CLOSE_RE.test(text)) {
      const type = U_CLOSE_RE.test(text) ? "u" : "span";
      for (let i = stack.length - 1; i >= 0; i--) {
        const o = stack[i];
        if (o.type !== type || o.parent !== t.parent) continue;
        stack.splice(i, 1);
        if (type === "u") out.push({ kind: "underline", from: o.from, to: t.to, open: [o.from, o.to], close: [t.from, t.to] });
        else if (o.color) out.push({ kind: "color", from: o.from, to: t.to, open: [o.from, o.to], close: [t.from, t.to], color: o.color });
        break;
      }
    }
  }
  // Balises lointaines : seules les paires qui touchent la plage sont gardées.
  const near = extra.length ? out.filter((e) => e.to >= a && e.from <= b) : out;
  return near.sort((x, y) => x.from - y.from || y.to - x.to);
}

/** Élément du type `kind` dont le contenu contient `[from, to]` (bornes incluses), le plus intérieur. */
export function elementAround(state: EditorState, kind: InlineKind, from: number, to = from): InlineEl | null {
  let best: InlineEl | null = null;
  for (const e of inlineElements(state, from, to)) {
    if (e.kind === kind && e.open[1] <= from && to <= e.close[0] && (!best || e.from >= best.from)) best = e;
  }
  return best;
}

export type PrefixKind = "heading" | "quote" | "bullet" | "ordered" | "task";

export interface PrefixSeg {
  kind: PrefixKind;
  /** Début de la marque (après l'indentation). */
  from: number;
  /** Fin de la marque, espace suivante comprise. */
  to: number;
  /** Fin de la marque seule (`-`, `1.`, `#`, `>`, `- [ ]`). */
  markTo: number;
  /** Niveau de titre (`kind === "heading"`). */
  level?: number;
}

/**
 * Préfixes de bloc au début de `line`, dans l'ordre (`> - [ ] ` ⇒ citation
 * puis tâche) ; `end` : début du contenu (= `line.from` sans préfixe). Rien
 * dans un bloc de code.
 */
export function linePrefix(state: EditorState, line: Line): { end: number; segs: PrefixSeg[] } {
  const doc = state.doc;
  // Pas de marque possible (titre, citation, puce, numéro) en tête de ligne :
  // pas de parcours de l'arbre (coûteux ligne par ligne dans un long paragraphe).
  if (!/^\s*[#>*+\-\d]/.test(line.text)) return { end: line.from, segs: [] };
  const marks: PrefixSeg[] = [];
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter: (node) => {
      if (node.from > line.to) return false;
      const name = node.name;
      if (name === "FencedCode" || name === "CodeBlock" || name === "HTMLBlock") return false;
      if (node.from < line.from) return;
      if (name === "HeaderMark" && /^ATXHeading/.test(node.node.parent?.name ?? "") && node.node.parent!.from === node.from) {
        marks.push({ kind: "heading", from: node.from, to: node.to, markTo: node.to, level: node.to - node.from });
      } else if (name === "QuoteMark") {
        marks.push({ kind: "quote", from: node.from, to: node.to, markTo: node.to });
      } else if (name === "ListMark") {
        const item = node.node.parent;
        const task = item?.getChild("Task")?.getChild("TaskMarker");
        if (task && task.from <= line.to) marks.push({ kind: "task", from: node.from, to: task.to, markTo: task.to });
        else marks.push({ kind: item?.parent?.name === "OrderedList" ? "ordered" : "bullet", from: node.from, to: node.to, markTo: node.to });
      }
    },
  });
  marks.sort((x, y) => x.from - y.from);
  const segs: PrefixSeg[] = [];
  let pos = line.from;
  for (const m of marks) {
    if (m.from < pos || /\S/.test(doc.sliceString(pos, m.from))) break;
    const space = doc.sliceString(m.to, m.to + 1);
    const to = Math.min(line.to, m.to + (space === " " || space === "\t" ? 1 : 0));
    segs.push({ ...m, to });
    pos = to;
  }
  return { end: segs.length ? segs[segs.length - 1].to : line.from, segs };
}

/** Le bloc de code clôturé (```) qui contient `pos`, avec ses lignes de clôture. */
export function fencedCodeAt(state: EditorState, pos: number): { from: number; to: number; openLine: Line; closeLine: Line | null } | null {
  for (let n: SyntaxNode | null = syntaxTree(state).resolve(pos, 1); n; n = n.parent) {
    if (n.name === "FencedCode") {
      const marks = n.getChildren("CodeMark");
      const openLine = state.doc.lineAt(n.from);
      const last = marks.length >= 2 ? marks[marks.length - 1] : null;
      const closeLine = last && state.doc.lineAt(last.from).number !== openLine.number ? state.doc.lineAt(last.from) : null;
      return { from: n.from, to: n.to, openLine, closeLine };
    }
  }
  return null;
}
