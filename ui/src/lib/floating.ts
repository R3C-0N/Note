// Panneaux flottants ancrés à un élément (sélecteur d'icône ouvert depuis l'arbre) :
// placement pur, testé. Le panneau est rendu hors de la barre latérale
// (`position: fixed`, racine Svelte à part dans `document.body`) : ni rogné par
// le défilement de l'arbre ni par le repli du panneau.

export const FLOAT_GAP = 6; // px entre l'ancre et le panneau
export const FLOAT_MARGIN = 8; // px minimum au bord de la fenêtre

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type FloatSide = "below" | "above" | "right";

/**
 * Coin haut gauche du panneau : sous l'ancre, calé sur son bord gauche (comme
 * avant) ; sinon au-dessus ; sinon (fenêtre trop basse) à droite de l'ancre,
 * aligné sur son haut. Toujours entièrement dans la fenêtre si sa taille le permet
 * (sinon calé en haut à gauche).
 */
export function placeFloating(a: Box, size: { width: number; height: number }, view: { width: number; height: number }): { x: number; y: number; side: FloatSide } {
  const m = FLOAT_MARGIN;
  const clampX = (x: number) => Math.max(m, Math.min(x, view.width - m - size.width));
  const clampY = (y: number) => Math.max(m, Math.min(y, view.height - m - size.height));
  const below = a.bottom + FLOAT_GAP;
  if (below + size.height <= view.height - m) return { x: clampX(a.left), y: below, side: "below" };
  const above = a.top - FLOAT_GAP - size.height;
  if (above >= m) return { x: clampX(a.left), y: above, side: "above" };
  return { x: clampX(a.right + FLOAT_GAP), y: clampY(a.top), side: "right" };
}

/** Un panneau flottant ancré est ouvert (l'infobulle des noms tronqués s'efface devant lui). */
export function floatingOpen(doc: Document = document): boolean {
  return !!doc.querySelector("[data-floating]");
}
