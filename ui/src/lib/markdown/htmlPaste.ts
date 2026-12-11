// Collage de texte formaté (décisions 1.5.0, « Collage de texte formaté ») :
// le `text/html` du presse-papiers (Word, Outlook, Google Docs, page web) est
// converti en Markdown. Analyse par `DOMParser` seulement (aucun script
// exécuté, aucune image chargée, jamais `innerHTML`), parcours linéaire.
//
// Conservé : titres `h1`-`h6` (Word : `MsoTitle` ⇒ `#`, `MsoHeadingN`),
// paragraphes, listes à puces / numérotées / imbriquées (listes HTML, listes
// Word `mso-list:lN levelN` avec la puce de `mso-list:Ignore` retirée, listes
// imbriquées de Google Docs `<ul><ul>`), cases à cocher reconnaissables
// (`<input type=checkbox>`, `role=checkbox`, `☐` / `☑` / `☒` en tête),
// citations (`<blockquote>`, Word `MsoQuote`), blocs de code (`<pre>`, langage
// de `language-x`), tableaux en GFM (cellules fusionnées vidées comme
// `pasteGrid`, tableaux de mise en page traversés), règles horizontales,
// liens `http(s):` / `mailto:`, gras, italique, souligné `<u>`, barré `~~`,
// surligné `==` (`<mark>`, `mso-highlight`, fond d'un élément EN LIGNE),
// couleur du texte `<span style="color:…">` (validée par `COLOR_RE` ; noir,
// gris et blanc ignorés, comme toute couleur à l'intérieur d'un lien : bleu
// automatique de Word / Outlook).
// Perdu : polices, tailles, alignement, fonds des blocs.
// Le texte est échappé là où il formerait du Markdown (`*`, `` ` ``, `_` hors
// d'un mot, `~~`, `==`, `[[`, `](`, balise `<x`, `|` dans un tableau, début
// de ligne `#`, `>`, `- `, `1. `, `---`).
//
// Images : chaque `<img src>` laisse un repère (`HtmlPaste.images`) : rang de
// l'`<img>` (même compte que `imageTags` dans `editorPaste.ts`) et position
// dans le Markdown, en fin du bloc qui la contient (ou entre deux blocs pour
// une image seule) : l'éditeur y place le lien de l'image importée.
//
// Brut (`null`) : HTML de plus de `MAX_PASTE_HTML`, HTML de coloration d'un
// éditeur de code (VS Code : un seul `<pre>` ou `<div>` monospace qui ne
// contient que des `span` / `div` / `br`), rien de visible.
import { COLOR_CLOSE, COLOR_RE, colorOpen } from "./inline";
import { MAX_TABLE_CELLS, MAX_TABLE_COLUMNS } from "./table/blocks";

/** Au-delà, le HTML n'est pas analysé (images `data:` de plusieurs Mo) : `text/plain` est collé. */
export const MAX_PASTE_HTML = 2 * 1024 * 1024;

// ------------------------------------------------------ outils communs (pasteGrid)

/** Contenu non textuel : écarté. */
export const SKIP = new Set(["SCRIPT", "STYLE", "TEMPLATE", "HEAD", "TITLE", "META", "LINK", "IMG", "SVG", "OBJECT", "IFRAME", "NOSCRIPT"]);

/** Valeur d'une propriété du style en ligne (`font-weight`…), en minuscules. */
export function styleValue(el: Element, prop: string): string | null {
  return styleOf(el)?.get(prop) ?? null;
}

const styleCache = new WeakMap<Element, Map<string, string> | null>();

/** Style en ligne d'un élément, lu une fois (propriétés en minuscules ; la première l'emporte, comme avant). */
function styleOf(el: Element): Map<string, string> | null {
  const hit = styleCache.get(el);
  if (hit !== undefined) return hit;
  const style = el.getAttribute("style");
  let map: Map<string, string> | null = null;
  if (style) {
    map = new Map();
    for (const decl of style.split(";")) {
      const colon = decl.indexOf(":");
      if (colon < 0) continue;
      const name = decl.slice(0, colon).trim().toLowerCase();
      if (name && !map.has(name)) map.set(name, decl.slice(colon + 1).replace(/!important/i, "").trim().toLowerCase());
    }
  }
  styleCache.set(el, map);
  return map;
}

/** Élément masqué : `display:none` en ligne, attribut `hidden`, Word `mso-hide:all`. */
export const isHidden = (el: Element) => el.hasAttribute("hidden") || styleValue(el, "display") === "none" || styleValue(el, "mso-hide") === "all";

/** Rangée masquée (dont la rangée cachée d'Excel : `height=0 style='display:none'`). */
export const hiddenRow = (tr: Element) =>
  isHidden(tr) || /^0(px)?$/i.test((tr.getAttribute("height") ?? "").trim()) || /^0(px)?$/.test(styleValue(tr, "height") ?? "");

/** Gras : `<b>`, `<strong>`, `font-weight` ≥ 600 ; `null` : hérité. `<b style="font-weight:normal">` (Google Docs) n'est pas du gras. */
export function isBold(el: Element): boolean | null {
  const w = styleValue(el, "font-weight");
  if (w) {
    if (w === "bold" || w === "bolder") return true;
    const n = Number.parseInt(w, 10);
    if (!Number.isNaN(n)) return n >= 600;
    return false; // normal, lighter…
  }
  return el.tagName === "B" || el.tagName === "STRONG" ? true : null;
}

/** Italique : `<i>`, `<em>`, `font-style` ; `null` : hérité. */
export function isItalic(el: Element): boolean | null {
  const s = styleValue(el, "font-style");
  if (s) return s === "italic" || s === "oblique";
  return el.tagName === "I" || el.tagName === "EM" ? true : null;
}

/** Entoure `inner` d'une marque, espaces de bord laissés dehors (`** a **` ne serait pas du gras). */
export function wrap(inner: string, open: string, close = open): string {
  const core = inner.trim();
  if (!core) return inner;
  const lead = inner.slice(0, inner.length - inner.trimStart().length);
  const trail = inner.slice(inner.trimEnd().length);
  return `${lead}${open}${core}${close}${trail}`;
}

/**
 * Enfants d'un nœud, par les liens entre frères : `children`, `childNodes`,
 * `rows` et `cells` sont des collections vivantes, quadratiques dans jsdom
 * sur une grande rangée (14 s mesurées pour 10 000 cellules).
 */
export function nodesOf(el: Node): Node[] {
  const out: Node[] = [];
  for (let c = el.firstChild; c; c = c.nextSibling) out.push(c);
  return out;
}
export function elementsOf(el: Element): Element[] {
  const out: Element[] = [];
  for (let c = el.firstElementChild; c; c = c.nextElementSibling) out.push(c);
  return out;
}

/** Rangées visibles d'un tableau (sections comprises, tableaux imbriqués exclus ; voir `elementsOf`). */
export function visibleRows(t: Element): Element[] {
  const out: Element[] = [];
  for (const child of elementsOf(t)) {
    const tag = child.tagName.toUpperCase();
    if (tag === "TR") {
      if (!hiddenRow(child)) out.push(child);
    } else if ((tag === "THEAD" || tag === "TBODY" || tag === "TFOOT") && !isHidden(child)) {
      for (const tr of elementsOf(child)) if (tr.tagName.toUpperCase() === "TR" && !hiddenRow(tr)) out.push(tr);
    }
  }
  return out;
}
/** Cellules visibles d'une rangée. */
export const visibleCells = (tr: Element) => elementsOf(tr).filter((td) => /^T[DH]$/i.test(td.tagName) && !isHidden(td));

/** Nombre entier d'un attribut (`colspan`, `rowspan`), au moins 1. */
export const spanOf = (td: Element, name: string) => Math.max(1, Number.parseInt(td.getAttribute(name) ?? "1", 10) || 1);

/** Document du HTML collé (`DOMParser` : aucun script, aucune image chargée), `null` si indisponible. */
export function parseHtml(html: string): Document | null {
  if (typeof DOMParser === "undefined") return null;
  try {
    return new DOMParser().parseFromString(html, "text/html");
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ couleurs

const NEUTRAL_NAMES = new Set([
  "black", "white", "gray", "grey", "silver", "dimgray", "dimgrey", "darkgray", "darkgrey", "lightgray", "lightgrey",
  "gainsboro", "whitesmoke", "snow", "ivory", "windowtext", "window", "auto", "none", "transparent", "inherit", "initial",
  "unset", "currentcolor", "canvastext", "canvas",
]);

/**
 * Couleur d'un style (`#c00000`, `rgb(…)`, `red`) normalisée pour
 * `colorOpen` : `#rrggbb` ou nom. `null` : neutre (noir, gris, blanc,
 * transparent, couleur par défaut) ou illisible.
 */
export function pasteColor(value: string | null | undefined): string | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  if (NEUTRAL_NAMES.has(v)) return null;
  let rgb: number[] | null = null;
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v);
  if (hex) {
    const h = hex[1].length <= 4 ? [...hex[1].slice(0, 3)].map((c) => c + c).join("") : hex[1].slice(0, 6);
    if (hex[1].length === 4 && hex[1][3] === "0") return null;
    if (hex[1].length === 8 && hex[1].slice(6) === "00") return null;
    rgb = [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16));
  } else {
    const m = /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/.exec(v);
    if (m) {
      if (m[4] !== undefined && Number.parseFloat(m[4]) === 0) return null;
      rgb = [m[1], m[2], m[3]].map((x) => Math.min(255, Math.round(Number.parseFloat(x))));
    }
  }
  if (rgb) {
    // Faible saturation : noir, gris, blanc (texte par défaut d'une page web : #333, rgb(36, 41, 47)…).
    if (Math.max(...rgb) - Math.min(...rgb) <= 32) return null;
    const out = `#${rgb.map((n) => n.toString(16).padStart(2, "0")).join("")}`;
    return COLOR_RE.test(out) ? out : null;
  }
  return NAMED_COLORS.has(v) && COLOR_RE.test(v) ? v : null;
}

/** Couleurs nommées de CSS (hors neutres) : un autre mot (`url`, `repeat`…) n'est pas une couleur. */
const NAMED_COLORS = new Set(
  (
    "aliceblue antiquewhite aqua aquamarine azure beige bisque blanchedalmond blue blueviolet brown burlywood cadetblue " +
    "chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgreen darkkhaki " +
    "darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray " +
    "darkslategrey darkturquoise darkviolet deeppink deepskyblue dodgerblue firebrick floralwhite forestgreen fuchsia " +
    "ghostwhite gold goldenrod green greenyellow honeydew hotpink indianred indigo khaki lavender lavenderblush lawngreen " +
    "lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgreen lightpink lightsalmon lightseagreen " +
    "lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon " +
    "mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen " +
    "mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab " +
    "orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum " +
    "powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna " +
    "skyblue slateblue slategray slategrey springgreen steelblue tan teal thistle tomato turquoise violet wheat " +
    "yellow yellowgreen"
  ).split(" "),
);

/** Couleur de fond (surligné) : `background-color`, ou première couleur de `background`. */
function backgroundColor(el: Element): string | null {
  const bg = styleValue(el, "background-color") ?? styleValue(el, "background");
  if (!bg) return null;
  const direct = pasteColor(bg);
  if (direct) return direct;
  // `background:url(x) …` : l'image de fond n'est pas un surligné.
  const first = /(#[0-9a-f]{3,8}\b|rgba?\([^)]*\)|\b[a-z]{3,24}\b)/i.exec(bg.replace(/url\([^)]*\)/gi, " "));
  return first ? pasteColor(first[1]) : null;
}

// ------------------------------------------------------------ modèle

interface Marks {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  underline: boolean;
  highlight: boolean;
  color: string | null;
  href: string | null;
  /** Dans un `<a>` (même sans adresse retenue) : couleur et souligné ignorés. */
  inLink: boolean;
}

const NO_MARKS: Marks = { bold: false, italic: false, strike: false, underline: false, highlight: false, color: null, href: null, inLink: false };

type Run = { t: string; m: Marks; code?: boolean } | { br: true; m: Marks } | { img: number; m: Marks };

interface ListItem {
  blocks: Block[];
  checked: boolean | null;
}
interface List {
  ordered: boolean;
  start: number;
  items: ListItem[];
}

type Block =
  | { kind: "p"; runs: Run[] }
  | { kind: "h"; level: number; runs: Run[] }
  | { kind: "list"; list: List }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "code"; text: string; lang: string }
  | { kind: "hr" }
  | { kind: "table"; rows: Run[][][] };

/** Résultat d'une conversion. */
export interface HtmlPaste {
  /** Markdown à coller (LF). */
  markdown: string;
  /** Mise en forme réelle (marques, titres, listes, tableaux…) : sinon `text/plain` suffit. */
  rich: boolean;
  /** Le premier bloc n'est pas un paragraphe (titre, liste, tableau…) : à coller en début de ligne. */
  startsBlock: boolean;
  /** Le dernier bloc n'est pas un paragraphe : rien ne doit le suivre sur sa ligne. */
  endsBlock: boolean;
  /**
   * Repères d'images, dans l'ordre du document : `ord` = rang de l'`<img>`
   * parmi les `<img src>` du HTML (voir `PastePlan.htmlIndex`), `offset` =
   * position dans `markdown` où placer son lien (fin de bloc, ou entre deux blocs).
   */
  images: { ord: number; offset: number }[];
  /** Nombre d'`<img src>` du HTML (compte de `ord`), pour vérifier l'accord avec `analyzePaste`. */
  imgCount: number;
}

/** Repère d'image dans le Markdown en cours de construction (caractères privés retirés du texte). */
const SENT_OPEN = "\uE000";
const SENT_CLOSE = "\uE001";
const SENT_RE = /\uE000(\d+)\uE001/g;
const sentinel = (ord: number) => `${SENT_OPEN}${ord}${SENT_CLOSE}`;
const visible = (s: string) => s.replace(SENT_RE, "").trim() !== "";

/** Blocs : interrompent le texte en ligne. */
const BLOCK_TAGS = new Set([
  "P", "DIV", "UL", "OL", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "TABLE", "HR", "SECTION", "ARTICLE",
  "MAIN", "HEADER", "FOOTER", "NAV", "ASIDE", "FIGURE", "FIGCAPTION", "DL", "DT", "DD", "CENTER", "ADDRESS", "DETAILS",
  "SUMMARY", "FORM", "FIELDSET", "TR", "TD", "TH", "THEAD", "TBODY", "TFOOT", "CAPTION", "BODY", "HTML", "LEGEND",
]);
/** Contrôles de formulaire : rien (la case d'un élément de liste est lue à part). */
const FORM_TAGS = new Set(["INPUT", "BUTTON", "SELECT", "TEXTAREA", "OPTION", "CANVAS", "VIDEO", "AUDIO"]);
const CODE_TAGS = new Set(["CODE", "KBD", "SAMP", "TT"]);

const LINK_RE = /^(https?:|mailto:)/i;

/** Niveau de liste Word (`mso-list:l0 level2 lfo1`), sinon `0`. */
function wordListLevel(el: Element): number {
  const v = styleValue(el, "mso-list");
  if (!v || v === "ignore") return 0;
  const m = /level(\d+)/.exec(v);
  return m ? Math.max(1, Number.parseInt(m[1], 10)) : 0;
}

/** Niveau de titre (balise `hN`, Word `MsoTitle` / `MsoHeadingN`), sinon `0`. */
function headingLevel(el: Element): number {
  const tag = el.tagName.toUpperCase();
  if (/^H[1-6]$/.test(tag)) return Number(tag[1]);
  if (tag !== "P" && tag !== "DIV") return 0;
  const cls = el.getAttribute("class") ?? "";
  if (/\bMsoTitle\b/.test(cls)) return 1;
  const m = /\bMsoHeading(\d)\b/.exec(cls);
  return m ? Math.min(6, Math.max(1, Number(m[1]))) : 0;
}

const isWhitespaceNode = (n: Node) => (n.nodeType === 3 && (n.nodeValue ?? "").trim() === "") || n.nodeType === 8;

// ------------------------------------------------------------ texte

/** Échappe ce qui ferait du Markdown dans un texte (voir l'en-tête). */
function escapeText(s: string, inLink: boolean, cell: boolean): string {
  let out = "";
  const word = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const prev = s[i - 1];
    const next = s[i + 1];
    let esc = false;
    switch (c) {
      case "\\":
        // En fin de morceau : une marque peut suivre (`a\` puis `**b**`).
        esc = !next || /[!-/:-@[-`{-~]/.test(next);
        break;
      case "*":
      case "`":
        esc = true;
        break;
      case "_":
        esc = !(word(prev) && word(next));
        break;
      case "~":
        esc = prev === "~" || next === "~";
        break;
      case "=":
        esc = prev === "=" || next === "=";
        break;
      case "[":
        esc = inLink || next === "[" || prev === "[";
        break;
      case "]":
        esc = inLink || next === "(" || next === "]";
        break;
      case "<":
        esc = !!next && /[A-Za-z/!?]/.test(next);
        break;
      case "&":
        esc = /^&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i.test(s.slice(i, i + 12));
        break;
      case "|":
        esc = cell;
        break;
    }
    out += esc ? `\\${c}` : c;
  }
  return out;
}

/**
 * Début de ligne qui ferait un bloc : échappé. Première ligne d'un bloc
 * (`first`) : `#`, `>`, `- `, `+ `, `1. `, `[x]:` (définition de référence),
 * `---`. Ligne suivante d'un paragraphe : seulement ce qui interrompt un
 * paragraphe (`#`, `>`, puce, `1.` / `1)`, soulignement Setext `-` / `=`).
 */
function escapeLineStart(line: string, first: boolean): string {
  if (/^#{1,6}(\s|$)/.test(line) || /^>/.test(line) || /^[-+](\s|$)/.test(line)) return `\\${line}`;
  const num = /^(\d{1,9})([.)])(\s|$)/.exec(line);
  if (num && (first || num[1] === "1")) return `${num[1]}\\${line.slice(num[1].length)}`;
  if (/^-+\s*$/.test(line) || /^=+\s*$/.test(line)) return `\\${line}`;
  if (first && /^\[[^\]]+\]:/.test(line)) return `\\${line}`;
  return line;
}

const KEYS = ["href", "color", "underline", "highlight", "strike", "bold", "italic"] as const;
type Key = (typeof KEYS)[number];

type Mode = "para" | "heading" | "cell";

/** Marques à délimiteurs (`**`, `*`, `~~`, `==`) : sensibles à la ponctuation qui les touche. */
const DELIMITED = new Set<Key>(["bold", "italic", "strike", "highlight"]);
const PUNCT = /[\p{P}\p{S}]/u;

/**
 * Sépare la ponctuation au bord d'un segment marqué : `[avant, marqué,
 * après]`. Les morceaux de ponctuation sortis perdent la marque `key`.
 */
function splitEdgePunct(seg: Run[], key: Key): [Run[], Run[], Run[]] {
  const pre: Run[] = [];
  const post: Run[] = [];
  const mid = [...seg];
  const off = (r: Extract<Run, { t: string }>, t: string): Run => ({ t, m: { ...r.m, [key]: false } });
  while (mid.length) {
    const r = mid[0];
    if (!("t" in r) || r.code) break;
    let a = 0;
    while (a < r.t.length && PUNCT.test(r.t[a])) a++;
    if (!a) break;
    pre.push(off(r, r.t.slice(0, a)));
    if (a === r.t.length) mid.shift();
    else {
      mid[0] = { ...r, t: r.t.slice(a) };
      break;
    }
  }
  while (mid.length) {
    const r = mid[mid.length - 1];
    if (!("t" in r) || r.code) break;
    let b = r.t.length;
    while (b > 0 && PUNCT.test(r.t[b - 1])) b--;
    if (b === r.t.length) break;
    post.unshift(off(r, r.t.slice(b)));
    if (b === 0) mid.pop();
    else {
      mid[mid.length - 1] = { ...r, t: r.t.slice(0, b) };
      break;
    }
  }
  return [pre, mid, post];
}

class Writer {
  rich = false;

  /** Texte Markdown d'une suite de morceaux (marques regroupées : `**a*b***`, jamais `**a****b**`). */
  runs(runs: Run[], mode: Mode): string {
    const list = mode === "heading" ? runs.map((r) => ({ ...r, m: { ...r.m, bold: false } })) : runs;
    const out = this.group(list, 0, mode);
    // Cellule : `<br>` de début et de fin retirés (`<td><p>a</p></td>` de Word, Docs, Outlook).
    if (mode === "cell") return out.replace(/^\s+|\s+$/g, "").replace(/\s+/g, (ws) => (ws.includes("\n") ? "<br>" : " "));
    const lines = out.split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim());
    if (mode === "heading") return lines.filter((l) => l !== "").join(" ");
    // Au plus une ligne vide d'affilée (deux `<br>` : nouveau paragraphe).
    const kept: string[] = [];
    for (const l of lines) if (l !== "" || (kept.length && kept[kept.length - 1] !== "")) kept.push(l);
    while (kept.length && kept[kept.length - 1] === "") kept.pop();
    return kept.map((l, i) => escapeLineStart(l, i === 0 || kept[i - 1] === "")).join("\n");
  }

  /** Espaces au bord du texte de `runs` (mot copié au milieu d'une phrase : espaces gardés). */
  edges(runs: Run[]): { lead: boolean; trail: boolean } {
    const texts = runs.filter((r): r is Extract<Run, { t: string }> => "t" in r && r.t !== "");
    return { lead: !!texts.length && /^\s/.test(texts[0].t), trail: !!texts.length && /\s$/.test(texts[texts.length - 1].t) };
  }

  private group(runs: Run[], level: number, mode: Mode): string {
    if (level === KEYS.length) return runs.map((r) => this.leaf(r, mode)).join("");
    const key: Key = KEYS[level];
    let out = "";
    for (let i = 0; i < runs.length; ) {
      const v = runs[i].m[key];
      let j = i + 1;
      while (j < runs.length && runs[j].m[key] === v) j++;
      const seg = runs.slice(i, j);
      if (v && DELIMITED.has(key)) {
        // Ponctuation au bord d'une marque (`**"a"**` collé à un mot ne serait pas du gras) : laissée dehors.
        const [pre, mid, post] = splitEdgePunct(seg, key);
        out += this.group(pre, level + 1, mode);
        if (mid.length) out += this.apply(key, v, this.group(mid, level + 1, mode), mode);
        out += this.group(post, level + 1, mode);
      } else {
        const inner = this.group(seg, level + 1, mode);
        out += v ? this.apply(key, v, inner, mode) : inner;
      }
      i = j;
    }
    return out;
  }

  private leaf(r: Run, mode: Mode): string {
    if ("br" in r) return "\n";
    if ("img" in r) return sentinel(r.img);
    if (r.code) {
      this.rich = true;
      const text = mode === "cell" ? r.t.replace(/\|/g, "\\|") : r.t;
      if (!text.trim()) return text;
      return text.includes("`") ? wrap(text, "`` ", " ``") : wrap(text, "`");
    }
    return escapeText(r.t, !!r.m.href, mode === "cell");
  }

  private apply(key: Key, v: string | boolean, inner: string, mode: Mode): string {
    if (!visible(inner)) return inner;
    if (key !== "href") {
      // Marque sur deux paragraphes (`<b>a<br><br>b</b>`) : fermée et rouverte de chaque côté de la ligne vide.
      const parts = inner.split(/(\n[ \t]*\n)/);
      if (parts.length > 1) return parts.map((p, k) => (k % 2 ? p : this.apply(key, v, p, mode))).join("");
    }
    this.rich = true;
    switch (key) {
      case "bold":
        return wrap(inner, "**");
      case "italic":
        return wrap(inner, "*");
      case "strike":
        return wrap(inner, "~~");
      case "highlight":
        return wrap(inner, "==");
      case "underline":
        return wrap(inner, "<u>", "</u>");
      case "color":
        return wrap(inner, colorOpen(v as string), COLOR_CLOSE);
      case "href": {
        const href = v as string;
        const images = [...inner.matchAll(SENT_RE)].map((m) => m[0]).join("");
        const label = inner.replace(SENT_RE, "").replace(/\s+/g, " ").trim();
        if (!label) return inner; // image seule dans le lien : l'image, sans lien.
        // Dans une cellule, un `|` de l'adresse couperait la cellule.
        const url = mode === "cell" ? href.replace(/\|/g, "%7C") : href;
        const dest = /[\s()<>]/.test(url) ? `<${url.replace(/[<>]/g, encodeURIComponent)}>` : url;
        const lead = inner.slice(0, inner.length - inner.trimStart().length);
        const trail = inner.slice(inner.trimEnd().length);
        return `${lead}[${label}](${dest})${images}${trail}`;
      }
    }
  }
}

// ------------------------------------------------------------ lecture

class Reader {
  /** Éléments qui contiennent un bloc (calculé en une passe). */
  private blocky = new Set<Element>();
  /** Rang de chaque `<img src>` (même compte que `imageTags`). */
  private imgOrd = new Map<Element, number>();
  imgCount = 0;

  constructor(doc: Document) {
    const all = Array.from(doc.querySelectorAll("*"));
    for (const el of all) {
      if (el.tagName.toUpperCase() !== "IMG" || el.closest("noscript")) continue;
      if ((el.getAttribute("src") ?? "").trim()) this.imgOrd.set(el, this.imgCount++);
    }
    for (let i = all.length - 1; i >= 0; i--) {
      const el = all[i];
      const p = el.parentElement;
      if (p && (BLOCK_TAGS.has(el.tagName.toUpperCase()) || this.blocky.has(el))) this.blocky.add(p);
    }
  }

  /** Marques d'un élément, à partir de celles de son parent. */
  marks(el: Element, ctx: Marks): Marks {
    const tag = el.tagName.toUpperCase();
    const m: Marks = { ...ctx };
    const bold = isBold(el);
    if (bold !== null) m.bold = bold;
    const italic = isItalic(el);
    if (italic !== null) m.italic = italic;
    const deco = `${styleValue(el, "text-decoration") ?? ""} ${styleValue(el, "text-decoration-line") ?? ""}`;
    if (tag === "S" || tag === "DEL" || tag === "STRIKE" || deco.includes("line-through")) m.strike = true;
    if (tag === "U" || tag === "INS" || deco.includes("underline")) m.underline = true;
    if (/\bnone\b/.test(deco) && !deco.includes("line-through") && !deco.includes("underline")) {
      m.strike = false;
      m.underline = false;
    }
    if (tag === "A") {
      const href = (el.getAttribute("href") ?? "").trim();
      if (!ctx.inLink && LINK_RE.test(href)) m.href = href;
      m.inLink = true;
      m.color = null;
    }
    if (!m.inLink) {
      const color = styleValue(el, "color") ?? (tag === "FONT" ? el.getAttribute("color") : null);
      if (color !== null) m.color = pasteColor(color);
    } else m.underline = false;
    if (!BLOCK_TAGS.has(tag)) {
      if (tag === "MARK") m.highlight = true;
      const hl = styleValue(el, "mso-highlight");
      if (hl) m.highlight = pasteColor(hl) !== null;
      else if (backgroundColor(el)) m.highlight = true;
    }
    return m;
  }

  /** Morceaux en ligne d'un nœud. */
  inline(node: Node, m: Marks, out: Run[]): void {
    if (node.nodeType === 3) {
      const t = (node.nodeValue ?? "").replace(/[\uE000\uE001]/g, "").replace(/[\t\n\r \u00A0]+/g, " ");
      if (t) out.push({ t, m });
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (tag === "IMG") {
      const ord = this.imgOrd.get(el);
      if (ord !== undefined && !isHidden(el)) out.push({ img: ord, m });
      return;
    }
    if (SKIP.has(tag) || FORM_TAGS.has(tag) || isHidden(el) || styleValue(el, "mso-list") === "ignore") return;
    if (tag === "BR") {
      out.push({ br: true, m });
      return;
    }
    if (CODE_TAGS.has(tag)) {
      const t = (el.textContent ?? "").replace(/[\uE000\uE001]/g, "").replace(/[\t\n\r \u00A0]+/g, " ");
      if (t) out.push({ t, m, code: true });
      return;
    }
    const block = BLOCK_TAGS.has(tag);
    if (block) out.push({ br: true, m });
    const inner = this.marks(el, m);
    for (const c of nodesOf(el)) this.inline(c, inner, out);
    if (block) out.push({ br: true, m });
  }

  /** Blocs des enfants de `container`. */
  blocks(container: Node, ctx: Marks, out: Block[]): void {
    let buf: Run[] = [];
    const flush = () => {
      if (buf.length) out.push({ kind: "p", runs: buf });
      buf = [];
    };
    const kids = nodesOf(container);
    for (let i = 0; i < kids.length; i++) {
      const node = kids[i];
      if (node.nodeType !== 1) {
        this.inline(node, ctx, buf);
        continue;
      }
      const el = node as Element;
      const tag = el.tagName.toUpperCase();
      if (tag !== "IMG" && (SKIP.has(tag) || isHidden(el))) continue;
      if ((tag === "P" || tag === "DIV") && wordListLevel(el) > 0 && !headingLevel(el)) {
        // Liste Word : paragraphes frères consécutifs.
        flush();
        const items: Element[] = [el];
        let j = i + 1;
        for (; j < kids.length; j++) {
          const n = kids[j];
          if (isWhitespaceNode(n)) continue;
          if (n.nodeType === 1 && /^(P|DIV)$/i.test((n as Element).tagName) && wordListLevel(n as Element) > 0) {
            items.push(n as Element);
            i = j;
          } else break;
        }
        for (const list of this.wordList(items, ctx)) out.push({ kind: "list", list });
        continue;
      }
      if (BLOCK_TAGS.has(tag)) {
        flush();
        this.block(el, ctx, out);
      } else if (this.blocky.has(el)) {
        // Élément en ligne qui contient des blocs (Google Docs : `<b id="docs-internal-guid">`).
        flush();
        this.blocks(el, this.marks(el, ctx), out);
      } else this.inline(el, ctx, buf);
    }
    flush();
  }

  private block(el: Element, ctx: Marks, out: Block[]): void {
    const tag = el.tagName.toUpperCase();
    const m = this.marks(el, ctx);
    const level = headingLevel(el);
    if (level) {
      const runs: Run[] = [];
      for (const c of nodesOf(el)) this.inline(c, m, runs);
      out.push({ kind: "h", level, runs });
      return;
    }
    switch (tag) {
      case "UL":
      case "OL":
        out.push({ kind: "list", list: this.htmlList(el, ctx) });
        return;
      case "BLOCKQUOTE": {
        const inner: Block[] = [];
        this.blocks(el, m, inner);
        if (inner.length) out.push({ kind: "quote", blocks: inner });
        return;
      }
      case "PRE": {
        const cls = `${el.getAttribute("class") ?? ""} ${el.querySelector("code")?.getAttribute("class") ?? ""}`;
        const lang = /(?:^|\s)(?:language|lang)-([\w+#.-]+)/i.exec(cls)?.[1] ?? "";
        out.push({ kind: "code", text: preText(el), lang });
        return;
      }
      case "HR":
        out.push({ kind: "hr" });
        return;
      case "TABLE":
        this.table(el, ctx, out);
        return;
    }
    if ((tag === "P" || tag === "DIV") && /\bMso(Intense)?Quote\b/.test(el.getAttribute("class") ?? "")) {
      const inner: Block[] = [];
      this.blocks(el, m, inner);
      if (inner.length) out.push({ kind: "quote", blocks: inner });
      return;
    }
    this.blocks(el, m, out);
  }

  /** Liste HTML (`<ul>` / `<ol>`), listes imbriquées de Google Docs (`<ul><ul>`) comprises. */
  private htmlList(el: Element, ctx: Marks): List {
    const ordered = el.tagName.toUpperCase() === "OL";
    const start = ordered ? Number.parseInt(el.getAttribute("start") ?? "1", 10) || 1 : 1;
    const list: List = { ordered, start: Math.max(0, start), items: [] };
    const m = this.marks(el, ctx);
    for (const child of nodesOf(el)) {
      if (child.nodeType !== 1) {
        if ((child.nodeValue ?? "").trim() && child.nodeType === 3) list.items.push({ blocks: [{ kind: "p", runs: [{ t: child.nodeValue ?? "", m }] }], checked: null });
        continue;
      }
      const c = child as Element;
      const tag = c.tagName.toUpperCase();
      if (SKIP.has(tag) || isHidden(c)) continue;
      if (tag === "UL" || tag === "OL") {
        const nested: Block = { kind: "list", list: this.htmlList(c, m) };
        const last = list.items[list.items.length - 1];
        if (last) last.blocks.push(nested);
        else list.items.push({ blocks: [nested], checked: null });
        continue;
      }
      const blocks: Block[] = [];
      let checked: boolean | null = null;
      if (tag === "LI") {
        const role = (c.getAttribute("role") ?? "").toLowerCase();
        if (role === "checkbox") checked = (c.getAttribute("aria-checked") ?? "").toLowerCase() === "true";
        const box = firstCheckbox(c);
        if (box) checked = box.hasAttribute("checked") || (box.getAttribute("aria-checked") ?? "").toLowerCase() === "true";
        this.blocks(c, this.marks(c, m), blocks);
      } else this.block(c, m, blocks);
      list.items.push({ blocks, checked });
    }
    return list;
  }

  /**
   * Listes Word : paragraphes `mso-list` (niveau, puce ou numéro retiré).
   * Numéro de départ lu dans la première marque (`3.`, `c)`, `iv.`) ; une
   * nouvelle liste quand le type (puces / numéros) ou la liste Word (`l0`,
   * `l1`) change au même niveau.
   */
  private wordList(paras: Element[], ctx: Marks): List[] {
    type Level = { level: number; list: List; id: string };
    const roots: List[] = [];
    const stack: Level[] = [];
    for (const p of paras) {
      const level = wordListLevel(p);
      const id = /\bl(\d+)\b/.exec(styleValue(p, "mso-list") ?? "")?.[1] ?? "";
      const marker =
        Array.from(p.querySelectorAll("[style]"))
          .find((e) => styleValue(e, "mso-list") === "ignore")
          ?.textContent?.replace(/\s+/g, "") ?? "";
      const num = /^[([]?(\d{1,9}|[a-z]{1,4})[.)\]]$/i.exec(marker);
      const ordered = !!num;
      const runs: Run[] = [];
      const m = this.marks(p, ctx);
      for (const c of nodesOf(p)) this.inline(c, m, runs);
      const item: ListItem = { blocks: [{ kind: "p", runs }], checked: null };
      while (stack.length && stack[stack.length - 1].level > level) stack.pop();
      let top: Level | undefined = stack[stack.length - 1];
      // Même niveau, autre type ou autre liste : la liste s'arrête là.
      if (top && top.level === level && (top.list.ordered !== ordered || top.id !== id)) {
        stack.pop();
        top = stack[stack.length - 1];
      }
      const fresh = (): List => ({ ordered, start: num ? markerNumber(num[1]) : 1, items: [] });
      if (!top) {
        const list = fresh();
        roots.push(list);
        stack.push({ level, list, id });
      } else if (top.level < level) {
        const parent = top.list.items[top.list.items.length - 1];
        const list = fresh();
        parent.blocks.push({ kind: "list", list });
        stack.push({ level, list, id });
      }
      stack[stack.length - 1].list.items.push(item);
    }
    return roots;
  }

  /** Tableau : GFM, ou traversé s'il sert à la mise en page. */
  private table(table: Element, ctx: Marks, out: Block[]): void {
    const rows = visibleRows(table);
    const cells = rows.map(visibleCells);
    const total = cells.reduce((n, r) => n + r.length, 0);
    const layout =
      total === 0 ||
      (rows.length === 1 && cells[0].length === 1) ||
      cells.some((r) => r.some((td) => td.querySelector("table, h1, h2, h3, h4, h5, h6, ul, ol, pre, blockquote, hr") !== null));
    if (layout) {
      for (const r of cells) for (const td of r) this.blocks(td, this.marks(td, ctx), out);
      return;
    }
    // Plafonds du rendu modifiable (`pasteGrid`) : au-delà, une rangée par paragraphe.
    let width = 0;
    for (const r of cells) width = Math.max(width, r.reduce((n, td) => n + Math.min(spanOf(td, "colspan"), MAX_TABLE_COLUMNS + 1), 0));
    if (width > MAX_TABLE_COLUMNS || width * rows.length > MAX_TABLE_CELLS) {
      for (const r of cells) {
        const runs: Run[] = [];
        r.forEach((td, k) => {
          if (k) runs.push({ t: " | ", m: ctx });
          const m = this.marks(td, ctx);
          for (const n of nodesOf(td)) this.inline(n, m, runs);
        });
        out.push({ kind: "p", runs: runs.map((x) => ("br" in x ? { t: " ", m: x.m } : x)) });
      }
      return;
    }
    const grid: Run[][][] = [];
    const taken: Set<number>[] = [];
    rows.forEach((_tr, r) => {
      const row: Run[][] = [];
      const busy = taken[r] ?? new Set<number>();
      let c = 0;
      for (const td of cells[r]) {
        while (busy.has(c)) row[c++] = [];
        const span = Math.min(spanOf(td, "colspan"), MAX_TABLE_COLUMNS - c);
        if (span <= 0) break;
        const down = Math.min(spanOf(td, "rowspan"), rows.length - r);
        const runs: Run[] = [];
        const m = this.marks(td, ctx);
        for (const n of nodesOf(td)) this.inline(n, m, runs);
        row[c] = runs;
        for (let k = 1; k < span; k++) row[c + k] = [];
        for (let d = 1; d < down; d++) {
          const set = (taken[r + d] ??= new Set<number>());
          for (let k = 0; k < span; k++) set.add(c + k);
        }
        c += span;
      }
      for (const k of busy) if (k >= c) row[k] = [];
      grid.push(Array.from(row, (v) => v ?? []));
    });
    out.push({ kind: "table", rows: grid });
  }
}

/** Numéro d'une marque de liste Word : `3`, `c` (3), `iv` (4) ; au moins 0. */
function markerNumber(mark: string): number {
  if (/^\d+$/.test(mark)) return Number.parseInt(mark, 10);
  const m = mark.toLowerCase();
  if (/^[ivxlc]+$/.test(m) && m !== "c" && m !== "l") {
    const val: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };
    let n = 0;
    for (let k = 0; k < m.length; k++) {
      const a = val[m[k]];
      const b = val[m[k + 1]] ?? 0;
      n += a < b ? -a : a;
    }
    return Math.max(1, n);
  }
  return m.length === 1 ? m.charCodeAt(0) - 96 : 1;
}

/** Case à cocher au début d'un élément de liste (`<input type=checkbox>`, hors listes imbriquées). */
function firstCheckbox(li: Element): Element | null {
  const box = li.querySelector("input[type=checkbox i], [role=checkbox]");
  if (!box) return null;
  const owner = box.parentElement?.closest("li");
  return owner === li ? box : null;
}

/** Texte d'un `<pre>` : sauts de ligne gardés, `<br>` ⇒ saut de ligne. */
function preText(el: Element): string {
  let out = "";
  const walk = (n: Node) => {
    if (n.nodeType === 3) out += n.nodeValue ?? "";
    else if (n.nodeType === 1) {
      const tag = (n as Element).tagName.toUpperCase();
      if (tag === "BR") out += "\n";
      else if (!SKIP.has(tag) && !isHidden(n as Element)) {
        const block = tag === "DIV" || tag === "P";
        if (block && out && !out.endsWith("\n")) out += "\n";
        for (const c of nodesOf(n)) walk(c);
      }
    }
  };
  walk(el);
  return out.replace(/[\uE000\uE001]/g, "").replace(/\u00A0/g, " ").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
}

// ------------------------------------------------------------ écriture

/** Espaces de fin de ligne retirés, ligne par ligne (pas de regex `/[ ]+$/gm`, quadratique sur de longues indentations). */
const trimLineEnds = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n");

const indent = (text: string, n: number) =>
  text
    .split("\n")
    .map((l) => (l ? " ".repeat(n) + l : l))
    .join("\n");

/** Case reconnue en tête du texte d'un élément (`☐`, `☑`, `☒`). */
function leadingBox(text: string): { checked: boolean; rest: string } | null {
  const m = /^([☐☑☒✅])\s*/u.exec(text);
  return m ? { checked: m[1] !== "☐", rest: text.slice(m[0].length) } : null;
}

function renderList(w: Writer, list: List): string {
  w.rich = true;
  return list.items
    .map((item, i) => {
      const marker = list.ordered ? `${list.start + i}.` : "-";
      const all = item.blocks.map((b) => ({ kind: b.kind, text: renderBlock(w, b) })).filter((x) => x.text !== "");
      let first = all.length && all[0].kind === "p" ? all.shift()!.text : "";
      let checked = item.checked;
      const box = leadingBox(first);
      if (box) {
        checked = box.checked;
        first = box.rest;
      }
      const head = `${marker} ${checked === null ? "" : checked ? "[x] " : "[ ] "}`;
      const width = marker.length + 1;
      const [line0, ...more] = first.split("\n");
      const lead = [line0, ...more.map((l) => (l ? " ".repeat(width) + l : l))].join("\n");
      // Liste sous un paragraphe : ligne suivante ; autres blocs (deuxième paragraphe…) : ligne vide (liste lâche).
      let body = lead;
      let prev: Block["kind"] | null = first ? "p" : null;
      for (const x of all) {
        body += prev === null ? "\n" : x.kind === "list" && prev === "p" ? "\n" : "\n\n";
        body += indent(x.text, width);
        prev = x.kind;
      }
      return trimLineEnds(head + body);
    })
    .join("\n");
}

function renderBlock(w: Writer, b: Block): string {
  switch (b.kind) {
    case "p":
      return w.runs(b.runs, "para");
    case "h": {
      const text = w.runs(b.runs, "heading");
      if (!visible(text)) return text;
      w.rich = true;
      return `${"#".repeat(b.level)} ${text}`;
    }
    case "list":
      return renderList(w, b.list);
    case "quote": {
      const inner = b.blocks.map((x) => renderBlock(w, x)).filter((s) => s !== "").join("\n\n");
      if (!inner) return "";
      w.rich = true;
      return inner
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n");
    }
    case "code": {
      if (!b.text.trim()) return "";
      w.rich = true;
      const longest = Math.max(0, ...[...b.text.matchAll(/`+/g)].map((m) => m[0].length));
      const fence = "`".repeat(Math.max(3, longest + 1));
      return `${fence}${b.lang}\n${b.text}\n${fence}`;
    }
    case "hr":
      w.rich = true;
      return "---";
    case "table": {
      const rows = b.rows.map((r) => r.map((runs) => w.runs(runs, "cell")));
      const width = Math.max(1, ...rows.map((r) => r.length));
      if (!rows.some((r) => r.some((c) => visible(c)))) return rows.flat().join("");
      w.rich = true;
      const line = (r: string[]) => `| ${Array.from({ length: width }, (_, k) => r[k] ?? "").join(" | ")} |`.replace(/ {2}\|/g, " |");
      const [header, ...body] = rows;
      return [line(header), `|${" --- |".repeat(width)}`, ...body.map(line)].join("\n");
    }
  }
}

/** Le HTML est la coloration d'un éditeur de code (VS Code, IDE) : collé en brut. */
export function isCodeEditorHtml(doc: Document): boolean {
  const body = doc.body;
  if (!body) return false;
  const kids = nodesOf(body).filter((n) => !isWhitespaceNode(n) && !(n.nodeType === 1 && SKIP.has((n as Element).tagName.toUpperCase())));
  if (kids.length !== 1 || kids[0].nodeType !== 1) return false;
  const root = kids[0] as Element;
  const tag = root.tagName.toUpperCase();
  const font = styleValue(root, "font-family") ?? "";
  const ws = styleValue(root, "white-space") ?? "";
  const mono = /monospace|consolas|courier|menlo|monaco|cascadia|fira code|jetbrains/i.test(font) || ws.startsWith("pre");
  if (tag !== "PRE" && !(tag === "DIV" && mono)) return false;
  // Bloc de code d'une page web (`<pre><code class="language-x">`) : un bloc ``` avec son langage.
  const langOf = (e: Element | null) => /(?:^|\s)(?:language|lang)-[\w+#.-]+/i.test(e?.getAttribute("class") ?? "");
  if (tag === "PRE" && (langOf(root) || langOf(root.querySelector("code")))) return false;
  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (!/^(SPAN|DIV|BR|CODE|PRE)$/i.test(el.tagName)) return false;
  }
  return true;
}

/**
 * Markdown du HTML collé (voir l'en-tête), ou `null` (brut : `text/plain`).
 * `inline` (cellule de tableau) : seulement un paragraphe ou un titre d'une
 * ligne, rendu avec sa mise en forme en ligne ; sinon `null`.
 */
export function htmlToMarkdown(html: string, opts: { inline?: boolean } = {}): HtmlPaste | null {
  if (!html || html.length > MAX_PASTE_HTML) return null;
  const doc = parseHtml(html);
  return doc ? documentToMarkdown(doc, opts) : null;
}

/** Repère d'image et ses espaces : une seule espace reste entre deux mots. */
const SENT_SPACED = new RegExp(`( ?)${SENT_OPEN}\\d+${SENT_CLOSE}( ?)`, "g");

/** Conversion d'un document déjà analysé (voir `htmlToMarkdown`). */
export function documentToMarkdown(doc: Document, opts: { inline?: boolean } = {}): HtmlPaste | null {
  if (!doc.body || isCodeEditorHtml(doc)) return null;
  const reader = new Reader(doc);
  const blocks: Block[] = [];
  reader.blocks(doc.body, NO_MARKS, blocks);
  const w = new Writer();
  if (opts.inline) {
    const shown = blocks.filter((b) => b.kind !== "p" || visible(w.runs(b.runs, "para")));
    if (shown.length !== 1 || (shown[0].kind !== "p" && shown[0].kind !== "h")) return null;
    // Titre réduit à son texte en ligne (gras compris : pas de `#` dans une cellule).
    const text = w.runs(shown[0].runs, "para").replace(SENT_RE, "").trim();
    if (!text || text.includes("\n")) return null;
    const e = w.edges(shown[0].runs);
    return { markdown: `${e.lead ? " " : ""}${text}${e.trail ? " " : ""}`, rich: w.rich, startsBlock: false, endsBlock: false, images: [], imgCount: reader.imgCount };
  }
  let md = "";
  const images: { ord: number; offset: number }[] = [];
  let pending: number[] = [];
  let firstKind: Block["kind"] | null = null;
  let lastKind: Block["kind"] | null = null;
  const shown: Block[] = [];
  for (const b of blocks) {
    const s = renderBlock(w, b);
    const ords = [...s.matchAll(SENT_RE)].map((m) => Number(m[1]));
    if (!visible(s)) {
      pending.push(...ords);
      continue;
    }
    shown.push(b);
    for (const ord of pending) images.push({ ord, offset: md.length });
    pending = [];
    if (md) md += "\n\n";
    const clean = ords.length
      ? trimLineEnds(s.replace(SENT_SPACED, (_all, a: string, z: string) => (a && z ? " " : a + z)))
          .replace(/\n{3,}/g, "\n\n")
          .replace(/^\n+|\n+$/g, "")
      : s;
    md += clean;
    for (const ord of ords) images.push({ ord, offset: md.length });
    firstKind ??= b.kind;
    lastKind = b.kind;
  }
  for (const ord of pending) images.push({ ord, offset: md.length });
  if (!md && !images.length) return null;
  // Un seul paragraphe (mot copié au milieu d'une phrase) : espaces de bord gardés.
  if (shown.length === 1 && shown[0].kind === "p" && !images.length) {
    const e = w.edges(shown[0].runs);
    md = `${e.lead ? " " : ""}${md}${e.trail ? " " : ""}`;
  }
  return {
    markdown: md,
    rich: w.rich,
    startsBlock: !!firstKind && firstKind !== "p",
    endsBlock: !!lastKind && lastKind !== "p",
    images,
    imgCount: reader.imgCount,
  };
}
