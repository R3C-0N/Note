// Insertion d'un tableau vide (lot 8, entrée « Tableau… » des sélecteurs).
import { isolateHistory } from "@codemirror/commands";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { buildTable } from "./edit";

/**
 * Tableau vide de `rows` lignes (EN-TÊTE COMPRIS, voir `buildTable`) et `cols`
 * colonnes, inséré au curseur, comme un diagramme (`insertBlockSpec`) : sur la
 * ligne courante si elle est vide, sinon sous elle. Règle du tableau (GFM) :
 * - au-dessus, une ligne vide le sépare du texte qui précède (sinon ce texte
 *   ne serait pas suivi d'un tableau reconnu) ;
 * - en dessous, une ligne vide le sépare de la suite (sinon la ligne suivante
 *   deviendrait une rangée) ; en fin de document, une ligne vide est ajoutée
 *   (de quoi sortir du tableau par ↓).
 * Curseur dans la première cellule de l'en-tête. Une seule transaction, isolée
 * dans l'historique (un Ctrl+Z la retire), événement `input.table` (la garde
 * des cellules ne la corrige pas).
 */
export function insertTableSpec(state: EditorState, rows: number, cols: number): TransactionSpec {
  const doc = state.doc;
  const line = doc.lineAt(state.selection.main.head);
  const blank = (n: number) => doc.line(n).text.trim() === "";
  const empty = line.text.trim() === "";
  const from = empty ? line.from : line.to;
  const to = line.to;
  const before = empty ? (line.number > 1 && !blank(line.number - 1) ? "\n" : "") : "\n\n";
  const atEnd = to === doc.length;
  const after = atEnd || !blank(line.number + 1) ? "\n" : "";
  const { text, cursor } = buildTable(rows, cols);
  const start = from + before.length;
  return {
    changes: { from, to, insert: before + text + after },
    selection: { anchor: start + cursor },
    scrollIntoView: true,
    userEvent: "input.table",
    annotations: isolateHistory.of("full"),
  };
}
