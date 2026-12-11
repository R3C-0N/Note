// Placement du sélecteur d'icône flottant ancré à l'arbre : sous l'icône, sinon
// au-dessus, sinon à droite ; toujours dans la fenêtre.
// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { FLOAT_GAP, FLOAT_MARGIN, floatingOpen, placeFloating } from "../floating";

const view = { width: 1200, height: 800 };
const size = { width: 300, height: 420 };
const icon = (left: number, top: number) => ({ left, top, right: left + 28, bottom: top + 28 });

describe("placeFloating", () => {
  it("place suffisante : sous l'icône, calé à gauche", () => {
    expect(placeFloating(icon(30, 100), size, view)).toEqual({ x: 30, y: 128 + FLOAT_GAP, side: "below" });
  });

  it("ligne en bas de l'arbre : au-dessus de l'icône", () => {
    const p = placeFloating(icon(30, 700), size, view);
    expect(p).toEqual({ x: 30, y: 700 - FLOAT_GAP - 420, side: "above" });
  });

  it("fenêtre trop basse : à droite de l'icône, ramené dans la fenêtre", () => {
    const p = placeFloating(icon(30, 250), size, { width: 1200, height: 500 });
    expect(p.side).toBe("right");
    expect(p.x).toBe(58 + FLOAT_GAP);
    expect(p.y).toBe(500 - FLOAT_MARGIN - 420);
  });

  it("icône près du bord droit (fenêtre étroite) : jamais hors de la fenêtre", () => {
    const p = placeFloating(icon(380, 100), size, { width: 420, height: 800 });
    expect(p.x).toBe(420 - FLOAT_MARGIN - 300);
    expect(p.x + size.width).toBeLessThanOrEqual(420 - FLOAT_MARGIN);
  });

  it("panneau à 200 px : l'icône d'un dossier profond reste l'ancre, le sélecteur déborde sur l'éditeur", () => {
    const p = placeFloating(icon(150, 300), size, view);
    expect(p).toEqual({ x: 150, y: 328 + FLOAT_GAP, side: "below" });
  });

  it("floatingOpen : détecte un panneau flottant ouvert", () => {
    document.body.innerHTML = "";
    expect(floatingOpen()).toBe(false);
    const d = document.createElement("div");
    d.setAttribute("data-floating", "");
    document.body.appendChild(d);
    expect(floatingOpen()).toBe(true);
    d.remove();
  });
});
