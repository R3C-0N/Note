// Fenêtres Mermaid (édition code | aperçu, zoom plein écran, galerie de modèles) :
// composants Svelte montés à la demande dans `document.body` (`mount`), retirés
// à la fermeture (`unmount`) ou à la destruction de l'éditeur qui les a ouvertes
// (voir `registry.ts`). Module chargé dynamiquement par l'extension.
import type { EditorView } from "@codemirror/view";
import { type Component, mount, unmount } from "svelte";
import MermaidEditor from "../../../components/mermaid/MermaidEditor.svelte";
import MermaidGallery from "../../../components/mermaid/MermaidGallery.svelte";
import MermaidViewer from "../../../components/mermaid/MermaidViewer.svelte";
import { findMermaidBlocks, insertBlockSpec, locateBlock, mermaidBlockAt, replaceBlockCode } from "./blocks";
import { inCodeOrHtml } from "../format";
import { registerWindow } from "./registry";
import type { MermaidTemplate } from "./templates";

/**
 * Monte `Comp` dans le body pour l'éditeur `view` ; renvoie sa fermeture (une
 * seule fois), ou `null` si l'éditeur est déjà détruit. `beforeClose` : appelé
 * avec les exports du composant avant le démontage (frappes en attente).
 */
function open<P extends Record<string, any>, E extends Record<string, any>>(
  view: EditorView,
  Comp: Component<P, E>,
  props: (close: () => void) => P,
  beforeClose?: (exports: E) => void,
): (() => void) | null {
  const prev = document.activeElement as HTMLElement | null;
  let inst: E | null = null;
  let closed = false;
  let unregister: (() => void) | false = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (unregister) unregister();
    if (inst) {
      beforeClose?.(inst);
      void unmount(inst);
    }
    if (prev?.isConnected) prev.focus?.();
  };
  unregister = registerWindow(view, close);
  if (!unregister) return null;
  inst = mount(Comp, { target: document.body, props: props(close) });
  return close;
}

const alive = (view: EditorView) => view.dom.isConnected;

/**
 * Fenêtre ✎ du bloc Mermaid qui contient `pos` : code à gauche, aperçu en
 * direct à droite. Chaque modification (après une courte pause) réécrit le
 * bloc dans le document. Le bloc est retrouvé à chaque écriture d'après son
 * dernier code connu (le document a pu changer entre-temps).
 */
export function openMermaidEditor(view: EditorView, pos: number): void {
  const b = mermaidBlockAt(view.state, pos);
  if (!b) return;
  let last = b.code;
  let near = b.from;
  open(
    view,
    MermaidEditor,
    (close) => ({
      code: b.code,
      readOnly: view.state.readOnly,
      /** `false` : bloc introuvable (page fermée, bloc supprimé ou modifié ailleurs). */
      onChange: (code: string): boolean => {
        if (!alive(view) || view.state.readOnly) return false;
        const cur = locateBlock(findMermaidBlocks(view.state), near, last);
        if (!cur) return false;
        const spec = replaceBlockCode(view.state, cur, code);
        if (spec) view.dispatch({ ...spec, userEvent: "input.mermaid" });
        last = code;
        near = cur.from;
        return true;
      },
      onClose: () => {
        close();
        if (alive(view)) view.focus();
      },
    }),
    // Éditeur détruit pendant la saisie : dernières frappes poussées d'abord.
    (ex) => ex.flush(),
  );
}

/** Zoom / plein écran (glisser pour déplacer, molette pour zoomer). */
export function openMermaidViewer(view: EditorView, code: string): void {
  open(view, MermaidViewer, (close) => ({ code, onClose: close }));
}

/**
 * Galerie de modèles : le modèle choisi est inséré au curseur de `view` (sur la
 * ligne courante si elle est vide, sinon dessous).
 */
export function openMermaidGallery(view: EditorView): void {
  open(view, MermaidGallery, (close) => ({
    onPick: (t: MermaidTemplate) => {
      close();
      // Curseur passé entre-temps dans un bloc de code ou HTML : rien (le diagramme finirait dedans).
      if (!alive(view) || view.state.readOnly || inCodeOrHtml(view.state)) return;
      view.dispatch(insertBlockSpec(view.state, t.code).spec);
      view.focus();
    },
    onClose: () => {
      close();
      if (alive(view)) view.focus();
    },
  }));
}
