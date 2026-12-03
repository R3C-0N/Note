// Bloc exécutable depuis la barre (1.3.0, lot 7) : le langage doit être
// exécutable ET le bloc reconnu par Rust à l'identique (`run.rs`,
// `code_in_note` : clôtures et indentation en espaces seulement, pas de
// citation). Sinon Rust refuserait (« code absent de la note ») : le bouton
// Exécuter est caché plutôt que de promettre un lancement impossible
// (copier reste). Parité vérifiée des deux côtés sur les mêmes cas
// (`run-parity.json`, lu par vitest et par `src-tauri/tests/run_parity.rs`).
import type { EditorState } from "@codemirror/state";
import type { CodeFence } from "./fence";

const TAB_OR_QUOTE = /[\t>]/;
const LEADING_BLANKS = /^[ \t]*/;

/** Vrai si Exécuter peut être proposé pour `f` (voir l'en-tête). */
export function runnableFence(state: EditorState, f: CodeFence): boolean {
  if (!f.lang?.run) return false;
  const doc = state.doc;
  // Avant le marqueur d'ouverture : espaces et marqueurs de liste seulement.
  if (TAB_OR_QUOTE.test(doc.sliceString(f.openLine.from, f.openLine.from + f.indent))) return false;
  // Contenu et fermeture : Rust ne retire que des espaces (au plus `indent`).
  if (f.indent > 0) {
    const first = doc.lineAt(f.openLine.from).number + 1;
    const last = f.closeLine ? doc.lineAt(f.closeLine.from).number : doc.lineAt(f.bodyTo).number;
    for (let n = first; n <= last; n++) {
      if (LEADING_BLANKS.exec(doc.line(n).text)![0].slice(0, f.indent).includes("\t")) return false;
    }
  }
  return true;
}
