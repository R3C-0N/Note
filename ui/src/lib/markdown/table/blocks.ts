// Tableaux Markdown (GFM) : logique pure (arbre syntaxique, texte), sans DOM.
//
// Un tableau est un nœud `Table` au premier niveau du document (pas dans une
// liste ni une citation : leurs préfixes de ligne (`> `, indentation) font
// partie des lignes ; il y reste du texte). Son contenu est décrit par un
// modèle de données (cellules = texte et éléments en ligne imbriqués), rendu
// ensuite en DOM sans jamais interpréter de HTML (voir `extension.ts`).
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { AtomicBlock } from "../atomicBlocks";
import { type InlineEl, type InlineKind, inlineElements } from "../inline";
import { unescapeWiki } from "../syntax";

export type Align = "left" | "center" | "right" | null;

/** Contenu d'une cellule : texte brut ou élément en ligne (gras, lien…) et ses enfants. */
export type InlineNode = string | InlineElNode;

export interface InlineElNode {
  kind: InlineKind;
  children: InlineNode[];
  /** Destination brute d'un lien Markdown (`kind === "link"`). */
  href?: string;
  /** Texte source d'un wikilink, `[[…]]` compris (`kind === "wikilink"`). */
  wiki?: string;
  /** Couleur validée (`kind === "color"`, voir `COLOR_RE`). */
  color?: string;
}

export type Cell = InlineNode[];

/** Contenu affiché d'un tableau (sans positions : ne dépend que de son texte). */
export interface TableModel {
  /** Alignement de chaque colonne (ligne de délimitation). */
  align: Align[];
  header: Cell[];
  /** Rangées ramenées au nombre de colonnes de l'en-tête (GFM). */
  rows: Cell[][];
  /** Clé de comparaison des widgets (modèle sérialisé). */
  key: string;
}

export interface TableBlock extends AtomicBlock {
  /** Une ligne non vide collée sous un tableau en devient une rangée. */
  gapAfter: true;
  /** Texte source exact (lignes entières). */
  text: string;
  model: TableModel;
}

/**
 * Cellules d'une ligne de tableau, comme le parseur GFM de @lezer/markdown
 * (`parseRow`) : séparées par les `|` non échappés ; le segment avant le
 * premier `|` et celui après le dernier ne comptent que s'ils ne sont pas
 * vides ; ceux du milieu comptent toujours (cellule vide). Plages absolues,
 * sans les espaces de bord.
 */
export function cellSpans(text: string, offset = 0): [number, number][] {
  const out: [number, number][] = [];
  let segStart = 0;
  let first = true;
  let esc = false;
  const push = (a: number, b: number, always: boolean) => {
    while (a < b && (text[a] === " " || text[a] === "\t")) a++;
    while (b > a && (text[b - 1] === " " || text[b - 1] === "\t")) b--;
    if (always || b > a) out.push([offset + a, offset + b]);
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "|" && !esc) {
      push(segStart, i, !first);
      first = false;
      segStart = i + 1;
    }
    esc = !esc && ch === "\\";
  }
  push(segStart, text.length, false);
  return out;
}

/** Alignements d'une ligne de délimitation (`:---`, `:---:`, `---:`). */
export function parseAlign(text: string): Align[] {
  return cellSpans(text).map(([a, b]) => {
    const s = text.slice(a, b);
    const left = s.startsWith(":");
    const right = s.endsWith(":") && s.length > 1;
    return left && right ? "center" : right ? "right" : left ? "left" : null;
  });
}

/** Barres obliques d'échappement (`\|`, `\*`…) d'une plage, d'après l'arbre. */
function escapesIn(state: EditorState, from: number, to: number): Set<number> {
  const out = new Set<number>();
  syntaxTree(state).iterate({
    from,
    to,
    enter: (n) => {
      if (n.name === "InlineCode") return false;
      if (n.name === "Escape" && n.from >= from && n.to <= to) out.add(n.from);
    },
  });
  return out;
}

/** Texte de `[a, b]` sans les barres d'échappement (dans du code : seul `\|` perd la sienne, GFM). */
function plain(doc: Text, a: number, b: number, escapes: Set<number>, code: boolean): string {
  const s = doc.sliceString(a, b);
  if (code) return s.replace(/\\\|/g, "|");
  if (!escapes.size) return s;
  let out = "";
  for (let i = 0; i < s.length; i++) if (!escapes.has(a + i)) out += s[i];
  return out;
}

/** Élément en ligne et ceux qu'il contient. */
interface ElTree {
  e: InlineEl;
  kids: ElTree[];
}

/**
 * Arbre des éléments d'une cellule, en un passage (triés par début, le plus
 * large d'abord) : un élément va dans le dernier ouvert qui le contient
 * (entre ses marques) ; un élément qui chevauche sans être contenu est ignoré.
 */
function nest(els: readonly InlineEl[]): ElTree[] {
  const roots: ElTree[] = [];
  const stack: ElTree[] = [];
  for (const e of els) {
    while (stack.length && e.from >= stack[stack.length - 1].e.to) stack.pop();
    const top = stack[stack.length - 1];
    if (top && !(e.from >= top.e.open[1] && e.to <= top.e.close[0])) continue;
    const node: ElTree = { e, kids: [] };
    (top ? top.kids : roots).push(node);
    stack.push(node);
  }
  return roots;
}

/** Contenu de `[a, b]` : texte et éléments (`trees`, inclus dans la plage), imbriqués. */
function inlineNodes(doc: Text, a: number, b: number, trees: readonly ElTree[], escapes: Set<number>, code: boolean): InlineNode[] {
  const out: InlineNode[] = [];
  const text = (x: number, y: number) => {
    if (y <= x) return;
    const s = plain(doc, x, y, escapes, code);
    if (!s) return;
    if (typeof out[out.length - 1] === "string") out[out.length - 1] += s;
    else out.push(s);
  };
  let pos = a;
  for (const { e, kids } of trees) {
    text(pos, e.from);
    const node: InlineElNode = { kind: e.kind, children: inlineNodes(doc, e.open[1], e.close[0], kids, escapes, code || e.kind === "code") };
    if (e.kind === "link") node.href = e.href ?? "";
    else if (e.kind === "wikilink") node.wiki = unescapeWiki(doc.sliceString(e.from, e.to)); // `\|` de cellule retiré
    else if (e.kind === "color") node.color = e.color;
    out.push(node);
    pos = e.to;
  }
  text(pos, b);
  return out;
}

/** Contenu d'une cellule (`[a, b]`, sans les espaces de bord). */
function cellContent(state: EditorState, a: number, b: number): Cell {
  if (b <= a) return [];
  const els = inlineElements(state, a, b).filter((e) => e.from >= a && e.to <= b);
  return inlineNodes(state.doc, a, b, nest(els), escapesIn(state, a, b), false);
}

/**
 * Rangée de `n` cellules (GFM) : coupée à `n` AVANT d'analyser le contenu
 * (une ligne de milliers de `|` ne coûte que son découpage), complétée de
 * cellules vides si elle est plus courte.
 */
function rowCells(state: EditorState, from: number, to: number, n: number): Cell[] {
  const spans = cellSpans(state.doc.sliceString(from, to), from).slice(0, n);
  const cells = spans.map(([a, b]) => cellContent(state, a, b));
  while (cells.length < n) cells.push([]);
  return cells;
}

/**
 * Plafonds des tableaux MODIFIABLES en mode riche (texte habillé en grille).
 * Au-delà, le tableau est rendu en lecture seule (widget de repli), jusqu'aux
 * plafonds du widget ; au-delà encore, il reste en texte (coût du DOM borné).
 */
export const MAX_TABLE_COLUMNS = 100;
export const MAX_TABLE_CELLS = 2000;
export const MAX_WIDGET_COLUMNS = 500;
export const MAX_WIDGET_CELLS = 5000;

/** Sorte de tableau selon sa taille : `editable` (grille), `fallback` (widget en lecture seule), `text`. */
export type TableKind = "editable" | "fallback" | "text";

/** Sorte d'un tableau de `cols` colonnes et `cells` cellules (en-tête compris). */
export function tableKind(cols: number, cells: number): TableKind {
  if (cols <= MAX_TABLE_COLUMNS && cells <= MAX_TABLE_CELLS) return "editable";
  return cols <= MAX_WIDGET_COLUMNS && cells <= MAX_WIDGET_CELLS ? "fallback" : "text";
}

/** Colonnes (cellules de l'en-tête) et cellules d'un nœud `Table`, ou `null` (incomplet). */
function sizeOf(doc: Text, node: SyntaxNode): { cols: number; cells: number } | null {
  const head = node.getChild("TableHeader");
  if (!head || !node.getChild("TableDelimiter")) return null;
  const cols = cellSpans(doc.sliceString(head.from, head.to)).length;
  return { cols, cells: cols * (node.getChildren("TableRow").length + 1) };
}

function modelOf(state: EditorState, node: SyntaxNode, kind: TableKind): TableModel | null {
  const head = node.getChild("TableHeader");
  const delim = node.getChildren("TableDelimiter")[0];
  const size = sizeOf(state.doc, node);
  if (!head || !delim || !size || tableKind(size.cols, size.cells) !== kind) return null;
  const doc = state.doc;
  const n = size.cols;
  const rowNodes = node.getChildren("TableRow");
  const header = rowCells(state, head.from, head.to, n);
  const align = parseAlign(doc.sliceString(delim.from, delim.to));
  const rows = rowNodes.map((r) => rowCells(state, r.from, r.to, n));
  const body = { align: Array.from({ length: n }, (_, i) => align[i] ?? null), header, rows };
  return { ...body, key: JSON.stringify(body) };
}

/**
 * Tableaux du document de la sorte `kind` (par défaut : modifiables), dans
 * l'ordre, avec leur modèle. Ne descend que dans le document (rien sous les
 * paragraphes, listes, citations…). `prev` : tableaux d'un calcul précédent,
 * dont le modèle est repris quand le texte n'a pas changé.
 */
export function findTables(state: EditorState, prev: readonly TableBlock[] = [], kind: TableKind = "editable"): TableBlock[] {
  const out: TableBlock[] = [];
  const doc = state.doc;
  const known = new Map(prev.map((t) => [t.text, t.model]));
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name === "Document") return;
      if (node.name === "Table") {
        const from = doc.lineAt(node.from).from;
        const to = doc.lineAt(node.to).to;
        const text = doc.sliceString(from, to);
        const model = known.get(text) ?? modelOf(state, node.node, kind);
        if (model) out.push({ from, to, gapAfter: true, text, model });
      }
      return false;
    },
  });
  return out;
}

/** Tableau de premier niveau sans modèle : lignes entières, taille. */
export interface TableSpan {
  from: number;
  to: number;
  cols: number;
  cells: number;
  kind: TableKind;
}

/**
 * Tableaux de premier niveau qui touchent `[from, to]` (bornes comprises),
 * sans modèle (rien d'analysé dans les cellules). `tree` : arbre à lire (par
 * défaut celui de l'état ; un arbre plus complet, voir `ensureSyntaxTree`).
 */
export function tableSpans(state: EditorState, from = 0, to = state.doc.length, tree: Tree = syntaxTree(state)): TableSpan[] {
  const out: TableSpan[] = [];
  const doc = state.doc;
  tree.iterate({
    from: Math.max(0, from),
    to: Math.min(doc.length, to),
    enter: (node) => {
      if (node.name === "Document") return;
      if (node.name === "Table") {
        const size = sizeOf(doc, node.node);
        if (size) out.push({ from: doc.lineAt(node.from).from, to: doc.lineAt(node.to).to, ...size, kind: tableKind(size.cols, size.cells) });
      }
      return false;
    },
  });
  return out;
}

/** Tableau qui contient `pos` (bornes comprises), parmi `tables`. */
export const tableAt = (tables: readonly TableBlock[], pos: number) => tables.find((t) => pos >= t.from && pos <= t.to) ?? null;
