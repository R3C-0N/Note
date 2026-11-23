// Animations de la maquette « Panneaux — stacked panes » : logique pure.
import { describe, expect, it } from "vitest";
import { slideDirection } from "../app.svelte";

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
