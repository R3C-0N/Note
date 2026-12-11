// Commandes de mise en forme : elles n'écrivent que de la syntaxe Markdown
// et ne touchent qu'à la sélection ou à ses lignes. Sélection vide en mode
// « Richtext » : le format est mis en attente (voir richEdit).
import { syntaxTree } from "@codemirror/language";
import { type ChangeSet, EditorSelection, type EditorState, Facet, type SelectionRange, type TransactionSpec } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { COLOR_CLOSE, COLOR_RE, type InlineEl, type InlineFormat, WRAP, colorOpen, elementAround, fencedCodeAt, inlineElements, linePrefix } from "./inline";
import { pendingAt, pendingField, setPending, toggleAtCursor } from "./richEdit";
import { inTable, tableLines, tableSelection, trimInCell } from "./table/selection";

export type { InlineFormat } from "./inline";
export type LineFormat = "h1" | "h2" | "h3" | "bullet" | "task" | "quote" | "ordered";

/** Vrai si la sélection principale est déjà entourée de ce marqueur. */
export function isWrapped(state: EditorState, fmt: InlineFormat): boolean {
  const [open, close] = WRAP[fmt];
  const r = state.selection.main;
  if (r.empty) return false;
  const doc = state.doc;
  const before = doc.sliceString(Math.max(0, r.from - open.length), r.from);
  const after = doc.sliceString(r.to, Math.min(doc.length, r.to + close.length));
  if (before === open && after === close) {
    // `*x*` ne doit pas être pris pour de l'italique quand c'est `**x**`.
    if (fmt === "italic") {
      const b2 = doc.sliceString(Math.max(0, r.from - 2), r.from);
      const a2 = doc.sliceString(r.to, Math.min(doc.length, r.to + 2));
      if (b2 === "**" && a2 === "**") {
        const b3 = doc.sliceString(Math.max(0, r.from - 3), r.from);
        return b3 === "***";
      }
    }
    return true;
  }
  const inner = doc.sliceString(r.from, r.to);
  return inner.length >= open.length + close.length && inner.startsWith(open) && inner.endsWith(close);
}

/** Ajoute ou retire le marqueur autour de chaque sélection. */
export function toggleInline(state: EditorState, fmt: InlineFormat): TransactionSpec {
  const [open, close] = WRAP[fmt];
  const doc = state.doc;
  if (state.selection.ranges.length === 1 && state.selection.main.empty && state.field(pendingField, false) !== undefined) {
    return toggleAtCursor(state, fmt, open, close);
  }
  return state.changeByRange((sel) => {
    // Tableau modifiable (mode riche) : dans une seule cellule, sans ses espaces
    // de bord ; sur plusieurs cellules du même tableau : rien ; tableau et texte
    // (plusieurs lignes) : lignes du tableau exclues (`contentSegments`).
    const ts = sel.empty ? null : tableSelection(state, sel.from, sel.to);
    const cell = ts?.kind === "cell" ? trimInCell(state, sel.from, sel.to) : null;
    if (ts && (ts.kind === "table" || (ts.kind === "cell" && !cell))) return { range: sel };
    const r = cell ? EditorSelection.range(cell[0], cell[1]) : sel;
    if (!cell && spansBlocks(state, r.from, r.to)) {
      // Plusieurs lignes ou préfixe de bloc sélectionné : une paire de marques par ligne, après le préfixe.
      const segs = contentSegments(state, r.from, r.to);
      // Marques autour du segment ou en bord du segment (sélection qui les englobe,
      // ou bornée d'un côté avant une marque cachée et de l'autre après).
      const marksOf = ([a, b]: [number, number]): { from: number; to: number }[] | null => {
        const outO = a >= open.length && doc.sliceString(a - open.length, a) === open;
        const outC = doc.sliceString(b, b + close.length) === close;
        const inO = doc.sliceString(a, a + open.length) === open;
        const inC = b - close.length >= a && doc.sliceString(b - close.length, b) === close;
        const o = { from: a - open.length, to: a };
        const c = { from: b, to: b + close.length };
        const io = { from: a, to: a + open.length };
        const ic = { from: b - close.length, to: b };
        if (outO && outC) return [o, c];
        if (inO && inC && b - a >= open.length + close.length) return [io, ic];
        if (outO && inC) return [o, ic];
        if (inO && outC && a + open.length <= b) return [io, c];
        return null;
      };
      // Balises HTML : retirées si chaque segment est déjà souligné, sinon posées.
      if (fmt === "underline") return htmlMark(state, r, "underline", segs, true) ?? { range: r };
      const all = segs.length > 0 && segs.every((s) => marksOf(s) !== null);
      const list = all
        ? segs.flatMap((s) => marksOf(s)!)
        : segs.filter((s) => !marksOf(s)).flatMap(([a, b]) => [
            { from: a, insert: open },
            { from: b, insert: close },
          ]);
      const set = state.changes(list);
      // Sélection élargie aux marques de bord : un second appui les retire.
      return { changes: list, range: EditorSelection.range(set.mapPos(r.from, -1), set.mapPos(r.to, 1)) };
    }
    // Souligné : d'après l'arbre seulement (balises appariées, rien dans du code
    // ni d'échappé), jamais d'après le texte autour de la sélection.
    if (fmt === "underline" && !r.empty) return htmlMark(state, r, "underline", [[r.from, r.to]], true) ?? { range: r };
    const before = doc.sliceString(Math.max(0, r.from - open.length), r.from);
    const after = doc.sliceString(r.to, Math.min(doc.length, r.to + close.length));
    const inner = doc.sliceString(r.from, r.to);
    if (!r.empty && before === open && after === close && !(fmt === "italic" && isBoldAround(state, r.from, r.to))) {
      return {
        changes: [
          { from: r.from - open.length, to: r.from },
          { from: r.to, to: r.to + close.length },
        ],
        range: EditorSelection.range(r.from - open.length, r.to - open.length),
      };
    }
    if (inner.length >= open.length + close.length && inner.startsWith(open) && inner.endsWith(close)) {
      return {
        changes: { from: r.from, to: r.to, insert: inner.slice(open.length, inner.length - close.length) },
        range: EditorSelection.range(r.from, r.to - open.length - close.length),
      };
    }
    return {
      changes: [
        { from: r.from, insert: open },
        { from: r.to, insert: close },
      ],
      range: EditorSelection.range(r.from + open.length, r.to + open.length),
    };
  });
}

function isBoldAround(state: EditorState, from: number, to: number): boolean {
  const d = state.doc;
  return d.sliceString(Math.max(0, from - 2), from) === "**" && d.sliceString(to, to + 2) === "**" && d.sliceString(Math.max(0, from - 3), from) !== "***";
}

const LINE_PREFIX: Record<LineFormat, (i: number) => string> = {
  h1: () => "# ",
  h2: () => "## ",
  h3: () => "### ",
  bullet: () => "- ",
  task: () => "- [ ] ",
  quote: () => "> ",
  ordered: (i) => `${i + 1}. `,
};
const LINE_MATCH: Record<LineFormat, RegExp> = {
  h1: /^# /,
  h2: /^## /,
  h3: /^### /,
  bullet: /^[-*+] (?!\[[ xX]\] )/,
  task: /^[-*+] \[[ xX]\] /,
  quote: /^> /,
  ordered: /^\d{1,9}[.)] /,
};
// Préfixes de bloc remplacés quand on en applique un autre.
const ANY_PREFIX = /^(#{1,6} |[-*+] \[[ xX]\] |[-*+] |> |\d{1,9}[.)] )/;

function selectedLines(state: EditorState): number[] {
  const lines = new Set<number>();
  for (const r of state.selection.ranges) {
    for (let l = state.doc.lineAt(r.from).number; l <= state.doc.lineAt(r.to).number; l++) lines.add(l);
  }
  return [...lines].sort((a, b) => a - b);
}

/** La plage couvre plusieurs lignes, ou un préfixe de bloc (`# `, `- `…) : mise en forme ligne par ligne. */
function spansBlocks(state: EditorState, from: number, to: number): boolean {
  if (from === to) return false;
  const line = state.doc.lineAt(from);
  return to > line.to || from < linePrefix(state, line).end;
}

/**
 * Contenu de chaque ligne de `[from, to]` : après le préfixe de bloc, sans les
 * espaces de bord ; seules les lignes de texte en ligne (paragraphe, titre,
 * tâche) comptent : lignes vides, blocs de code, soulignements Setext,
 * séparateurs, tableaux, blocs HTML exclus (le frontmatter n'atteint jamais
 * l'éditeur : note-core le retire, `frontmatter.rs` `parse`). Une barre
 * oblique finale non échappée (saut de ligne dur `texte\`) reste hors du
 * segment : elle échapperait la marque fermante.
 */
export function contentSegments(state: EditorState, from: number, to: number): [number, number][] {
  const doc = state.doc;
  const out: [number, number][] = [];
  for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) {
    const line = doc.line(n);
    if (inCode(state, line.from) || inCode(state, Math.max(line.from, line.to - 1))) continue;
    let a = Math.max(from, linePrefix(state, line).end);
    let b = Math.min(to, line.to);
    while (a < b && /\s/.test(doc.sliceString(a, a + 1))) a++;
    while (b > a && /\s/.test(doc.sliceString(b - 1, b))) b--;
    if (/(^|[^\\])(\\\\)*\\$/.test(doc.sliceString(a, b))) b--;
    if (b > a && isTextLine(state, n, a)) out.push([a, b]);
  }
  return out;
}

/** La ligne `n` porte-t-elle du texte en ligne à `pos` (paragraphe, titre, tâche) ? */
function isTextLine(state: EditorState, n: number, pos: number): boolean {
  for (let node: SyntaxNode | null = syntaxTree(state).resolve(pos, 1); node; node = node.parent) {
    if (/^(Paragraph|ATXHeading\d|Task)$/.test(node.name)) return true;
    // Titre Setext : son texte oui, sa ligne de soulignement (`===`, `---`) non.
    if (/^SetextHeading\d$/.test(node.name)) return state.doc.lineAt(node.to).number !== n;
    if (/^(HorizontalRule|Table|HTMLBlock|LinkReference|FencedCode|CodeBlock|CommentBlock|ProcessingInstructionBlock)$/.test(node.name)) return false;
  }
  return false;
}

/** Applique (ou retire s'il est déjà là) un préfixe de ligne à toutes les lignes sélectionnées. */
export function toggleLine(state: EditorState, fmt: LineFormat): TransactionSpec {
  // Lignes d'un tableau modifiable : jamais de préfixe de liste (structure gardée).
  const lines = selectedLines(state);
  const inTables = tableLines(state, state.doc.line(lines[0]).from, state.doc.line(lines[lines.length - 1]).to);
  const nums = lines.filter((n) => !inTables.has(n));
  if (!nums.length) return {};
  const all = nums.every((n) => LINE_MATCH[fmt].test(state.doc.line(n).text));
  const changes = nums.map((n, i) => {
    const line = state.doc.line(n);
    const cur = matchPrefix(line.text);
    if (all) return { from: line.from, to: line.from + (LINE_MATCH[fmt].exec(line.text)?.[0].length ?? 0), insert: "" };
    return { from: line.from, to: line.from + (cur ? cur.length : 0), insert: LINE_PREFIX[fmt](i) };
  });
  const set = state.changes(changes);
  // Curseur après le préfixe inséré (ligne vide : la frappe suit « 1. »).
  return { changes: set, selection: state.selection.map(set, 1) };
}

function matchPrefix(text: string): string | null {
  const m = ANY_PREFIX.exec(text);
  return m ? m[1] : null;
}

// ------------------------------------------------- API de la barre d'outils

/**
 * Type du bloc courant (liste déroulante « Paragraphe / Titre 1… »). Titres 4 à
 * 6 : rapportés `h3`. `table` : dans un tableau modifiable (mode riche), où le
 * type de bloc ne change pas (sélecteurs désactivés, `setBlock` sans effet).
 */
export type BlockKind = "paragraph" | "h1" | "h2" | "h3" | "quote" | "code" | "table";
export type ListKind = "bullet" | "ordered" | "task";
/** Formats en ligne signalés actifs au curseur (`link` : lien Markdown `[…](…)`). */
export type InlineMark = InlineFormat | "link";

const INLINE_MARKS: InlineMark[] = ["bold", "italic", "underline", "strike", "highlight", "code", "wikilink", "link"];

/** Titre Setext (texte souligné par `===` ou `---`) qui contient `pos`. */
function setextAt(state: EditorState, pos: number): { level: number; from: number; to: number } | null {
  for (let n: SyntaxNode | null = syntaxTree(state).resolve(pos, 1); n; n = n.parent) {
    const m = /^SetextHeading(\d)$/.exec(n.name);
    if (m) return { level: Number(m[1]), from: n.from, to: n.to };
  }
  return null;
}

function inCode(state: EditorState, pos: number): boolean {
  for (let n: SyntaxNode | null = syntaxTree(state).resolve(pos, 1); n; n = n.parent) {
    if (n.name === "FencedCode" || n.name === "CodeBlock") return true;
  }
  return false;
}

/**
 * La ligne qui contient `pos` (défaut : le curseur) est dans un bloc de code
 * (délimité ou indenté) ou un bloc HTML : un bloc inséré là (tableau,
 * diagramme) finirait dans ce code. Lecture de l'arbre tel qu'il est analysé.
 */
export function inCodeOrHtml(state: EditorState, pos = state.selection.main.head): boolean {
  const line = state.doc.lineAt(pos);
  const at = (p: number) => {
    for (let n: SyntaxNode | null = syntaxTree(state).resolve(p, 1); n; n = n.parent) {
      if (n.name === "FencedCode" || n.name === "CodeBlock" || n.name === "HTMLBlock") return true;
    }
    return false;
  };
  return at(line.from) || at(Math.max(line.from, line.to - 1));
}

/** Type du bloc de la ligne qui contient `pos` (défaut : le curseur). */
export function blockAt(state: EditorState, pos = state.selection.main.head): BlockKind {
  if (inTable(state, pos, pos)) return "table";
  const line = state.doc.lineAt(pos);
  if (inCode(state, line.from) || inCode(state, Math.max(line.from, line.to - 1))) return "code";
  const setext = setextAt(state, linePrefix(state, line).end);
  if (setext) return setext.level === 1 ? "h1" : "h2";
  const pre = linePrefix(state, line);
  const h = pre.segs.find((s) => s.kind === "heading");
  if (h) return h.level === 1 ? "h1" : h.level === 2 ? "h2" : "h3";
  if (pre.segs.some((s) => s.kind === "quote")) return "quote";
  return "paragraph";
}

/** Liste de la ligne qui contient `pos` (la plus intérieure), ou `null`. */
export function listAt(state: EditorState, pos = state.selection.main.head): ListKind | null {
  const segs = linePrefix(state, state.doc.lineAt(pos)).segs.filter((s) => s.kind === "bullet" || s.kind === "ordered" || s.kind === "task");
  return segs.length ? (segs[segs.length - 1].kind as ListKind) : null;
}

const BLOCK_PREFIX: Record<Exclude<BlockKind, "code" | "table">, string> = { paragraph: "", h1: "# ", h2: "## ", h3: "### ", quote: "> " };

/**
 * Donne le type `kind` aux blocs des lignes sélectionnées : remplace leur
 * préfixe (titre, citation, liste) ; `code` entoure les lignes de clôtures ```
 * (sans effet si elles sont déjà dans un bloc de code) ; un autre type sur un
 * bloc de code retire ses clôtures.
 */
export function setBlock(state: EditorState, kind: BlockKind): TransactionSpec {
  const doc = state.doc;
  // Tableau modifiable : sélection dedans ⇒ rien ; sélection plus large ⇒ ses
  // lignes gardées telles quelles (un bloc de code l'engloberait : rien non plus).
  if (kind === "table" || inTable(state)) return {};
  const all = selectedLines(state);
  const inTables = tableLines(state, doc.line(all[0]).from, doc.line(all[all.length - 1]).to);
  if (inTables.size && kind === "code") return {};
  let nums = all.filter((n) => !inTables.has(n));
  if (!nums.length) return {};
  if (nums.length > 1) {
    const filled = nums.filter((n) => doc.line(n).text.trim() !== "");
    if (filled.length) nums = filled;
  }
  // Soulignement Setext (`===`, `---`) sélectionné : c'est le titre au-dessus qui est converti.
  const mapped = new Set<number>();
  for (const n of nums) {
    const setext = setextAt(state, linePrefix(state, doc.line(n)).end);
    const under = setext ? doc.lineAt(setext.to).number : -1;
    if (setext && under === n) {
      for (let k = doc.lineAt(setext.from).number; k < under; k++) mapped.add(k);
    } else mapped.add(n);
  }
  nums = [...mapped].sort((a, b) => a - b);
  const changes: { from: number; to?: number; insert?: string }[] = [];
  const fences = new Map<number, NonNullable<ReturnType<typeof fencedCodeAt>>>();
  const fenceLines = new Set<number>();
  const codeLines = new Set<number>();
  for (const n of nums) {
    const line = doc.line(n);
    const f = fencedCodeAt(state, line.from);
    if (f) {
      fences.set(f.from, f);
      fenceLines.add(f.openLine.number);
      if (f.closeLine) fenceLines.add(f.closeLine.number);
      codeLines.add(n);
    } else if (inCode(state, line.from)) codeLines.add(n);
  }
  if (kind === "code") {
    if (codeLines.size) return {};
    for (const n of nums) {
      const line = doc.line(n);
      const pre = linePrefix(state, line);
      if (pre.segs.length) changes.push({ from: pre.segs[0].from, to: pre.end });
    }
    const first = doc.line(nums[0]);
    const last = doc.line(nums[nums.length - 1]);
    changes.push({ from: first.from, insert: "```" + state.lineBreak }, { from: last.to, insert: state.lineBreak + "```" });
  } else {
    const prefix = BLOCK_PREFIX[kind];
    const seenSetext = new Set<number>();
    for (const f of fences.values()) {
      changes.push({ from: f.openLine.from, to: Math.min(doc.length, f.openLine.to + 1) });
      if (f.closeLine) changes.push({ from: Math.max(f.openLine.to + 1, f.closeLine.from - 1), to: f.closeLine.to });
    }
    for (const n of nums) {
      if (fenceLines.has(n)) continue;
      const line = doc.line(n);
      if (codeLines.has(n)) {
        if (prefix) changes.push({ from: line.from, insert: prefix });
        continue;
      }
      const setext = setextAt(state, linePrefix(state, line).end);
      if (setext) {
        // Titre Setext : son soulignement (`===`, `---`) part, le préfixe le remplace.
        const under = doc.lineAt(setext.to);
        if (under.number === n) continue;
        if (!seenSetext.has(setext.from)) {
          seenSetext.add(setext.from);
          // Ligne de texte juste après : une ligne vide l'empêche de rejoindre le
          // paragraphe ou la citation (`> Titre\nx` absorberait `x`).
          const next = under.number < doc.lines ? doc.line(under.number + 1) : null;
          const keepGap = (kind === "paragraph" || kind === "quote") && next && next.text.trim() !== "";
          changes.push(keepGap ? { from: under.from, to: under.to } : { from: under.from - 1, to: under.to });
        }
      }
      const pre = linePrefix(state, line);
      const quotes = pre.segs.filter((sg) => sg.kind === "quote");
      if (kind === "quote" && quotes.length) {
        // Déjà une citation (imbriquée ou non) : on garde ses `>`, on retire le reste du préfixe.
        const qEnd = quotes[quotes.length - 1].to;
        if (pre.end > qEnd) changes.push({ from: qEnd, to: pre.end });
        continue;
      }
      const from = pre.segs.length ? pre.segs[0].from : line.from;
      if (doc.sliceString(from, pre.end) !== prefix) changes.push({ from, to: pre.end, insert: prefix });
    }
  }
  const set = state.changes(changes);
  return { changes: set, selection: state.selection.map(set, 1), userEvent: "input.format" };
}

/**
 * Insère un séparateur `---` sous la ligne du curseur (ligne vide avant si
 * besoin : sous un paragraphe, `---` en ferait un titre) ; curseur sur une
 * ligne vide après (celle qui suit, si elle est déjà vide). Dans un bloc de
 * code : après le bloc, que l'on ferme s'il ne l'était pas.
 */
export function insertRule(state: EditorState): TransactionSpec {
  const doc = state.doc;
  // Dans un tableau modifiable : sans effet (le séparateur couperait le tableau).
  const end = state.selection.main.to;
  if (inTable(state, end, end)) return {};
  const br = state.lineBreak;
  let line = doc.lineAt(state.selection.main.to);
  let close = "";
  for (let n: SyntaxNode | null = syntaxTree(state).resolve(line.from, 1); n; n = n.parent) {
    if (n.name === "FencedCode" || n.name === "CodeBlock") {
      line = doc.lineAt(n.to);
      if (n.name === "CodeBlock" && line.text.trim() === "" && line.number > 1) line = doc.line(line.number - 1);
      const f = n.name === "FencedCode" ? fencedCodeAt(state, n.from) : null;
      if (f && !f.closeLine) {
        // Clôture au même niveau que l'ouverture : préfixe de citation gardé,
        // marque de liste remplacée par des espaces (`- ```` ⇒ `  ````).
        const m = /^(.*?)(`{3,}|~{3,})/.exec(f.openLine.text);
        close = m ? m[1].replace(/([-*+]|\d{1,9}[.)])(?=\s)/g, (s) => " ".repeat(s.length)) + m[2] : "```";
      }
      break;
    }
  }
  let at: number;
  let to: number;
  let before: string;
  if (close) {
    // Bloc jamais fermé : clôture après sa dernière ligne (sur sa ligne vide finale s'il en a une).
    const last = line.text === "" && line.number > 1;
    at = to = last ? line.from : line.to;
    before = (last ? "" : br) + close + br + br;
  } else {
    const empty = line.text.trim() === "";
    const prevFilled = line.number > 1 && doc.line(line.number - 1).text.trim() !== "";
    at = empty ? line.from : line.to;
    to = empty ? line.to : at;
    before = empty ? (prevFilled ? br : "") : br + br;
  }
  const next = !close && line.number < doc.lines ? doc.line(line.number + 1) : null;
  const nextBlank = !!next && next.text.trim() === "";
  const insert = before + "---" + (nextBlank ? "" : br);
  // Ligne vide déjà présente après : le curseur y va, aucune autre n'est ajoutée.
  return { changes: { from: at, to, insert }, selection: { anchor: at + insert.length + (nextBlank ? 1 : 0) }, userEvent: "input.format" };
}

/**
 * Couleur du texte : `<span style="color:…">…</span>` autour de la sélection
 * (`null` : retirée). Sélection vide en mode riche : couleur en attente pour la
 * frappe. Couleur non reconnue (voir `COLOR_RE`) : rien.
 */
export function setColor(state: EditorState, color: string | null): TransactionSpec {
  if (color !== null && !COLOR_RE.test(color)) return {};
  const r = state.selection.main;
  const doc = state.doc;
  if (r.empty) {
    if (state.field(pendingField, false) === undefined) {
      if (color === null) return {};
      const open = colorOpen(color);
      return { changes: { from: r.from, insert: open + COLOR_CLOSE }, selection: { anchor: r.from + open.length } };
    }
    const queued = pendingAt(state);
    const rest = queued.filter((f) => f.kind !== "color");
    if (color === null) {
      if (rest.length !== queued.length) return { effects: setPending.of({ pos: r.head, fmts: rest }) };
      if (!elementAround(state, "color", r.head)) return {};
      return toggleAtCursor(state, "color", "", "");
    }
    return { effects: setPending.of({ pos: r.head, fmts: [...rest, { kind: "color", open: colorOpen(color), close: COLOR_CLOSE }] }) };
  }
  const segs = colorSegments(state, r);
  if (!segs) return {};
  const res = htmlMark(state, r, "color", segs, color);
  if (!res || res.changes.empty) return {};
  return { changes: res.changes, selection: res.range };
}

type Seg = [number, number];

/**
 * Segments d'un format HTML (couleur, souligné) sur la sélection `r` non vide :
 * dans une cellule de tableau, son contenu sélectionné sans espaces de bord ;
 * plusieurs lignes ou préfixe sélectionné : une balise par ligne, après le
 * préfixe (lignes de tableau exclues) ; sinon la sélection. `null` : rien à
 * mettre en forme (plusieurs cellules d'un même tableau, espaces seuls).
 */
function colorSegments(state: EditorState, r: SelectionRange): Seg[] | null {
  const ts = tableSelection(state, r.from, r.to);
  if (ts.kind === "table") return null;
  if (ts.kind === "cell") {
    const c = trimInCell(state, r.from, r.to);
    return c ? [c] : null;
  }
  return spansBlocks(state, r.from, r.to) ? contentSegments(state, r.from, r.to) : [[r.from, r.to]];
}
/** Valeur d'un format HTML sur un caractère : clé (couleur normalisée, `u`), balises à écrire, couleur affichée. */
type Val = { key: string; open: string; close: string; color?: string } | null;
/**
 * Morceau de la zone réécrite : balise du type traité (`e`, retirée), marque
 * d'un autre élément en ligne (`o` : balise de l'autre type, `**`, `[`,
 * `](url)`…, appariée à `partner`), balise `<u>` / `<span>` orpheline ou non
 * reconnue (`b` : jamais dans une plage, pour qu'aucune balise posée ne s'y
 * apparie), texte (`x`).
 */
type Atom = { from: number; to: number; t: "e" | "o" | "b" | "x"; partner: number; cur: Val; nv: Val; sel: boolean };

/** Nœuds jamais coupés par une balise : code, échappement, lien wiki, image… */
const ATOMIC = /^(InlineCode|Escape|Entity|HTMLTag|Autolink|Comment|ProcessingInstruction|WikiLink|Image)$/;
const HTML_UNDERLINE_OR_SPAN = /^<\/?(?:u|span)\b/i;
/** Éléments dont les marques bornent les plages (balises posées dedans ou dehors, jamais à cheval). */
const MARKDOWN_KINDS = new Set(["bold", "italic", "strike", "highlight", "link"]);

/** Couleur comparée sans la casse ni les espaces, `#rgb` = `#rrggbb`. */
function colorKey(color: string): string {
  const k = color.toLowerCase().replace(/\s+/g, "");
  const m = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])?$/.exec(k);
  return m ? "#" + m.slice(1).filter(Boolean).map((h) => h + h).join("") : k;
}

/**
 * Sonde de coût, pour les tests seulement (aucune en production) : reçoit le
 * travail (atomes et pas de boucle) de chaque `htmlZone` / `htmlMark`. Le
 * compte est local à l'appel ; la sonde n'est lue qu'une fois, à la fin.
 */
export const htmlWorkProbe = Facet.define<(steps: number) => void>();

/**
 * Bornes de segments alignées sur les marques d'éléments en ligne (`**`, `[`,
 * `](url)`, balises…) : une borne à l'intérieur d'une marque est élargie à
 * toute la marque (en mode Markdown, la sélection peut commencer ou finir
 * dans `**`). Élargir plutôt que rétrécir : la marque prise en partie l'est
 * en entier, et un élément dont les deux marques sont alors dans la plage est
 * englobé (`*b** d` dans `a **b** d` ⇒ tout le gras), sinon la plage est
 * coupée à la marque comme d'habitude. Une borne n'est donc jamais dans une
 * marque : aucune balise écrite dedans. Segments et marques parcourus dans
 * l'ordre (marques disjointes) ; segments qui se rejoignent fusionnés.
 */
function alignToMarks(segs: Seg[], els: InlineEl[]): Seg[] {
  const marks = els.flatMap((e) => [e.open, e.close]).filter(([f, t]) => t > f);
  if (!marks.length) return segs;
  marks.sort((x, y) => x[0] - y[0]);
  let mi = 0;
  const widen = (p: number, side: -1 | 1) => {
    while (mi < marks.length && marks[mi][1] <= p) mi++;
    for (let k = mi; k < marks.length && marks[k][0] < p; k++) if (p < marks[k][1]) return side < 0 ? marks[k][0] : marks[k][1];
    return p;
  };
  const out: Seg[] = [];
  for (const [a, b] of segs) {
    const s: Seg = [widen(a, -1), widen(b, 1)];
    const prev = out[out.length - 1];
    if (prev && s[0] <= prev[1]) prev[1] = Math.max(prev[1], s[1]);
    else out.push(s);
  }
  return out;
}

/**
 * Zone touchée par un format HTML sur `segs`, découpée en atomes : éléments
 * du type (`<u>` ou couleur) qui touchent les segments puis tous ceux qui
 * chevauchent la zone, nœuds atomiques à cheval sur ses bords. Bornes des
 * segments alignées sur les caractères (paires de substitution) et sur les
 * marques (`alignToMarks`). Linéaire en taille de zone (segments et éléments
 * parcourus dans l'ordre).
 */
function htmlZone(state: EditorState, r: SelectionRange, kind: "underline" | "color", segs: Seg[]) {
  const doc = state.doc;
  const code = (p: number) => doc.sliceString(p, p + 1).charCodeAt(0);
  const midPair = (p: number) => p > 0 && p < doc.length && code(p) >= 0xdc00 && code(p) <= 0xdfff && code(p - 1) >= 0xd800 && code(p - 1) <= 0xdbff;
  segs = segs.map(([a, b]): Seg => [midPair(a) ? a - 1 : a, midPair(b) ? b + 1 : b]).filter(([a, b]) => b > a);
  if (!segs.length) return null;
  const els = inlineElements(state, Math.min(r.from, segs[0][0]), Math.max(r.to, segs[segs.length - 1][1]));
  segs = alignToMarks(segs, els);
  let steps = segs.length;
  const lo = segs[0][0];
  const hi = segs[segs.length - 1][1];
  const mine = els.filter((e) => e.kind === kind);
  const otherHtml = kind === "underline" ? "color" : "underline";
  const other = els.filter((e) => e.kind === otherHtml || MARKDOWN_KINDS.has(e.kind));
  // Éléments du type qui touchent un segment (segments et éléments triés).
  const E = new Set<InlineEl>();
  let si = 0;
  for (const e of mine) {
    while (si < segs.length && segs[si][1] < e.from) si++, steps++;
    for (let k = si; k < segs.length && segs[k][0] <= e.to; k++, steps++) {
      if (e.to >= segs[k][0] && e.from <= segs[k][1]) {
        E.add(e);
        break;
      }
    }
  }
  let A = lo;
  let B = hi;
  for (const e of E) [A, B] = [Math.min(A, e.from), Math.max(B, e.to)];
  for (let grow = true; grow; ) {
    grow = false;
    for (const e of mine) {
      steps++;
      if (!E.has(e) && e.from < B && e.to > A) {
        E.add(e);
        [A, B] = [Math.min(A, e.from), Math.max(B, e.to)];
        grow = true;
      }
    }
    syntaxTree(state).iterate({
      from: A,
      to: B,
      enter: (n) => {
        if (!ATOMIC.test(n.name)) return;
        if (n.from < A || n.to > B) [A, B, grow] = [Math.min(A, n.from), Math.max(B, n.to), true];
        return false;
      },
    });
  }
  const tags = new Map<number, { to: number; t: "e" | "o" | "b"; partner: number }>();
  for (const e of other) {
    tags.set(e.open[0], { to: e.open[1], t: "o", partner: e.close[0] });
    tags.set(e.close[0], { to: e.close[1], t: "o", partner: e.open[0] });
  }
  for (const e of E) {
    tags.set(e.open[0], { to: e.open[1], t: "e", partner: e.close[0] });
    tags.set(e.close[0], { to: e.close[1], t: "e", partner: e.open[0] });
  }
  const atomic = new Map<number, number>();
  syntaxTree(state).iterate({
    from: A,
    to: B,
    enter: (n) => {
      if (!ATOMIC.test(n.name)) return;
      steps++;
      if (!tags.has(n.from)) {
        atomic.set(n.from, n.to);
        // `<u>` / `<span>` sans paire (ou span non reconnu) : jamais dans une plage.
        if (n.name === "HTMLTag" && HTML_UNDERLINE_OR_SPAN.test(doc.sliceString(n.from, Math.min(n.to, n.from + 6)))) {
          tags.set(n.from, { to: n.to, t: "b", partner: -1 });
        }
      }
      return false;
    },
  });
  const valOf = (e: InlineEl): Val =>
    kind === "color"
      ? { key: colorKey(e.color ?? ""), open: doc.sliceString(...e.open), close: doc.sliceString(...e.close), color: e.color }
      : { key: "u", open: doc.sliceString(...e.open), close: doc.sliceString(...e.close) };
  // Balayage : éléments du type ouverts (triés par fin de balise ouvrante), segments.
  const byOpen = [...E].sort((x, y) => x.open[1] - y.open[1]);
  let ei = 0;
  let active: InlineEl[] = [];
  si = 0;
  const atoms: Atom[] = [];
  const zone = doc.sliceString(A, B);
  for (let pos = A; pos < B; ) {
    steps++;
    const tag = tags.get(pos);
    const c = zone.charCodeAt(pos - A);
    const to = tag ? tag.to : Math.max(atomic.get(pos) ?? 0, pos + (c >= 0xd800 && c <= 0xdbff && pos + 1 < B ? 2 : 1));
    while (ei < byOpen.length && byOpen[ei].open[1] <= pos) active.push(byOpen[ei++]), steps++;
    if (active.length) active = active.filter((e) => (steps++, e.close[0] >= to));
    let cur: Val = null;
    if (!tag) {
      // Élément du type le plus intérieur qui contient ce texte.
      let best: InlineEl | null = null;
      for (const e of active) if (!best || e.open[0] > best.open[0]) best = e;
      cur = best && valOf(best);
    }
    while (si < segs.length && segs[si][1] <= pos) si++, steps++;
    const sel = si < segs.length && segs[si][0] <= pos && to <= segs[si][1];
    atoms.push({ from: pos, to, t: tag ? tag.t : "x", partner: tag ? tag.partner : -1, cur, nv: cur, sel });
    pos = to;
  }
  return { atoms, A, B, lo, hi, steps };
}

/** Travail rapporté à la sonde de coût (tests). */
function report(state: EditorState, steps: number) {
  for (const f of state.facet(htmlWorkProbe)) f(steps);
}

/** Valeur commune à tout le texte de la sélection (`null` sinon) : même prédicat que `htmlMark`, pour la barre d'outils. */
function htmlCovered(state: EditorState, r: SelectionRange, kind: "underline" | "color"): Val {
  const segs = colorSegments(state, r);
  const z = segs && htmlZone(state, r, kind, segs);
  if (z) report(state, z.steps);
  const text = z ? z.atoms.filter((x) => x.t === "x" && x.sel) : [];
  if (!text.length || !text.every((x) => x.cur && x.cur.key === text[0].cur!.key)) return null;
  return text[0].cur;
}

/**
 * Pose, retire ou remplace un format HTML (`<u>` ou `<span style="color:…">`)
 * sur les segments `segs`, d'après les éléments appariés de l'arbre
 * (`inlineElements` : rien dans du code ni d'échappé) — jamais d'après le texte.
 * La zone touchée est recalculée caractère par caractère puis réécrite en
 * plages maximales : pas d'empilement (`<u>a<u>b</u>c</u>`), spans adjacents
 * de même couleur fusionnés, aucune balise croisée : une plage qui ne
 * contiendrait qu'une marque d'un autre élément (balise de l'autre type,
 * `**`, `[` d'un lien…) est coupée à cette marque, et les balises orphelines
 * ne sont jamais dans une plage. Seules des balises sont écrites ou retirées,
 * le texte n'est jamais touché ; zone inchangée ⇒ aucun changement. `set` :
 * `true` = bascule du souligné (retiré si tout le texte des segments l'est
 * déjà), sinon couleur (`null` : retirée). `null` si les segments ne
 * contiennent aucun texte.
 */
function htmlMark(state: EditorState, r: SelectionRange, kind: "underline" | "color", segs: Seg[], set: true | string | null): { changes: ChangeSet; range: SelectionRange } | null {
  const doc = state.doc;
  const z = htmlZone(state, r, kind, segs);
  if (!z) return null;
  const { atoms, A, B, lo, hi } = z;
  let steps = z.steps;
  const text = atoms.filter((x) => x.t === "x" && x.sel);
  if (!text.length) {
    report(state, steps);
    return null;
  }
  let nv: Val;
  if (set === true) nv = text.every((x) => x.cur) ? null : { key: "u", open: WRAP.underline[0], close: WRAP.underline[1] };
  else nv = set === null ? null : { key: colorKey(set), open: colorOpen(set), close: COLOR_CLOSE, color: set };
  for (const x of atoms) {
    if (x.t !== "x") continue;
    // Texte des segments : nouvelle valeur (couleur déjà la même à la casse
    // ou aux espaces près : balise d'origine gardée) ; entre deux segments
    // (sauts de ligne, préfixes de bloc) : plus de format.
    if (x.sel) x.nv = kind === "color" && nv && x.cur?.key === nv.key ? x.cur : nv;
    else if (lo <= x.from && x.to <= hi) x.nv = null;
  }
  // Plages maximales de même valeur (marques d'autres éléments comprises).
  const K = atoms.filter((x) => x.t !== "e");
  const idx = new Map(K.map((x, i) => [x.from, i]));
  const opens: string[] = K.map(() => "");
  const closes: string[] = K.map(() => "");
  const inside = (x: Atom, a: number, b: number) => {
    const p = idx.get(x.partner);
    return x.t === "o" && p !== undefined && a <= p && p <= b;
  };
  for (let i = 0; i < K.length; ) {
    steps++;
    const v = K[i].nv;
    if (K[i].t !== "x" || !v) {
      i++;
      continue;
    }
    let s = i;
    let e = i;
    for (let j = i + 1; j < K.length; j++) {
      steps++;
      if (K[j].t === "o") continue;
      if (K[j].t === "b" || K[j].nv?.key !== v.key) break;
      e = j;
    }
    i = e + 1;
    // Marques collées au bord dont l'élément est dans la plage : englobées.
    for (let grow = true; grow; ) {
      grow = false;
      if (s > 0 && inside(K[s - 1], s, e)) [s, grow] = [s - 1, true];
      if (e + 1 < K.length && inside(K[e + 1], s, e)) [e, grow] = [e + 1, true];
    }
    // Coupée à chaque marque dont l'élément sort de la plage : HTML bien imbriqué.
    let a = s;
    let first = -1;
    let last = -1;
    for (let k = s; k <= e + 1; k++) {
      steps++;
      if (k <= e && (K[k].t === "x" || inside(K[k], s, e))) {
        if (K[k].t === "x") [first, last] = [first < 0 ? k : first, k];
        continue;
      }
      if (first >= 0) {
        opens[a] += K[first].nv!.open;
        closes[k - 1] = K[last].nv!.close + closes[k - 1];
      }
      [a, first, last] = [k + 1, -1, -1];
    }
  }
  // Seuls les intervalles entre deux morceaux gardés changent (balises retirées / posées).
  const changes: { from: number; to: number; insert: string }[] = [];
  for (let k = 0; k <= K.length; k++) {
    const from = k > 0 ? K[k - 1].to : A;
    const to = k < K.length ? K[k].from : B;
    const insert = (k > 0 ? closes[k - 1] : "") + (k < K.length ? opens[k] : "");
    if (to - from !== insert.length || doc.sliceString(from, to) !== insert) changes.push({ from, to, insert });
  }
  report(state, steps);
  // Garde : jamais d'intervalle à l'envers ni de chevauchement (une borne
  // restée dans une marque lèverait une RangeError) ⇒ aucun changement.
  for (let k = 0, end = A; k < changes.length; end = changes[k++].to) {
    if (changes[k].from > changes[k].to || changes[k].from < end) return null;
  }
  const cs = state.changes(changes);
  const a = cs.mapPos(r.from, 1);
  const b = cs.mapPos(r.to, -1);
  return { changes: cs, range: EditorSelection.range(Math.min(a, b), Math.max(a, b)) };
}

/** État de mise en forme au curseur (ou sur la sélection) : publié à la barre d'outils. */
export interface CursorState {
  block: BlockKind;
  list: ListKind | null;
  /** Formats actifs (formats en attente compris). */
  marks: Record<InlineMark, boolean>;
  /** Couleur du texte au curseur (`null` : couleur par défaut). */
  color: string | null;
  /** Sélection vide. */
  empty: boolean;
  /**
   * Curseur dans un bloc de code ou HTML (`inCodeOrHtml`) : insertion d'un
   * tableau ou d'un diagramme refusée. Absent : insertion possible.
   */
  insertBlocked?: true;
}

type Marks = { marks: Record<InlineMark, boolean>; color: string | null };
const marksCache = new WeakMap<EditorState, Marks>();

/**
 * Formats actifs : contenu d'un élément qui couvre toute la sélection, ou
 * formats en attente. Mis en cache par état (le souligné et la couleur
 * recalculent chacun une zone, voir `htmlCovered`).
 */
export function activeMarks(state: EditorState): Marks {
  let hit = marksCache.get(state);
  if (!hit) marksCache.set(state, (hit = computeMarks(state)));
  return { marks: { ...hit.marks }, color: hit.color };
}

function computeMarks(state: EditorState): Marks {
  const r = state.selection.main;
  const els = inlineElements(state, r.from, r.to).filter((e) => e.open[1] <= r.from && r.to <= e.close[0]);
  const marks = Object.fromEntries(INLINE_MARKS.map((k) => [k, els.some((e) => e.kind === k)])) as Record<InlineMark, boolean>;
  let color = els.filter((e) => e.kind === "color").sort((x, y) => y.from - x.from)[0]?.color ?? null;
  if (!r.empty) {
    for (const k of INLINE_MARKS) if (k !== "link" && k !== "underline" && !marks[k] && isWrapped(state, k)) marks[k] = true;
    // Souligné et couleur : même prédicat que `htmlMark` (tout le texte de la
    // sélection couvert, d'après l'arbre : ni `\<u>` échappé ni code).
    marks.underline = htmlCovered(state, r, "underline") !== null;
    color = htmlCovered(state, r, "color")?.color ?? null;
  }
  for (const f of pendingAt(state)) {
    if (f.kind === "color") color = f.remove ? null : (/color:([^"]+)"/.exec(f.open)?.[1] ?? null);
    else marks[f.kind as InlineMark] = !f.remove;
  }
  return { marks, color };
}

export function cursorState(state: EditorState): CursorState {
  const { marks, color } = activeMarks(state);
  const out: CursorState = { block: selectionBlock(state), list: listAt(state), marks, color, empty: state.selection.main.empty };
  if (inCodeOrHtml(state)) out.insertBlocked = true;
  return out;
}

/**
 * Type de bloc de la sélection : `table` si elle est entièrement dans un
 * tableau modifiable ; à cheval sur un tableau et du texte : type du bloc de
 * l'extrémité hors du tableau (le sélecteur reste actif, `setBlock` ignore les
 * lignes du tableau).
 */
function selectionBlock(state: EditorState): BlockKind {
  const r = state.selection.main;
  if (r.empty) return blockAt(state);
  const k = tableSelection(state, r.from, r.to).kind;
  if (k === "cell" || k === "table") return "table";
  if (k === "none") return blockAt(state);
  for (const p of [r.head, r.anchor]) {
    const b = blockAt(state, p);
    if (b !== "table") return b;
  }
  return "paragraph";
}

/** Bascule la case `[ ]` ↔ `[x]` de la ligne de tâche qui contient `pos`. */
export function toggleTaskAt(state: EditorState, pos: number): TransactionSpec | null {
  const line = state.doc.lineAt(pos);
  const m = /^(\s*[-*+] \[)([ xX])\]/.exec(line.text);
  if (!m) return null;
  const at = line.from + m[1].length;
  return { changes: { from: at, to: at + 1, insert: m[2] === " " ? "x" : " " } };
}
