// @vitest-environment jsdom
// TabDrag (contrôleur pointeur du réordonnancement des onglets) sous jsdom :
// mise en page simulée (offsetLeft / offsetWidth), minuteries factices.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RETURN_MS, TabDrag } from "../tabDrag.svelte";

let ids: string[];
let bar: HTMLElement;
let els: HTMLElement[];
let drops: { id: string; to: number; left: number }[];
let drag: TabDrag;

/** Largeur simulée de chaque onglet (modifiable : titre changé, onglet qui s'élargit). */
let widths: number[];

/** Onglets côte à côte à partir de 4 px, écart de 4 px (100 px chacun par défaut : onglet i à 4 + 104 i). */
function tabEl(i: number): HTMLElement {
  const el = document.createElement("div");
  el.className = "tab";
  Object.defineProperty(el, "offsetLeft", { get: () => 4 + widths.slice(0, i).reduce((a, w) => a + w + 4, 0) });
  Object.defineProperty(el, "offsetWidth", { get: () => widths[i] });
  bar.appendChild(el);
  return el;
}

const pe = (type: string, x: number, y = 10, pointerId = 1, button = 0) =>
  new PointerEvent(type, { clientX: x, clientY: y, pointerId, button, bubbles: true, cancelable: true });

const press = (id: string, x: number, init: Partial<PointerEventInit> = {}) =>
  drag.down(new PointerEvent("pointerdown", { clientX: x, clientY: 10, pointerId: 1, button: 0, ...init }), id);
const move = (x: number, pointerId = 1) => window.dispatchEvent(pe("pointermove", x, 10, pointerId));
const up = (x: number, pointerId = 1) => window.dispatchEvent(pe("pointerup", x, 10, pointerId));

/** Un `click` à la fenêtre arrive-t-il jusqu'à l'élément (pas avalé par le piège) ? */
function clickReaches(): boolean {
  const target = document.createElement("button");
  document.body.appendChild(target);
  const spy = vi.fn();
  target.addEventListener("click", spy);
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  target.remove();
  return spy.mock.calls.length > 0;
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "";
  bar = document.createElement("div");
  Object.defineProperty(bar, "scrollLeft", { value: 0, writable: true });
  bar.getBoundingClientRect = () => ({ left: 0, right: 1000, top: 0, bottom: 40, width: 1000, height: 40, x: 0, y: 0, toJSON() {} }) as DOMRect;
  document.body.appendChild(bar);
  ids = ["a", "b", "c"];
  widths = [100, 100, 100];
  els = ids.map((_, i) => tabEl(i));
  drops = [];
  drag = new TabDrag({
    bar: () => bar,
    tabEls: () => els,
    ids: () => ids,
    drop: (id, to, left) => drops.push({ id, to, left }),
  });
});

afterEach(() => {
  drag.destroy();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  document.documentElement.classList.remove("dragging");
});

describe("onglets : glisser pour réordonner (contrôleur)", () => {
  it("sous le seuil : simple clic, pas de glisser", () => {
    press("a", 50);
    move(53);
    expect(drag.active).toBe(false);
    up(53);
    expect(drops).toEqual([]);
    expect(clickReaches()).toBe(true);
  });

  it("l'onglet tenu suit le pointeur, les onglets croisés s'écartent, puis dépôt", () => {
    press("a", 50);
    move(60);
    expect(drag.active).toBe(true);
    expect(drag.dragId).toBe("a");
    expect(document.documentElement.classList.contains("dragging")).toBe(true);
    expect(drag.shift(0)).toBe(10);
    expect(drag.to).toBe(0);
    move(50 + 160); // milieu 54 + 160 = 214 : au-delà du milieu de b (158), pas de c (262)
    expect(drag.to).toBe(1);
    expect([drag.shift(0), drag.shift(1), drag.shift(2)]).toEqual([160, -104, 0]);
    move(50 + 300); // borné au bout de la barre (dx max 208)
    expect(drag.dx).toBe(208);
    expect(drag.to).toBe(2);
    up(350);
    expect(drops).toEqual([{ id: "a", to: 2, left: 4 + 208 }]);
    expect(drag.active).toBe(false);
    expect(drag.shift(1)).toBe(0);
    expect(document.documentElement.classList.contains("dragging")).toBe(false);
    expect(clickReaches()).toBe(false); // le clic du relâché n'active pas l'onglet
    expect(clickReaches()).toBe(true);
  });

  it("vers la gauche : les onglets précédents avancent", () => {
    press("c", 250);
    move(250 - 110); // milieu 262 - 110 = 152 < 158
    expect(drag.to).toBe(1);
    expect([drag.shift(0), drag.shift(1), drag.shift(2)]).toEqual([0, 104, -110]);
    up(140);
    expect(drops).toEqual([{ id: "c", to: 1, left: 212 - 110 }]);
  });

  it("Échap annule : retour en place animé, rien n'est déposé", () => {
    press("a", 50);
    move(250);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(drag.active).toBe(false);
    expect(drag.returning).toBe(true);
    expect([drag.shift(0), drag.shift(1)]).toEqual([0, 0]);
    up(250);
    expect(drops).toEqual([]);
    expect(clickReaches()).toBe(false); // clic du relâché qui suit Échap avalé
    vi.advanceTimersByTime(RETURN_MS);
    expect(drag.returning).toBe(false);
    expect(drag.from).toBe(-1);
  });

  it("onglets changés pendant le glisser (fermeture, bascule) : annulé", () => {
    press("a", 50);
    move(200);
    ids = ["a", "c"];
    move(220);
    expect(drag.active).toBe(false);
    up(220);
    expect(drops).toEqual([]);
  });

  it("bouton autre que gauche, touche de modification, onglet seul ou inconnu : ignorés", () => {
    press("a", 50, { button: 1 });
    move(200);
    expect(drag.active).toBe(false);
    press("a", 50, { ctrlKey: true });
    move(200);
    expect(drag.active).toBe(false);
    press("zz", 50);
    move(200);
    expect(drag.active).toBe(false);
    ids = ["a"];
    els = [els[0]];
    press("a", 50);
    move(200);
    expect(drag.active).toBe(false);
  });

  it("un autre pointeur est ignoré", () => {
    press("a", 50);
    move(200, 2);
    expect(drag.active).toBe(false);
    move(200);
    expect(drag.active).toBe(true);
    up(200, 2);
    expect(drag.active).toBe(true);
    up(200);
    expect(drops).toHaveLength(1);
  });

  it("perte du focus de la fenêtre : annulé", () => {
    press("a", 50);
    move(200);
    window.dispatchEvent(new Event("blur"));
    expect(drag.active).toBe(false);
    expect(drag.returning).toBe(true);
    up(200);
    expect(drops).toEqual([]);
  });

  it("un second appui pendant un appui suivi est ignoré (second doigt, stylet)", () => {
    press("a", 50);
    drag.down(new PointerEvent("pointerdown", { clientX: 260, clientY: 10, pointerId: 2, button: 0 }), "c");
    move(60);
    expect(drag.dragId).toBe("a");
    up(60);
    expect(drops).toEqual([{ id: "a", to: 0, left: 14 }]);
  });

  it("géométrie remesurée pendant le glisser (onglet qui s'élargit, titre changé)", () => {
    press("a", 50);
    move(60);
    expect(drag.to).toBe(0);
    // Le 2e onglet rétrécit (titre raccourci) : son milieu passe de 158 à 133.
    widths = [100, 50, 100];
    move(50 + 80); // milieu de l'onglet tenu : 54 + 80 = 134 > 133
    expect(drag.to).toBe(1);
    expect(drag.shift(1)).toBe(-104); // pas = largeur de l'onglet tenu + écart
    up(130);
    expect(drops[0].to).toBe(1);
  });

  it("défilement de la barre (molette) pendant le glisser : position visée recalculée", () => {
    press("a", 50);
    move(60);
    expect(drag.to).toBe(0);
    bar.scrollLeft = 120; // jsdom : scrollLeft affectable, pas de mise en page
    bar.dispatchEvent(new Event("scroll"));
    expect(drag.dx).toBe(130);
    expect(drag.to).toBe(1);
    up(60);
    // Plus écouté une fois le glisser fini.
    bar.scrollLeft = 0;
    bar.dispatchEvent(new Event("scroll"));
    expect(drag.dx).toBe(0);
  });
});
