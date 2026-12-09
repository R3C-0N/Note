// Rendu SÛR du texte d'une réponse de l'assistant (lot 7).
//
// La réponse vient d'un modèle qui a lu des notes : elle peut contenir n'importe
// quoi (HTML, `<script>`, `<img onerror>`, liens `javascript:`…). Règle : le
// texte n'est JAMAIS interprété comme du HTML. On l'analyse en un petit modèle
// de blocs (paragraphes, puces, listes numérotées, titres, blocs de code) et
// d'éléments en ligne (gras, italique, code, citation de source `[n]`), puis on
// construit les nœuds DOM un par un (`createElement` + `textContent`).
// Aucun `innerHTML`, aucun attribut tiré du texte, aucun lien actif, aucune image :
// un lien Markdown `[texte](url)` reste du texte brut.
//
// Tolérant au flux : un texte coupé au milieu (`**gras` non fermé, bloc de code
// sans clôture) se rend sans erreur, le marqueur non fermé restant du texte.

import { markdownLanguage } from "@codemirror/lang-markdown";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { MarkdownParser } from "@lezer/markdown";
import { Highlight, WikiLink } from "../markdown/syntax";

/** Source citée par la réponse (table `n → page` fournie par Rust). */
export interface AiSourceRef {
  n: number;
  pageId: string;
  title: string;
}

export type Inline =
  | { t: "text"; text: string }
  | { t: "strong"; children: Inline[] }
  | { t: "em"; children: Inline[] }
  | { t: "code"; text: string }
  | { t: "source"; n: number };

export type Block =
  | { kind: "p"; inlines: Inline[] }
  | { kind: "h"; level: 1 | 2 | 3; inlines: Inline[] }
  | { kind: "ul"; items: Inline[][] }
  | { kind: "ol"; start: number; items: Inline[][] }
  | { kind: "code"; lang: string; text: string };

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Ouverture de bloc de code (` ``` ` ou `~~~`), ou null. Comme CommonMark,
 * l'info d'une clôture en accents graves ne contient pas d'accent grave :
 * « ```foo``` » est du code en ligne, pas l'ouverture d'un bloc.
 */
function openFence(line: string): { marker: string; lang: string } | null {
  const m = FENCE.exec(line);
  if (!m) return null;
  const info = m[2];
  if (m[1][0] === "`" && info.includes("`")) return null;
  return { marker: m[1], lang: info.trim().split(/\s+/)[0] ?? "" };
}
const BULLET = /^ {0,3}[-*+•]\s+(.*)$/;
const ORDERED = /^ {0,3}(\d{1,9})[.)]\s+(.*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;

/** Découpe la réponse en blocs. */
export function parseBlocks(text: string, known?: ReadonlySet<number>): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: { kind: "ul" | "ol"; start: number; items: string[] } | null = null;

  const flushPara = () => {
    if (para.length) blocks.push({ kind: "p", inlines: parseInline(para.join("\n"), known) });
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    const items = list.items.map((s) => parseInline(s, known));
    blocks.push(list.kind === "ul" ? { kind: "ul", items } : { kind: "ol", start: list.start, items });
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = openFence(line);
    if (fence) {
      flushPara();
      flushList();
      const body: string[] = [];
      i++;
      while (i < lines.length && !closesFence(lines[i], fence.marker)) body.push(lines[i++]);
      blocks.push({ kind: "code", lang: fence.lang, text: body.join("\n") });
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flushPara();
      flushList();
      const level = Math.min(3, h[1].length) as 1 | 2 | 3;
      blocks.push({ kind: "h", level, inlines: parseInline(h[2], known) });
      continue;
    }
    if (RULE.test(line)) {
      flushPara();
      flushList();
      continue;
    }
    const b = BULLET.exec(line);
    const o = b ? null : ORDERED.exec(line);
    if (b || o) {
      flushPara();
      const kind = b ? "ul" : "ol";
      if (list && list.kind !== kind) flushList();
      if (!list) list = { kind, start: o ? Number(o[1]) : 1, items: [] };
      list.items.push(b ? b[1] : o![2]);
      continue;
    }
    // Ligne de continuation d'une puce (indentée) : rattachée à la puce.
    if (list && /^\s+\S/.test(line)) {
      list.items[list.items.length - 1] += "\n" + line.trim();
      continue;
    }
    flushList();
    // Citation « > » : le texte est gardé, le marqueur retiré.
    para.push(line.replace(/^ {0,3}>\s?/, ""));
  }
  flushPara();
  flushList();
  return blocks;
}

function closesFence(line: string, marker: string): boolean {
  const t = line.trim();
  return t.length >= marker.length && t[0] === marker[0] && /^(`+|~+)$/.test(t);
}

/** Éléments en ligne : `code`, **gras**, *italique* / _italique_, citations [n]. */
export function parseInline(src: string, known?: ReadonlySet<number>): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const pushText = (s: string) => {
    buf += s;
  };
  const flush = () => {
    if (buf) out.push({ t: "text", text: buf });
    buf = "";
  };

  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\" && i + 1 < src.length && /[\\`*_[\]]/.test(src[i + 1])) {
      pushText(src[i + 1]);
      i += 2;
      continue;
    }
    if (c === "`") {
      let ticks = 1;
      while (src[i + ticks] === "`") ticks++;
      const fence = "`".repeat(ticks);
      const end = src.indexOf(fence, i + ticks);
      if (end > i) {
        flush();
        out.push({ t: "code", text: src.slice(i + ticks, end).replace(/^ (.+) $/, "$1") });
        i = end + ticks;
        continue;
      }
      pushText(fence);
      i += ticks;
      continue;
    }
    if ((c === "*" || c === "_") && src[i + 1] === c) {
      const end = findClose(src, c + c, i + 2);
      if (end > i + 2) {
        flush();
        out.push({ t: "strong", children: parseInline(src.slice(i + 2, end), known) });
        i = end + 2;
        continue;
      }
      pushText(c + c);
      i += 2;
      continue;
    }
    if (c === "*" || (c === "_" && !/\w/.test(src[i - 1] ?? ""))) {
      const end = findClose(src, c, i + 1);
      if (end > i + 1 && !/\s/.test(src[i + 1]) && (c === "*" || !/\w/.test(src[end + 1] ?? ""))) {
        flush();
        out.push({ t: "em", children: parseInline(src.slice(i + 1, end), known) });
        i = end + 1;
        continue;
      }
      pushText(c);
      i++;
      continue;
    }
    if (c === "[") {
      const m = /^\[(\d{1,3})\](?!\()/.exec(src.slice(i));
      if (m) {
        const n = Number(m[1]);
        if (!known || known.has(n)) {
          flush();
          out.push({ t: "source", n });
          i += m[0].length;
          continue;
        }
      }
    }
    pushText(c);
    i++;
  }
  flush();
  return out;
}

/** Position de la clôture `marker` (non précédée d'un espace), ou -1. */
function findClose(src: string, marker: string, from: number): number {
  let j = src.indexOf(marker, from);
  while (j !== -1) {
    if (!/\s/.test(src[j - 1] ?? " ") && src[j + marker.length] !== marker[0]) return j;
    j = src.indexOf(marker, j + 1);
  }
  return -1;
}

/** Texte brut d'une suite d'éléments en ligne (sans les marqueurs). */
export function inlineText(inlines: readonly Inline[]): string {
  return inlines
    .map((x) => (x.t === "text" || x.t === "code" ? x.text : x.t === "source" ? `[${x.n}]` : inlineText(x.children)))
    .join("");
}

export interface RenderOptions {
  /** Sources connues : seules leurs citations `[n]` deviennent des puces cliquables. */
  sources?: readonly AiSourceRef[];
  /** Clic (ou Entrée) sur une puce de source. */
  onSource?: (source: AiSourceRef) => void;
  /** Document où créer les nœuds (tests, iframes). Défaut : `document`. */
  doc?: Document;
}

/**
 * Construit le DOM de la réponse. Chaque texte passe par `textContent` /
 * `createTextNode` : aucun HTML n'est interprété.
 */
export function renderAnswer(text: string, opts: RenderOptions = {}): DocumentFragment {
  const doc = opts.doc ?? document;
  const byN = new Map<number, AiSourceRef>();
  for (const s of opts.sources ?? []) byN.set(s.n, s);
  const known = new Set(byN.keys());
  const frag = doc.createDocumentFragment();

  const inline = (parent: Node, items: readonly Inline[]) => {
    for (const x of items) {
      switch (x.t) {
        case "text":
          appendText(doc, parent, x.text);
          break;
        case "code": {
          const el = doc.createElement("code");
          el.textContent = x.text;
          parent.appendChild(el);
          break;
        }
        case "strong":
        case "em": {
          const el = doc.createElement(x.t);
          inline(el, x.children);
          parent.appendChild(el);
          break;
        }
        case "source": {
          const src = byN.get(x.n);
          if (!src) {
            parent.appendChild(doc.createTextNode(`[${x.n}]`));
            break;
          }
          const el = doc.createElement("button");
          el.type = "button";
          el.className = "ai-cite";
          el.textContent = String(src.n);
          el.title = src.title;
          el.setAttribute("aria-label", `Source ${src.n} : ${src.title}`);
          el.dataset.pageId = src.pageId;
          if (opts.onSource) {
            const cb = opts.onSource;
            el.addEventListener("click", (e) => {
              e.preventDefault();
              cb(src);
            });
          }
          parent.appendChild(el);
          break;
        }
      }
    }
  };

  for (const b of parseBlocks(text, known)) {
    switch (b.kind) {
      case "p": {
        const el = doc.createElement("p");
        inline(el, b.inlines);
        frag.appendChild(el);
        break;
      }
      case "h": {
        // Titres ramenés à h4-h6 : le panneau a déjà ses propres titres.
        const el = doc.createElement(`h${b.level + 3}`);
        inline(el, b.inlines);
        frag.appendChild(el);
        break;
      }
      case "ul":
      case "ol": {
        const el = doc.createElement(b.kind);
        if (b.kind === "ol" && b.start !== 1) (el as HTMLOListElement).start = b.start;
        for (const item of b.items) {
          const li = doc.createElement("li");
          inline(li, item);
          el.appendChild(li);
        }
        frag.appendChild(el);
        break;
      }
      case "code": {
        const pre = doc.createElement("pre");
        const code = doc.createElement("code");
        code.textContent = b.text;
        if (b.lang) pre.dataset.lang = b.lang.slice(0, 32);
        pre.appendChild(code);
        frag.appendChild(pre);
        break;
      }
    }
  }
  return frag;
}

/** Texte avec retours à la ligne ⇒ nœuds texte séparés par `<br>`. */
function appendText(doc: Document, parent: Node, text: string) {
  const parts = text.split("\n");
  parts.forEach((part, k) => {
    if (k > 0) parent.appendChild(doc.createElement("br"));
    if (part) parent.appendChild(doc.createTextNode(part));
  });
}

/** Numéros de sources effectivement cités dans la réponse (ordre d'apparition, sans doublon). */
export function citedSources(text: string, sources: readonly AiSourceRef[]): AiSourceRef[] {
  const byN = new Map(sources.map((s) => [s.n, s] as const));
  const seen = new Set<number>();
  const out: AiSourceRef[] = [];
  for (const m of text.matchAll(/\[(\d{1,3})\](?!\()/g)) {
    const s = byN.get(Number(m[1]));
    if (s && !seen.has(s.n)) {
      seen.add(s.n);
      out.push(s);
    }
  }
  return out;
}

/**
 * Texte à insérer dans la note depuis une réponse : le Markdown est gardé tel
 * quel (la note est du Markdown), seules les citations `[n]` de sources connues
 * sont retirées (elles n'ont pas de sens hors du panneau), et le HTML brut est
 * neutralisé (`<img onerror…>` devient `\<img onerror…>`, affiché comme du
 * texte). Le code (blocs et `code` en ligne) n'est jamais touché : `a[1]` et
 * `<div>` y restent intacts.
 */
export function answerForInsert(text: string, sources: readonly AiSourceRef[] = [], origin = ""): string {
  return neutralizeRemoteImages(answerForInsertRaw(text, sources), origin);
}

// Images distantes (relecture R1b, S1) : lues par le même analyseur que la note
// (lezer, GFM + liens wiki) : alt avec crochets, images par référence, HTML
// brut, code en ligne déséquilibré, citations et listes y sont vus comme
// l'éditeur les voit.
const MD = (markdownLanguage.parser as MarkdownParser).configure([WikiLink, Highlight]);

/** Nœuds dont le contenu n'est jamais lu comme du Markdown (code, commentaires). */
const SKIP = new Set(["FencedCode", "CodeBlock", "InlineCode", "CommentBlock", "Comment", "ProcessingInstruction", "ProcessingInstructionBlock"]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", sol: "/", bsol: "\\", period: ".", lpar: "(", rpar: ")",
  num: "#", quest: "?", equals: "=", percnt: "%", commat: "@", nbsp: " ", tab: "\t", newline: "\n",
};

/** Destination telle que le navigateur la lirait : `<…>`, échappements `\x` et entités décodés, blancs de bord retirés. */
function decodeDest(raw: string): string {
  let s = raw.trim();
  if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1);
  s = s.replace(/\\([!-/:-@[-`{-~])/g, "$1");
  s = s.replace(/&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/g, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "�";
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
  return s.replace(/[\t\n\r]/g, "").replace(/^[\u0000- ]+|[\u0000- ]+$/g, "");
}

/**
 * Destination sans risque de chargement extérieur : chemin relatif (pièce
 * jointe), sans schéma (`http:`, `file:`, `data:`, `C:`…), sans `//` ni `\\`
 * en tête, sans entité inconnue. Vide : rien à charger.
 */
function isLocalDest(dest: string): boolean {
  if (/&[A-Za-z][A-Za-z0-9]*;/.test(dest)) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(dest)) return false;
  return !/^[\\/]{2}/.test(dest);
}

const normLabel = (l: string) => l.replace(/^\[|\]$/g, "").trim().replace(/\s+/g, " ").toLowerCase();

/** Balises qui chargent toujours quelque chose (ou exécutent) : neutralisées quoi qu'il arrive. */
const LOADING_TAGS = /^(?:script|style|iframe|frame|frameset|object|embed|applet|link|meta|base|portal)$/i;
const URL_ATTRS = /^(?:src|srcset|href|xlink:href|poster|data|background|lowsrc|dynsrc|action|formaction)$/i;
const TAG = /<\s*([A-Za-z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>?/g;
const ATTR = /([^\s"'<>/=]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

/** URL des attributs d'une balise (`srcset` : chaque candidat) ; `href` d'un lien `<a>` / `<area>` ignoré (rien n'est chargé). */
function tagUrls(name: string, attrs: string): { urls: string[]; css: boolean } {
  const urls: string[] = [];
  let css = false;
  for (const m of attrs.matchAll(ATTR)) {
    const attr = m[1];
    const value = m[3] ?? m[4] ?? m[5] ?? "";
    if (/^style$/i.test(attr) && /url\s*\(|@import|image-set/i.test(decodeDest(value))) css = true;
    if (!URL_ATTRS.test(attr)) continue;
    if (/^href$/i.test(attr) && /^(?:a|area)$/i.test(name)) continue;
    if (/^srcset$/i.test(attr)) for (const c of value.split(",")) urls.push(decodeDest(c.trim().split(/\s+/)[0] ?? ""));
    else urls.push(decodeDest(value));
  }
  return { urls, css };
}

interface MdFacts {
  /** URL (décodées) de toutes les destinations : images, liens, définitions, liens automatiques, attributs HTML. */
  urls: Set<string>;
  /** Définitions `[ref]: url` (libellé normalisé → URL décodée). */
  defs: Map<string, string>;
}

/** Ce que le texte d'origine contient déjà (URL entières, définitions). */
function mdFacts(text: string): MdFacts {
  const urls = new Set<string>();
  const defs = new Map<string, string>();
  if (!text) return { urls, defs };
  MD.parse(text).iterate({
    enter: (n) => {
      if (n.name === "URL") urls.add(decodeDest(text.slice(n.from, n.to)));
      else if (n.name === "LinkReference") {
        const label = n.node.getChild("LinkLabel");
        const url = n.node.getChild("URL");
        if (label && url) {
          const k = normLabel(text.slice(label.from, label.to));
          if (!defs.has(k)) defs.set(k, decodeDest(text.slice(url.from, url.to)));
        }
      } else if (n.name === "HTMLTag" || n.name === "HTMLBlock") {
        for (const m of text.slice(n.from, n.to).matchAll(TAG)) for (const u of tagUrls(m[1], m[2]).urls) urls.add(u);
      }
    },
  });
  return { urls, defs };
}

/** Libellé de référence d'une image sans destination (`![x][ref]`, `![ref][]`, `![ref]`), normalisé. */
function imageRefLabel(text: string, img: SyntaxNode): string | null {
  const label = img.getChild("LinkLabel");
  if (label && label.to - label.from > 2) return normLabel(text.slice(label.from, label.to));
  const marks = img.getChildren("LinkMark");
  if (marks.length < 2) return null;
  return normLabel(text.slice(marks[0].to, marks[1].from));
}

/**
 * Relecture R1b (S1) : une image distante écrite par l'assistant ferait
 * charger son URL (fuite possible du contenu de la note). Analyse Markdown
 * complète (celle de l'éditeur) :
 * - image (`![alt](url)`, alt à crochets, `![x][ref]` résolue par les
 *   définitions du texte ou de l'origine) dont la destination décodée
 *   (entités, échappements) n'est pas un chemin local et ne figure pas,
 *   URL ENTIÈRE, parmi celles du texte d'origine (`origin` : la sélection, la
 *   note) : le `!` est retiré, c'est un lien ;
 * - définition `[ref]: url` distante nouvelle, utilisée par une image (du
 *   texte ou de l'origine) : `\[ref]: …`, du texte ;
 * - HTML brut (`<img src>`, `<video poster>`, `style="…url()"`,
 *   `<iframe>`…) qui chargerait une URL nouvelle : `&lt;…`, affiché tel quel.
 * Le code (blocs, `code` en ligne au sens CommonMark) n'est jamais touché.
 */
export function neutralizeRemoteImages(text: string, origin = ""): string {
  if (!/!\[|<|\]:/.test(text)) return text;
  const known = mdFacts(origin);
  const own = mdFacts(text);
  const defOf = (k: string) => own.defs.get(k) ?? known.defs.get(k);
  const fresh = (dest: string) => !isLocalDest(dest) && !known.urls.has(dest);
  const tree = MD.parse(text);
  // Libellés utilisés par des images (texte et origine) : leurs définitions comptent.
  const imageLabels = new Set<string>();
  const collect = (src: string, t: Tree) =>
    t.iterate({
      enter: (n) => {
        if (SKIP.has(n.name)) return false;
        if (n.name === "Image" && !n.node.getChild("URL")) {
          const k = imageRefLabel(src, n.node);
          if (k) imageLabels.add(k);
        }
      },
    });
  collect(text, tree);
  if (origin) collect(origin, MD.parse(origin));
  const edits: { from: number; to: number; insert: string }[] = [];
  tree.iterate({
    enter: (n) => {
      if (SKIP.has(n.name)) return false;
      if (n.name === "Image") {
        const url = n.node.getChild("URL");
        let dest: string | undefined;
        if (url) dest = decodeDest(text.slice(url.from, url.to));
        else {
          const k = imageRefLabel(text, n.node);
          // `![[fichier]]` (lien wiki incorporé) : local.
          if (k !== null && /^\[[^\]]*\]$/.test(text.slice(n.from + 2, n.to - 1))) return;
          dest = k === null ? undefined : defOf(k);
        }
        if (dest === undefined || fresh(dest)) edits.push({ from: n.from, to: n.from + 1, insert: "" });
        return; // alt : peut contenir d'autres images
      }
      if (n.name === "LinkReference") {
        const label = n.node.getChild("LinkLabel");
        const url = n.node.getChild("URL");
        if (label && url && imageLabels.has(normLabel(text.slice(label.from, label.to))) && fresh(decodeDest(text.slice(url.from, url.to)))) {
          edits.push({ from: label.from, to: label.from, insert: "\\" });
        }
        return false;
      }
      if (n.name === "HTMLTag" || n.name === "HTMLBlock") {
        const src = text.slice(n.from, n.to);
        for (const m of src.matchAll(TAG)) {
          const { urls, css } = tagUrls(m[1], m[2]);
          if (LOADING_TAGS.test(m[1]) || css || urls.some(fresh)) {
            const at = n.from + m.index!;
            edits.push({ from: at, to: at + 1, insert: "&lt;" });
          }
        }
        return false;
      }
    },
  });
  if (!edits.length) return text;
  edits.sort((a, b) => b.from - a.from);
  let out = text;
  for (const e of edits) out = out.slice(0, e.from) + e.insert + out.slice(e.to);
  return out;
}

function answerForInsertRaw(text: string, sources: readonly AiSourceRef[]): string {
  const known = new Set(sources.map((s) => s.n));
  const strip = (s: string) =>
    s
      .split(/(`+[^`]*`+)/)
      .map((part, k) =>
        k % 2
          ? part
          : part
              .replace(/ ?\[(\d{1,3})\](?!\()/g, (m, n) => (known.has(Number(n)) ? "" : m))
              // HTML brut neutralisé : `\<` s'affiche « < » et n'ouvre aucune balise
              // (un `<` déjà échappé, précédé d'un nombre impair de `\`, est laissé).
              .replace(/(^|[^\\])((?:\\\\)*)<(?=[A-Za-z/!?])/g, "$1$2\\<"),
      )
      .join("");
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const f = openFence(line);
    if (fence) {
      out.push(line);
      if (closesFence(line, fence)) fence = null;
    } else if (f) {
      fence = f.marker;
      out.push(line);
    } else out.push(strip(line).replace(/[ \t]+$/, ""));
  }
  return out.join("\n").trim();
}

/**
 * Fin de la partie STABLE d'une réponse en flux : début de la ligne qui suit
 * la dernière ligne vide complète hors bloc de code, à partir de `from` (un
 * début de ligne déjà stable). `parseBlocks` repart de zéro après une telle
 * ligne : les blocs d'avant ne changeront plus quand du texte s'ajoute.
 */
export function stableCut(text: string, from = 0): number {
  let pos = from;
  let fence: string | null = null;
  let cut = from;
  for (;;) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) break; // dernière ligne incomplète : jamais stable
    const line = text.slice(pos, nl);
    if (fence) {
      if (closesFence(line, fence)) fence = null;
    } else {
      const f = openFence(line);
      if (f) fence = f.marker;
      else if (!line.trim()) cut = nl + 1;
    }
    pos = nl + 1;
  }
  return cut;
}

/**
 * Rendu en flux : les blocs terminés sont rendus une seule fois et gardés ;
 * seul le dernier bloc (après la dernière ligne vide hors code) est refait à
 * chaque mise à jour. Le coût d'une image reste celui du dernier bloc, pas de
 * toute la réponse. Résultat identique à `renderAnswer(text)`.
 */
export class AnswerView {
  #root: Element;
  #opts: RenderOptions;
  #stable = "";
  #tail: Node[] = [];

  constructor(root: Element, opts: RenderOptions = {}) {
    this.#root = root;
    this.#opts = opts;
  }

  /** Texte complet de la réponse jusqu'ici. */
  update(text: string): void {
    text = text.replace(/\r\n?/g, "\n");
    if (!text.startsWith(this.#stable)) this.reset();
    for (const n of this.#tail) n.parentNode?.removeChild(n);
    this.#tail = [];
    const cut = stableCut(text, this.#stable.length);
    if (cut > this.#stable.length) {
      this.#root.appendChild(renderAnswer(text.slice(this.#stable.length, cut), this.#opts));
      this.#stable = text.slice(0, cut);
    }
    const tail = renderAnswer(text.slice(cut), this.#opts);
    this.#tail = [...tail.childNodes];
    this.#root.appendChild(tail);
  }

  /** Vide la vue (nouvelle réponse, sources changées). */
  reset(): void {
    this.#root.replaceChildren();
    this.#stable = "";
    this.#tail = [];
  }
}
