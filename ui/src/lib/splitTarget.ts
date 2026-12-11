// Cible d'un onglet glissé hors de sa barre (vue scindée, décisions du 27/11,
// § 6) : géométrie pure, testée. À partir des rectangles des zones et de leurs
// barres d'onglets (coordonnées de la fenêtre) et du pointeur, dit où l'onglet
// serait déposé :
// - sur la barre d'onglets d'une zone, à tel index (les onglets s'écartent) ;
// - sur le bord gauche ou droit d'une zone (nouvelle colonne, aperçu fantôme) ;
// - au centre d'une zone (ajouté au bout de ses onglets) ;
// - refusé (curseur de refus) : seule colonne de la zone source déposée sur son
//   propre bord, nouvelle colonne qui ne tiendrait pas, 8 zones déjà ouvertes.
// `null` : hors des zones, hors de la partie visible de la rangée (elle défile
// quand les zones ne tiennent pas), ou centre de la zone source (l'onglet revient).
// Chaque zone est rognée à sa partie visible (bords comptés sur celle-ci).
// Page glissée depuis l'arbre (lot 7) : `source` -1, rien ne se ferme ; la
// barre et le centre de toute zone sont des cibles.

import { MAX_GROUPS, zonesNeed } from "./layout";

export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface ZoneGeom {
  /** Rectangle de la zone (barre comprise). */
  zone: Box;
  /** Rectangle de l'en-tête de la zone (barre d'onglets, « + », espace vide). */
  bar: Box;
  /**
   * Milieux (x) des onglets de la barre, dans l'ordre, SANS l'onglet tenu
   * (positions de mise en page : les écartements du glisser n'y entrent pas).
   */
  mids: number[];
}

export type Side = "left" | "right";

export type SplitTarget =
  | { kind: "bar"; group: number; index: number }
  | { kind: "edge"; group: number; side: Side }
  | { kind: "center"; group: number }
  | { kind: "refuse"; group: number; reason: "self" | "narrow" | "max" };

/** Part de la largeur d'une zone qui compte comme bord (de chaque côté)… */
export const EDGE_SHARE = 0.25;
/** … au plus ce nombre de px. */
export const EDGE_MAX_PX = 120;
/** Tolérance verticale (px) autour de la barre : un léger écart ne la quitte pas. */
export const BAR_SLOP = 8;

export interface SplitQuery {
  x: number;
  y: number;
  zones: readonly ZoneGeom[];
  /** Index de la zone d'où vient l'onglet ; -1 : page glissée depuis l'arbre (aucune zone source). */
  source: number;
  /** Nombre d'onglets de la zone source (onglet tenu compris) ; sans zone source, `Infinity`. */
  sourceCount: number;
  /** Largeur (px) disponible pour la rangée de zones, panneau latéral replié (`layout.rowRoom`). */
  rowWidth: number;
  /** Partie visible de la rangée de zones (fenêtre) ; absente : tout est visible. */
  view?: Box;
}

const inX = (b: Box, x: number) => x >= b.left && x < b.right;

/** Largeur (px) de la bande de bord d'une zone de `width` px. */
export const edgeBand = (width: number): number => Math.min(EDGE_MAX_PX, Math.max(0, width) * EDGE_SHARE);

/** Index d'insertion dans une barre : nombre d'onglets dont le milieu est à gauche du pointeur. */
export function insertIndex(mids: readonly number[], x: number): number {
  let n = 0;
  for (const m of mids) if (m < x) n++;
  return n;
}

/** Partie de `b` visible dans `view` (horizontalement) ; `null` si rien n'est visible. */
function clip(b: Box, view: Box | undefined): Box | null {
  if (!view) return b;
  const left = Math.max(b.left, view.left);
  const right = Math.min(b.right, view.right);
  return right > left ? { ...b, left, right } : null;
}

export function splitTarget(q: SplitQuery): SplitTarget | null {
  const v = q.view;
  if (v && (q.x < v.left || q.x >= v.right || q.y < v.top - BAR_SLOP || q.y >= v.bottom)) return null;
  let gi = -1;
  let zr: Box | null = null;
  for (let i = 0; i < q.zones.length; i++) {
    const c = clip(q.zones[i].zone, v);
    if (c && inX(c, q.x) && q.y >= c.top - BAR_SLOP && q.y < c.bottom) {
      gi = i;
      zr = c;
      break;
    }
  }
  if (gi < 0 || !zr) return null;
  const z = q.zones[gi];
  if (q.y < z.bar.bottom + BAR_SLOP) return { kind: "bar", group: gi, index: insertIndex(z.mids, q.x) };
  const band = edgeBand(zr.right - zr.left);
  const side: Side | null = q.x < zr.left + band ? "left" : q.x >= zr.right - band ? "right" : null;
  if (!side) return gi === q.source ? null : { kind: "center", group: gi };
  // Nouvelle colonne.
  const moved = q.sourceCount <= 1; // la zone source, vidée, se fermera
  if (gi === q.source && moved) return { kind: "refuse", group: gi, reason: "self" };
  const n = q.zones.length;
  if (n - (moved ? 1 : 0) >= MAX_GROUPS) return { kind: "refuse", group: gi, reason: "max" };
  const after = n + 1 - (moved ? 1 : 0);
  if (after > n && zonesNeed(after) > q.rowWidth) return { kind: "refuse", group: gi, reason: "narrow" };
  return { kind: "edge", group: gi, side };
}
