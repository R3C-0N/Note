// Câblage réel : AppState.refreshTree ⇒ DraftKeeper ⇒ getPage, avec les
// commandes du backend simulées (aucune app, aucun IPC).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "$bindings";
import { singleGroup } from "../layout";

const state = vi.hoisted(() => ({
  tree: [] as unknown[],
  getPage: "ok" as "ok" | "notFound",
  getPageCalls: 0,
}));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      getTree: () => ok(state.tree),
      listFavorites: () => ok([]),
      recent: () => ok([]),
      updateContent: () =>
        Promise.resolve({ status: "error" as const, error: { kind: "notFound" as const, message: "absente" } }),
      setSession: () => ok(null),
      getPage: () => {
        state.getPageCalls++;
        return state.getPage === "ok"
          ? ok({ id: "p" })
          : Promise.resolve({ status: "error" as const, error: { kind: "notFound" as const, message: "absente" } });
      },
    },
  };
});

const page = (id: string): TreeNode => ({
  id, title: id, icon: "", parentId: null, sortOrder: 0, createdAt: "", updatedAt: "",
  isFavorite: false, isFolder: false, relativePath: `${id}.md`, childCount: 0, children: [], attachment: null,
});

describe("V1 : refreshTree ne purge pas un brouillon sur un arbre transitoire", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.getPageCalls = 0;
  });
  afterEach(() => vi.useRealTimers());

  async function fresh() {
    const { app } = await import("../app.svelte");
    app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
    state.tree = [page("p"), page("q")];
    await app.refreshTree();
    app.drafts = { p: { text: "texte local en conflit", conflict: true, error: null, W: "W" } };
    return app;
  }

  it("page absente d'un relevé puis présente au suivant ⇒ brouillon conservé", async () => {
    const app = await fresh();
    state.tree = [page("q")]; // fichier supprimé…
    await app.refreshTree();
    expect(app.drafts.p).toBeDefined();
    await vi.advanceTimersByTimeAsync(300);
    state.tree = [page("p"), page("q")]; // … puis recréé (git checkout, synchro)
    await app.refreshTree();
    await vi.advanceTimersByTimeAsync(5000);
    expect(app.drafts.p?.text).toBe("texte local en conflit");
    expect(state.getPageCalls).toBe(0);
  });

  it("page absente et getPage ⇒ notFound ⇒ brouillon purgé (après le délai)", async () => {
    const app = await fresh();
    state.tree = [page("q")];
    state.getPage = "notFound";
    await app.refreshTree();
    expect(app.drafts.p).toBeDefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(state.getPageCalls).toBe(1);
    expect(app.drafts.p).toBeUndefined();
  });

  it("S-B1 : envoi d'un brouillon en notFound ⇒ toujours « non enregistré » tant que la disparition n'est pas confirmée", async () => {
    const app = await fresh();
    // brouillon en échec (pas en conflit) : flushAll le renvoie et reçoit notFound
    app.drafts = { p: { text: "texte local", conflict: false, error: "Écriture refusée", W: "W" } };
    state.tree = [page("q")];
    state.getPage = "notFound";
    await app.refreshTree(); // vérification programmée
    expect(await app.flushAll()).toBe(false); // une fermeture de fenêtre demanderait confirmation
    expect(app.unsavedTitles()).toContain("p");
    await vi.advanceTimersByTimeAsync(2000); // disparition confirmée
    expect(app.drafts.p).toBeUndefined();
    expect(await app.flushAll()).toBe(true);
  });

  it("F1 : onglet d'une page absente d'un relevé ⇒ gardé ; réapparue ⇒ toujours ouvert ; disparition confirmée ⇒ fermé", async () => {
    const app = await fresh();
    app.drafts = {};
    app.layout = singleGroup({ tabs: [{ id: "t-p", pageId: "p", panes: [] }, { id: "t-q", pageId: "q", panes: [] }], active: 0 });
    state.tree = [page("q")];
    state.getPage = "notFound";
    await app.refreshTree();
    expect(app.focusedGroup.tabs.map((t) => t.pageId)).toEqual(["p", "q"]); // pas fermé sur un relevé transitoire
    state.tree = [page("p"), page("q")];
    await app.refreshTree();
    await vi.advanceTimersByTimeAsync(3000);
    expect(app.focusedGroup.tabs.map((t) => t.pageId)).toEqual(["p", "q"]);
    state.tree = [page("q")];
    await app.refreshTree();
    await vi.advanceTimersByTimeAsync(2000);
    expect(app.focusedGroup.tabs.map((t) => t.pageId)).toEqual(["q"]); // confirmé ⇒ fermé
  });

  it("v5 : onglet d'une page momentanément absente ⇒ garde son dernier titre (pas « … »)", async () => {
    const app = await fresh();
    state.tree = [{ ...page("p"), title: "Courses de la semaine" }, page("q")];
    await app.refreshTree();
    state.tree = [page("q")];
    state.getPage = "ok"; // pas de disparition confirmée
    await app.refreshTree();
    expect(app.meta("p")).toBeUndefined();
    expect(app.shownMeta("p")?.title).toBe("Courses de la semaine");
    state.tree = [{ ...page("p"), title: "Courses renommées" }, page("q")];
    await app.refreshTree();
    expect(app.shownMeta("p")?.title).toBe("Courses renommées");
  });

  it("page absente de l'arbre mais getPage la trouve ⇒ brouillon conservé", async () => {
    const app = await fresh();
    state.tree = [page("q")];
    state.getPage = "ok";
    await app.refreshTree();
    await vi.advanceTimersByTimeAsync(2000);
    expect(state.getPageCalls).toBe(1);
    expect(app.drafts.p).toBeDefined();
  });
});
