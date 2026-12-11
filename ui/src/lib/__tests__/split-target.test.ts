// Cible d'un onglet glissé hors de sa barre (vue scindée) : géométrie pure.
import { describe, expect, it } from "vitest";
import { MAX_GROUPS, zonesNeed } from "../layout";
import { BAR_SLOP, EDGE_MAX_PX, type ZoneGeom, edgeBand, insertIndex, splitTarget } from "../splitTarget";

/** Zone de `left` à `left + width`, barre de 0 à 40 px, zone jusqu'à 800 px ; onglets aux milieux `mids`. */
function zone(left: number, width: number, mids: number[] = []): ZoneGeom {
  return { zone: { left, right: left + width, top: 0, bottom: 800 }, bar: { left, right: left + width, top: 0, bottom: 40 }, mids };
}

// Deux zones de 600 px (écart de 8 px), rangée de 1208 px.
const two = [zone(0, 600, [60, 180]), zone(608, 600, [668, 788, 908])];
const q = (x: number, y: number, over: Partial<Parameters<typeof splitTarget>[0]> = {}) =>
  splitTarget({ x, y, zones: two, source: 0, sourceCount: 2, rowWidth: 1208, ...over });

describe("splitTarget", () => {
  it("bande de bord : 25 % de la largeur, 120 px au plus", () => {
    expect(edgeBand(400)).toBe(100);
    expect(edgeBand(1000)).toBe(EDGE_MAX_PX);
    expect(edgeBand(-5)).toBe(0);
  });

  it("index d'insertion : onglets dont le milieu est à gauche du pointeur", () => {
    expect(insertIndex([668, 788, 908], 600)).toBe(0);
    expect(insertIndex([668, 788, 908], 700)).toBe(1);
    expect(insertIndex([668, 788, 908], 2000)).toBe(3);
    expect(insertIndex([], 10)).toBe(0);
  });

  it("barre d'une autre zone, à tel index (tolérance verticale comprise)", () => {
    expect(q(800, 20)).toEqual({ kind: "bar", group: 1, index: 2 });
    expect(q(610, 40 + BAR_SLOP - 1)).toEqual({ kind: "bar", group: 1, index: 0 });
    expect(q(1200, -BAR_SLOP + 1)).toEqual({ kind: "bar", group: 1, index: 3 });
  });

  it("barre de la zone source : retour au réordonnancement", () => {
    expect(q(100, 20)).toEqual({ kind: "bar", group: 0, index: 1 });
  });

  it("bords gauche et droit d'une zone : nouvelle colonne", () => {
    expect(q(608 + 119, 300)).toEqual({ kind: "edge", group: 1, side: "left" });
    expect(q(1208 - 100, 300)).toEqual({ kind: "edge", group: 1, side: "right" });
    // Zone source avec plusieurs onglets : l'onglet peut partir à côté d'elle.
    expect(q(10, 300)).toEqual({ kind: "edge", group: 0, side: "left" });
  });

  it("centre d'une autre zone : ajout ; centre de la zone source : aucune cible (retour)", () => {
    expect(q(900, 300)).toEqual({ kind: "center", group: 1 });
    expect(q(300, 300)).toBeNull();
  });

  it("hors des zones (panneau latéral, sous les zones, écart entre deux zones) : aucune cible", () => {
    expect(q(-20, 300)).toBeNull();
    expect(q(300, 900)).toBeNull();
    expect(q(604, 300)).toBeNull();
  });

  it("refus : seule colonne de la zone source déposée sur son propre bord", () => {
    expect(q(10, 300, { sourceCount: 1 })).toEqual({ kind: "refuse", group: 0, reason: "self" });
    expect(q(590, 300, { sourceCount: 1 })).toEqual({ kind: "refuse", group: 0, reason: "self" });
    // Seul onglet, vers le bord d'une AUTRE zone : permis (la zone source se ferme, autant de zones).
    expect(q(1200, 300, { sourceCount: 1, rowWidth: zonesNeed(2) })).toEqual({ kind: "edge", group: 1, side: "right" });
  });

  it("refus : la nouvelle colonne ne tiendrait pas (320 px par zone)", () => {
    expect(q(1200, 300, { rowWidth: zonesNeed(3) - 1 })).toEqual({ kind: "refuse", group: 1, reason: "narrow" });
    expect(q(1200, 300, { rowWidth: zonesNeed(3) })).toEqual({ kind: "edge", group: 1, side: "right" });
    // Le centre et les barres restent permis.
    expect(q(900, 300, { rowWidth: 100 })).toEqual({ kind: "center", group: 1 });
  });

  it("refus : 8 zones déjà ouvertes", () => {
    const eight = Array.from({ length: MAX_GROUPS }, (_, i) => zone(i * 400, 392));
    const t = splitTarget({ x: 400 + 5, y: 300, zones: eight, source: 0, sourceCount: 3, rowWidth: 10_000 });
    expect(t).toEqual({ kind: "refuse", group: 1, reason: "max" });
    expect(splitTarget({ x: 400 + 196, y: 300, zones: eight, source: 0, sourceCount: 3, rowWidth: 10_000 })).toEqual({ kind: "center", group: 1 });
    // Seul onglet de sa zone : elle se ferme, le total reste 8 : permis.
    expect(splitTarget({ x: 400 + 5, y: 300, zones: eight, source: 0, sourceCount: 1, rowWidth: 10_000 })).toEqual({ kind: "edge", group: 1, side: "left" });
  });

  it("rangée qui défile : hors de sa partie visible, aucune cible ; zones rognées à leur partie visible", () => {
    // Partie visible : 300 → 900 (la zone 0 est à moitié cachée à gauche, la zone 1 à droite).
    const view = { left: 300, right: 900, top: 0, bottom: 800 };
    expect(q(100, 300, { view })).toBeNull(); // zone 0, partie cachée
    expect(q(1000, 300, { view })).toBeNull(); // zone 1, partie cachée
    expect(q(1000, 20, { view })).toBeNull(); // barre cachée aussi
    expect(q(500, 900, { view })).toBeNull(); // sous la rangée
    // Zone 0 visible de 300 à 600 (300 px) : bande de bord 75 px, comptée sur la partie visible.
    expect(q(310, 300, { view })).toEqual({ kind: "edge", group: 0, side: "left" });
    expect(q(380, 300, { view })).toBeNull(); // centre de la zone source
    expect(q(530, 300, { view })).toEqual({ kind: "edge", group: 0, side: "right" });
    // Zone 1 visible de 608 à 900 : son bord droit visible est à 900.
    expect(q(890, 300, { view })).toEqual({ kind: "edge", group: 1, side: "right" });
    expect(q(700, 300, { view })).toEqual({ kind: "center", group: 1 });
  });
});
