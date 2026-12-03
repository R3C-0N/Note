// Entrée dans un bloc ``` (1.3.0, relecture du lot 1) : comportement
// prévisible, le même pour tous les langages (chargés ou non).
// - `codeIndent` (indentService) : la nouvelle ligne reprend l'indentation
//   de la ligne coupée, sans règle du langage (Python à 4 espaces ne passe
//   pas à 2, JavaScript n'ajoute pas d'indentation de continuation). Pour
//   Entrée seulement (coupure simulée) : les autres commandes
//   d'indentation gardent celles du langage.
// - `codeQuoteEnter` : bloc dans une citation (`> ```py`) : la nouvelle
//   ligne reprend aussi le préfixe `>` (et l'indentation de liste) jusqu'à
//   la colonne de la clôture, sinon le bloc et la citation se fermeraient.
//   Hors citation, rien : Entrée habituelle + `codeIndent`.
//   Aussi en fin de ligne d'ouverture citée (`> ```py|`).
// Sinon, les lignes de clôture et les blocs Mermaid gardent le comportement
// habituel.
import { indentService } from "@codemirror/language";
import { type EditorState, type Extension, Prec, countColumn } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";
import { fencedCodeAt } from "../inline";

const FENCE = /(`{3,}|~{3,})\s*(\S*)/;

/** Ligne de CONTENU d'un bloc ``` (hors clôtures et Mermaid) contenant `pos`, avec la colonne de la clôture. */
function contentLine(state: EditorState, pos: number, openEnd = false): { fenceCol: number; quoted: boolean } | null {
  const f = fencedCodeAt(state, pos);
  if (!f) return null;
  const line = state.doc.lineAt(pos);
  // `openEnd` : aussi en FIN de ligne d'ouverture d'un bloc fermé (la ligne créée est du contenu).
  const atOpenEnd = openEnd && line.number === f.openLine.number && pos === line.to && !!f.closeLine;
  if ((line.number <= f.openLine.number && !atOpenEnd) || (f.closeLine && line.number >= f.closeLine.number)) return null;
  const m = FENCE.exec(f.openLine.text);
  if (!m || m[2].toLowerCase() === "mermaid") return null;
  const before = f.openLine.text.slice(0, m.index);
  return { fenceCol: m.index, quoted: before.includes(">") };
}

export const codeIndent = indentService.of((cx, pos) => {
  if (cx.simulatedBreak !== pos || !contentLine(cx.state, pos)) return undefined;
  const line = cx.lineAt(pos, -1);
  return countColumn(/^[ \t]*/.exec(line.text)![0], cx.state.tabSize);
});

export function codeQuoteEnter(view: EditorView): boolean {
  const { state } = view;
  const r = state.selection.main;
  if (state.readOnly || state.selection.ranges.length > 1 || !r.empty) return false;
  const c = contentLine(state, r.head, true);
  if (!c?.quoted) return false;
  const line = state.doc.lineAt(r.head);
  const upto = line.text.slice(0, r.head - line.from);
  let container = upto.slice(0, c.fenceCol);
  if (!/^[ \t>]*$/.test(container)) container = /^[ \t>]*/.exec(upto)![0];
  const indent = /^[ \t]*/.exec(upto.slice(container.length))![0];
  const insert = state.lineBreak + container + indent;
  view.dispatch({ changes: { from: r.head, insert }, selection: { anchor: r.head + insert.length }, userEvent: "input", scrollIntoView: true });
  return true;
}

/** À placer AVANT `markdown()` (même précédence que son clavier, déclaré après). */
export const codeEnter: Extension = [codeIndent, Prec.high(keymap.of([{ key: "Enter", run: codeQuoteEnter }]))];
