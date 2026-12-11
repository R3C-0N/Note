// Géométrie du réordonnancement des onglets (tabSlots.ts).
import { describe, expect, it } from "vitest";
import { clampDx, gapOf, shiftOf, targetIndex, type Slot } from "../tabSlots";

// Trois onglets : 100 px, 60 px, 100 px, séparés de 4 px (padding de 4 px).
const slots: Slot[] = [
  { left: 4, width: 100 },
  { left: 108, width: 60 },
  { left: 172, width: 100 },
];

describe("onglets : glisser pour réordonner (géométrie)", () => {
  it("écart mesuré entre deux onglets, valeur de repli sinon", () => {
    expect(gapOf(slots)).toBe(4);
    expect(gapOf([slots[0]])).toBe(4);
    expect(gapOf([{ left: 0, width: 50 }, { left: 40, width: 50 }], 6)).toBe(6); // chevauchement : repli
  });

  it("l'onglet tenu reste dans la barre", () => {
    expect(clampDx(slots, 0, -50)).toBe(0);
    expect(clampDx(slots, 0, 500)).toBe(168); // bord droit du dernier onglet
    expect(clampDx(slots, 2, -500)).toBe(-168);
    expect(clampDx(slots, 1, 30)).toBe(30);
    expect(clampDx(slots, 9, 30)).toBe(0);
  });

  it("position visée : milieu de l'onglet tenu passé le milieu d'un voisin", () => {
    expect(targetIndex(slots, 0, 0)).toBe(0);
    expect(targetIndex(slots, 0, 87)).toBe(1); // milieu 54 + 87 = 141 > 138 (milieu du 2e)
  });

  it("position visée : franchissements successifs dans les deux sens", () => {
    // Milieu de l'onglet 0 au départ : 54 ; milieux des autres : 138 et 222.
    expect(targetIndex(slots, 0, 83)).toBe(0); // 137
    expect(targetIndex(slots, 0, 85)).toBe(1); // 139
    expect(targetIndex(slots, 0, 169)).toBe(2); // 223
    // Onglet 2 (milieu 222) vers la gauche : milieux 54 et 138.
    expect(targetIndex(slots, 2, -83)).toBe(2); // 139
    expect(targetIndex(slots, 2, -85)).toBe(1); // 137
    expect(targetIndex(slots, 2, -169)).toBe(0); // 53
    expect(targetIndex(slots, 7, 10)).toBe(7);
  });

  it("les onglets croisés s'écartent d'un pas, les autres ne bougent pas", () => {
    const step = 104;
    // 0 → 2 : les onglets 1 et 2 reculent.
    expect([0, 1, 2].map((i) => shiftOf(i, 0, 2, step))).toEqual([0, -104, -104]);
    // 2 → 0 : les onglets 0 et 1 avancent.
    expect([0, 1, 2].map((i) => shiftOf(i, 2, 0, step))).toEqual([104, 104, 0]);
    // Pas encore de franchissement : personne ne bouge.
    expect([0, 1, 2].map((i) => shiftOf(i, 1, 1, step))).toEqual([0, 0, 0]);
  });
});
