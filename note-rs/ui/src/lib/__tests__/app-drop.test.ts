// AppState.applyDrop / move : commandes du backend simulées (aucune app, aucun IPC).
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "$bindings";

const calls = vi.hoisted(() => ({
  reorder: [] as unknown[][],
  movePage: [] as unknown[][],
  getTree: 0,
  /** Erreur typée renvoyée par reorder / movePage (sinon succès). */
  fail: null as null | { kind: string; message: string },
}));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  const res = <T>(data: T) => (calls.fail ? Promise.resolve({ status: "error" as const, error: calls.fail }) : ok(data));
  return {
    ...real,
    commands: {
      ...real.commands,
      getTree: () => (calls.getTree++, ok([])),
      listFavorites: () => ok([]),
      recent: () => ok([]),
      setSession: () => ok(null),
      reorder: (...a: unknown[]) => (calls.reorder.push(a), res(null)),
      movePage: (...a: unknown[]) => (calls.movePage.push(a), res({ id: a[1] })),
    },
  };
});

const node = (id: string, parentId: string | null, children: TreeNode[] = []): TreeNode => ({
  id, title: id, icon: "", parentId, sortOrder: 0, createdAt: "", updatedAt: "",
  isFavorite: false, isFolder: children.length > 0, relativePath: `${id}.md`, childCount: children.length, children, attachment: null,
});

async function fresh() {
  const { app } = await import("../app.svelte");
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
  app.tree = [node("A", null), node("F", null, [node("F1", "F")])];
  app.expanded = [];
  app.toasts = [];
  calls.reorder = [];
  calls.movePage = [];
  calls.getTree = 0;
  calls.fail = null;
  app.dropping = false;
  return app;
}

// Premier chargement de l'app : plus d'une seconde, au-delà des 5 s du délai
// d'un test quand toute la suite tourne en parallèle. Fait une fois, hors délai.
beforeAll(async () => {
  await import("../app.svelte");
}, 60_000);

describe("applyDrop", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("flushAll en échec ⇒ aucune commande, avertissement « Déplacement annulé »", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(false);
    expect(await app.applyDrop({ kind: "move", id: "A", parentId: "F", index: 0, W: "W" })).toBe(false);
    expect(await app.applyDrop({ kind: "reorder", id: "A", parentId: null, orderedIds: ["F", "A"], W: "W" })).toBe(false);
    expect(calls.movePage).toEqual([]);
    expect(calls.reorder).toEqual([]);
    expect(app.toasts.some((t) => t.kind === "warn" && t.text.startsWith("Déplacement annulé"))).toBe(true);
  });

  it("reorder ⇒ commands.reorder(W, parent, ids), arbre relu", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    expect(await app.applyDrop({ kind: "reorder", id: "A", parentId: null, orderedIds: ["F", "A"], W: "W" })).toBe(true);
    expect(calls.reorder).toEqual([["W", null, ["F", "A"]]]);
    expect(calls.movePage).toEqual([]);
    expect(calls.getTree).toBe(1);
  });

  it("move ⇒ commands.movePage(W, id, parent, index), dossier visé déplié", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    expect(await app.applyDrop({ kind: "move", id: "A", parentId: "F", index: 0, W: "W" })).toBe(true);
    expect(calls.movePage).toEqual([["W", "A", "F", 0]]);
    expect(app.expanded).toContain("F");
  });

  it("noop / refuse ⇒ rien n'est appelé", async () => {
    const app = await fresh();
    const flush = vi.spyOn(app, "flushAll").mockResolvedValue(true);
    expect(await app.applyDrop({ kind: "noop", W: "W" })).toBe(false);
    expect(await app.applyDrop({ kind: "refuse", reason: "self", W: "W" })).toBe(false);
    expect(flush).not.toHaveBeenCalled();
    expect(calls.movePage.length + calls.reorder.length).toBe(0);
  });

  it("« Déplacer vers » (move) passe par applyDrop : en dernier, annulé si flushAll échoue", async () => {
    const app = await fresh();
    const flush = vi.spyOn(app, "flushAll").mockResolvedValue(true);
    await app.move("A", "F");
    expect(calls.movePage).toEqual([["W", "A", "F", 1]]);
    flush.mockResolvedValue(false);
    await app.move("A", null);
    expect(calls.movePage.length).toBe(1);
  });

  it.each(["invalidMove", "notAFolder"])("erreur %s ⇒ toast d'erreur et arbre relu", async (kind) => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    calls.fail = { kind, message: "refusé" };
    expect(await app.applyDrop({ kind: "move", id: "A", parentId: "F", index: 0, W: "W" })).toBe(false);
    const prefix = kind === "notAFolder" ? "Pas un dossier" : "Déplacement impossible";
    expect(app.toasts.filter((t) => t.kind === "error").map((t) => t.text)).toEqual([`${prefix} : refusé`]);
    expect(calls.getTree).toBe(1);
    expect(app.dropping).toBe(false);
  });

  it("erreur workspaceChanged ⇒ pas de toast (une bascule a eu lieu), arbre relu", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    calls.fail = { kind: "workspaceChanged", message: "autre workspace" };
    expect(await app.applyDrop({ kind: "reorder", id: "A", parentId: null, orderedIds: ["F", "A"], W: "W" })).toBe(false);
    expect(app.toasts).toEqual([]);
    expect(calls.getTree).toBe(1);
  });

  it("non réentrant : un second déplacement pendant le premier est ignoré (glisser comme « Déplacer vers »)", async () => {
    const app = await fresh();
    let release!: (v: boolean) => void;
    const flush = vi.spyOn(app, "flushAll").mockReturnValueOnce(new Promise<boolean>((r) => (release = r)));
    const first = app.applyDrop({ kind: "move", id: "A", parentId: "F", index: 0, W: "W" });
    expect(app.dropping).toBe(true);
    expect(await app.applyDrop({ kind: "reorder", id: "A", parentId: null, orderedIds: ["F", "A"], W: "W" })).toBe(false);
    expect(await app.move("A", null)).toBe(false);
    expect(flush).toHaveBeenCalledTimes(1);
    release(true);
    expect(await first).toBe(true);
    expect(app.dropping).toBe(false);
    expect(calls.movePage).toEqual([["W", "A", "F", 0]]);
    expect(calls.reorder).toEqual([]);
  });

  it("drapeau dropping remis à faux même si flushAll lève", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockRejectedValue(new Error("boum"));
    expect(await app.applyDrop({ kind: "move", id: "A", parentId: "F", index: 0, W: "W" })).toBe(false);
    expect(app.dropping).toBe(false);
  });

  it("plan calculé sur un autre workspace (W périmé) ⇒ refusé, rien n'est appelé", async () => {
    const app = await fresh();
    const flush = vi.spyOn(app, "flushAll").mockResolvedValue(true);
    expect(await app.applyDrop({ kind: "move", id: "A", parentId: "F", index: 0, W: "ancien" })).toBe(false);
    expect(flush).not.toHaveBeenCalled();
    expect(calls.movePage.length + calls.reorder.length).toBe(0);
    expect(app.toasts).toEqual([]);
  });
});
