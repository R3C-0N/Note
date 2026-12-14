// @vitest-environment jsdom
// Coquille montée pendant le démarrage progressif (App.svelte, vrai store) :
// squelette tant que la session n'est pas lue, puis coquille INERTE tant que la
// session n'est pas appliquée (clics, glisser, raccourcis) ; Ctrl+N sans effet
// pendant ce temps ; une fois prête, la coquille répond. Commandes simulées.
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";

// Même contournement que zones-ui.test.ts : version « browser » de Svelte (mount).
const { browserEntry, ipc } = vi.hoisted(() => {
  const pending = new Map<string, ((r: unknown) => void)[]>();
  const calls: string[] = [];
  const deferred = (name: string) => () => {
    calls.push(name);
    return new Promise((res) => pending.set(name, [...(pending.get(name) ?? []), res]));
  };
  const settle = (name: string, data: unknown) => {
    const list = pending.get(name) ?? [];
    pending.delete(name);
    for (const r of list) r({ status: "ok", data });
  };
  return {
    async browserEntry(spec: "svelte") {
      const { createRequire } = await import("node:module");
      const { readFileSync } = await import("node:fs");
      const { dirname, join } = await import("node:path");
      const pkgPath = createRequire(import.meta.url).resolve("svelte/package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const entry: string = pkg.exports["." + spec.slice("svelte".length)].browser;
      return import(/* @vite-ignore */ join(dirname(pkgPath), entry).replaceAll("\\", "/"));
    },
    ipc: { calls, deferred, settle },
  };
});
vi.mock("svelte", () => browserEntry("svelte"));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: () => Promise.resolve("C:\\Users\\x") }));
vi.mock("@tauri-apps/api/window", () => {
  const win = { onCloseRequested: () => Promise.resolve(() => {}), isMaximized: () => Promise.resolve(false), onResized: () => Promise.resolve(() => {}) };
  return { getCurrentWindow: () => win };
});
vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const listener = { listen: () => Promise.resolve(() => {}) };
  const events = new Proxy({}, { get: () => listener });
  const explicit: Record<string, unknown> = {
    getSettings: ipc.deferred("getSettings"),
    listWorkspaces: ipc.deferred("listWorkspaces"),
    getActiveWorkspace: ipc.deferred("getActiveWorkspace"),
    getTree: ipc.deferred("getTree"),
    listFavorites: ipc.deferred("listFavorites"),
    recent: ipc.deferred("recent"),
    getSession: ipc.deferred("getSession"),
    createQuickNote: ipc.deferred("createQuickNote"),
  };
  // Toute autre commande : réponse vide immédiate (notée).
  const commands = new Proxy(real.commands, {
    get: (_t, k: string) =>
      explicit[k] ??
      (() => {
        ipc.calls.push(k);
        return Promise.resolve({ status: "ok", data: null });
      }),
  });
  return { ...real, events, commands };
});

// jsdom : pas de ResizeObserver (barre d'onglets, coquille).
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

import App from "../../App.svelte";

const W = "11111111-1111-4111-8111-111111111111";
const WS = { id: W, name: "Notes", icon: "", root: "C:\\notes", missing: false, active: true };
const SETTINGS = { theme: "light", spellcheckEnabled: false, spellcheckLanguage: "fr-FR", sidebarCollapsed: false, aiEnabled: false, aiPanelModel: "sonnet", aiInlineModel: "haiku", aiConsent: false, aiDefaultScope: "note" };
const SESSION = { openTabs: [], activeTab: null, sidebarCollapsed: null, sidebarWidth: 300, expandedNodes: [], lastPageId: null };

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  flushSync();
};
/** Inerte : attribut, ou propriété posée par Svelte (jsdom ne la reflète pas). */
const isInert = (el: Element) => el.hasAttribute("inert") || (el as HTMLElement & { inert?: boolean }).inert === true;
const q = (sel: string) => document.querySelector<HTMLElement>(sel);

let cmp: ReturnType<typeof mount> | null = null;
afterEach(() => {
  if (cmp) unmount(cmp);
  cmp = null;
  document.body.innerHTML = "";
});

describe("coquille pendant le démarrage", () => {
  it("squelette, puis coquille inerte pendant la restauration (Ctrl+N sans effet), puis active", async () => {
    cmp = mount(App, { target: document.body });
    await flush();
    ipc.settle("getSettings", SETTINGS);
    ipc.settle("listWorkspaces", [WS]);
    await flush();
    // Réglages lus, espace en ouverture : structure en squelette, annoncée.
    expect(q('[data-testid="boot-skeleton"]')).not.toBeNull();
    expect(q('[data-testid="boot-skeleton"] [role="status"]')?.textContent).toContain("Ouverture de l'espace");
    expect(q('[data-testid="boot-skeleton"]')?.textContent).toContain("Notes");

    ipc.settle("getActiveWorkspace", WS);
    await flush();
    // Session pas encore lue : squelette gardé (pas de saut de la barre latérale).
    expect(q('[data-testid="boot-skeleton"]')).not.toBeNull();
    expect(q('[data-testid="sidebar"]')).toBeNull();

    ipc.settle("getSession", SESSION);
    await flush();
    // Session lue, arbre pas encore : vraie coquille, mais inerte et occupée.
    const nav = q('[data-testid="sidebar"]');
    expect(nav).not.toBeNull();
    expect(q('[data-testid="boot-skeleton"]')).toBeNull();
    expect(isInert(nav!.closest(".navbox")!)).toBe(true);
    expect(isInert(q(".work")!)).toBe(true);
    expect(q(".work")!.getAttribute("aria-busy")).toBe("true");
    expect(q(".shell")!.classList.contains("busy")).toBe(true);
    expect(q('[data-testid="tree-skeleton"]')).not.toBeNull();
    // Raccourci pendant la restauration : aucune note créée.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", ctrlKey: true, bubbles: true }));
    await flush();
    expect(ipc.calls).not.toContain("createQuickNote");

    ipc.settle("getTree", []);
    ipc.settle("listFavorites", []);
    ipc.settle("recent", []);
    await flush();
    await flush();
    expect(document.documentElement.dataset.ready).toBe("1");
    expect(isInert(q(".navbox")!)).toBe(false);
    expect(isInert(q(".work")!)).toBe(false);
    expect(q(".shell")!.classList.contains("busy")).toBe(false);
    expect(q('[data-testid="tree-skeleton"]')).toBeNull();
    // Prête : Ctrl+N crée une note.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", ctrlKey: true, bubbles: true }));
    await flush();
    expect(ipc.calls).toContain("createQuickNote");
  }, 60_000);
});
