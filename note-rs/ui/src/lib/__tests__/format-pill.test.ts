// @vitest-environment jsdom
// Pilule de mise en forme (FormatPill.svelte) en sortie : PagePane la monte dans
// `{#if pill && sel}` et lui passe `pill.x`, `pill.below`, `sel.active`. Quand la
// sélection disparaît, `pill` passe à null mais la pilule reste montée le temps de
// sa transition de sortie (`out:pillOut`) : rien ne doit relire une prop calculée
// depuis un `pill` devenu null (E2E du 23/11 : « Cannot read properties of null
// (reading 'below') », 3 fois).
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import FormatPill from "../../components/FormatPill.svelte";

// Même contournement que format-toolbar.test.ts : version « browser » de Svelte (mount).
const { browserEntry } = vi.hoisted(() => ({
  async browserEntry(spec: "svelte" | "svelte/reactivity") {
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
vi.mock("svelte/reactivity", () => browserEntry("svelte/reactivity"));
// L'état de l'app (Tauri) n'est pas utile ici : seulement « animations réduites ? ».
vi.mock("../app.svelte", () => ({ motionReduced: () => false }));

const NO_MARKS = { bold: false, italic: false, underline: false, strike: false, highlight: false, code: false, link: false, wikilink: false };
type Pos = { x: number; y: number; below: boolean };

/** Images clés demandées par les transitions (jsdom n'a pas l'API Web Animations :
 *  animations simulées, terminées aussitôt). */
let frames: Keyframe[][] = [];
beforeAll(() => {
  Element.prototype.animate = function (kf: Keyframe[] | PropertyIndexedKeyframes | null) {
    frames.push((kf ?? []) as Keyframe[]);
    const a = {
      onfinish: null as null | (() => void),
      currentTime: 0,
      playState: "running",
      cancel() {},
      finish() {
        a.onfinish?.();
      },
      play() {},
      pause() {},
      effect: null,
    };
    // Fin immédiate (tâche suivante), une fois `onfinish` posé par Svelte.
    setTimeout(() => a.onfinish?.(), 0);
    return a as unknown as Animation;
  };
});

let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  frames = [];
  document.body.innerHTML = "";
});

/** Monte la pilule comme PagePane : props lues depuis une position qui peut devenir null. */
function setup(pos: Pos) {
  const store = new SvelteMap<"pos", Pos | null>([["pos", pos]]);
  const cur = () => store.get("pos")!;
  const cmp = mount(FormatPill, {
    target: document.body,
    props: {
      get x() {
        return cur().x;
      },
      get y() {
        return cur().y;
      },
      get below() {
        return cur().below;
      },
      active: NO_MARKS,
      onInline: vi.fn(),
      onLine: vi.fn(),
      onComment: vi.fn(),
    },
  });
  flushSync();
  return { store, cmp };
}

describe("FormatPill : sortie", () => {
  it("se retire (out:pillOut) sans relire ses props après la disparition de la sélection", async () => {
    const errors: unknown[] = [];
    const onErr = (e: ErrorEvent) => errors.push(e.error);
    window.addEventListener("error", onErr);
    cleanup.push(() => window.removeEventListener("error", onErr));

    const { store, cmp } = setup({ x: 200, y: 40, below: true });
    const pill = document.querySelector('[data-testid="format-pill"]')!;
    expect(pill.classList.contains("below")).toBe(true);

    // Ordre de PagePane : la sélection disparaît (pill → null), PUIS le bloc
    // `{#if}` retire la pilule avec sa transition de sortie.
    store.set("pos", null);
    let thrown: unknown = null;
    let done: Promise<void> | null = null;
    try {
      done = unmount(cmp, { outro: true });
      flushSync();
      await done;
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeNull();
    expect(document.querySelector('[data-testid="format-pill"]')).toBeNull();
    expect(errors).toEqual([]);
    // Sortie vers le bas (dernière position « sous la sélection »), pas vers le haut.
    const out = frames.flat().map((f) => String(f.transform ?? ""));
    expect(out.some((t) => t.includes("translate(-50%,") && !t.includes("calc(-100%"))).toBe(true);
  });
});
