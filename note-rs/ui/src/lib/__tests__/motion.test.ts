// @vitest-environment jsdom
// Animations de la maquette « Panneaux — stacked panes » : logique pure.
import { afterEach, describe, expect, it, vi } from "vitest";
import { slideDirection } from "../app.svelte";
import { anchorOf, easeOutCubic, fly, flyFrame, HOLD_MAX_MS, hideForFly, SAFETY_MS, saveThenFly, showAfterFly } from "../fly";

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

  it("onglets repérés par identifiant : déplacé ⇒ 0 ; même page ouverte deux fois", () => {
    // Onglet actif déplacé (Ctrl+Maj+PgSuiv, glisser) : même onglet, pas de glissement.
    expect(slideDirection(["t1", "t2", "t3"], 0, ["t2", "t1", "t3"], 1)).toBe(0);
    // Deux onglets sur la même page : le second, à droite, ⇒ 1 (un repérage par page donnerait 0).
    expect(slideDirection(["t1", "t2"], 0, ["t1", "t2"], 1)).toBe(1);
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
    let release!: (ok: boolean) => void;
    const save = vi.fn(() => new Promise<boolean>((r) => (release = r)));
    let landed: boolean | null = null;
    saveThenFly(save, { text: "🧭", kind: "emoji", from: box, target: () => el, anchor: "c", fs0: 19, hideTarget: true, duration: 100, done: (saved) => (landed = saved) });
    expect(save).toHaveBeenCalledTimes(1); // tout de suite, pas à l'arrivée
    frame(0);
    frame(100); // arrivée, enregistrement pas fini
    await tick();
    expect(landed).toBe(null);
    expect(el.style.opacity).toBe("0");
    release(true);
    await tick();
    expect(landed).toBe(true); // enregistré : rebond permis
    expect(el.style.opacity).toBe("");
  });

  it("animations coupées : enregistré quand même, aussitôt", () => {
    const save = vi.fn(() => Promise.resolve(true));
    let landed = false;
    saveThenFly(save, { text: "x", kind: "emoji", from: box, target: () => null, anchor: "c", fs0: 19, reduced: true, done: () => (landed = true) });
    expect(save).toHaveBeenCalledTimes(1);
    expect(landed).toBe(true);
  });

  // Vol complet vers une cible montée, enregistrement réglé par `outcome`.
  async function flyWith(outcome: () => Promise<boolean>) {
    stubFrames();
    const el = document.createElement("button");
    document.body.appendChild(el);
    const saved: boolean[] = [];
    saveThenFly(outcome, { text: "🧭", kind: "emoji", from: box, target: () => el, anchor: "c", fs0: 19, hideTarget: true, duration: 100, done: (s) => saved.push(s) });
    frame(0);
    frame(100);
    await tick();
    return { el, saved };
  }

  it("rebond absent si l'enregistrement échoue (false) ou rejette", async () => {
    const failed = await flyWith(() => Promise.resolve(false));
    expect(failed.saved).toEqual([false]);
    expect(failed.el.style.opacity).toBe("");
    const rejected = await flyWith(() => Promise.reject(new Error("disque plein")));
    expect(rejected.saved).toEqual([false]);
    expect(rejected.el.style.opacity).toBe("");
    const ok = await flyWith(() => Promise.resolve(true));
    expect(ok.saved).toEqual([true]);
  });

  it("enregistrement qui rejette après la fin du vol : aucun rejet non géré", async () => {
    stubFrames();
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    try {
      let fail!: (e: Error) => void;
      const saved: boolean[] = [];
      // Cible jamais montée : le vol se termine sans attendre l'enregistrement.
      saveThenFly(() => new Promise<boolean>((_, rej) => (fail = rej)), { text: "🧭", kind: "emoji", from: box, target: () => null, anchor: "c", fs0: 19, hideTarget: true, duration: 100, done: (s) => saved.push(s) });
      for (let i = 0; i <= 25 && saved.length === 0; i++) frame(i * 16);
      expect(saved).toEqual([false]);
      fail(new Error("disque plein"));
      await tick();
      await tick();
      expect(unhandled).toEqual([]);
      expect(saved).toEqual([false]); // done appelé une seule fois
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("cible démontée pendant l'attente de l'enregistrement : fin propre, une seule fois", async () => {
    stubFrames();
    const el = document.createElement("button");
    document.body.appendChild(el);
    let release!: (ok: boolean) => void;
    const saved: boolean[] = [];
    saveThenFly(() => new Promise<boolean>((r) => (release = r)), { text: "🧭", kind: "emoji", from: box, target: () => el, anchor: "c", fs0: 19, hideTarget: true, duration: 100, done: (s) => saved.push(s) });
    frame(0);
    frame(100); // posé, en attente
    expect(document.querySelectorAll(".fly-ghost").length).toBe(1);
    el.remove(); // panneau refermé pendant l'enregistrement
    release(true);
    await tick();
    expect(saved).toEqual([true]); // c'est au composant de vérifier que sa cible est montée
    expect(document.querySelectorAll(".fly-ghost").length).toBe(0);
    expect(el.dataset.flyHidden).toBeUndefined();
  });

  describe("filets de sécurité (horloge simulée)", () => {
    afterEach(() => vi.useRealTimers());

    it("images suspendues : vol terminé après durée + SAFETY_MS, sans minuteur restant", () => {
      stubFrames();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const el = document.createElement("button");
      document.body.appendChild(el);
      let n = 0;
      fly({ text: "🧭", kind: "emoji", from: box, target: () => el, anchor: "c", fs0: 19, hideTarget: true, duration: 100, done: () => n++ });
      frame(0); // départ, puis plus aucune image
      expect(el.style.opacity).toBe("0");
      vi.advanceTimersByTime(100 + SAFETY_MS - 1);
      expect(n).toBe(0);
      vi.advanceTimersByTime(1);
      expect(n).toBe(1);
      expect(el.style.opacity).toBe("");
      expect(document.querySelectorAll(".fly-ghost").length).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("enregistrement lent : le filet du trajet ne coupe pas l'attente ; borne HOLD_MAX_MS ensuite", async () => {
      stubFrames();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const el = document.createElement("button");
      document.body.appendChild(el);
      const saved: boolean[] = [];
      saveThenFly(() => new Promise<boolean>(() => {}), { text: "🧭", kind: "emoji", from: box, target: () => el, anchor: "c", fs0: 19, hideTarget: true, duration: 100, done: (s) => saved.push(s) });
      frame(0);
      frame(100); // posé
      vi.advanceTimersByTime(SAFETY_MS + 1000); // au-delà de l'ancien filet
      expect(saved).toEqual([]);
      expect(el.style.opacity).toBe("0"); // toujours masquée : pas d'ancienne icône
      expect(vi.getTimerCount()).toBe(1); // seule la borne d'attente court
      vi.advanceTimersByTime(HOLD_MAX_MS - SAFETY_MS - 1000);
      expect(saved).toEqual([false]); // abandon : pas de rebond
      expect(el.style.opacity).toBe("");
      expect(vi.getTimerCount()).toBe(0);
    });

    it("enregistrement fini dans les temps : aucun minuteur restant", async () => {
      stubFrames();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const el = document.createElement("button");
      document.body.appendChild(el);
      let release!: (ok: boolean) => void;
      const saved: boolean[] = [];
      saveThenFly(() => new Promise<boolean>((r) => (release = r)), { text: "🧭", kind: "emoji", from: box, target: () => el, anchor: "c", fs0: 19, hideTarget: true, duration: 100, done: (s) => saved.push(s) });
      frame(0);
      frame(100);
      release(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(saved).toEqual([true]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
