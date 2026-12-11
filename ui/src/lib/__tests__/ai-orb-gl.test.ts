// @vitest-environment jsdom
// Orbe WebGL (lot 6) : palette alignée sur les tokens --ai-*, traduction des états en
// énergie, moteur partagé (un rendu par état distinct, copies drawImage, image fixe au
// repos, pause hors écran / onglet caché, perte de contexte ⇒ toutes en CSS), et repli
// réel quand WebGL est absent (jsdom n'a pas de WebGL 2).
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ORB_HEX, ORB_THEME_HEX, PETALS, ROSE_WEIGHT, hexToRgb, orbColors } from "../ai/orb/palette";
import { STATE_TARGETS, isActive, newSim, normState, settled, stepSim, type OrbState } from "../ai/orb/sim";
import { RIM_SAMPLES } from "../ai/orb/shaders";
import { OrbHub, renderPx, type OrbClient, type HubDeps } from "../ai/orb/hub";
import type { OrbBackend } from "../ai/orb/engine";
import { flushSync, mount, unmount } from "svelte";

// Même contournement que format-pill.test.ts : version « browser » de Svelte (mount).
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

const here = dirname(fileURLToPath(import.meta.url));
const appCss = readFileSync(join(here, "../../app.css"), "utf8");

function cssToken(name: string, dark = false): string | null {
  const block = dark ? appCss.slice(appCss.indexOf(':root[data-theme="dark"]')) : appCss.slice(0, appCss.indexOf(':root[data-theme="dark"]'));
  const m = block.match(new RegExp(`--${name}:\\s*([^;]+);`));
  return m ? m[1].trim().toLowerCase() : null;
}

describe("palette", () => {
  it("reprend les valeurs des tokens --ai-* d'app.css", () => {
    expect(cssToken("ai-teal")).toBe(ORB_HEX.teal);
    expect(cssToken("ai-teal-2")).toBe(ORB_HEX.teal2);
    expect(cssToken("ai-teal-deep")).toBe(ORB_HEX.tealDeep);
    expect(cssToken("ai-violet")).toBe(ORB_HEX.violet);
    expect(cssToken("ai-violet-2")).toBe(ORB_HEX.violet2);
    expect(cssToken("ai-mist")).toBe(ORB_HEX.mist);
    expect(cssToken("ai-core-2")).toBe(ORB_HEX.bodyEdge);
    expect(cssToken("ai-rose-glint")).toBe("rgba(242, 154, 200, 0.4)");
    expect(hexToRgb(ORB_HEX.rose).map((x) => Math.round(x * 255))).toEqual([242, 154, 200]);
    expect(ROSE_WEIGHT).toBe(0.4);
    expect(cssToken("ai-error")).toBe(ORB_THEME_HEX.light.error);
    expect(cssToken("ai-error", true)).toBe(ORB_THEME_HEX.dark.error);
    // Liseré du thème sombre : rgba(111, 214, 208, …) = #6fd6d0, éclairci dans le moteur.
    expect(cssToken("ai-rim", true)).toMatch(/^rgba\(111, 214, 208/);
    expect(cssToken("ai-rim-light")).toBe(ORB_THEME_HEX.light.rim);
    expect(cssToken("ai-rim-light", true)).toBe(ORB_THEME_HEX.dark.rim);
  });

  it("thème sombre : liseré plus lumineux par sa teinte seule, sans gain qui voile la sphère", () => {
    // Un gain > 1 faisait passer le liseré au-dessus du seuil du bloom (0,72) : la lueur
    // éclaircissait tout le corps (+14 à +23 niveaux sRGB mesurés près du bord à 1,45).
    expect(ORB_THEME_HEX.dark.rimGain).toBeLessThanOrEqual(1);
    const lum = (v: number[]) => 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    expect(lum(orbColors("dark").rim)).toBeGreaterThan(lum(orbColors("light").rim));
    expect(lum(orbColors("dark").rim) * 0.8).toBeLessThan(0.72);
  });

  it("pétales teal + violet seulement ; le rose n'existe qu'en reflet du verre", () => {
    const names: string[] = PETALS.map((p) => p.color);
    expect(names.filter((n) => n.startsWith("teal")).length).toBe(3);
    expect(names.filter((n) => n.startsWith("violet")).length).toBe(2);
    expect(names).not.toContain("rose");
    const c = orbColors("light");
    expect(c.petals).toHaveLength(PETALS.length);
    // Reflet rose : la couleur #f29ac8 pondérée à 0,4, plus faible que n'importe quel pétale teal/violet clair.
    const lum = (v: number[]) => v[0] + v[1] + v[2];
    expect(lum(c.rose)).toBeLessThan(lum(c.petals[names.indexOf("teal")].color));
    expect(c.rose).toEqual(hexToRgb(ORB_HEX.rose).map((x) => x ** 2.2 * ROSE_WEIGHT));
    // Aucune trace de l'ancienne palette (rose #f24ce6, halo #8014f2, fond nuit #13093a).
    expect(Object.values(ORB_HEX)).not.toContain("#f24ce6");
    expect(Object.values(ORB_HEX)).not.toContain("#13093a");
  });

  it("le liseré a un échantillon par point d'arc de chaque pétale", () => {
    expect(RIM_SAMPLES).toBe(PETALS.length * 5);
  });

  it("sphère sombre dans les deux thèmes, liseré plus lumineux en sombre", () => {
    const l = orbColors("light");
    const d = orbColors("dark");
    expect(d.bodyTop).toEqual(l.bodyTop);
    expect(d.bodyBottom).toEqual(l.bodyBottom);
    for (const v of [...l.bodyTop, ...l.bodyBottom]) expect(v).toBeLessThan(0.05);
    const s = (v: number[]) => v[0] + v[1] + v[2];
    expect(s(d.rim)).toBeGreaterThan(s(l.rim) * 1.3);
  });

  it("refuse une couleur invalide", () => {
    expect(() => hexToRgb("teal")).toThrow();
    expect(hexToRgb("#fff")).toEqual([1, 1, 1]);
  });
});

describe("états → énergie", () => {
  it("cibles croissantes de l'écoute à l'écriture ; erreur éteinte", () => {
    expect(STATE_TARGETS.listen.energy).toBeGreaterThan(STATE_TARGETS.idle.energy);
    expect(STATE_TARGETS.search.energy).toBeGreaterThan(STATE_TARGETS.listen.energy);
    expect(STATE_TARGETS.write.energy).toBeGreaterThan(STATE_TARGETS.search.energy);
    expect(STATE_TARGETS.error.dim).toBe(1);
    expect(["listen", "search", "write"].every((s) => isActive(s as OrbState))).toBe(true);
    expect(["idle", "done", "error"].some((s) => isActive(s as OrbState))).toBe(false);
    expect(normState("bidon")).toBe("idle");
  });

  it("transition lissée (≈ 700 ms) puis posée", () => {
    const sim = newSim("idle");
    stepSim(sim, "write", 100, false);
    expect(sim.energy).toBeGreaterThan(STATE_TARGETS.idle.energy);
    expect(sim.energy).toBeLessThan(0.3);
    expect(settled(sim, "write")).toBe(false);
    for (let i = 0; i < 60; i++) stepSim(sim, "write", 100, false);
    expect(settled(sim, "write")).toBe(true);
    const f = sim.flow;
    stepSim(sim, "write", 100, false);
    expect(sim.flow - f).toBeCloseTo(0.1 * (1 + 1.6 * sim.energy), 3);
  });

  it("entrée en « done » : éclair du cœur qui retombe", () => {
    const from = newSim("write");
    const sim = newSim("done", from);
    expect(sim.flash).toBe(1);
    expect(settled(sim, "done")).toBe(false);
    for (let i = 0; i < 80; i++) stepSim(sim, "done", 100, false);
    expect(sim.flash).toBe(0);
    expect(settled(sim, "done")).toBe(true);
  });

  it("mouvement réduit : valeurs cibles immédiates, rien ne tourne", () => {
    const sim = newSim("idle");
    stepSim(sim, "write", 16, true);
    expect(sim.energy).toBe(STATE_TARGETS.write.energy);
    expect(sim.spin).toBe(0);
    expect(settled(sim, "write")).toBe(true);
  });
});

// --- Moteur partagé, avec un faux backend ---------------------------------------

type Fake = OrbBackend & { calls: { state: number; px: number; bloom: boolean }[]; lost: (e: unknown) => void };

function setup(opts: { reduced?: boolean; fail?: boolean } = {}) {
  let rafCb: ((t: number) => void) | null = null;
  let t = 0;
  let backend: Fake | null = null;
  const deps: HubDeps = {
    loadBackend: async (onLost) => {
      if (opts.fail) throw new Error("WebGL 2 indisponible");
      const src = { tag: "webgl-canvas" } as unknown as CanvasImageSource;
      const b: Fake = {
        calls: [],
        lost: onLost,
        stats: { renders: 0, cpuMs: 0 },
        render(sim, px, o) {
          b.calls.push({ state: sim.energy, px, bloom: o.bloom });
          return src;
        },
        setTheme: vi.fn(),
        dispose: vi.fn(),
      };
      backend = b;
      return b;
    },
    raf: (cb) => {
      rafCb = cb;
      return 1;
    },
    caf: () => {
      rafCb = null;
    },
    now: () => t,
    dpr: () => 2,
    reduced: () => opts.reduced ?? false,
    theme: () => "light",
    doc: document,
    releaseMs: 10,
  };
  const hub = new OrbHub(deps);
  const tick = (ms = 16) => {
    t += ms;
    const cb = rafCb;
    rafCb = null;
    cb?.(t);
  };
  return { hub, tick, pending: () => rafCb !== null, backend: () => backend! };
}

function client(state: OrbState, size: number) {
  const c = {
    state,
    size,
    visible: true,
    blits: [] as number[],
    readies: 0,
    errors: [] as unknown[],
    blit(_src: CanvasImageSource, px: number) {
      c.blits.push(px);
    },
    ready() {
      c.readies++;
    },
    fail(e: unknown) {
      c.errors.push(e);
    },
  };
  return c satisfies OrbClient;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("moteur partagé (un seul contexte)", () => {
  it("taille de rendu : multiple de 32, sur-échantillonnée, bornée", () => {
    expect(renderPx(24, 1)).toBe(64);
    expect(renderPx(24, 2)).toBe(64);
    expect(renderPx(148, 2)).toBe(320);
    expect(renderPx(400, 2)).toBe(512);
  });

  it("même état : un seul rendu à la plus grande taille, copié dans chaque instance", async () => {
    const { hub, tick, backend } = setup();
    const tab = client("idle", 24);
    const panel = client("idle", 148);
    hub.attach(tab);
    hub.attach(panel);
    await flush();
    tick();
    expect(backend().calls).toHaveLength(1);
    expect(backend().calls[0]).toMatchObject({ px: 320, bloom: true });
    expect(tab.blits).toEqual([320]);
    expect(panel.blits).toEqual([320]);
    expect(tab.readies).toBe(1);
    expect(panel.readies).toBe(1);
  });

  it("états différents : un rendu par état ; mini seul ⇒ sans bloom", async () => {
    const { hub, tick, backend } = setup();
    const tab = client("idle", 24);
    const pill = client("write", 20);
    hub.attach(tab);
    hub.attach(pill);
    await flush();
    tick();
    expect(backend().calls).toHaveLength(2);
    expect(backend().calls.every((c) => c.px === 64 && !c.bloom)).toBe(true);
  });

  it("une seule taille de rendu par image (pas de réallocation entre états)", async () => {
    const { hub, tick, backend } = setup();
    hub.attach(client("idle", 24));
    hub.attach(client("write", 148));
    await flush();
    tick();
    expect(backend().calls.map((c) => c.px)).toEqual([320, 320]);
    expect(backend().calls.map((c) => c.bloom).sort()).toEqual([false, true]);
  });

  it("repos : respiration lente (~20 i/s) ; actif : pleine cadence ; jamais figé", async () => {
    const { hub, tick, pending, backend } = setup();
    const tab = client("idle", 24);
    hub.attach(tab);
    await flush();
    tick();
    // Au repos l'orbe continue de bouger, à cadence réduite : ~1 image / 50 ms.
    for (let i = 0; i < 60; i++) tick(16); // ~1 s
    expect(pending()).toBe(true);
    expect(tab.blits.length).toBeGreaterThanOrEqual(17);
    expect(tab.blits.length).toBeLessThanOrEqual(23);
    const flow = hub.simOf("idle")!.flow;
    for (let i = 0; i < 60; i++) tick(16);
    const restSpeed = hub.simOf("idle")!.flow - flow;
    expect(restSpeed).toBeGreaterThan(0);
    // Activité : l'état actif est rendu à chaque image, l'onglet au repos reste à ~20 i/s.
    const pill = client("write", 20);
    hub.attach(pill);
    const tab0 = tab.blits.length;
    for (let i = 0; i < 60; i++) tick(16);
    expect(pill.blits.length).toBeGreaterThanOrEqual(60);
    expect(tab.blits.length - tab0).toBeLessThanOrEqual(23);
    // Mouvement lent au repos : bien plus lent qu'en écriture sur la même durée.
    const wf = hub.simOf("write")!.flow;
    for (let i = 0; i < 60; i++) tick(16);
    expect(hub.simOf("write")!.flow - wf).toBeGreaterThan(restSpeed * 3);
    // Fin de l'écriture : transition, puis respiration lente — la boucle ne s'arrête pas.
    pill.state = "done";
    hub.update(pill, "write");
    for (let i = 0; i < 300; i++) tick(16);
    expect(pending()).toBe(true);
    expect(settled(hub.simOf("done")!, "done")).toBe(true);
    const n = backend().calls.length;
    for (let i = 0; i < 60; i++) tick(16);
    // Deux états au repos (idle, done) à ~20 i/s chacun.
    expect(backend().calls.length - n).toBeLessThanOrEqual(46);
    expect(backend().calls.length - n).toBeGreaterThanOrEqual(34);
  });

  it("transition continue : le nouvel état part de l'énergie de l'ancien", async () => {
    const { hub, tick } = setup();
    const c = client("write", 148);
    hub.attach(c);
    await flush();
    for (let i = 0; i < 40; i++) tick(100);
    const e = hub.simOf("write")!.energy;
    c.state = "idle";
    hub.update(c, "write");
    expect(hub.simOf("idle")!.energy).toBeCloseTo(e, 5);
    expect(hub.simOf("write")).toBeUndefined();
  });

  it("hors écran : pas de rendu ; de retour à l'écran : une image", async () => {
    const { hub, tick, pending, backend } = setup();
    const c = client("write", 148);
    c.visible = false;
    hub.attach(c);
    await flush();
    tick();
    expect(backend().calls).toHaveLength(0);
    expect(pending()).toBe(false);
    c.visible = true;
    hub.update(c);
    tick();
    expect(backend().calls).toHaveLength(1);
  });

  it("onglet caché : boucle suspendue", async () => {
    const { hub, tick, pending } = setup();
    hub.attach(client("search", 148));
    await flush();
    tick();
    expect(pending()).toBe(true);
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(pending()).toBe(false);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(pending()).toBe(true);
  });

  it("mouvement réduit : une image par changement, jamais de boucle", async () => {
    const { hub, tick, pending, backend } = setup({ reduced: true });
    const c = client("write", 148);
    hub.attach(c);
    await flush();
    tick();
    expect(backend().calls).toHaveLength(1);
    expect(pending()).toBe(false);
  });

  it("perte de contexte : toutes les instances repassent en CSS, y compris les suivantes", async () => {
    const { hub, tick, backend } = setup();
    const a = client("idle", 24);
    const b = client("write", 148);
    hub.attach(a);
    hub.attach(b);
    await flush();
    tick();
    backend().lost(new Event("webglcontextlost"));
    expect(a.errors).toHaveLength(1);
    expect(b.errors).toHaveLength(1);
    expect(backend().dispose).toHaveBeenCalled();
    const c = client("idle", 24);
    hub.attach(c);
    await flush();
    expect(c.errors).toHaveLength(1);
    expect(hub.state).toBe("failed");
  });

  it("WebGL indisponible : onerror, aucune image", async () => {
    const { hub } = setup({ fail: true });
    const c = client("idle", 24);
    hub.attach(c);
    await flush();
    expect(c.errors).toHaveLength(1);
    expect(c.readies).toBe(0);
  });

  it("thème : nouvelles couleurs et nouvelle image fixe", async () => {
    const { hub, tick, backend } = setup();
    const c = client("idle", 148);
    hub.attach(c);
    await flush();
    tick();
    document.documentElement.dataset.theme = "dark";
    await flush();
    expect(backend().setTheme).toHaveBeenCalled();
    tick();
    expect(c.blits).toHaveLength(2);
    delete document.documentElement.dataset.theme;
  });

  it("plus aucune orbe : contexte libéré après un délai", async () => {
    const { hub, tick, backend } = setup();
    const c = client("idle", 24);
    hub.attach(c);
    await flush();
    tick();
    hub.detach(c);
    await new Promise((r) => setTimeout(r, 30));
    expect(backend().dispose).toHaveBeenCalled();
    expect(hub.state).toBe("off");
  });
});

// --- Repli réel ------------------------------------------------------------------

describe("repli sans WebGL", () => {
  afterEach(() => vi.restoreAllMocks());

  it("createOrbBackend lève OrbUnavailable sans WebGL 2", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const { createOrbBackend, OrbUnavailable } = await import("../ai/orb/engine");
    expect(() => createOrbBackend(() => {})).toThrow(OrbUnavailable);
  });

  it("OrbGl monté sans WebGL appelle onerror, jamais onready", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const { default: OrbGl } = await import("../../components/ai/OrbGl.svelte");
    const target = document.createElement("div");
    document.body.appendChild(target);
    const onready = vi.fn();
    const onerror = vi.fn();
    const cmp = mount(OrbGl, { target, props: { state: "write", size: 148, onready, onerror } });
    flushSync();
    await vi.waitFor(() => expect(onerror).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(onready).not.toHaveBeenCalled();
    expect(target.querySelector("canvas.orb-gl")).not.toBeNull();
    unmount(cmp);
    target.remove();
  });
});

describe("CSP (script-src 'self')", () => {
  it("aucun eval ni new Function dans le moteur porté", () => {
    const dir = join(here, "../ai/orb");
    const files = readdirSync(dir).map((f) => join(dir, f));
    files.push(join(here, "../../components/ai/OrbGl.svelte"));
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/\beval\s*\(|new\s+Function\s*\(/);
    }
  });
});
