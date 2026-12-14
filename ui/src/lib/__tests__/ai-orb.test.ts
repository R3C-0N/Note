// @vitest-environment jsdom
// Orbe de l'assistant (AiOrb.svelte, lot 5) : WebGL = rendu principal (OrbGl, module
// simulé) chargé après le premier affichage (orbe CSS en attendant, fondu au passage),
// secours CSS définitif si WebGL est désactivé, indisponible, en échec ou jamais prêt.
// Variables CSS par état et taille, role="img" + libellé, mouvement réduit.
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import AiOrb, {
  clampSize,
  defaultGlLoader,
  GL_DEFER_MIN_MS,
  GL_FADE_MS,
  GL_IDLE_FALLBACK_MS,
  GL_READY_TIMEOUT_MS,
  glGate,
  isActiveOrb,
  openGlGate,
  resetGlGate,
  ORB_LABELS,
  ORB_PETALS,
  ORB_STATES,
  orbVars,
  type OrbGlLoader,
  type OrbState,
} from "../../components/ai/AiOrb.svelte";
import FakeOrbGl from "./FakeOrbGl.svelte";
import OrbStateHost from "./OrbStateHost.svelte";
import { ORB_HEX, PETALS } from "../ai/orb/palette";
import src from "../../components/ai/AiOrb.svelte?raw";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// `?raw` rend une chaîne vide pour une feuille .css sous vitest : lecture directe.
const appCss = readFileSync(join(process.cwd(), "src/app.css"), "utf8");

// Même contournement que emoji-picker.test.ts : version « browser » de Svelte (mount).
const { browserEntry } = vi.hoisted(() => ({
  async browserEntry(spec: "svelte") {
    const { createRequire } = await import("node:module");
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const pkgPath = createRequire(import.meta.url).resolve("svelte/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const entry: string = pkg.exports["." + spec.slice("svelte".length)].browser;
    return import(/* @vite-ignore */ join(dirname(pkgPath), entry).replaceAll("\\", "/"));
  },
}));
vi.mock("svelte", () => browserEntry("svelte"));

const STATES: OrbState[] = ["idle", "listen", "search", "write", "done", "error"];

let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  resetGlGate();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  delete document.documentElement.dataset.motion;
});

function setup(props: Record<string, unknown>) {
  const cmp = mount(AiOrb, { target: document.body, props });
  cleanup.push(() => unmount(cmp));
  flushSync();
}
function reset() {
  cleanup.forEach((f) => f());
  cleanup = [];
  document.body.innerHTML = "";
}

const orb = () => document.querySelector<HTMLElement>(".ai-orb")!;
const tick = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  flushSync();
};
/** Chargeur dont on contrôle la résolution. */
function deferredLoader() {
  let resolve!: (m: { default: typeof FakeOrbGl } | null) => void;
  const loadGl = vi.fn<OrbGlLoader>(() => new Promise((r) => (resolve = r)));
  return { loadGl, resolve: (m: { default: typeof FakeOrbGl } | null) => resolve(m) };
}

describe("orbVars : état ⇒ variables CSS", () => {
  it("chaque état a son opacité, sa vitesse et l'éclat du cœur", () => {
    for (const s of STATES) {
      const v = orbVars(s, 64);
      expect(v["--op"]).toBe(String(ORB_STATES[s].op));
      expect(v["--sp"]).toBe(`${ORB_STATES[s].sp}s`);
      expect(v["--co"]).toBe(String(ORB_STATES[s].co));
    }
    // L'écriture est la plus vive et la plus rapide, l'erreur la plus terne.
    expect(ORB_STATES.write.op).toBe(Math.max(...STATES.map((s) => ORB_STATES[s].op)));
    expect(ORB_STATES.write.sp).toBe(Math.min(...STATES.map((s) => ORB_STATES[s].sp)));
    expect(ORB_STATES.error.op).toBe(Math.min(...STATES.map((s) => ORB_STATES[s].op)));
  });

  it("les six états se distinguent aux opacités seules (mouvement réduit)", () => {
    const sig = STATES.map((s) => `${ORB_STATES[s].op}/${ORB_STATES[s].co}/${ORB_STATES[s].sw}`);
    expect(new Set(sig).size).toBe(STATES.length);
  });

  it("balayage seulement en lecture, respiration seulement en écriture", () => {
    for (const s of STATES) {
      expect(orbVars(s, 64)["--sw"] !== "0").toBe(s === "search");
      expect(ORB_STATES[s].br).toBe(s === "write");
    }
  });

  it("taille bornée à 14-148 px, liseré et ombre proportionnés", () => {
    expect(clampSize(4)).toBe(14);
    expect(clampSize(400)).toBe(148);
    expect(clampSize(Number.NaN)).toBe(24);
    expect(orbVars("idle", 148)["--sz"]).toBe("148px");
    expect(orbVars("idle", 148)["--rw"]).toBe("2px");
    expect(orbVars("idle", 14)["--rw"]).toBe("1px");
    expect(orbVars("idle", 20)["--shadow"]).toBe("var(--ai-shadow-sm)");
    expect(orbVars("idle", 64)["--shadow"]).toBe("var(--ai-shadow)");
  });
});

describe("palette (tokens --ai-*)", () => {
  it("tokens définis en clair, liseré plus lumineux en sombre", () => {
    const dark = appCss.slice(appCss.indexOf(':root[data-theme="dark"]'));
    const light = appCss.slice(0, appCss.indexOf(':root[data-theme="dark"]'));
    for (const t of ["--ai-teal:", "--ai-violet:", "--ai-body-top:", "--ai-fresnel:", "--ai-rim-light:", "--ai-rose-glint:", "--ai-shadow:"]) {
      expect(light).toContain(t);
    }
    expect(light).toMatch(/--ai-rim-light: #6fd6d0;/);
    expect(dark).toMatch(/--ai-rim-light: #8ff0e8;/);
  });

  it("chaque variable --ai-* utilisée par l'orbe existe dans app.css", () => {
    const used = new Set([...src.matchAll(/var\((--ai-[a-z0-9-]+)/g)].map((m) => m[1]));
    for (const p of ORB_PETALS) used.add(p.c);
    for (const v of used) expect(appCss, v).toContain(`${v}:`);
  });

  it("pétales alignés sur le moteur WebGL (palette.ts PETALS : même ordre, mêmes couleurs)", () => {
    const hexOf = (token: string) => appCss.match(new RegExp(`${token}: (#[0-9a-f]{6});`))?.[1];
    expect(ORB_PETALS.map((p) => hexOf(p.c))).toEqual(PETALS.map((p) => ORB_HEX[p.color]));
  });

  it("délai d'attente d'OrbGl : 6 s", () => {
    expect(GL_READY_TIMEOUT_MS).toBe(6000);
  });

  it("le rose n'est qu'un reflet : aucun pétale rose, une seule occurrence dans le verre", () => {
    expect(ORB_PETALS.filter((p) => p.c.includes("rose"))).toHaveLength(0);
    expect(src.match(/var\(--ai-rose-glint\)/g)).toHaveLength(1);
    expect(src.slice(src.indexOf("  .glass {"))).toContain("var(--ai-rose-glint)");
    expect(appCss).toMatch(/--ai-rose-glint: rgba\(242, 154, 200, 0\.4\)/);
  });
});

describe("secours CSS (gl=false)", () => {
  it("role=img, libellé de l'état, variables posées sur l'élément", () => {
    for (const s of STATES) {
      setup({ state: s, size: 64, gl: false });
      const el = orb();
      expect(el.getAttribute("role")).toBe("img");
      expect(el.getAttribute("aria-label")).toBe(ORB_LABELS[s]);
      expect(el.dataset.state).toBe(s);
      expect(el.dataset.renderer).toBe("css");
      expect(el.style.getPropertyValue("--op")).toBe(String(ORB_STATES[s].op));
      expect(el.style.getPropertyValue("--sz")).toBe("64px");
      // Les couches décoratives sont masquées aux lecteurs d'écran.
      expect(el.querySelector(".orb")!.getAttribute("aria-hidden")).toBe("true");
      // Pétales, cœur, Fresnel, liseré, verre.
      expect(el.querySelectorAll(".p")).toHaveLength(ORB_PETALS.length);
      for (const c of [".core", ".fresnel", ".rim", ".glass"]) expect(el.querySelector(c), c).not.toBeNull();
      reset();
    }
  });

  it("libellé fourni prioritaire ; libellés français tous distincts", () => {
    setup({ state: "idle", size: 24, label: "Ouvrir l'assistant", gl: false });
    expect(orb().getAttribute("aria-label")).toBe("Ouvrir l'assistant");
    expect(new Set(Object.values(ORB_LABELS)).size).toBe(6);
    expect(ORB_LABELS.search).toMatch(/lecture/);
  });

  it("respiration du cœur en écriture seulement", () => {
    setup({ state: "write", size: 64, gl: false });
    expect(orb().querySelector(".core")!.classList.contains("breathe")).toBe(true);
    reset();
    setup({ state: "idle", size: 64, gl: false });
    expect(orb().querySelector(".core")!.classList.contains("breathe")).toBe(false);
  });

  it("gl=false : le chargeur n'est jamais appelé", async () => {
    const loadGl = vi.fn<OrbGlLoader>(async () => ({ default: FakeOrbGl }));
    setup({ state: "idle", size: 64, gl: false, loadGl });
    await tick();
    expect(loadGl).not.toHaveBeenCalled();
    expect(orb().dataset.renderer).toBe("css");
  });
});

describe("mouvement réduit", () => {
  it("réglage « Jamais » (data-motion=off) ⇒ orbe immobile (classe still)", () => {
    document.documentElement.dataset.motion = "off";
    setup({ state: "write", size: 64, gl: false });
    expect(orb().classList.contains("still")).toBe(true);
  });

  it("« Système » + prefers-reduced-motion ⇒ immobile", () => {
    document.documentElement.dataset.motion = "system";
    vi.stubGlobal("matchMedia", vi.fn((q: string) => ({ matches: q.includes("reduce") }) as MediaQueryList));
    setup({ state: "listen", size: 64, gl: false });
    expect(orb().classList.contains("still")).toBe(true);
  });

  it("« Toujours » (on) ⇒ animée", () => {
    document.documentElement.dataset.motion = "on";
    setup({ state: "listen", size: 64, gl: false });
    expect(orb().classList.contains("still")).toBe(false);
  });

  it("la feuille de style coupe toute animation sous .still et data-motion", () => {
    const block = src.slice(src.indexOf(".still .pw,"), src.indexOf("@keyframes ai-turn"));
    expect(block).toMatch(/animation: none/);
    for (const sel of [".still .pw", ".still .sweep", ".still .core", ':global(html[data-motion="off"]) .pw']) {
      expect(block).toContain(sel);
    }
    expect(block).toContain("prefers-reduced-motion: reduce");
    // Les seules animations de l'orbe sont celles que ces règles coupent.
    const animated = [...src.matchAll(/\n  (\.[a-z.]+) \{[^}]*\n    animation: ai-/g)].map((m) => m[1]);
    expect(animated.sort()).toEqual([".core.breathe", ".pw", ".sweep"]);
  });
});

describe("WebGL = rendu principal (OrbGl simulé)", () => {
  it("orbe CSS pendant le chargement, puis WebGL en fondu à onready ; props transmises", async () => {
    vi.useFakeTimers();
    const { loadGl, resolve } = deferredLoader();
    setup({ state: "search", size: 64, loadGl });
    // Orbe CSS complète en attendant (plus de disque sombre vide).
    expect(orb().dataset.renderer).toBe("pending");
    expect(orb().querySelectorAll(".p")).toHaveLength(ORB_PETALS.length);
    for (const c of [".core", ".sweep", ".rim", ".glass"]) expect(orb().querySelector(c), c).not.toBeNull();
    await tick();
    expect(loadGl).toHaveBeenCalledTimes(1);
    resolve({ default: FakeOrbGl });
    await tick();
    const fake = document.querySelector<HTMLElement>(".fake-gl")!;
    expect(fake.dataset.state).toBe("search");
    expect(fake.dataset.size).toBe("64");
    expect(orb().dataset.renderer).toBe("pending");
    expect(orb().querySelector(".gl")!.classList.contains("shown")).toBe(false);
    fake.querySelector<HTMLButtonElement>("[data-ready]")!.click();
    flushSync();
    expect(orb().dataset.renderer).toBe("gl");
    // Fondu : l'orbe CSS reste dessous tant que le canevas apparaît, puis disparaît.
    expect(orb().querySelector(".gl")!.classList.contains("shown")).toBe(true);
    expect(orb().querySelector(".orb")).not.toBeNull();
    vi.advanceTimersByTime(GL_FADE_MS - 1);
    flushSync();
    expect(orb().querySelector(".orb")).not.toBeNull();
    vi.advanceTimersByTime(1);
    flushSync();
    expect(orb().querySelector(".orb")).toBeNull();
    // role=img reste sur le conteneur, le canevas est décoratif.
    expect(orb().getAttribute("role")).toBe("img");
    expect(orb().querySelector(".gl")!.getAttribute("aria-hidden")).toBe("true");
  });

  it("onerror (perte de contexte) ⇒ secours CSS, OrbGl démonté", async () => {
    setup({ state: "idle", size: 148, loadGl: async () => ({ default: FakeOrbGl }) });
    await tick();
    document.querySelector<HTMLButtonElement>(".fake-gl [data-ready]")!.click();
    flushSync();
    expect(orb().dataset.renderer).toBe("gl");
    document.querySelector<HTMLButtonElement>(".fake-gl [data-error]")!.click();
    await tick();
    expect(orb().dataset.renderer).toBe("css");
    expect(document.querySelector(".fake-gl")).toBeNull();
    expect(orb().querySelectorAll(".p")).toHaveLength(ORB_PETALS.length);
  });

  it("OrbGl jamais prêt ⇒ secours CSS au bout du délai", async () => {
    vi.useFakeTimers();
    setup({ state: "idle", size: 64, loadGl: async () => ({ default: FakeOrbGl }) });
    await tick();
    expect(document.querySelector(".fake-gl")).not.toBeNull();
    vi.advanceTimersByTime(GL_READY_TIMEOUT_MS - 1);
    flushSync();
    expect(orb().dataset.renderer).toBe("pending");
    vi.advanceTimersByTime(1);
    flushSync();
    expect(orb().dataset.renderer).toBe("css");
    expect(document.querySelector(".fake-gl")).toBeNull();
  });

  it("prêt à temps ⇒ le délai ne fait plus rien", async () => {
    vi.useFakeTimers();
    setup({ state: "idle", size: 64, loadGl: async () => ({ default: FakeOrbGl }) });
    await tick();
    document.querySelector<HTMLButtonElement>(".fake-gl [data-ready]")!.click();
    flushSync();
    vi.advanceTimersByTime(GL_READY_TIMEOUT_MS * 2);
    flushSync();
    expect(orb().dataset.renderer).toBe("gl");
  });

  it("chargeur qui rejette ou rend null ⇒ secours CSS, sans erreur", async () => {
    setup({ state: "idle", size: 64, loadGl: () => Promise.reject(new Error("chunk introuvable")) });
    setup({ state: "idle", size: 64, loadGl: async () => null });
    await tick();
    const all = [...document.querySelectorAll<HTMLElement>(".ai-orb")];
    expect(all.map((e) => e.dataset.renderer)).toEqual(["css", "css"]);
    expect(document.querySelector(".fake-gl")).toBeNull();
  });

  it("démonté avant la fin du chargement ⇒ rien n'est monté ensuite", async () => {
    const { loadGl, resolve } = deferredLoader();
    const cmp = mount(AiOrb, { target: document.body, props: { size: 64, loadGl } });
    flushSync();
    await tick();
    unmount(cmp);
    resolve({ default: FakeOrbGl });
    await tick();
    expect(document.querySelector(".fake-gl")).toBeNull();
  });

  it("chargeur par défaut : sans WebGL (jsdom) ⇒ null ⇒ secours CSS", async () => {
    expect(typeof WebGLRenderingContext).toBe("undefined");
    await expect(defaultGlLoader()).resolves.toBeNull();
    openGlGate();
    setup({ state: "idle", size: 24 });
    await tick();
    expect(orb().dataset.renderer).toBe("css");
  });

  it("mouvement réduit : bascule directe, sans fondu", async () => {
    document.documentElement.dataset.motion = "off";
    setup({ state: "write", size: 64, loadGl: async () => ({ default: FakeOrbGl }) });
    await tick();
    document.querySelector<HTMLButtonElement>(".fake-gl [data-ready]")!.click();
    flushSync();
    expect(orb().dataset.renderer).toBe("gl");
    expect(orb().querySelector(".orb")).toBeNull();
    expect(orb().querySelector(".gl")!.classList.contains("still")).toBe(true);
    const block = src.slice(src.indexOf("  .gl.still,"));
    expect(block.slice(0, block.indexOf("@keyframes"))).toMatch(/transition: none/);
  });
});

describe("moteur WebGL chargé après le premier affichage", () => {
  /** Avance les minuteries simulées et laisse passer les promesses. */
  async function advance(ms: number) {
    vi.advanceTimersByTime(ms);
    await tick();
  }
  /** Horloge déterministe : page ouverte à t = 0, image toutes les 16 ms. */
  function fakeClock() {
    vi.useFakeTimers();
    vi.spyOn(performance, "now").mockReturnValue(0);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 16));
    vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  }

  it("orbe au repos : pas d'import avant GL_DEFER_MIN_MS ; orbe CSS figée en attendant", async () => {
    fakeClock();
    const loadGl = vi.fn<OrbGlLoader>(async () => ({ default: FakeOrbGl }));
    setup({ state: "idle", size: 24, loadGl });
    await tick();
    expect(loadGl).not.toHaveBeenCalled();
    expect(orb().dataset.renderer).toBe("pending");
    expect(orb().querySelectorAll(".p")).toHaveLength(ORB_PETALS.length);
    expect(orb().classList.contains("paused")).toBe(true);
    // Image (16 ms) + tâche suivante, puis délai minimal compté depuis t = 0.
    await advance(16);
    await advance(GL_DEFER_MIN_MS - 100);
    expect(loadGl).not.toHaveBeenCalled();
    await advance(100);
    expect(loadGl).not.toHaveBeenCalled();
    // Temps mort (repli sans requestIdleCallback).
    // (les minuteries simulées comptent ~1 ms pour chaque setTimeout(…, 0) enchaîné).
    await advance(GL_IDLE_FALLBACK_MS - 10);
    expect(loadGl).not.toHaveBeenCalled();
    await advance(20);
    expect(loadGl).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".fake-gl")).not.toBeNull();
  });

  it("orbe CSS animée seulement en secours définitif", async () => {
    setup({ state: "write", size: 64, gl: false });
    expect(orb().classList.contains("paused")).toBe(false);
    expect(src).toMatch(/\.paused \.pw,\s*\.paused \.sweep,\s*\.paused \.core \{\s*animation-play-state: paused;/);
  });

  it("orbe en erreur ou terminée de 24 px (assistant indisponible) n'ouvre pas la porte", async () => {
    fakeClock();
    const loadGl = vi.fn<OrbGlLoader>(async () => ({ default: FakeOrbGl }));
    setup({ state: "error", size: 24, loadGl });
    setup({ state: "done", size: 24, loadGl });
    await tick();
    await advance(16 + GL_DEFER_MIN_MS - 100);
    expect(loadGl).not.toHaveBeenCalled();
  });

  it("resetGlGate annule les rappels en attente ; openGlGate ne planifie rien", async () => {
    fakeClock();
    const loadGl = vi.fn<OrbGlLoader>(async () => ({ default: FakeOrbGl }));
    setup({ state: "idle", size: 24, loadGl });
    await tick();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    reset();
    resetGlGate();
    expect(vi.getTimerCount()).toBe(0);
    // Ouverture directe : aucune minuterie, aucune image demandée.
    openGlGate();
    expect(vi.getTimerCount()).toBe(0);
    await expect(glGate()).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("une seule durée de fondu : --fade (CSS) = GL_FADE_MS (JS)", () => {
    setup({ state: "idle", size: 24, gl: false });
    expect(orb().style.getPropertyValue("--fade")).toBe(`${GL_FADE_MS}ms`);
    expect(src).toMatch(/transition: opacity var\(--fade\) ease;/);
    expect(src).not.toMatch(/transition: opacity 0\.3s/);
  });

  it("requestIdleCallback utilisé quand il existe", async () => {
    fakeClock();
    let idleCb: (() => void) | null = null;
    const ric = vi.fn((cb: () => void) => {
      idleCb = cb;
      return 1;
    });
    vi.stubGlobal("requestIdleCallback", ric);
    const loadGl = vi.fn<OrbGlLoader>(async () => ({ default: FakeOrbGl }));
    setup({ state: "idle", size: 24, loadGl });
    await advance(16 + GL_DEFER_MIN_MS + GL_IDLE_FALLBACK_MS);
    expect(ric).toHaveBeenCalledTimes(1);
    expect(loadGl).not.toHaveBeenCalled();
    idleCb!();
    await tick();
    expect(loadGl).toHaveBeenCalledTimes(1);
  });

  it("orbe active (génération) ⇒ import immédiat, pour toutes les orbes", async () => {
    vi.useFakeTimers();
    const small = vi.fn<OrbGlLoader>(async () => ({ default: FakeOrbGl }));
    setup({ state: "idle", size: 24, loadGl: small });
    await tick();
    expect(small).not.toHaveBeenCalled();
    const busy = vi.fn<OrbGlLoader>(async () => ({ default: FakeOrbGl }));
    setup({ state: "write", size: 20, loadGl: busy });
    await tick();
    expect(busy).toHaveBeenCalledTimes(1);
    // La porte est commune : l'orbe au repos charge aussi, sans attendre.
    expect(small).toHaveBeenCalledTimes(1);
  });

  it("grande orbe (panneau IA ouvert) ⇒ import immédiat", async () => {
    vi.useFakeTimers();
    const loadGl = vi.fn<OrbGlLoader>(async () => ({ default: FakeOrbGl }));
    setup({ state: "idle", size: 148, loadGl });
    await tick();
    expect(loadGl).toHaveBeenCalledTimes(1);
  });

  it("orbe qui devient active en cours de route ⇒ import sans attendre", async () => {
    vi.useFakeTimers();
    const loadGl = vi.fn<OrbGlLoader>(async () => ({ default: FakeOrbGl }));
    const cmp = mount(OrbStateHost, { target: document.body, props: { loadGl } });
    cleanup.push(() => unmount(cmp));
    flushSync();
    await tick();
    expect(loadGl).not.toHaveBeenCalled();
    cmp.setState("listen");
    flushSync();
    await tick();
    expect(loadGl).toHaveBeenCalledTimes(1);
  });

  it("isActiveOrb : écoute / lecture / rédaction, ou orbe plus grande que 32 px", () => {
    expect(isActiveOrb("idle", 24)).toBe(false);
    expect(isActiveOrb("idle", 32)).toBe(false);
    expect(isActiveOrb("idle", 64)).toBe(true);
    expect(isActiveOrb("error", 64)).toBe(true);
    for (const s of STATES) expect(isActiveOrb(s, 24), s).toBe(s === "listen" || s === "search" || s === "write");
  });

  it("gl=false : la porte ne s'ouvre pas pour une orbe active", async () => {
    vi.useFakeTimers();
    setup({ state: "write", size: 64, gl: false });
    const loadGl = vi.fn<OrbGlLoader>(async () => ({ default: FakeOrbGl }));
    setup({ state: "idle", size: 24, loadGl });
    await tick();
    expect(loadGl).not.toHaveBeenCalled();
  });
});
