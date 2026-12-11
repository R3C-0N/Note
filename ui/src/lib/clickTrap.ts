// Piège à `click` après un glisser à la souris (arbre : treeDrag.svelte.ts ;
// onglets : tabDrag.svelte.ts).

/** Délai de secours après le relâché : aucun `click` ne suit (relâché hors de l'élément de départ). */
export const CLICK_TRAP_MS = 300;

/**
 * Le `click` qui suit un glisser (relâché, Échap, perte du focus) ne doit pas
 * agir sur l'élément de départ (ouvrir, replier, activer). `buttonDown` : le
 * bouton est encore enfoncé (Échap, `blur`), le piège attend le prochain
 * `pointerup` puis le `click` qui le suit. Retiré au premier `click`, au
 * prochain `pointerdown` (nouvel appui : son clic est légitime) ou
 * CLICK_TRAP_MS après le relâché (aucun clic ne suit : relâché hors de
 * l'élément de départ).
 */
export function swallowClick(buttonDown: boolean) {
  let t: ReturnType<typeof setTimeout> | undefined;
  const stop = (ev: Event) => {
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
    done();
  };
  const released = () => {
    window.removeEventListener("pointerup", released, true);
    clearTimeout(t);
    t = setTimeout(done, CLICK_TRAP_MS);
  };
  const done = () => {
    window.removeEventListener("click", stop, true);
    window.removeEventListener("pointerup", released, true);
    window.removeEventListener("pointerdown", done, true);
    clearTimeout(t);
  };
  window.addEventListener("click", stop, true);
  window.addEventListener("pointerdown", done, true);
  if (buttonDown) window.addEventListener("pointerup", released, true);
  else released();
}
