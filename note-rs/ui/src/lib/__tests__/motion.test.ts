// Animations de la maquette « Panneaux — stacked panes » : logique pure.
import { describe, expect, it } from "vitest";
import { slideDirection } from "../app.svelte";
import { anchorOf, easeOutCubic, flyFrame, fly } from "../fly";

describe("sens du glissement au changement d'onglet (inR / inL)", () => {
  const pages = ["a", "b", "c"];

  it("onglet à droite ⇒ 1, à gauche ⇒ -1", () => {
    expect(slideDirection(pages, 0, pages, 2)).toBe(1);
    expect(slideDirection(pages, 2, pages, 1)).toBe(-1);
  });

  it("même page ou pas d'onglet ⇒ 0", () => {
    expect(slideDirection(pages, 1, pages, 1)).toBe(0);
    expect(slideDirection(pages, -1, pages, 0)).toBe(0);
    expect(slideDirection(pages, 1, [], -1)).toBe(0);
  });

  it("fermeture de l'onglet actif : voisin de droite ⇒ 1, dernier onglet ⇒ voisin de gauche, -1", () => {
    expect(slideDirection(pages, 1, ["a", "c"], 1)).toBe(1);
    expect(slideDirection(pages, 2, ["a", "b"], 1)).toBe(-1);
  });

  it("nouvel onglet ajouté au bout ⇒ 1 ; page remplacée sur place ⇒ 0", () => {
    expect(slideDirection(pages, 0, [...pages, "d"], 3)).toBe(1);
    expect(slideDirection(pages, 1, ["a", "x", "c"], 1)).toBe(0);
  });
});

describe("vols (fly.ts)", () => {
  it("ralentissement cubique borné à [0, 1]", () => {
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875);
    expect(easeOutCubic(-1)).toBe(0);
    expect(easeOutCubic(2)).toBe(1);
  });

  it("accroche au centre ou au coin haut-gauche", () => {
    const b = { left: 10, top: 20, width: 40, height: 30 };
    expect(anchorOf(b, "c")).toEqual({ x: 30, y: 35 });
    expect(anchorOf(b, "tl")).toEqual({ x: 10, y: 20 });
  });

  it("position et taille interpolées (lien 17 px → titre 34 px)", () => {
    const from = { x: 0, y: 100 };
    const to = { x: 200, y: 0 };
    expect(flyFrame(0, from, to, 17, 34)).toEqual({ x: 0, y: 100, fontSize: 17 });
    expect(flyFrame(1, from, to, 17, 34)).toEqual({ x: 200, y: 0, fontSize: 34 });
    const mid = flyFrame(0.5, from, to, 17, 34);
    expect(mid.x).toBeCloseTo(175);
    expect(mid.fontSize).toBeCloseTo(31.875);
  });

  it("animations coupées : rien ne vole, done appelé aussitôt et une seule fois", () => {
    let n = 0;
    const cancel = fly({ text: "x", kind: "text", from: { left: 0, top: 0, width: 1, height: 1 }, target: () => null, anchor: "tl", fs0: 17, reduced: true, done: () => n++ });
    expect(n).toBe(1);
    cancel();
    expect(n).toBe(1);
  });
});
