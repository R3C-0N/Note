// Collage d'un tableau dans une cellule (lot 10, décisions du 27/11/2026,
// section 9) : le presse-papiers est lu comme une GRILLE de valeurs, puis les
// cellules sont remplies à partir de la cellule courante, comme un tableur
// (`fillFromGrid`), en ajoutant rangées et colonnes au besoin.
//
// Sources reconnues (`clipboardGrid`), dans cet ordre :
// 1. `text/html` dont le contenu visible est UN tableau (Excel, Word, Google
//    Sheets, page web) : une valeur par `<td>` / `<th>` (`colspan` / `rowspan`
//    : cellules vides). Rangées et cellules MASQUÉES ignorées (`display:none`
//    en ligne, attribut `hidden`, rangée `height=0` : la rangée cachée
//    qu'Excel ajoute avant `</table>`). Tableaux imbriqués : un tableau de mise
//    en page (une seule cellule qui ne contient qu'un tableau) est traversé
//    jusqu'au tableau de données ; un tableau dans une cellule de données
//    devient du texte (ses cellules séparées par des sauts de ligne).
//    Mise en forme en ligne SIMPLE gardée : gras (`<b>`, `<strong>`,
//    `font-weight` ≥ 600 en style en ligne ; le `<b style="font-weight:normal">`
//    de Google Docs n'est PAS du gras), italique, barré, code, liens
//    `http(s):` / `mailto:` ; `<br>` et blocs (`<p>`, `<div>`…) ⇒ saut de
//    ligne (`<br>` dans la cellule) ; images écartées (elles suivent le chemin
//    des images collées, `analyzePaste`) ; tout le reste en texte brut. Excel
//    met la mise en forme dans des classes CSS, pas en balises : ses cellules
//    arrivent en texte brut. Le texte n'est pas échappé pour Markdown (un `*`
//    reste un `*`), comme un collage de texte ordinaire. HTML de plus de
//    `MAX_GRID_HTML` caractères (images `data:` lourdes) : non analysé,
//    `text/plain` le remplace. HTML avec un tableau ET autre chose (texte
//    autour, deux tableaux) : `text/plain` décide (règles 2 et 3).
// 2. `text/plain` qui est un tableau Markdown GFM (en-tête, délimitation,
//    rangées) ou des rangées `| … |` (copiées d'un tableau de la note) : une
//    valeur par cellule, texte gardé tel quel (déjà échappé : `\|` reste
//    `\|`) ; ligne de délimitation retirée.
// 3. `text/plain` avec des tabulations (TSV d'un tableur) : colonnes séparées
//    par les tabulations, rangées par les sauts de ligne ; champ entre
//    guillemets (`"a⏎b"`, `""` = `"`) : une valeur sur plusieurs lignes.
//    Toutes les lignes commencent par une tabulation et pas de tableau HTML :
//    du code indenté, pas une grille.
// Texte sur plusieurs lignes SANS tabulation ni tableau (HTML ou Markdown) :
// pas une grille (décision de l'orchestrateur) ; le collage ordinaire le
// garde dans la cellule courante, sauts de ligne en `<br>`.
// Une seule valeur (une cellule) : pas une grille, collage ordinaire.
// Le saut de ligne final d'un tableur (`A1\tB1⏎`) et les rangées entièrement
// vides en fin de grille ne font pas de rangée.
// Cases ABSENTES (rangée plus courte qu'une autre, TSV ou Markdown
// irrégulier, HTML sans la cellule) : la cellule existante n'est pas touchée
// (les rangées de la grille ne sont pas complétées) ; une cellule VIDE
// présente (`a\t\tb`, `<td></td>`, `colspan`, `rowspan`) est vidée, comme
// dans un tableur.
//
// Cible (`tablePasteSpec`) : mode riche, sélection unique dans un tableau
// modifiable. Sélection sur plusieurs cellules : remplissage à partir de la
// PREMIÈRE cellule touchée (les autres cellules sélectionnées gardent leur
// contenu si la grille ne les couvre pas). Sélection qui déborde du tableau,
// cellule en trop (au-delà de l'en-tête) : collage ordinaire.
// Plafonds (`MAX_TABLE_COLUMNS`, `MAX_TABLE_CELLS`) : la lecture s'arrête dès
// que la grille seule les dépasse (« hors plafond », temps et mémoire bornés) ;
// la grille placée à la cellule courante est contrôlée ensuite. Hors plafond :
// le presse-papiers est collé en TEXTE sous le tableau (lignes vides avant et
// après), le tableau reste intact, et l'éditeur prévient (`onPasteNotice`).
// Une transaction, événement `input.table` (la garde la laisse passer),
// isolée dans l'historique : un Ctrl+Z l'annule. Curseur à la fin de la
// dernière cellule remplie (ou du texte collé dessous).
import { isolateHistory } from "@codemirror/commands";
import { EditorSelection, type EditorState, type TransactionSpec } from "@codemirror/state";
import { MAX_TABLE_CELLS, MAX_TABLE_COLUMNS } from "./blocks";
import { type ParsedTable, fillFromGrid, parseTable, rowCount, rowLine, splitLine } from "./edit";
import { tableSelection } from "./selection";

/**
 * Grille de valeurs (rangées de cellules), texte Markdown d'une cellule
 * (sauts de ligne permis). Rangées de longueurs différentes permises : une
 * case absente ne touche pas la cellule existante.
 */
export type Grid = string[][];

/** Grille au-delà des plafonds : texte à coller sous le tableau à la place. */
export interface OverCaps {
  over: true;
  text: string;
}

/** Résultat d'une lecture : grille, hors plafond, ou pas une grille (`null`). */
export type GridRead = Grid | OverCaps | null;

/** Au-delà, le HTML n'est pas analysé (images `data:` de plusieurs Mo) : `text/plain` décide. */
export const MAX_GRID_HTML = 2 * 1024 * 1024;

export const isOver = (g: GridRead): g is OverCaps => !!g && !Array.isArray(g);

/** Largeur d'une grille (rangée la plus longue), sans décomposition en arguments. */
export function gridWidth(g: Grid): number {
  let w = 0;
  for (const r of g) if (r.length > w) w = r.length;
  return w;
}

/** Nombre de cellules présentes d'une grille. */
export function gridCells(g: Grid): number {
  let n = 0;
  for (const r of g) n += r.length;
  return n;
}

/** La grille seule (rangées × largeur) dépasse les plafonds. */
const beyond = (rows: number, width: number) => width > MAX_TABLE_COLUMNS || rows * width > MAX_TABLE_CELLS;

/** Rangées entièrement vides retirées en fin de grille. */
function dropTrailingEmpty(rows: Grid): Grid {
  let n = rows.length;
  while (n > 0 && rows[n - 1].every((v) => v === "")) n--;
  return n === rows.length ? rows : rows.slice(0, n);
}

/** Texte sans CR, sans le saut de ligne final d'un tableur. */
function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
}

/** Texte à coller sous le tableau hors plafond : celui du presse-papiers. */
const overText = (text: string): OverCaps => ({ over: true, text: normalize(text) });

// ------------------------------------------------------------------- texte

/** Ligne de délimitation GFM (`|---|:--:|`). */
const DELIM_LINE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** Tableau Markdown GFM ou rangées `| … |` : une valeur par cellule (texte gardé, déjà échappé). */
export function gridFromMarkdown(text: string): GridRead {
  const src = normalize(text);
  const lines = src.split("\n");
  if (lines.some((l) => l.trim() === "")) return null;
  const cellsOf = (l: string) => {
    const line = splitLine(l);
    return line.cells.map((c) => l.slice(c.from, c.to));
  };
  let rows: Grid;
  // Délimitation sans aucun `|` (`Titre⏎---`) : titre Setext, pas un tableau.
  if (lines.length >= 2 && DELIM_LINE.test(lines[1]) && (lines[0].includes("|") || lines[1].includes("|"))) {
    const t = parseTable(src);
    if (!t || t.rows.length !== lines.length - 2) return null;
    if (beyond(t.rows.length + 1, t.cols)) return overText(src);
    rows = [t.header, ...t.rows].map((l) => cellsOf(l.text).slice(0, t.cols));
  } else {
    // Rangées copiées d'un tableau : chaque ligne commence par `|` et a un `|` de fin.
    if (!lines.every((l) => /^\s*\|/.test(l) && splitLine(l).trail)) return null;
    rows = [];
    let width = 0;
    for (const l of lines) {
      const cells = cellsOf(l);
      width = Math.max(width, cells.length);
      rows.push(cells);
      if (beyond(rows.length, width)) return overText(src);
    }
  }
  return dropTrailingEmpty(rows);
}

/**
 * TSV : colonnes séparées par des tabulations, rangées par des sauts de ligne.
 * Un champ qui COMMENCE par `"` et se referme par `"` suivi d'une
 * tabulation, d'un saut de ligne ou de la fin est cité (Excel, Google
 * Sheets : valeur sur plusieurs lignes, `""` = `"`) ; sinon il est lu tel
 * quel. Lecture arrêtée dès que la grille dépasse les plafonds.
 */
export function parseTsv(text: string): Grid | OverCaps {
  const src = normalize(text);
  const rows: Grid = [];
  let row: string[] = [];
  let width = 0;
  let i = 0;
  const n = src.length;
  for (;;) {
    let value: string | null = null;
    if (src[i] === '"') {
      // Champ cité : jusqu'au `"` seul suivi d'un séparateur.
      let j = i + 1;
      let out = "";
      for (;;) {
        const q = src.indexOf('"', j);
        if (q < 0) break;
        if (src[q + 1] === '"') {
          out += src.slice(j, q + 1);
          j = q + 2;
          continue;
        }
        const next = src[q + 1];
        if (next === undefined || next === "\t" || next === "\n") {
          value = out + src.slice(j, q);
          i = q + 1;
        }
        break;
      }
    }
    if (value === null) {
      let j = i;
      while (j < n && src[j] !== "\t" && src[j] !== "\n") j++;
      value = src.slice(i, j);
      i = j;
    }
    row.push(value.trim());
    if (row.length > width) width = row.length;
    if (beyond(rows.length + 1, width)) return overText(src);
    if (i >= n) break;
    if (src[i] === "\n") {
      rows.push(row);
      row = [];
    }
    i++;
  }
  rows.push(row);
  return dropTrailingEmpty(rows);
}

/**
 * Grille de `text/plain` (règles 2 et 3 de l'en-tête). `htmlTable` : le
 * presse-papiers a aussi un tableau HTML (non retenu : texte autour).
 */
export function gridFromText(text: string, htmlTable = false): GridRead {
  const src = normalize(text);
  if (!src.trim()) return null;
  const md = gridFromMarkdown(src);
  if (md) return md;
  if (!src.includes("\t")) return null;
  // Code indenté par des tabulations (toutes les lignes), sans tableau HTML : pas une grille.
  if (!htmlTable && src.split("\n").every((l) => l.startsWith("\t"))) return null;
  return parseTsv(src);
}

// -------------------------------------------------------------------- HTML

/** Contenu non textuel : écarté. */
const SKIP = new Set(["SCRIPT", "STYLE", "TEMPLATE", "HEAD", "TITLE", "META", "LINK", "IMG", "PICTURE", "SVG", "OBJECT", "IFRAME", "NOSCRIPT"]);
/** Blocs : séparés par un saut de ligne dans la cellule (cellules d'un tableau imbriqué comprises). */
const BLOCK = new Set(["P", "DIV", "LI", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "TABLE", "TR", "TD", "TH", "SECTION", "ARTICLE"]);

interface Marks {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  link: boolean;
}

/** Valeur d'une propriété du style en ligne (`font-weight`…), en minuscules. */
function styleValue(el: Element, prop: string): string | null {
  const style = el.getAttribute("style");
  if (!style) return null;
  const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, "i").exec(style);
  return m ? m[1].trim().toLowerCase() : null;
}

/** Élément masqué : `display:none` en ligne ou attribut `hidden`. */
const isHidden = (el: Element) => el.hasAttribute("hidden") || styleValue(el, "display") === "none";

/** Rangée masquée (dont la rangée cachée d'Excel : `height=0 style='display:none'`). */
const hiddenRow = (tr: Element) => isHidden(tr) || /^0(px)?$/i.test((tr.getAttribute("height") ?? "").trim()) || /^0(px)?$/.test(styleValue(tr, "height") ?? "");

function isBold(el: Element): boolean | null {
  const w = styleValue(el, "font-weight");
  if (w) {
    if (w === "bold" || w === "bolder") return true;
    const n = Number.parseInt(w, 10);
    if (!Number.isNaN(n)) return n >= 600;
    return false; // normal, lighter…
  }
  return el.tagName === "B" || el.tagName === "STRONG" ? true : null;
}

function isItalic(el: Element): boolean | null {
  const s = styleValue(el, "font-style");
  if (s) return s === "italic" || s === "oblique";
  return el.tagName === "I" || el.tagName === "EM" ? true : null;
}

/** Entoure `inner` d'une marque, espaces de bord laissés dehors (`** a **` ne serait pas du gras). */
function wrap(inner: string, open: string, close = open): string {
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
function nodesOf(el: Node): Node[] {
  const out: Node[] = [];
  for (let c = el.firstChild; c; c = c.nextSibling) out.push(c);
  return out;
}
function elementsOf(el: Element): Element[] {
  const out: Element[] = [];
  for (let c = el.firstElementChild; c; c = c.nextElementSibling) out.push(c);
  return out;
}

/** Texte Markdown en ligne d'un nœud (voir l'en-tête : mise en forme simple). */
function inline(node: Node, marks: Marks): string {
  if (node.nodeType === 3) return (node.nodeValue ?? "").replace(/[\t\n\r ]+/g, " ");
  if (node.nodeType !== 1) return "";
  const el = node as Element;
  const tag = el.tagName.toUpperCase();
  if (SKIP.has(tag) || isHidden(el)) return "";
  if (tag === "BR") return "\n";
  const kids = (m: Marks) => nodesOf(el).map((c) => inline(c, m)).join("");
  if (tag === "CODE" || tag === "KBD" || tag === "SAMP") {
    // Contenu brut : aucune marque à l'intérieur du code.
    const text = (el.textContent ?? "").replace(/[\t\n\r ]+/g, " ");
    // Un accent grave dans le code : délimiteur double, espacé.
    return text.includes("`") ? wrap(text, "`` ", " ``") : wrap(text, "`");
  }
  if (tag === "A" && !marks.link) {
    const href = (el.getAttribute("href") ?? "").trim();
    const inner = kids({ ...marks, link: true });
    if (/^(https?:|mailto:)/i.test(href)) {
      const label = inner.replace(/\n+/g, " ").trim() || href;
      const dest = /[\s()<>]/.test(href) ? `<${href.replace(/[<>]/g, encodeURIComponent)}>` : href;
      const lead = inner.slice(0, inner.length - inner.trimStart().length);
      const trail = inner.slice(inner.trimEnd().length);
      return `${lead}[${label.replace(/([[\]])/g, "\\$1")}](${dest})${trail}`;
    }
    return inner;
  }
  const bold = isBold(el);
  const italic = isItalic(el);
  const strike = tag === "S" || tag === "DEL" || tag === "STRIKE";
  const m: Marks = { ...marks, bold: bold ?? marks.bold, italic: italic ?? marks.italic, strike: strike || marks.strike };
  let out = kids(m);
  if (m.strike && !marks.strike) out = wrap(out, "~~");
  if (m.italic && !marks.italic) out = wrap(out, "*");
  if (m.bold && !marks.bold) out = wrap(out, "**");
  if (BLOCK.has(tag)) out = `\n${out}\n`;
  return out;
}

/** Valeur d'une cellule HTML : Markdown en ligne, sauts de ligne gardés, espaces resserrés. */
function cellValue(td: Element): string {
  // La cellule elle-même compte (style en ligne de Google Sheets : `<td style="font-weight:bold">`).
  const raw = inline(td, { bold: false, italic: false, strike: false, link: false });
  return raw
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim()) // `\s` et `trim` comprennent l'espace insécable
    .filter((l) => l !== "")
    .join("\n");
}

/** Rangées visibles d'un tableau (sections comprises, tableaux imbriqués exclus ; voir `elementsOf`). */
function visibleRows(t: Element): Element[] {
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
const visibleCells = (tr: Element) => elementsOf(tr).filter((td) => /^T[DH]$/i.test(td.tagName) && !isHidden(td));

/** Tableau de mise en page : une seule cellule visible, qui ne contient qu'un tableau : on y descend. */
function dataTable(table: Element): Element {
  let t = table;
  for (let depth = 0; depth < 16; depth++) {
    const rows = visibleRows(t);
    const cells = rows.length === 1 ? visibleCells(rows[0]) : [];
    if (cells.length !== 1) return t;
    const inner = Array.from(cells[0].querySelectorAll("table")).filter((x) => x.parentElement?.closest("table") === t);
    if (inner.length !== 1) return t;
    const rest = cells[0].cloneNode(true) as HTMLElement;
    rest.querySelectorAll("table").forEach((e) => e.remove());
    if ((rest.textContent ?? "").trim() !== "") return t;
    t = inner[0];
  }
  return t;
}

/** Tableau seul du HTML (rien de visible autour, un seul tableau de premier niveau), sinon `null`. */
function soleTable(doc: Document): Element | null {
  const tables = Array.from(doc.body?.querySelectorAll("table") ?? []).filter((t) => !t.parentElement?.closest("table"));
  if (tables.length !== 1) return null;
  const table = tables[0];
  const body = doc.body.cloneNode(true) as HTMLElement;
  body.querySelectorAll("table, script, style, template, noscript").forEach((e) => e.remove());
  // `trim` retire aussi les espaces insécables.
  return (body.textContent ?? "").trim() === "" ? dataTable(table) : null;
}

/**
 * Texte d'un tableau hors plafond (HTML seul, sans `text/plain`) : une ligne
 * par rangée visible, cellules séparées par des tabulations, sans saut de
 * ligne dans les cellules. Linéaire (aucune fusion `colspan` dépliée).
 */
function plainRows(table: Element): string {
  return visibleRows(table)
    .map((tr) => visibleCells(tr).map((td) => cellValue(td).replace(/\n/g, " ")).join("\t"))
    .join("\n");
}

/** Nombre entier d'un attribut (`colspan`, `rowspan`), au moins 1. */
const spanOf = (td: Element, name: string) => Math.max(1, Number.parseInt(td.getAttribute(name) ?? "1", 10) || 1);

/**
 * Grille d'un HTML dont le contenu visible est un seul tableau (règle 1 de
 * l'en-tête), hors plafond, ou `null`. `text` : texte du presse-papiers,
 * collé sous le tableau hors plafond (à défaut : `plainRows`). `DOMParser` :
 * le document analysé n'exécute aucun script et ne charge aucune image.
 * Lecture arrêtée dès que la grille dépasse les plafonds (fusions énormes
 * comprises : rien n'est marqué au-delà).
 */
export function gridFromHtml(html: string, text = ""): GridRead {
  if (!html || html.length > MAX_GRID_HTML || !/<table\b/i.test(html) || typeof DOMParser === "undefined") return null;
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(html, "text/html");
  } catch {
    return null;
  }
  const table = soleTable(doc);
  if (!table) return null;
  const over = (): OverCaps => (text.trim() ? overText(text) : { over: true, text: plainRows(table) });
  const rows: Grid = [];
  // Cellules couvertes par un `rowspan` d'une rangée précédente : `taken[r]` = colonnes prises.
  const taken: Set<number>[] = [];
  let width = 0;
  for (const tr of visibleRows(table)) {
    const r = rows.length;
    const row: string[] = [];
    const busy = taken[r] ?? new Set<number>();
    let c = 0;
    for (const td of visibleCells(tr)) {
      while (busy.has(c)) row[c++] = "";
      const span = spanOf(td, "colspan");
      const down = spanOf(td, "rowspan");
      // Contrôle AVANT de marquer : colonnes et cellules (rangées couvertes comprises).
      const w = Math.max(width, c + span);
      if (beyond(Math.max(r + 1, r + down), w)) return over();
      width = w;
      row[c] = cellValue(td);
      for (let k = 1; k < span; k++) row[c + k] = "";
      for (let d = 1; d < down; d++) {
        const set = (taken[r + d] ??= new Set<number>());
        for (let k = 0; k < span; k++) set.add(c + k);
      }
      c += span;
    }
    for (const k of busy) if (k >= c) row[k] = "";
    if (row.length > width) width = row.length;
    if (beyond(r + 1, width)) return over();
    rows.push(Array.from(row, (v) => v ?? ""));
  }
  const grid = dropTrailingEmpty(rows);
  return grid.length ? grid : null;
}

/**
 * Grille du presse-papiers (règles de l'en-tête) ou hors plafond. `null` : pas
 * une grille, ou une seule valeur (collage ordinaire).
 */
export function clipboardGrid(snap: { text: string; html: string }): Grid | OverCaps | null {
  const html = gridFromHtml(snap.html, snap.text);
  const read = html ?? gridFromText(snap.text, !!snap.html && /<table\b/i.test(snap.html));
  if (!read || isOver(read)) return read;
  return read.length && gridCells(read) > 1 ? read : null;
}

// ------------------------------------------------------------------ cible

/** Cellule de départ du remplissage : tableau et (rangée, colonne). */
export interface PasteTarget {
  table: ParsedTable;
  row: number;
  col: number;
}

/**
 * Cellule où commence le collage : sélection unique, mode riche, dans un
 * tableau modifiable (voir l'en-tête). `null` : collage ordinaire.
 */
export function pasteTarget(state: EditorState): PasteTarget | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null;
  const { from, to } = state.selection.main;
  const s = tableSelection(state, from, to);
  if (s.kind === "cell") {
    const row = s.line === s.table.header ? 0 : s.table.rows.indexOf(s.line) + 1;
    return row < 0 ? null : { table: s.table, row, col: s.k };
  }
  if (s.kind !== "table" || !s.table) return null;
  const t = s.table;
  // Début sur la ligne de délimitation : première cellule du corps.
  if (from >= t.delim.from && from <= t.delim.to) return t.rows.length ? { table: t, row: 1, col: 0 } : null;
  for (let row = 0; row < rowCount(t); row++) {
    const line = rowLine(t, row)!;
    if (from < line.from || from > line.to) continue;
    const n = Math.min(t.cols, line.cells.length);
    for (let k = 0; k < n; k++) if (line.cells[k].end >= from) return { table: t, row, col: k };
    return null; // cellule en trop
  }
  return null;
}

/** Le remplissage à (`row`, `col`) dépasserait les plafonds du rendu modifiable. */
function overCaps(t: ParsedTable, row: number, col: number, grid: Grid): boolean {
  const cols = Math.max(t.cols, col + Math.max(1, gridWidth(grid)));
  const rows = Math.max(rowCount(t), row + grid.length);
  return cols > MAX_TABLE_COLUMNS || cols * rows > MAX_TABLE_CELLS;
}

/** Transaction d'un collage de tableau : une seule, `input.table`, isolée dans l'historique. */
const tableTr = (spec: Pick<TransactionSpec, "changes" | "selection">): TransactionSpec => ({
  ...spec,
  userEvent: "input.table",
  annotations: isolateHistory.of("full"),
  scrollIntoView: true,
});

/** Résultat de `tablePasteSpec` : transaction, et `over` si le texte va sous le tableau. */
export interface TablePaste {
  spec: TransactionSpec;
  over: boolean;
}

/** Message de l'éditeur quand la grille dépasse les plafonds (`onPasteNotice`). */
export const OVER_CAPS_NOTICE = `Tableau trop grand pour ce tableau (plus de ${MAX_TABLE_COLUMNS} colonnes ou ${MAX_TABLE_CELLS} cellules) : collé en texte sous le tableau.`;

/** Texte collé sous le tableau `t`, entouré de lignes vides (rien ne s'y colle : titre Setext, rangée). */
function belowTable(state: EditorState, t: ParsedTable, text: string): TransactionSpec {
  const body = normalize(text).replace(/\n+$/, "");
  const doc = state.doc;
  const rest = doc.sliceString(t.to, Math.min(doc.length, t.to + 2));
  // Toujours une ligne vide après le texte, sauf en fin de document.
  const tail = rest === "" ? "" : rest === "\n\n" || (rest === "\n" && t.to + 1 === doc.length) ? "" : rest.startsWith("\n") ? "\n" : "\n\n";
  return tableTr({ changes: { from: t.to, insert: `\n\n${body}${tail}` }, selection: EditorSelection.cursor(t.to + 2 + body.length) });
}

/**
 * Collage de `read` dans le tableau de `target` (voir l'en-tête) : cellules
 * remplies, ou, au-delà des plafonds, texte collé sous le tableau (`text` :
 * texte du presse-papiers ; à défaut, la grille en TSV, sauts de ligne des
 * cellules remplacés par des espaces). `null` : rien à faire (collage ordinaire).
 */
export function tablePasteSpec(state: EditorState, target: PasteTarget, read: Grid | OverCaps, text = ""): TablePaste | null {
  const { table: t, row, col } = target;
  if (isOver(read)) return { spec: belowTable(state, t, read.text), over: true };
  if (overCaps(t, row, col, read)) {
    const body = normalize(text).trim() ? text : read.map((r) => r.map((v) => v.replace(/\n/g, " ")).join("\t")).join("\n");
    return { spec: belowTable(state, t, body), over: true };
  }
  const e = fillFromGrid(t, { row, col }, read);
  if (!e) return null;
  return { spec: tableTr({ changes: e.changes, selection: EditorSelection.cursor(e.selection.head) }), over: false };
}
