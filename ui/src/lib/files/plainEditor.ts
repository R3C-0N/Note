// Éditeur de texte brut des `.txt` ouverts hors espace (mode fichier simple,
// décisions du 16/12/2026 § 4) : CodeMirror sans langage, sans décoration ni
// mise en forme. Historique, retour à la ligne, caractères spéciaux visibles.
// Même contrat que `MarkdownEditor` pour la fenêtre « Fichiers » : texte en
// LF (Rust remet la fin de ligne du fichier), `setText` hors historique.
import { history, historyKeymap, isolateHistory } from "@codemirror/commands";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import { EditorView, highlightSpecialChars, keymap, placeholder } from "@codemirror/view";
import { editorDefaultKeymap, minimalChange } from "../markdown/editor";

export interface PlainEditorOptions {
  doc: string;
  readOnly?: boolean;
  spellcheck: boolean;
  lang: string;
  /** Texte modifié par l'utilisateur (jamais pour `setText`). */
  onChange: (text: string) => void;
}

/** Transaction venue de `setText` : pas une frappe. */
const EXTERNAL = "files.external";

export class PlainEditor {
  readonly view: EditorView;
  private readonly roC = new Compartment();
  private readonly attrC = new Compartment();
  private opts: PlainEditorOptions;

  constructor(parent: HTMLElement, opts: PlainEditorOptions) {
    this.opts = opts;
    this.view = new EditorView({
      parent,
      state: EditorState.create({
        doc: opts.doc,
        extensions: [
          history(),
          keymap.of([...editorDefaultKeymap, ...historyKeymap]),
          highlightSpecialChars(),
          EditorView.lineWrapping,
          placeholder("Commencez à écrire…"),
          EditorView.editorAttributes.of({ class: "cm-mode-plain" }),
          this.roC.of(PlainEditor.roExt(!!opts.readOnly)),
          this.attrC.of(PlainEditor.attrExt(opts.spellcheck, opts.lang)),
          EditorView.updateListener.of((u) => {
            if (u.docChanged && !u.transactions.some((tr) => tr.isUserEvent(EXTERNAL))) this.opts.onChange(this.lfText);
          }),
        ],
      }),
    });
  }

  private static roExt(ro: boolean) {
    return [EditorState.readOnly.of(ro), EditorView.editable.of(!ro)];
  }

  private static attrExt(spellcheck: boolean, lang: string) {
    return EditorView.contentAttributes.of({ spellcheck: spellcheck ? "true" : "false", lang, "aria-label": "Contenu du fichier" });
  }

  /** Texte courant (LF). */
  get lfText(): string {
    return this.view.state.doc.toString();
  }

  /** Remplace le texte (rechargement depuis le disque) hors historique, sans `onChange`. */
  setText(text: string): void {
    const change = minimalChange(this.lfText, text.replace(/\r\n?/g, "\n"));
    if (!change) return;
    this.view.dispatch({ changes: change, userEvent: EXTERNAL, annotations: Transaction.addToHistory.of(false) });
  }

  setReadOnly(ro: boolean): void {
    this.view.dispatch({ effects: this.roC.reconfigure(PlainEditor.roExt(ro)) });
  }

  /** Insère au curseur en une étape d'annulation ; `false` en lecture seule. */
  insertAtCursor(text: string): boolean {
    const body = text.replace(/\r\n?/g, "\n");
    if (!body || this.view.state.readOnly) return false;
    const at = this.view.state.selection.main.to;
    this.view.dispatch({
      changes: { from: at, insert: body },
      selection: { anchor: at + body.length },
      scrollIntoView: true,
      userEvent: "ai.insert",
      annotations: isolateHistory.of("full"),
    });
    return true;
  }

  selection(): { from: number; to: number } {
    const r = this.view.state.selection.main;
    return { from: r.from, to: r.to };
  }

  focus(): void {
    this.view.focus();
  }

  destroy(): void {
    this.view.destroy();
  }
}
