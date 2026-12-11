// Tableaux Markdown (GFM) : opérations d'édition PURES, sans DOM ni vue.
//
// Le tableau reste du texte Markdown dans le document (plan du 02/12/2026,
// approche (b)) : chaque opération lit le texte du tableau et renvoie des
// changements MINIMAUX (`TableEdit.changes`, positions absolues dans le
// document d'origine, triées, sans chevauchement) et la sélection souhaitée
// APRÈS ces changements. Appliqués dans une seule transaction
// (`state.update({ changes, selection })`), ils s'annulent en un Ctrl+Z.
//
// Conventions :
// - Rangées « logiques » : 0 = en-tête, 1…n = corps. La ligne de délimitation
//   (`|---|`) n'est pas une rangée : une position dessus n'est dans aucune cellule.
// - Colonnes : 0…cols-1, d'après l'en-tête (GFM : une rangée plus longue a des
//   cellules en trop, ignorées à l'affichage ; une rangée plus courte est
//   complétée de cellules vides à l'affichage, pas dans le texte).
// - Découpage des cellules : même règle que le parseur GFM de @lezer/markdown
//   (et que `cellSpans`, voir `blocks.ts`) : `|` non échappés ; une barre
//   oblique échappe le caractère suivant, `\\` s'annule.
// - Fins de ligne : l'éditeur (CodeMirror) ne contient que des `\n` (les CRLF
//   du fichier sont convertis à l'ouverture et rétablis à l'enregistrement,
//   voir `editor.ts`). Le texte analysé ici peut toutefois contenir des CRLF :
//   ils sont reconnus et les lignes ajoutées reprennent la même fin de ligne.
import type { EditorState } from "@codemirror/state";
import { type Align, MAX_TABLE_CELLS, MAX_TABLE_COLUMNS, findTables, parseAlign, tableAt } from "./blocks";

// ------------------------------------------------------------------ types

/** Changement de texte (forme acceptée par CodeMirror comme `ChangeSpec`). */
export interface Change {
  from: number;
  to: number;
  insert: string;
}

/** Résultat d'une opération : changements et sélection après application. */
export interface TableEdit {
  changes: Change[];
  /** Sélection voulue, en positions du document APRÈS les changements. */
  selection: { anchor: number; head: number };
}

/** Cellule d'une ligne : zone brute entre ses `|` et contenu sans les espaces de bord. */
export interface Seg {
  /** Zone brute (sans les `|`), positions absolues. */
  start: number;
  end: number;
  /** Contenu, sans les espaces / tabulations de bord. Cellule vide : voir `emptyPos`. */
  from: number;
  to: number;
  /** Un `|` précède la zone (sinon : première cellule d'une ligne sans `|` de tête). */
  pipeBefore: boolean;
}

export interface Line {
  from: number;
  /** Fin de la ligne (sans la fin de ligne). */
  to: number;
  text: string;
  cells: Seg[];
  /** La ligne se termine par un `|` (espaces de fin permis). */
  trail: boolean;
  /** Position du `|` final (si `trail`). */
  trailPipe: number;
}

export interface ParsedTable {
  /** Début du tableau dans le document (début de l'en-tête). */
  from: number;
  /** Fin (fin de la dernière ligne, sans sa fin de ligne). */
  to: number;
  text: string;
  eol: "\n" | "\r\n";
  header: Line;
  delim: Line;
  /** Rangées du corps (rangée logique `i + 1`). */
  rows: Line[];
  /** Nombre de colonnes (cellules de l'en-tête). */
  cols: number;
  align: Align[];
}

/** Cellule repérée par `cellAt`. `from === to` pour une cellule vide. */
export interface CellRef {
  row: number;
  col: number;
  from: number;
  to: number;
}

export type ColumnAlign = "left" | "center" | "right" | "none";

// ----------------------------------------------------------------- analyse

/** Découpe une ligne : mêmes cellules que `cellSpans` (blocks.ts), plus leurs zones brutes. */
export function splitLine(text: string, offset = 0): Line {
  const pipes: number[] = [];
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "|" && !esc) pipes.push(i);
    esc = !esc && ch === "\\";
  }
  const isBlank = (a: number, b: number) => /^[ \t]*$/.test(text.slice(a, b));
  const cells: Seg[] = [];
  const bounds: [number, number, boolean][] = [];
  let prev = -1;
  for (const p of pipes) {
    // Segment avant le premier `|` : compté seulement s'il n'est pas vide.
    if (prev >= 0 || !isBlank(0, p)) bounds.push([prev + 1, p, prev >= 0]);
    prev = p;
  }
  const lastStart = prev + 1;
  const trail = pipes.length > 0 && isBlank(lastStart, text.length);
  if (!trail) bounds.push([lastStart, text.length, prev >= 0]);
  for (const [s, e, pipeBefore] of bounds) {
    let a = s;
    let b = e;
    while (a < b && (text[a] === " " || text[a] === "\t")) a++;
    while (b > a && (text[b - 1] === " " || text[b - 1] === "\t")) b--;
    if (a === b) {
      // Cellule vide : la position de frappe est après le premier espace (`| ⎸ |`).
      a = b = text[s] === " " || text[s] === "\t" ? s + 1 : s;
    }
    cells.push({ start: offset + s, end: offset + e, from: offset + a, to: offset + b, pipeBefore });
  }
  return { from: offset, to: offset + text.length, text, cells, trail, trailPipe: trail ? offset + prev : -1 };
}

const DELIM_CELL = /^:?-+:?$/;

/**
 * Analyse le texte d'un tableau (lignes entières, `from` = sa position dans le
 * document). `null` si ce n'est pas un tableau GFM (en-tête + délimitation de
 * même largeur).
 */
export function parseTable(text: string, from = 0): ParsedTable | null {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines: Line[] = [];
  let pos = 0;
  for (const raw of text.split("\n")) {
    const t = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    lines.push(splitLine(t, from + pos));
    pos += raw.length + 1;
  }
  if (lines.length < 2) return null;
  const [header, delim, ...rows] = lines;
  const cols = header.cells.length;
  if (!cols || delim.cells.length !== cols) return null;
  if (!delim.cells.every((c) => DELIM_CELL.test(delim.text.slice(c.from - delim.from, c.to - delim.from)))) return null;
  // Rien après le tableau : une ligne vide finale (texte terminé par une fin de ligne) n'en fait pas partie.
  while (rows.length && rows[rows.length - 1].text.trim() === "") rows.pop();
  const last = rows[rows.length - 1] ?? delim;
  return { from, to: last.to, text: text.slice(0, last.to - from), eol, header, delim, rows, cols, align: parseAlign(delim.text) };
}

/**
 * Tableau (de premier niveau, comme le rendu) qui contient `pos`. Un tableau
 * hors plafonds (`MAX_TABLE_*`, laissé en texte par `findTables`) n'est pas
 * trouvé : il n'est pas éditable comme tableau.
 */
export function tableAtPos(state: EditorState, pos: number): ParsedTable | null {
  const t = tableAt(findTables(state), pos);
  return t ? parseTable(t.text, t.from) : null;
}

const asTable = (src: EditorState | ParsedTable | string, pos: number): ParsedTable | null =>
  typeof src === "string" ? parseTable(src) : "header" in src ? src : tableAtPos(src, pos);

/** Ligne de la rangée logique `row` (0 = en-tête). */
export const rowLine = (t: ParsedTable, row: number): Line | null => (row === 0 ? t.header : (t.rows[row - 1] ?? null));

/** Nombre de rangées logiques (en-tête compris). */
export const rowCount = (t: ParsedTable) => t.rows.length + 1;

/**
 * Cellule sous `pos` : rangée, colonne et plage du CONTENU (sans les `|` ni les
 * espaces de bord ; cellule vide : `from === to`, après le premier espace).
 * Une position sur un `|` appartient à la cellule de gauche, juste après à
 * celle de droite ; avant le `|` de tête : première cellule ; après le `|`
 * final : dernière cellule de la ligne. `null` : hors du tableau, sur la ligne
 * de délimitation, ou dans une cellule en trop (au-delà de l'en-tête).
 * `src` : état de l'éditeur, tableau analysé, ou texte d'un tableau (`pos` relative).
 */
export function cellAt(src: EditorState | ParsedTable | string, pos: number): CellRef | null {
  const t = asTable(src, pos);
  if (!t || pos < t.from || pos > t.to) return null;
  for (let row = 0; row < rowCount(t); row++) {
    const line = rowLine(t, row)!;
    if (pos < line.from || pos > line.to) continue;
    const col = colIn(line, pos);
    if (col < 0 || col >= t.cols) return null;
    const c = line.cells[col];
    return { row, col, from: c.from, to: c.to };
  }
  return null;
}

/** Colonne de la ligne sous `pos` (-1 : ligne sans cellule). */
function colIn(line: Line, pos: number): number {
  const n = line.cells.length;
  for (let i = 0; i < n; i++) if (pos <= line.cells[i].end) return i;
  return n - 1;
}

/** Rangée, colonne et décalage dans le contenu (borné) d'une position. */
function locate(t: ParsedTable, pos: number): { row: number; col: number; offset: number } | null {
  const c = cellAt(t, pos);
  return c ? { row: c.row, col: c.col, offset: Math.max(0, Math.min(pos, c.to) - c.from) } : null;
}

// ------------------------------------------------------------- utilitaires

const cursor = (pos: number) => ({ anchor: pos, head: pos });

/**
 * Applique des changements (positions absolues, base `base`) à un texte :
 * pour les tests et les appelants qui travaillent hors de l'éditeur.
 */
export function applyChanges(text: string, changes: readonly Change[], base = 0): string {
  // De la fin vers le début ; à position égale, comme CodeMirror : le premier changement donné vient en premier.
  const order = changes.map((c, i) => ({ c, i })).sort((a, b) => b.c.from - a.c.from || b.i - a.i);
  let out = text;
  for (const { c } of order) out = out.slice(0, c.from - base) + c.insert + out.slice(c.to - base);
  return out;
}

/** Texte à ajouter au bout de `line` pour lui donner les cellules `cells`. */
function appendText(line: Line, cells: readonly string[]): { at: number; insert: string } {
  if (line.trail) return { at: line.trailPipe + 1, insert: cells.map((c) => ` ${c} |`).join("") };
  // Sans `|` final : on en ajoute un (sinon une dernière cellule vide ne compterait pas).
  if (!line.cells.length) return { at: line.to, insert: `| ${cells.join(" | ")} |` };
  return { at: line.to, insert: ` | ${cells.join(" | ")} |` };
}

/**
 * Insertion d'une cellule de texte `c` à l'indice `k` (≤ nombre de cellules)
 * dans `line`, en gardant le style de la ligne (espacement, `|` de bord).
 * Renvoie le changement et la position du contenu inséré dans `insert`.
 */
function insertCell(line: Line, k: number, c: string): { change: Change; offset: number } {
  if (k < line.cells.length) {
    const seg = line.cells[k];
    if (seg.pipeBefore) return { change: { from: seg.start, to: seg.start, insert: ` ${c} |` }, offset: 1 };
    // Première cellule d'une ligne sans `|` de tête : `| x | a | b` (le `|` de tête
    // est nécessaire : sans lui, une première cellule vide ne compterait pas).
    return { change: { from: seg.from, to: seg.from, insert: `| ${c} | ` }, offset: 2 };
  }
  const pad = Array.from({ length: k - line.cells.length }, () => "");
  const { at, insert } = appendText(line, [...pad, c]);
  return { change: { from: at, to: at, insert }, offset: insert.length - 2 - c.length }; // `… c |`
}

/** Position de frappe (début du contenu) de la cellule `col` d'une ligne, bornée. */
function cellStart(line: Line, col: number): number {
  if (!line.cells.length) return line.to;
  return line.cells[Math.min(col, line.cells.length - 1)].from;
}

/** Contenus (texte source) des cellules d'une ligne. */
const contents = (line: Line) => line.cells.map((c) => line.text.slice(c.from - line.from, c.to - line.from));

/** Rangée vide de `n` cellules (`|  |  |`). */
const emptyRow = (n: number) => `|${"  |".repeat(n)}`;

/**
 * Atteint la cellule (`row`, `col`) : sélection de son contenu ; si la rangée
 * est plus courte, elle est complétée de cellules vides (changement minimal).
 */
function goTo(t: ParsedTable, row: number, col: number): TableEdit | null {
  const line = rowLine(t, row);
  if (!line || col < 0 || col >= t.cols) return null;
  if (col < line.cells.length) {
    const c = line.cells[col];
    return { changes: [], selection: { anchor: c.from, head: c.to } };
  }
  const { change, offset } = insertCell(line, col, "");
  return { changes: [change], selection: cursor(change.from + offset) };
}

// -------------------------------------------------------------- navigation

/** Cellule suivante (Tab) : à droite, puis début de la rangée suivante. `null` : dernière cellule. */
export function nextCell(src: EditorState | ParsedTable | string, pos: number): TableEdit | null {
  const t = asTable(src, pos);
  const c = t && cellAt(t, pos);
  if (!t || !c) return null;
  if (c.col + 1 < t.cols) return goTo(t, c.row, c.col + 1);
  return c.row + 1 < rowCount(t) ? goTo(t, c.row + 1, 0) : null;
}

/** Cellule précédente (Maj+Tab). `null` : première cellule de l'en-tête. */
export function prevCell(src: EditorState | ParsedTable | string, pos: number): TableEdit | null {
  const t = asTable(src, pos);
  const c = t && cellAt(t, pos);
  if (!t || !c) return null;
  if (c.col > 0) return goTo(t, c.row, c.col - 1);
  return c.row > 0 ? goTo(t, c.row - 1, t.cols - 1) : null;
}

/** Cellule du dessous (Entrée). `null` : dernière rangée. */
export function cellBelow(src: EditorState | ParsedTable | string, pos: number): TableEdit | null {
  const t = asTable(src, pos);
  const c = t && cellAt(t, pos);
  if (!t || !c) return null;
  return c.row + 1 < rowCount(t) ? goTo(t, c.row + 1, c.col) : null;
}

// --------------------------------------------------------------- structure

/** Garde des plafonds : au-delà, le tableau ne serait plus rendu (voir `blocks.ts`). */
export const withinCaps = (cols: number, rows: number) => cols <= MAX_TABLE_COLUMNS && cols * rows <= MAX_TABLE_CELLS;

/**
 * Insère une rangée vide au-dessus ou en dessous de la rangée `row`. Au-dessus
 * de l'en-tête : refusé (`null`) ; en dessous de l'en-tête : première rangée du
 * corps. Curseur dans la première cellule de la nouvelle rangée, ou dans la
 * colonne `col` si elle est donnée. `null` aussi au-delà des plafonds.
 */
export function insertRow(t: ParsedTable, row: number, side: "above" | "below", col = 0): TableEdit | null {
  const line = rowLine(t, row);
  if (!line || (row === 0 && side === "above")) return null;
  if (!withinCaps(t.cols, rowCount(t) + 1)) return null;
  const text = emptyRow(t.cols);
  const k = Math.max(0, Math.min(col, t.cols - 1));
  const inRow = 2 + 3 * k; // `|  |  |` : après le premier espace de la cellule k
  if (side === "above") return { changes: [{ from: line.from, to: line.from, insert: text + t.eol }], selection: cursor(line.from + inRow) };
  const after = row === 0 ? t.delim : line;
  const start = after.to + t.eol.length;
  return { changes: [{ from: after.to, to: after.to, insert: t.eol + text }], selection: cursor(start + inRow) };
}

/**
 * Supprime la rangée `row` du corps. L'en-tête est refusé (`null`) : seul
 * « Supprimer le tableau » (`deleteTable`) peut l'enlever. Curseur dans la
 * colonne `col` de la rangée qui prend sa place (ou de la précédente).
 */
export function deleteRow(t: ParsedTable, row: number, col = 0): TableEdit | null {
  if (row < 1 || row >= rowCount(t)) return null;
  const line = rowLine(t, row)!;
  const prev = row === 1 ? t.delim : rowLine(t, row - 1)!;
  const changes = [{ from: prev.to, to: line.to, insert: "" }];
  return { changes, selection: cursor(cellAfter(t, changes, Math.min(row, rowCount(t) - 2), col, "from")) };
}

/**
 * Insère une colonne vide à gauche ou à droite de la colonne `col` (alignement
 * « aucun »). Les rangées trop courtes pour l'atteindre restent telles quelles
 * (complétées à l'affichage). Curseur dans la nouvelle cellule de la rangée
 * `row` (par défaut l'en-tête ; rangée trop courte, sans cette cellule dans le
 * texte : l'en-tête). `null` au-delà des plafonds.
 */
export function insertColumn(t: ParsedTable, col: number, side: "left" | "right", row = 0): TableEdit | null {
  if (col < 0 || col >= t.cols) return null;
  if (!withinCaps(t.cols + 1, rowCount(t))) return null;
  const k = side === "left" ? col : col + 1;
  const changes: Change[] = [];
  const lines = [t.header, t.delim, ...t.rows];
  lines.forEach((line, i) => {
    // Rangée du corps sans cellule à partir de `k` : la nouvelle (vide) est implicite, rien à écrire.
    if (i >= 2 && k >= line.cells.length) return;
    changes.push(insertCell(line, k, i === 1 ? "---" : "").change);
  });
  const target = row >= 1 && row < rowCount(t) && k < rowLine(t, row)!.cells.length ? row : 0;
  return { changes, selection: cursor(cellAfter(t, changes, target, k, "from")) };
}

/**
 * Supprime la colonne `col`. La dernière colonne restante est REFUSÉE (`null`) :
 * un tableau sans colonne n'existe pas, et l'enlever en silence effacerait tout
 * le tableau ; l'interface propose alors « Supprimer le tableau »
 * (`deleteTable`). Curseur dans la rangée `row`, colonne voisine.
 */
export function deleteColumn(t: ParsedTable, col: number, row = 0): TableEdit | null {
  if (t.cols <= 1 || col < 0 || col >= t.cols) return null;
  const changes: Change[] = [];
  for (const line of [t.header, t.delim, ...t.rows]) {
    if (col >= line.cells.length) continue;
    const seg = line.cells[col];
    if (line.cells.length === 1) {
      // Rangée courte réduite à rien : rangée vide.
      changes.push({ from: line.from, to: line.to, insert: emptyRow(1) });
    } else if (line.cells[0].pipeBefore && line.trail) {
      // `| a | b | c |` : on retire `| b ` (le `|` qui précède et la zone).
      changes.push({ from: seg.start - 1, to: seg.end, insert: "" });
    } else {
      // Ligne sans `|` de bord (`a | b`) : réécrite en entier au format `| … |`
      // (son style est perdu, mais une ligne réduite à une cellule doit garder ses `|`).
      const parts = contents(line).filter((_, i) => i !== col);
      changes.push({ from: line.from, to: line.to, insert: `| ${parts.join(" | ")} |` });
    }
  }
  return { changes, selection: cursor(cellAfter(t, changes, row, Math.min(col, t.cols - 2), "from")) };
}

/**
 * Déplace la rangée `row` du corps d'un cran (`dir` = -1 : vers le haut, 1 :
 * vers le bas), sans jamais passer l'en-tête (`null`). `pos` : position dans
 * la rangée à conserver (par défaut : début de sa première cellule).
 */
export function moveRow(t: ParsedTable, row: number, dir: -1 | 1, pos?: number): TableEdit | null {
  const other = row + dir;
  if (row < 1 || row >= rowCount(t) || other < 1 || other >= rowCount(t)) return null;
  const line = rowLine(t, row)!;
  const [upper, lower] = dir < 0 ? [rowLine(t, other)!, line] : [line, rowLine(t, other)!];
  const change = { from: upper.from, to: lower.to, insert: lower.text + t.eol + upper.text };
  const offset = Math.max(0, Math.min((pos ?? cellStart(line, 0)) - line.from, line.text.length));
  const start = dir < 0 ? upper.from : upper.from + lower.text.length + t.eol.length;
  return { changes: [change], selection: cursor(start + offset) };
}

/** Supprime tout le tableau (ses lignes ; la ligne vide qui l'entoure est laissée à l'appelant). */
export function deleteTable(t: ParsedTable): TableEdit {
  return { changes: [{ from: t.from, to: t.to, insert: "" }], selection: cursor(t.from) };
}

/** Cellule de délimitation d'alignement `align`, de largeur `w` (au moins un `-`). */
function delimCell(align: Align, w: number): string {
  const marks = align === "center" ? 2 : align ? 1 : 0;
  const dashes = "-".repeat(Math.max(1, w - marks));
  return align === "center" ? `:${dashes}:` : align === "left" ? `:${dashes}` : align === "right" ? `${dashes}:` : dashes;
}

/**
 * Alignement de la colonne `col` (ligne de délimitation seulement). La largeur
 * de la cellule de délimitation est gardée quand c'est possible (le Markdown
 * reste aligné). Sélection : `pos` inchangée (`pos` est hors de la ligne de
 * délimitation, ou ramenée à sa cellule).
 */
export function setAlign(t: ParsedTable, col: number, align: ColumnAlign, pos = t.header.cells[0].from): TableEdit | null {
  if (col < 0 || col >= t.cols) return null;
  const seg = t.delim.cells[col];
  const a: Align = align === "none" ? null : align;
  const insert = delimCell(a, seg.to - seg.from);
  const changes = insert === t.delim.text.slice(seg.from - t.delim.from, seg.to - t.delim.from) ? [] : [{ from: seg.from, to: seg.to, insert }];
  const d = insert.length - (seg.to - seg.from);
  const p = pos > seg.from ? Math.max(seg.from, pos + d) : pos;
  return { changes, selection: cursor(pos >= seg.to ? pos + d : p) };
}

// ----------------------------------------------------------- mise en forme

let segmenter: Intl.Segmenter | null =
  typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

/** Tests : remplace le découpeur en graphèmes (`null` : repli par point de code). Renvoie l'ancien. */
export function setGraphemeSegmenter(s: Intl.Segmenter | null): Intl.Segmenter | null {
  const old = segmenter;
  segmenter = s;
  return old;
}

/** Plages Unicode « larges » (UAX #11, East_Asian_Width W ou F), affichées sur deux colonnes. */
const WIDE: [number, number][] = [
  [0x1100, 0x115f], // jamos hangûl initiaux
  [0x231a, 0x231b],
  [0x2329, 0x232a],
  [0x2e80, 0x303e], // radicaux CJK, ponctuation CJK
  [0x3041, 0x33ff], // kana, bopomofo, compatibilité CJK
  [0x3400, 0x4dbf], // CJK extension A
  [0x4e00, 0x9fff], // idéogrammes CJK unifiés
  [0xa000, 0xa4cf], // yi
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3], // syllabes hangûl
  [0xf900, 0xfaff], // idéogrammes de compatibilité
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f], // formes compatibles CJK
  [0xff00, 0xff60], // pleine chasse
  [0xffe0, 0xffe6],
  [0x1b000, 0x1b2ff], // kana supplémentaires
  [0x1f200, 0x1f2ff], // idéogrammes encadrés
  [0x20000, 0x3fffd], // CJK extensions B et suivantes
];

const isWide = (cp: number) => WIDE.some(([a, b]) => cp >= a && cp <= b);
const EMOJI = /\p{Emoji_Presentation}|\p{Regional_Indicator}|\p{Extended_Pictographic}\uFE0F|\u20E3/u;
const ZERO = /^[\p{Mn}\p{Me}\p{Cf}\p{Cc}]+$/u;

/**
 * Largeur d'affichage d'un texte en colonnes de police à chasse fixe (comme un
 * terminal) : par graphème (`Intl.Segmenter` : une lettre accentuée,
 * composée ou décomposée, compte 1 ; une séquence d'émoji avec ZWJ, un
 * drapeau ou un émoji + modificateur de teint comptent comme un seul
 * caractère) ; 2 pour un émoji en présentation émoji (`Emoji_Presentation`,
 * ou pictogramme suivi de U+FE0F, drapeaux, touches `1️⃣`) et pour les
 * caractères larges d'Asie de l'Est (UAX #11 : CJK, kana, hangûl, pleine
 * chasse) ; 0 pour un graphème fait seulement de marques ou de caractères de
 * format ; 1 sinon (un pictogramme en présentation texte, comme `©`, compte 1).
 *
 * Repli sans `Intl.Segmenter` (moteur ancien) : mesure par point de code.
 * Les accents combinants et les sélecteurs de variante comptent toujours 0,
 * mais une séquence ZWJ (famille) compte 2 par émoji qui la compose, un
 * drapeau 4 et un émoji avec modificateur de teint 4 : l'alignement n'est
 * alors qu'approché pour ces seules séquences (le texte, lui, reste juste).
 */
export function displayWidth(text: string): number {
  if (/^[\x20-\x7e]*$/.test(text)) return text.length; // ASCII imprimable : chemin rapide
  // Repli : un point de code et ses marques combinantes / sélecteurs de variante.
  const graphemes = segmenter ? Array.from(segmenter.segment(text), (s) => s.segment) : (text.match(/[^][\p{Mn}\p{Me}]*/gu) ?? []);
  let w = 0;
  for (const g of graphemes) {
    if (ZERO.test(g)) continue;
    if (EMOJI.test(g) || isWide(g.codePointAt(0)!)) w += 2;
    else w += 1;
  }
  return w;
}

/** `s` complété d'espaces jusqu'à la largeur `w`, selon l'alignement. */
function pad(s: string, w: number, align: Align): string {
  const gap = Math.max(0, w - displayWidth(s));
  if (align === "right") return " ".repeat(gap) + s;
  if (align === "center") return " ".repeat(gap >> 1) + s + " ".repeat(gap - (gap >> 1));
  return s + " ".repeat(gap);
}

/**
 * Changements minimaux pour passer de `old` à `next` (une ligne) : cellule par
 * cellule quand les deux ont les mêmes `|` (préfixe / suffixe communs de
 * chaque zone), sinon un seul changement entre préfixe et suffixe communs.
 */
export function lineDiff(from: number, old: string, next: string): Change[] {
  if (old === next) return [];
  const pipesOf = (s: string) => {
    const out: number[] = [];
    let esc = false;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "|" && !esc) out.push(i);
      esc = !esc && s[i] === "\\";
    }
    return out;
  };
  const po = pipesOf(old);
  const pn = pipesOf(next);
  const diff = (a: number, b: string, c: string): Change[] => {
    if (b === c) return [];
    let p = 0;
    while (p < b.length && p < c.length && b[p] === c[p]) p++;
    let s = 0;
    while (s < b.length - p && s < c.length - p && b[b.length - 1 - s] === c[c.length - 1 - s]) s++;
    return [{ from: a + p, to: a + b.length - s, insert: c.slice(p, c.length - s) }];
  };
  if (po.length !== pn.length || !po.length) return diff(from, old, next);
  const out: Change[] = [];
  const bo = [-1, ...po, old.length];
  const bn = [-1, ...pn, next.length];
  for (let i = 0; i + 1 < bo.length; i++) {
    out.push(...diff(from + bo[i] + 1, old.slice(bo[i] + 1, bo[i + 1]), next.slice(bn[i] + 1, bn[i + 1])));
  }
  return out;
}

/**
 * Met le Markdown du tableau en forme : `| a | b |` avec des colonnes alignées
 * par des espaces selon la largeur d'affichage (`displayWidth`), contenu
 * aligné selon la colonne (droite, centre), ligne de délimitation à la même
 * largeur (au moins 3 : `---`). Les rangées courtes sont complétées de
 * cellules vides ; les cellules en trop (au-delà de l'en-tête) sont gardées
 * telles quelles au bout de leur rangée. L'indentation est retirée.
 * Changements minimaux (zone par zone) ; `[]` si déjà en forme.
 * `pos` (facultatif) : position à suivre (même cellule, même décalage).
 */
export function formatTable(t: ParsedTable, pos?: number): TableEdit {
  const body = t.rows.map(contents);
  const head = contents(t.header);
  const widths = Array.from({ length: t.cols }, (_, k) =>
    Math.max(3, displayWidth(head[k] ?? ""), ...body.map((r) => (k < r.length ? displayWidth(r[k]) : 0))),
  );
  const render = (cells: readonly string[], delim = false) => {
    const main = widths.map((w, k) => (delim ? delimCell(t.align[k], w) : pad(cells[k] ?? "", w, t.align[k])));
    const extra = delim ? [] : cells.slice(t.cols);
    return `| ${[...main, ...extra].join(" | ")} |`;
  };
  const lines = [t.header, t.delim, ...t.rows];
  const next = [render(head), render([], true), ...body.map((r) => render(r))];
  const changes = lines.flatMap((l, i) => lineDiff(l.from, l.text, next[i]));

  const at = pos === undefined ? null : locate(t, pos);
  let sel = pos ?? t.from;
  if (at && pos !== undefined) {
    // Début de la ligne dans le nouveau texte, puis contenu de la cellule.
    let start = t.from;
    const order = at.row === 0 ? 0 : at.row + 1;
    for (let i = 0; i < order; i++) start += next[i].length + t.eol.length;
    const cell = splitLine(next[order], start).cells[at.col];
    sel = cell.from + Math.min(at.offset, Math.max(0, cell.to - cell.from));
  } else if (pos !== undefined) {
    // Hors cellule (ligne de délimitation) : suivie à travers les changements.
    let d = 0;
    for (const c of changes) if (c.to <= pos) d += c.insert.length - (c.to - c.from);
    sel = pos + d;
  }
  return { changes, selection: cursor(sel) };
}

// ----------------------------------------------------------- échappement

/**
 * Texte tapé ou collé dans une cellule : chaque `|` qui séparerait des
 * cellules devient `\|` ; chaque saut de ligne (`\n`, `\r\n`, `\r`) devient
 * `<br>`. `before` : texte de la cellule juste avant l'insertion (une barre
 * oblique en attente y échappe déjà le premier caractère inséré). Un `|` déjà
 * précédé d'un nombre impair de `\` est déjà échappé : laissé tel quel.
 */
export function escapeCell(text: string, before = ""): string {
  let run = trailingBackslashes(before); // barres obliques consécutives juste avant
  let out = "";
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    if (ch === "\n") {
      // Une barre oblique en attente échapperait le `<` : une espace l'en sépare.
      out += run % 2 ? " <br>" : "<br>";
      run = 0;
      continue;
    }
    if (ch === "|" && run % 2 === 0) out += "\\";
    out += ch;
    run = ch === "\\" ? run + 1 : 0;
  }
  return out;
}

/** Nombre de `\` consécutifs à la fin de `s`. */
export function trailingBackslashes(s: string): number {
  let n = 0;
  for (let i = s.length - 1; i >= 0 && s[i] === "\\"; i--) n++;
  return n;
}

/**
 * Texte à écrire dans une cellule entre `before` et `after` (texte de la
 * ligne autour du point d'insertion) : échappé (`escapeCell`), et suivi d'une
 * espace s'il finit par une barre oblique en attente collée au `|` qui suit
 * (tableau compact `|a|b|` : `x\` écrit tel quel donnerait `|x\|b|`, le `|`
 * serait échappé et les deux cellules fusionneraient). Sert au remplissage
 * (`fillFromGrid`) et à la frappe dans une cellule (garde du lot 4).
 */
export function cellInsert(text: string, before = "", after = ""): string {
  const out = escapeCell(text, before);
  return after.startsWith("|") && trailingBackslashes(before + out) % 2 === 1 ? `${out} ` : out;
}

// ------------------------------------------------------- remplissage, création

/**
 * Remplit les cellules à partir de (`row`, `col`) avec `grid` (rangées de
 * cellules, texte brut), comme un tableur : chaque valeur remplace le contenu
 * de sa cellule (échappée par `escapeCell`) ; des rangées et colonnes vides
 * sont ajoutées si la grille déborde en bas ou à droite. Curseur à la fin de
 * la dernière cellule remplie. `null` si la cellule de départ n'existe pas ou
 * si le résultat dépasserait les plafonds de rendu (`MAX_TABLE_*`).
 *
 * Voulu (à reprendre au lot 10) : quand la grille déborde à droite, l'en-tête
 * et la délimitation sont élargis à la nouvelle largeur ; les cellules EN TROP
 * d'une rangée (au-delà de l'ancien en-tête, invisibles jusque-là) deviennent
 * alors visibles dans les nouvelles colonnes.
 */
export function fillFromGrid(t: ParsedTable, start: { row: number; col: number }, grid: readonly (readonly string[])[]): TableEdit | null {
  const { row, col } = start;
  if (row < 0 || row >= rowCount(t) || col < 0 || col >= t.cols || !grid.length) return null;
  const gridCols = Math.max(1, ...grid.map((r) => r.length));
  const cols = Math.max(t.cols, col + gridCols);
  const rows = Math.max(rowCount(t), row + grid.length);
  if (!withinCaps(cols, rows)) return null;
  const changes: Change[] = [];

  /** Ligne existante : valeurs à partir de la colonne `col`, cellules ajoutées au bout si besoin. */
  const fillLine = (line: Line, values: readonly string[] | null, width: number, fresh: string) => {
    const vals = (values ?? []).map((v) => escapeCell(v));
    (values ?? []).forEach((raw, i) => {
      const seg = line.cells[col + i];
      if (!seg) return;
      // Contenu remplacé en entier : seul ce qui suit compte (`|` collé d'un tableau compact).
      const v = cellInsert(raw, "", line.text.slice(seg.to - line.from));
      if (line.text.slice(seg.from - line.from, seg.to - line.from) !== v) changes.push({ from: seg.from, to: seg.to, insert: v });
    });
    const w = Math.max(width, values ? col + vals.length : 0);
    if (w <= line.cells.length) return;
    const add: string[] = [];
    for (let k = line.cells.length; k < w; k++) add.push(k >= col && k - col < vals.length ? vals[k - col] : fresh);
    const { at, insert } = appendText(line, add);
    changes.push({ from: at, to: at, insert });
  };

  for (let r = 0; r < rowCount(t); r++) {
    const g = r - row;
    const values = g >= 0 && g < grid.length ? grid[g] : null;
    // En-tête et délimitation : toujours à la largeur finale ; corps : seulement si rempli.
    fillLine(rowLine(t, r)!, values, r === 0 ? cols : 0, "");
    if (r === 0) fillLine(t.delim, null, cols, "---");
  }
  // Rangées ajoutées en bas.
  const last = t.rows[t.rows.length - 1] ?? t.delim;
  let added = "";
  for (let r = rowCount(t); r < rows; r++) {
    const g = grid[r - row] ?? [];
    const cells = Array.from({ length: cols }, (_, k) => (k >= col && k - col < g.length ? escapeCell(g[k - col]) : ""));
    added += `${t.eol}| ${cells.join(" | ")} |`;
  }
  if (added) {
    // Une seule insertion au bout de la dernière ligne (cellules ajoutées puis rangées).
    const tail = changes.find((c) => c.from === last.to && c.to === last.to);
    if (tail) tail.insert += added;
    else changes.push({ from: last.to, to: last.to, insert: added });
  }
  changes.sort((a, b) => a.from - b.from || a.to - b.to);

  // Curseur : fin de la dernière valeur de la dernière rangée remplie, lue dans le texte obtenu.
  const lastRow = row + grid.length - 1;
  const lastCol = col + Math.max(1, grid[grid.length - 1].length) - 1;
  return { changes, selection: cursor(cellAfter(t, changes, lastRow, lastCol, "to")) };
}

/** Position (début ou fin du contenu) de la cellule (`row`, `col`) une fois `changes` appliqués. */
function cellAfter(t: ParsedTable, changes: readonly Change[], row: number, col: number, edge: "from" | "to"): number {
  const next = parseTable(applyChanges(t.text, changes, t.from), t.from);
  const line = next && rowLine(next, Math.min(row, rowCount(next) - 1));
  if (!line) return t.from;
  if (!line.cells.length) return line.to;
  return line.cells[Math.min(col, line.cells.length - 1)][edge];
}

/**
 * Texte d'un tableau vide de `rows` rangées (EN-TÊTE COMPRIS : 3 × 2 = un
 * en-tête et deux rangées) et `cols` colonnes, pour l'insertion « Tableau… »
 * (même convention que la grille de taille, `TableSizePicker` : « 3 × 2 » =
 * 3 lignes dont l'en-tête, 2 colonnes ; voir `insertTableSpec`). Texte déjà
 * aligné (cellules de 3 espaces de contenu, délimitation `---`).
 * Bornes : au moins 1 × 1, au plus les plafonds de rendu (`MAX_TABLE_*`).
 * `cursor` : décalage, dans `text`, de la première cellule de l'en-tête.
 */
export function buildTable(rows: number, cols: number, eol: "\n" | "\r\n" = "\n"): { text: string; cursor: number } {
  const c = Math.max(1, Math.min(Math.floor(cols) || 1, MAX_TABLE_COLUMNS));
  const r = Math.max(1, Math.min(Math.floor(rows) || 1, Math.floor(MAX_TABLE_CELLS / c)));
  const blank = `|${"     |".repeat(c)}`;
  const lines = [blank, `|${" --- |".repeat(c)}`, ...Array.from({ length: r - 1 }, () => blank)];
  return { text: lines.join(eol), cursor: 2 };
}
