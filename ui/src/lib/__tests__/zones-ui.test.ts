// @vitest-environment jsdom
// Vue scindée, côté affichage : fenêtre étroite (repli du panneau latéral,
// demande de l'utilisateur), deux colonnes pleines avec hystérésis, séparateur
// (souris, clavier, double-clic) et Ctrl+Alt+→ libre dans l'éditeur.
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { defaultKeymap, historyKeymap } from "@codemirror/commands";
import { fullColumns, isSqueezed, MIN_ZONE_PX, minGroupShare, navFitMax, navOpenFor, zonesNeed } from "../layout";

// Même contournement que format-toolbar.test.ts : version « browser » de Svelte (mount).
const { browserEntry, fake } = vi.hoisted(() => ({
  async browserEntry(spec: "svelte") {
    const { createRequire } = await import("node:module");
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const pkgPath = createRequire(import.meta.url).resolve("svelte/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const entry: string = pkg.exports["." + spec.slice("svelte".length)].browser;
    return import(/* @vite-ignore */ join(dirname(pkgPath), entry).replaceAll("\\", "/"));
  },
  fake: {
    layout: { groups: [{ id: "g1", size: 0.5 }, { id: "g2", size: 0.5 }], focused: 0 },
    resizeGroups: (() => {}) as (sep: number, delta: number, min?: number) => void,
    equalizeGroups: () => {},
  },
}));
vi.mock("svelte", () => browserEntry("svelte"));
vi.mock("../app.svelte", () => ({ app: fake }));

import Splitter from "../../components/Splitter.svelte";

describe("fenêtre étroite", () => {
  it("zonesNeed / navFitMax / isSqueezed : MIN_ZONE_PX par zone, marges de la fenêtre", () => {
    expect(zonesNeed(1)).toBe(MIN_ZONE_PX);
    expect(zonesNeed(3)).toBe(3 * MIN_ZONE_PX + 16);
    expect(navFitMax(1000, 1)).toBe(Infinity); // une zone : jamais de repli pour elle
    expect(navFitMax(0, 3)).toBe(Infinity); // largeur pas encore mesurée
    // 2 zones : 648 px ; marges 3 × 8 : panneau de 300 px au plus dans 972 px.
    expect(navFitMax(972, 2)).toBe(300);
    expect(isSqueezed(972, 300, 2)).toBe(false);
    expect(isSqueezed(972, 301, 2)).toBe(true);
    expect(isSqueezed(500, 480, 1)).toBe(false);
  });

  it("navOpenFor : la demande de l'utilisateur gagne sur la fenêtre étroite, pas sur les panneaux empilés ni le réglage", () => {
    const base = { anyStacked: false, collapsed: false, squeezed: false, forced: false };
    expect(navOpenFor(base)).toBe(true);
    expect(navOpenFor({ ...base, squeezed: true })).toBe(false); // repli automatique
    expect(navOpenFor({ ...base, squeezed: true, forced: true })).toBe(true); // dos, Ctrl+K, dépliage
    expect(navOpenFor({ ...base, anyStacked: true, forced: true })).toBe(false);
    expect(navOpenFor({ ...base, collapsed: true, forced: true })).toBe(false);
  });

  it("aucune combinaison ne rend le panneau impossible à rouvrir : ce que font dos / Ctrl+K (panneaux refermés, réglage levé, navForced) l'ouvre toujours", () => {
    for (const squeezed of [false, true]) {
      // État atteint après openSearch / expandSidebar réussis : plus de panneaux empilés, repli levé, demande notée.
      expect(navOpenFor({ anyStacked: false, collapsed: false, squeezed, forced: true })).toBe(true);
    }
  });
});

describe("deux colonnes pleines : hystérésis", () => {
  it("seuil initial 720 px, puis 700 / 740 selon la valeur actuelle", () => {
    expect(fullColumns(719)).toBe(1);
    expect(fullColumns(720)).toBe(2);
    expect(fullColumns(710, 2)).toBe(2); // pas de bascule autour de 720 pendant un glisser
    expect(fullColumns(699, 2)).toBe(1);
    expect(fullColumns(730, 1)).toBe(1);
    expect(fullColumns(741, 1)).toBe(2);
  });
});

describe("séparateur (Splitter)", () => {
  let cmp: ReturnType<typeof mount> | null = null;
  afterEach(() => {
    if (cmp) unmount(cmp);
    cmp = null;
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  function setup(total = 1000) {
    const resize = vi.spyOn(fake, "resizeGroups").mockImplementation(() => {});
    const equalize = vi.spyOn(fake, "equalizeGroups").mockImplementation(() => {});
    cmp = mount(Splitter, { target: document.body, props: { sep: 0, total: () => total } });
    flushSync();
    const el = document.querySelector<HTMLElement>('[role="separator"]')!;
    return { el, resize, equalize };
  }
  const press = (el: HTMLElement, key: string, shiftKey = false) => {
    const e = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    return e;
  };

  it("rôle, libellé court, valeur (part de la zone de gauche), focalisable", () => {
    const { el } = setup();
    expect(el.getAttribute("aria-label")).toBe("Largeur des colonnes");
    expect(el.getAttribute("aria-orientation")).toBe("vertical");
    expect(el.getAttribute("aria-valuenow")).toBe("50");
    expect(el.tabIndex).toBe(0);
  });

  it("flèches (Maj : grand pas), Début / Fin jusqu'à la borne ; minimum = MIN_ZONE_PX converti en part", () => {
    const { el, resize } = setup(1000);
    const min = minGroupShare(1000);
    expect(press(el, "ArrowRight").defaultPrevented).toBe(true);
    expect(resize).toHaveBeenLastCalledWith(0, 0.02, min);
    press(el, "ArrowLeft", true);
    expect(resize).toHaveBeenLastCalledWith(0, -0.1, min);
    press(el, "Home");
    expect(resize).toHaveBeenLastCalledWith(0, -1, min);
    press(el, "End");
    expect(resize).toHaveBeenLastCalledWith(0, 1, min);
    expect(press(el, "a").defaultPrevented).toBe(false);
    expect(resize).toHaveBeenCalledTimes(4);
  });

  it("double-clic : parts égales", () => {
    const { el, equalize } = setup();
    el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(equalize).toHaveBeenCalledTimes(1);
  });

  it("glisser à la souris : part de la zone de gauche = départ + déplacement / largeur", () => {
    const { el, resize } = setup(1000);
    const pe = (type: string, clientX: number) => {
      const e = new MouseEvent(type, { clientX, button: 0, bubbles: true, cancelable: true });
      Object.defineProperty(e, "pointerId", { value: 1 });
      el.dispatchEvent(e);
    };
    pe("pointerdown", 500);
    pe("pointermove", 600);
    expect(resize).toHaveBeenLastCalledWith(0, expect.closeTo(0.1, 6), minGroupShare(1000));
    pe("pointerup", 600);
    pe("pointermove", 700); // relâché : plus rien
    expect(resize).toHaveBeenCalledTimes(1);
  });
});

describe("Ctrl+Alt+→ libre dans l'éditeur", () => {
  it("aucune commande CodeMirror (keymaps de l'éditeur) n'est liée à Ctrl+Alt+→", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({ state: EditorState.create({ doc: "un deux", extensions: [keymap.of([...defaultKeymap, ...historyKeymap])] }), parent });
    const ev = (mods: KeyboardEventInit) => new KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", keyCode: 39, ...mods } as KeyboardEventInit);
    expect(runScopeHandlers(view, ev({ ctrlKey: true, altKey: true }), "editor")).toBe(false);
    // Témoin : Ctrl+→ (mot suivant) est bien lié.
    expect(runScopeHandlers(view, ev({ ctrlKey: true }), "editor")).toBe(true);
    view.destroy();
  });
});
