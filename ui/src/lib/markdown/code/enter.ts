// Entrée dans un bloc ``` (1.3.0, relectures du lot 1 et du lot 2) :
// comportement prévisible, le même pour tous les langages (chargés ou non).
// - La nouvelle ligne recopie LITTÉRALEMENT le début de la ligne coupée :
//   préfixe de conteneur jusqu'à la colonne de la clôture (`> `, retrait de
//   liste) puis indentation du code (espaces ou tabulations, telles
//   quelles). Aucune règle du langage (Python à 4 espaces ne passe pas à 2,
//   JavaScript n'ajoute pas d'indentation de continuation) ; dans une
//   citation, le bloc et la citation ne se ferment pas.
// - Comme `insertNewlineAndIndent` : la sélection est remplacée, les espaces
//   qui suivent le curseur sont retirés, une ligne blanche jusqu'au curseur
//   est coupée au début de son indentation. Chaque plage est traitée
//   (multi-curseurs) ; si l'une n'est pas dans le contenu d'un bloc ```,
//   Entrée habituelle pour toutes.
// - Aussi en fin de ligne d'ouverture d'un bloc fermé (`> ```py|`,
//   `- ```py|` : marqueur de liste remplacé par des espaces) ;
//   sinon, les lignes de clôture et les blocs Mermaid gardent le
//   comportement habituel.
import { EditorSelection, type EditorState, type Extension, Prec } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";
import { fencedCodeAt } from "../inline";
import { fenceAt } from "./fence";

/**
 * Colonne de la clôture du bloc ``` dont `pos` est sur une ligne de contenu
 * (ou en fin de ligne d'ouverture : `open`), sinon null. La clôture est lue
 * dans l'arbre syntaxique (`fenceAt` : premier `CodeMark` de la ligne
 * d'ouverture, jamais un ``` trouvé plus loin dans l'info) ; bloc Mermaid
 * (`isMermaidInfo`, casse exacte comme le rendu) : null.
 */
function fenceColumn(state: EditorState, pos: number): { col: number; open: boolean } | null {
  const f = fenceAt(state, pos);
  if (!f) return null;
  const line = state.doc.lineAt(pos);
  const atOpenEnd = line.from === f.openLine.from && pos === line.to && !!f.closeLine;
  if ((line.from <= f.openLine.from && !atOpenEnd) || (f.closeLine && line.from >= f.closeLine.from)) return null;
  return { col: f.indent, open: atOpenEnd };
}

export function codeBlockEnter(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const ranges = state.selection.ranges;
  const cols = ranges.map((r) => {
    const col = fenceColumn(state, r.from);
    // Sélection sur plusieurs lignes : seulement dans un même bloc.
    return col !== null && (r.empty || fencedCodeAt(state, r.to)?.from === fencedCodeAt(state, r.from)?.from) ? col : null;
  });
  if (cols.some((c) => c === null)) return false;
  let i = 0;
  const tr = state.changeByRange((r) => {
    const { col: fenceCol, open } = cols[i++]!;
    const line = state.doc.lineAt(r.from);
    const before = line.text.slice(0, r.from - line.from);
    let container = before.slice(0, fenceCol);
    // Ligne d'ouverture dans une liste (`- ```py`, `1. ```py`, `> - ```py`) :
    // le marqueur de liste devient des espaces (la nouvelle ligne reste dans
    // l'élément) ; les `>` de citation sont gardés.
    if (open) container = container.replace(/[^ \t>]/g, " ");
    else if (!/^[ \t>]*$/.test(container)) container = /^[ \t>]*/.exec(before)![0];
    const indent = /^[ \t]*/.exec(before.slice(container.length))![0];
    let from = r.from;
    let to = r.to;
    const end = state.doc.lineAt(to);
    while (to < end.to && /[ \t]/.test(end.text[to - end.from])) to++;
    // Ligne blanche jusqu'au curseur : coupée au début de l'indentation (rien de blanc laissé derrière).
    if (from > line.from + container.length && !/\S/.test(before.slice(container.length))) from = line.from + container.length;
    const insert = state.lineBreak + container + indent;
    return { changes: { from, to, insert }, range: EditorSelection.cursor(from + insert.length) };
  });
  view.dispatch(state.update(tr, { userEvent: "input", scrollIntoView: true }));
  return true;
}

/** À placer AVANT `markdown()` (même précédence que son clavier, déclaré après). */
export const codeEnter: Extension = Prec.high(keymap.of([{ key: "Enter", run: codeBlockEnter }]));
