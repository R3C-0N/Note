// @vitest-environment jsdom
// Structure affichée au démarrage pendant l'ouverture de l'espace (BootSkeleton) :
// zone occupée (aria-busy), bande de déplacement et boutons de fenêtre, nom de
// l'espace s'il est déjà connu du registre.
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";

// Même contournement que zones-ui.test.ts : version « browser » de Svelte (mount).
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
    workspaces: [] as { id: string; name: string; icon: string; active: boolean }[],
    sidebarWidth: null as number | null,
    ws: null as { id: string; name: string; icon: string; active: boolean } | null,
  },
}));
vi.mock("svelte", () => browserEntry("svelte"));
vi.mock("../app.svelte", () => ({ app: fake }));
vi.mock("@tauri-apps/api/window", () => {
  const win = { isMaximized: () => Promise.resolve(false), onResized: () => Promise.resolve(() => {}) };
  return { getCurrentWindow: () => win };
});

import BootSkeleton from "../../components/BootSkeleton.svelte";

let cmp: ReturnType<typeof mount> | null = null;
afterEach(() => {
  if (cmp) unmount(cmp);
  cmp = null;
  document.body.innerHTML = "";
});

const root = () => document.querySelector<HTMLElement>('[data-testid="boot-skeleton"]')!;

describe("BootSkeleton", () => {
  it("zone occupée, bande de déplacement, boutons de fenêtre, barres en squelette", () => {
    fake.workspaces = [];
    cmp = mount(BootSkeleton, { target: document.body });
    flushSync();
    expect(root().getAttribute("aria-busy")).toBe("true");
    expect(root().querySelector("[data-tauri-drag-region]")).not.toBeNull();
    expect(root().querySelectorAll("button").length).toBeGreaterThan(0); // WindowControls
    expect(root().querySelectorAll(".skel").length).toBeGreaterThan(3);
    // Barres décoratives : masquées aux lecteurs d'écran.
    expect(root().querySelector(".nav")!.getAttribute("aria-hidden")).toBe("true");
  });

  it("espace déjà ouvert d'après le registre : son nom affiché, largeur de la barre latérale par défaut", () => {
    fake.workspaces = [
      { id: "a", name: "Autre", icon: "", active: false },
      { id: "b", name: "Mon espace", icon: "", active: true },
    ];
    cmp = mount(BootSkeleton, { target: document.body });
    flushSync();
    expect(root().textContent).toContain("Mon espace");
    expect(root().textContent).not.toContain("Autre");
    expect(root().querySelector<HTMLElement>(".nav")!.style.flexBasis).toMatch(/px$/);
  });
});
