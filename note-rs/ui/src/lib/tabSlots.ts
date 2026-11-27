// Réordonnancement des onglets par glisser : géométrie pure (testée). Les
// positions sont en coordonnées du CONTENU de la barre (offsetLeft : le
// défilement horizontal n'y change rien).

/** Emplacement d'un onglet réel dans la barre, mesuré au début du glisser. */
export interface Slot {
  left: number;
  width: number;
}

/** Écart entre deux onglets voisins (le `gap` de la barre), mesuré sur les emplacements. */
export function gapOf(slots: readonly Slot[], fallback = 4): number {
  if (slots.length < 2) return fallback;
  const g = slots[1].left - (slots[0].left + slots[0].width);
  return Number.isFinite(g) && g >= 0 ? g : fallback;
}

/**
 * Décalage horizontal de l'onglet tenu, borné au contenu de la barre : il ne
 * sort ni avant le premier onglet ni après le dernier.
 */
export function clampDx(slots: readonly Slot[], from: number, dx: number): number {
  const s = slots[from];
  if (!s || !slots.length) return 0;
  const min = slots[0].left - s.left;
  const last = slots[slots.length - 1];
  const max = last.left + last.width - (s.left + s.width);
  return Math.max(min, Math.min(max, dx));
}

/**
 * Position visée (index dans la liste finale) pour l'onglet `from` décalé de
 * `dx` : nombre d'autres onglets dont le milieu est à gauche du milieu de
 * l'onglet tenu (ou au même point, pour un onglet situé après lui).
 */
export function targetIndex(slots: readonly Slot[], from: number, dx: number): number {
  const s = slots[from];
  if (!s) return from;
  const mid = s.left + dx + s.width / 2;
  let to = 0;
  slots.forEach((o, i) => {
    const m = o.left + o.width / 2;
    // Égalité comptée vers l'extérieur : l'onglet tenu, borné au bout de la
    // barre, atteint bien la première et la dernière place (largeurs égales).
    if (i > from ? m <= mid : i < from && m < mid) to++;
  });
  return to;
}

/**
 * Décalage d'un AUTRE onglet `i` pendant que `from` vise `to` : les onglets
 * entre les deux s'écartent d'un pas (largeur de l'onglet tenu + écart) pour
 * lui faire la place. 0 pour l'onglet tenu lui-même (il suit le pointeur).
 */
export function shiftOf(i: number, from: number, to: number, step: number): number {
  if (i === from) return 0;
  if (from < to && i > from && i <= to) return -step;
  if (to < from && i >= to && i < from) return step;
  return 0;
}
