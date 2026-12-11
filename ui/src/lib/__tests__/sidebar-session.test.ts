// Largeur et repli de la barre latérale par workspace : un changement d'espace
// n'hérite pas des réglages de l'ancien, même si sa session est illisible.
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ session: "error" as "ok" | "error" }));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      getTree: () => ok([]),
      listFavorites: () => ok([]),
      recent: () => ok([]),
      setSession: () => ok(null),
      getSession: () =>
        state.session === "ok"
          ? ok({ openTabs: [], activeTab: null, sidebarCollapsed: true, sidebarWidth: 333, expandedNodes: [], lastPageId: null })
          : Promise.resolve({ status: "error" as const, error: { kind: "io" as const, message: "illisible" } }),
    },
  };
});

const ws = (id: string) => ({ id, name: id, icon: "", root: `C:\tmp\${id}`, missing: false, active: true });

describe("barre latérale par workspace", () => {
  it("session illisible : largeur et repli remis à zéro, pas hérités", async () => {
    const { app } = await import("../app.svelte");
    app.sidebarWidth = 420;
    app.sidebarCollapsedOverride = true;
    state.session = "error";
    await app.loadWorkspace(ws("B"), true);
    expect(app.sidebarWidth).toBeNull();
    expect(app.sidebarCollapsedOverride).toBeNull();
  });

  it("session lisible : réglages du workspace restaurés", async () => {
    const { app } = await import("../app.svelte");
    state.session = "ok";
    await app.loadWorkspace(ws("C"), true);
    expect(app.sidebarWidth).toBe(333);
    expect(app.sidebarCollapsedOverride).toBe(true);
  });

  it("setters : repli et largeur enregistrés", async () => {
    const { app } = await import("../app.svelte");
    app.sidebarCollapsedOverride = null;
    app.collapseSidebar();
    expect(app.sidebarCollapsedOverride).toBe(true);
    app.setSidebarWidth(250);
    expect(app.sidebarWidth).toBe(250);
  });
});
