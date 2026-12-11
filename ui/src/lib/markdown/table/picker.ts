// Grille de taille de l'entrée « Tableau… » (lot 8) : composant Svelte monté à
// la demande dans `document.body`, près du curseur, retiré à la fermeture ou à
// la destruction de l'éditeur (registre commun aux fenêtres Mermaid,
// `MarkdownEditor.closeWindows` / `destroy`). Module chargé dynamiquement.
import type { EditorView } from "@codemirror/view";
import { mount, unmount } from "svelte";
import TableSizePicker from "../../../components/TableSizePicker.svelte";
import { registerWindow } from "../mermaid/registry";

/** Grille ouverte par éditeur (une seule à la fois). */
const opened = new WeakMap<EditorView, () => void>();

/** Rectangle (fenêtre) du curseur ; repli : coin haut gauche de l'éditeur (pas de mise en page, ex. jsdom). */
function caret(view: EditorView) {
  let c: { left: number; right: number; top: number; bottom: number } | null = null;
  try {
    c = view.coordsAtPos(view.state.selection.main.head);
  } catch {
    c = null;
  }
  if (c) return { left: c.left, right: c.right, top: c.top, bottom: c.bottom };
  const r = view.dom.getBoundingClientRect();
  return { left: r.left + 24, right: r.left + 24, top: r.top + 24, bottom: r.top + 24 };
}

/**
 * Ouvre la grille pour `view` ; `onPick(rows, cols)` après la fermeture.
 * Renvoie la fermeture, ou `null` (éditeur détruit, grille déjà ouverte).
 */
export function openTablePicker(view: EditorView, onPick: (rows: number, cols: number) => void): (() => void) | null {
  if (opened.has(view)) return null;
  let inst: ReturnType<typeof mount> | null = null;
  let closed = false;
  let unregister: (() => void) | false = false;
  const close = () => {
    if (closed) return;
    closed = true;
    opened.delete(view);
    if (unregister) unregister();
    if (inst) void unmount(inst);
  };
  unregister = registerWindow(view, close);
  if (!unregister) return null;
  opened.set(view, close);
  inst = mount(TableSizePicker, {
    target: document.body,
    props: {
      anchor: caret(view),
      onPick: (rows: number, cols: number) => {
        close();
        if (view.dom.isConnected) onPick(rows, cols);
      },
      onClose: () => {
        close();
        if (view.dom.isConnected) view.focus();
      },
    },
  });
  return close;
}
