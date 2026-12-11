// Onglets au niveau `app` (AppState réel, backend simulé) : déplacement,
// raccourcis Ctrl+Maj+PgPréc/PgSuiv, fermeture d'un onglet déplacé pendant la
// confirmation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return { ...real, commands: { ...real.commands, setSession: () => ok(null), markOpened: () => ok(null), recent: () => ok([]) } };
});

import { app } from "../app.svelte";
import { singleGroup } from "../layout";
import type { Tab } from "../tabs";

const tab = (pageId: string): Tab => ({ id: `t-${pageId}`, pageId, panes: [] });
const pages = () => app.focusedGroup.tabs.map((t) => t.pageId);
const activePage = () => app.focusedGroup.tabs[app.focusedGroup.active]?.pageId;

beforeEach(() => {
  vi.useFakeTimers();
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\tmp\ws", missing: false, active: true };
  app.layout = singleGroup({ tabs: ["a", "b", "c"].map(tab), active: 1 });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("onglets (app) : déplacement", () => {
  it("moveActiveTab (Ctrl+Maj+PgPréc/PgSuiv) : un cran, borné aux extrémités", () => {
    app.moveActiveTab(1);
    expect(pages()).toEqual(["a", "c", "b"]);
    expect(activePage()).toBe("b");
    app.moveActiveTab(1); // déjà au bout : rien
    expect(pages()).toEqual(["a", "c", "b"]);
    app.moveActiveTab(-1);
    app.moveActiveTab(-1);
    expect(pages()).toEqual(["b", "a", "c"]);
    expect(app.focusedGroup.active).toBe(0);
    const before = app.layout;
    app.moveActiveTab(-1); // déjà au début : état inchangé
    expect(app.layout).toBe(before);
    app.layout = singleGroup({ tabs: app.focusedGroup.tabs, active: -1 });
    app.moveActiveTab(1); // aucun onglet actif
    expect(pages()).toEqual(["b", "a", "c"]);
  });

  it("moveTab avec activate (glisser) : l'onglet glissé devient actif, même reposé à sa place", () => {
    app.moveTab(0, 2, { activate: true });
    expect(pages()).toEqual(["b", "c", "a"]);
    expect(activePage()).toBe("a");
    app.moveTab(0, 0, { activate: true });
    expect(pages()).toEqual(["b", "c", "a"]);
    expect(activePage()).toBe("b");
    app.moveTab(1, 2); // sans activate : l'actif reste le même onglet
    expect(pages()).toEqual(["b", "a", "c"]);
    expect(activePage()).toBe("b");
  });

  it("onglet déplacé pendant la confirmation de fermeture : c'est l'onglet d'origine qui est fermé", async () => {
    let confirm!: (ok: boolean) => void;
    const pending = new Promise<boolean>((r) => (confirm = r));
    const spy = vi.spyOn(app as unknown as { canClose: (ids: string[]) => Promise<boolean> }, "canClose").mockReturnValue(pending);
    const closing = app.closeTab(0); // « a », confirmation en attente
    expect(spy).toHaveBeenCalledWith(["a"], { tabId: "t-a", fromColumn: 0 });
    app.moveTab(0, 2); // « a » glissé au bout pendant la confirmation
    expect(pages()).toEqual(["b", "c", "a"]);
    confirm(true);
    await closing;
    expect(pages()).toEqual(["b", "c"]);
    expect(activePage()).toBe("b"); // l'onglet actif (b) n'a pas changé
  });

  it("onglet remplacé par une autre page pendant la confirmation : rien n'est fermé", async () => {
    let confirm!: (ok: boolean) => void;
    const pending = new Promise<boolean>((r) => (confirm = r));
    vi.spyOn(app as unknown as { canClose: (ids: string[]) => Promise<boolean> }, "canClose").mockReturnValue(pending);
    const closing = app.closeTab(1);
    app.layout = singleGroup({ tabs: app.focusedGroup.tabs.map((t) => (t.pageId === "b" ? { ...t, pageId: "z" } : t)), active: 1 }); // même onglet, autre page
    confirm(true);
    await closing;
    expect(pages()).toEqual(["a", "z", "c"]);
  });
});
