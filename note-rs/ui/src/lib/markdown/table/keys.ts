// Touches des tableaux MODIFIABLES en mode riche (lot 5, plan du 02/12/2026).
// Actives seulement quand le curseur est dans une cellule d'un tableau
// modifiable (`tableKind` = `editable`, premier niveau) ; ailleurs, chaque
// commande rend `false` et la touche garde son comportement habituel.
// - Tab : cellule suivante (contenu sélectionné) ; dans la dernière cellule,
//   ajoute une rangée et va à sa première cellule.
// - Maj+Tab : cellule précédente ; dans la première cellule de l'en-tête : rien
//   (la touche est prise quand même : le focus ne quitte pas l'éditeur).
// - Entrée : cellule du dessous ; sur la dernière rangée, ajoute une rangée
//   dessous, même colonne ; sur une dernière rangée du corps ENTIÈREMENT vide,
//   la retire et place le curseur sur la ligne vide sous le tableau (ajoutée
//   s'il n'y en a pas : règle de la ligne vide qui sépare le tableau de la suite).
// - Maj+Entrée : `<br>` dans la cellule (`cellInsert`), à la place de la sélection.
// - Alt+↑ / Alt+↓ : déplace la rangée dans le CORPS (`moveRow`) ; jamais
//   l'en-tête, ni au-delà du corps (touche prise, rien ne change). Un
//   déplacement de ligne qui ne passe pas par ici (`move.line`) reste refusé
//   par la garde.
// - Ligne de délimitation (`|---|`, curseur posé là par un clic ou en tapant
//   le tableau) : Tab et Entrée vont à la première cellule du corps (de
//   l'en-tête s'il n'y a pas de corps), Maj+Tab à la dernière cellule de
//   l'en-tête ; Maj+Entrée et Alt+↑/↓ n'y font rien (touches prises).
// Jamais pendant une composition IME (la touche lui revient).
//
// Analyse partielle : le tableau n'est cherché que si la ligne du CURSEUR
// contient un `|` ; l'arbre est alors complété jusque-là en `KEY_PARSE_BUDGET`
// ms au plus. S'il ne l'est toujours pas (très long document en cours
// d'analyse), la touche est PRISE sans rien faire : mieux vaut une touche sans
// effet qu'un Tab qui ferait sortir le focus de l'éditeur, ou une Entrée qui
// couperait une rangée de tableau pas encore reconnue. La touche suivante, une
// fois l'analyse avancée, agit normalement.
//
// Accessibilité : on sort du tableau au clavier par les flèches (↓ depuis la
// dernière rangée, → depuis la dernière cellule : ligne vide sous le tableau ;
// ↑ / ← depuis l'en-tête : au-dessus), ou par Entrée sur une dernière rangée
// vide. Tab ne fait jamais sortir le focus de l'éditeur depuis une cellule :
// Échap puis Tab reste le moyen habituel de quitter l'éditeur (CodeMirror).
// Chaque commande passe par les opérations pures de `edit.ts` et fait UNE
// transaction (événement `TABLE_EVENTS` : la garde la laisse passer), isolée
// dans l'historique : un Ctrl+Z l'annule, et rien qu'elle.
import { isolateHistory } from "@codemirror/commands";
import { EditorSelection, type EditorState, Prec } from "@codemirror/state";
import { type Command, type EditorView, keymap } from "@codemirror/view";
import { type CellRef, type ParsedTable, type TableEdit, cellAt, cellBelow, cellInsert, deleteRow, insertRow, moveRow, nextCell, prevCell, rowCount, rowLine } from "./edit";
import { tablesNearOrBusy, zoneAt } from "./guard";

/**
 * Temps accordé à l'analyse syntaxique pour reconnaître le tableau sous le
 * curseur (un `EditorState` neuf n'est analysé qu'en partie) : borné pour ne
 * jamais geler l'interface sur une touche (voir l'en-tête du module).
 */
const KEY_PARSE_BUDGET = 150;

/** Curseur dans un tableau : cellule (`c`), ou ligne de délimitation (`c` = `null`). */
interface Here {
  t: ParsedTable;
  c: CellRef | null;
  head: number;
}

/**
 * Où est le curseur (sélection unique) : `null` hors tableau (la touche garde
 * son comportement) ; `"busy"` : la ligne du curseur contient un `|` mais
 * l'arbre n'y est pas encore analysé (touche prise, rien ne change).
 */
function here(view: EditorView): Here | "busy" | null {
  const { state } = view;
  if (state.readOnly || state.selection.ranges.length !== 1 || view.composing || view.compositionStarted) return null;
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  if (!line.text.includes("|")) return null;
  // Arbre pas complété sur ces lignes dans le budget : « pas encore analysé »
  // (et non « hors tableau », même si la ligne du curseur l'est déjà).
  const near = tablesNearOrBusy(state, head, head, KEY_PARSE_BUDGET);
  if (!near) return "busy";
  const t = near.find((x) => head >= x.from && head <= x.to);
  if (!t) return null;
  const c = cellAt(t, head);
  if (c) return { t, c, head };
  return head >= t.delim.from && head <= t.delim.to ? { t, c: null, head } : null;
}

/** Contenu sélectionné de la cellule `col` de l'en-tête. */
const headerCell = (t: ParsedTable, col: number): TableEdit => {
  const c = t.header.cells[Math.min(col, t.header.cells.length - 1)];
  return { changes: [], selection: { anchor: c.from, head: c.to } };
};

/** Depuis la ligne de délimitation : première cellule du corps (de l'en-tête sans corps). */
const fromDelimDown = (t: ParsedTable): TableEdit => nextCell(t, t.header.cells[t.cols - 1].from) ?? headerCell(t, 0);

/** Applique une opération du tableau : une transaction, isolée dans l'historique. */
function apply(view: EditorView, e: TableEdit, event: "input.table" | "delete.table" = "input.table"): true {
  view.dispatch({
    changes: e.changes,
    selection: EditorSelection.range(e.selection.anchor, e.selection.head),
    userEvent: event,
    annotations: isolateHistory.of("full"),
    scrollIntoView: true,
  });
  return true;
}

/** Tab : cellule suivante ; dernière cellule : nouvelle rangée, première cellule. */
export const tableNextCell: Command = (view) => {
  const h = here(view);
  if (!h) return false;
  if (h === "busy") return true;
  if (!h.c) return apply(view, fromDelimDown(h.t));
  const e = nextCell(h.t, h.head) ?? insertRow(h.t, rowCount(h.t) - 1, "below", 0);
  return e ? apply(view, e) : true; // plafond atteint : rien
};

/** Maj+Tab : cellule précédente ; première cellule de l'en-tête : rien (touche prise). */
export const tablePrevCell: Command = (view) => {
  const h = here(view);
  if (!h) return false;
  if (h === "busy") return true;
  if (!h.c) return apply(view, headerCell(h.t, h.t.cols - 1));
  const e = prevCell(h.t, h.head);
  return e ? apply(view, e) : true;
};

/** Toutes les cellules de la ligne sont vides (rangée sans cellule comprise). */
const blankRow = (t: ParsedTable, row: number) => rowLine(t, row)!.cells.every((c) => c.from === c.to);

/**
 * Entrée : cellule du dessous ; dernière rangée : nouvelle rangée dessous,
 * même colonne ; dernière rangée du corps entièrement vide : retirée, curseur
 * sur la ligne vide sous le tableau.
 */
export const tableEnter: Command = (view) => {
  const h = here(view);
  if (!h) return false;
  if (h === "busy") return true;
  const { t, c } = h;
  if (!c) return apply(view, fromDelimDown(t));
  const last = rowCount(t) - 1;
  if (c.row < last) return apply(view, cellBelow(t, h.head)!);
  if (c.row >= 1 && blankRow(t, c.row)) return apply(view, leaveTable(view.state, t, c.row), "delete.table");
  const e = insertRow(t, c.row, "below", c.col);
  return e ? apply(view, e) : true;
};

/**
 * Retire la dernière rangée (vide) `row` et place le curseur sous le tableau :
 * sur la ligne vide qui le suit, ajoutée s'il n'y en a pas (fin du document,
 * ou texte collé dessous).
 */
function leaveTable(state: EditorState, t: ParsedTable, row: number): TableEdit {
  const line = rowLine(t, row)!;
  const del = deleteRow(t, row)!.changes[0]; // [fin de la ligne précédente, fin de la rangée]
  const doc = state.doc;
  const next = line.to < doc.length ? doc.lineAt(line.to + 1) : null;
  const gap = next !== null && next.text.trim() === "";
  const insert = gap ? "" : t.eol;
  // Après le changement : fin du tableau = `del.from` ; ligne vide juste après.
  const pos = del.from + t.eol.length;
  return { changes: [{ from: del.from, to: del.to, insert }], selection: { anchor: pos, head: pos } };
}

/** Maj+Entrée : `<br>` dans la cellule, à la place de la sélection (dans la même cellule). */
export const tableBreak: Command = (view) => {
  const h = here(view);
  if (!h) return false;
  if (h === "busy" || !h.c) return true; // délimitation : rien
  const { from, to } = view.state.selection.main;
  const z = zoneAt(h.t, from, to);
  if (!z) return true; // sélection sur plusieurs cellules : rien
  const { line } = z;
  const insert = cellInsert("\n", line.text.slice(0, from - line.from), line.text.slice(to - line.from));
  const pos = from + insert.length;
  return apply(view, { changes: [{ from, to, insert }], selection: { anchor: pos, head: pos } });
};

/** Alt+↑ / Alt+↓ : rangée du corps déplacée d'un cran ; en-tête ou bord du corps : rien (touche prise). */
const moveCmd =
  (dir: -1 | 1): Command =>
  (view) => {
    const h = here(view);
    if (!h) return false;
    if (h === "busy" || !h.c) return true;
    const e = moveRow(h.t, h.c.row, dir, h.head);
    return e ? apply(view, e) : true;
  };
export const tableRowUp = moveCmd(-1);
export const tableRowDown = moveCmd(1);

/** Raccourcis des tableaux (précédence la plus haute : avant l'Entrée du mode riche et le `defaultKeymap`). */
export const tableKeymap = Prec.highest(
  keymap.of([
    { key: "Tab", run: tableNextCell, shift: tablePrevCell },
    { key: "Enter", run: tableEnter, shift: tableBreak },
    { key: "Alt-ArrowUp", run: tableRowUp },
    { key: "Alt-ArrowDown", run: tableRowDown },
  ]),
);
