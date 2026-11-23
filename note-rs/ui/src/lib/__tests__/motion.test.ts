// @vitest-environment jsdom
// Animations de la maquette « Panneaux — stacked panes » : logique pure.
import { afterEach, describe, expect, it, vi } from "vitest";
import { slideDirection } from "../app.svelte";
import { anchorOf, easeOutCubic, fly, flyFrame, hideForFly, saveThenFly, showAfterFly } from "../fly";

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

describe("vols : cible masquée et enregistrement d'abord", () => {
  // Images pilotées à la main : `frame(t)` exécute les rappels en attente.
  let queue: FrameRequestCallback[] = [];
  const frame = (t: number) => {
    const q = queue;
    queue = [];
    q.forEach((f) => f(t));
  };
  const stubFrames = () => {
    queue = [];
    vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => (queue.push(f), queue.length));
    vi.stubGlobal("cancelAnimationFrame", () => {});
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });
  const box = { left: 0, top: 0, width: 10, height: 10 };
  const tick = () => new Promise((r) => setTimeout(r, 5));

  it("masquage imbriqué : l'opacité d'origine est rendue par le dernier", () => {
    const el = document.createElement("button");
    el.style.opacity = "0.5";
    hideForFly(el);
    hideForFly(el);
    expect(el.style.opacity).toBe("0");
    showAfterFly(el);
    expect(el.style.opacity).toBe("0");
    showAfterFly(el);
    expect(el.style.opacity).toBe("0.5");
    expect(el.dataset.flyHidden).toBeUndefined();
  });

  it("deux vols successifs vers la même cible : opacité revenue à la fin", async () => {
    stubFrames();
    const el = document.createElement("button");
    document.body.appendChild(el);
    const done: number[] = [];
    const o = { text: "🧭", kind: "emoji" as const, from: box, target: () => el, anchor: "c" as const, fs0: 19, hideTarget: true, duration: 100 };
    fly({ ...o, done: () => done.push(1) });
    frame(0); // 1er vol : cible masquée
    fly({ ...o, done: () => done.push(2) });
    frame(50); // 2e vol démarre pendant le 1er
    expect(el.style.opacity).toBe("0");
    frame(100); // fin du 1er
    expect(done).toEqual([1]);
    expect(el.style.opacity).toBe("0");
    frame(150); // fin du 2e
    expect(done).toEqual([1, 2]);
    expect(el.style.opacity).toBe("");
    expect(document.querySelectorAll(".fly-ghost").length).toBe(0);
  });

  it("l'enregistrement part au clic, avant toute image ; la cible reste masquée jusqu'à sa fin", async () => {
    stubFrames();
    const el = document.createElement("button");
    document.body.appendChild(el);
    let release!: () => void;
    const save = vi.fn(() => new Promise<void>((r) => (release = r)));
    let landed = false;
    saveThenFly(save, { text: "🧭", kind: "emoji", from: box, target: () => el, anchor: "c", fs0: 19, hideTarget: true, duration: 100, done: () => (landed = true) });
    expect(save).toHaveBeenCalledTimes(1); // tout de suite, pas à l'arrivée
    frame(0);
    frame(100); // arrivée, enregistrement pas fini
    await tick();
    expect(landed).toBe(false);
    expect(el.style.opacity).toBe("0");
    release();
    await tick();
    expect(landed).toBe(true);
    expect(el.style.opacity).toBe("");
  });

  it("animations coupées : enregistré quand même, aussitôt", () => {
    const save = vi.fn(() => Promise.resolve());
    let landed = false;
    saveThenFly(save, { text: "x", kind: "emoji", from: box, target: () => null, anchor: "c", fs0: 19, reduced: true, done: () => (landed = true) });
    expect(save).toHaveBeenCalledTimes(1);
    expect(landed).toBe(true);
  });
});
