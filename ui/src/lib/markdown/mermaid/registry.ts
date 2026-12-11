// Fenêtres Mermaid ouvertes par un éditeur (✎, plein écran, galerie) : fermées
// quand l'éditeur est détruit (Ctrl+W, changement d'onglet), pour ne pas
// laisser de fenêtre orpheline qui écrirait dans une vue morte. Module léger,
// importé statiquement par l'éditeur (les fenêtres, elles, sont chargées à la
// demande).
import type { EditorView } from "@codemirror/view";

const open = new WeakMap<EditorView, Set<() => void>>();
const dead = new WeakSet<EditorView>();

/**
 * Enregistre la fermeture d'une fenêtre ouverte pour `view` ; renvoie la
 * fonction de désinscription. Éditeur déjà détruit : `false` (ne pas ouvrir).
 */
export function registerWindow(view: EditorView, close: () => void): (() => void) | false {
  if (dead.has(view) || !view.dom.isConnected) return false;
  let set = open.get(view);
  if (!set) open.set(view, (set = new Set()));
  set.add(close);
  return () => void set.delete(close);
}

/**
 * Ferme les fenêtres de `view` (chacune pousse ses frappes en attente dans le
 * document, la vue est encore vivante) ; aucune ne s'ouvrira plus pour elle.
 */
export function closeWindows(view: EditorView): void {
  dead.add(view);
  const set = open.get(view);
  if (!set) return;
  open.delete(view);
  for (const close of [...set]) close();
}

/** Nombre de fenêtres ouvertes pour `view` (tests). */
export function openWindowCount(view: EditorView): number {
  return open.get(view)?.size ?? 0;
}
