// @vitest-environment jsdom
// Vue scindée, lot 7, au niveau `app` (AppState réel, backend simulé) : page
// glissée depuis l'arbre et déposée sur une zone (app.openPageAt) : barre à
// l'index visé, centre, nouvelle colonne, 8 zones au plus, place insuffisante,
// doublon voulu, pièce jointe refusée.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "$bindings";

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return { ...real, commands: { ...real.commands, setSession: () => ok(null), markOpened: () => ok(null), recent: () => ok([]) } };
});

import { app } from "../app.svelte";
import { MAX_GROUPS, newGroup, zonesNeed, type Layout } from "../layout";
import { newTab } from "../tabs";

const page = (id: string, attachment = false): TreeNode => ({
  id, title: id, icon: "", parentId: null, sortOrder: 0, createdAt: "", updatedAt: "",
  isFavorite: false, isFolder: false, relativePath: `${id}.md`, childCount: 0, children: [],
  attachment: attachment ? ({ name: `${id}.pdf` } as unknown as TreeNode["attachment"]) : null,
});

const pages = () => app.layout.groups.map((g) => g.tabs.map((t) => t.pageId));
const actives = () => app.layout.groups.map((g) => g.active);

function layout(groups: string[][], focused = 0): Layout {
  return { groups: groups.map((ps) => newGroup(ps.map((p) => newTab(p)), ps.length ? 0 : -1, 1 / groups.length)), focused };
}
const gid = (i: number) => app.layout.groups[i].id;

beforeEach(() => {
  vi.useFakeTimers();
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
  app.tree = [...["a", "b", "c", "x", "y"].map((id) => page(id)), page("pj", true)];
  app.commentsPage = null;
  app.commentsGroup = null;
  app.dropPreview = null;
  document.body.innerHTML = "";
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("page glissée depuis l'arbre (app.openPageAt)", () => {
  it("barre d'une zone : nouvel onglet à l'index visé, actif, sa zone devient active", () => {
    app.layout = layout([["a", "b"], ["x", "y"]], 0);
    expect(app.openPageAt("c", { kind: "bar", groupId: gid(1), index: 1 })).toBe(true);
    expect(pages()).toEqual([["a", "b"], ["x", "c", "y"]]);
    expect(actives()).toEqual([0, 1]);
    expect(app.layout.focused).toBe(1);
  });

  it("centre d'une zone : au bout de ses onglets, actif", () => {
    app.layout = layout([["a"], ["x", "y"]], 0);
    expect(app.openPageAt("c", { kind: "center", groupId: gid(1) })).toBe(true);
    expect(pages()).toEqual([["a"], ["x", "y", "c"]]);
    expect(actives()).toEqual([0, 2]);
    expect(app.layout.focused).toBe(1);
  });

  it("bord : nouvelle colonne du côté visé avec la page, qui devient la zone active", () => {
    app.layout = layout([["a"], ["x"]], 0);
    expect(app.openPageAt("c", { kind: "edge", groupId: gid(0), side: "right" })).toBe(true);
    expect(pages()).toEqual([["a"], ["c"], ["x"]]);
    expect(app.layout.focused).toBe(1);
    expect(app.openPageAt("b", { kind: "edge", groupId: gid(0), side: "left" })).toBe(true);
    expect(pages()).toEqual([["b"], ["a"], ["c"], ["x"]]);
    expect(app.layout.focused).toBe(0);
  });

  it("doublon voulu : page déjà ouverte, même dans la zone visée, un second onglet est créé", () => {
    app.layout = layout([["a", "b"], ["x"]], 1);
    expect(app.openPageAt("a", { kind: "bar", groupId: gid(0), index: 2 })).toBe(true);
    expect(pages()).toEqual([["a", "b", "a"], ["x"]]);
    expect(actives()).toEqual([2, 0]);
    expect(app.layout.focused).toBe(0);
    const [t0, , t2] = app.layout.groups[0].tabs;
    expect(t0.id).not.toBe(t2.id);
    expect(app.openPageAt("x", { kind: "edge", groupId: gid(1), side: "right" })).toBe(true);
    expect(pages()).toEqual([["a", "b", "a"], ["x"], ["x"]]);
  });

  it(`${MAX_GROUPS} zones au plus : bord refusé avec un message ; barre et centre restent possibles`, () => {
    app.layout = layout(Array.from({ length: MAX_GROUPS }, () => ["a"]));
    const toast = vi.spyOn(app, "toast");
    const before = app.layout;
    expect(app.openPageAt("c", { kind: "edge", groupId: gid(3), side: "right" })).toBe(false);
    expect(app.layout).toBe(before);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(app.openPageAt("c", { kind: "center", groupId: gid(3) })).toBe(true);
    expect(app.layout.groups).toHaveLength(MAX_GROUPS);
    expect(pages()[3]).toEqual(["a", "c"]);
  });

  it("place insuffisante (panneau latéral replié compris) : bord refusé avec un message", () => {
    app.layout = layout([["a"], ["x"]]);
    vi.spyOn(app, "rowRoom").mockReturnValue(zonesNeed(3) - 1);
    const toast = vi.spyOn(app, "toast");
    expect(app.openPageAt("c", { kind: "edge", groupId: gid(1), side: "left" })).toBe(false);
    expect(pages()).toEqual([["a"], ["x"]]);
    expect(toast.mock.calls[0][1]).toMatch(/place/);
  });

  it("arbre déplié jusqu'à la page ouverte ; session enregistrée (scheduleSession) à chaque ouverture", () => {
    const child = { ...page("enfant"), parentId: "dossier" };
    const folder = { ...page("dossier"), isFolder: true, childCount: 1, children: [child] };
    app.tree = [...app.tree, folder];
    app.expanded = [];
    app.layout = layout([["a"], ["x"]]);
    const save = vi.spyOn(app, "scheduleSession");
    expect(app.openPageAt("enfant", { kind: "center", groupId: gid(1) })).toBe(true);
    expect(app.expanded).toContain("dossier");
    expect(save).toHaveBeenCalledTimes(1);
    expect(app.openPageAt("enfant", { kind: "edge", groupId: gid(0), side: "left" })).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    save.mockClear();
    app.openPageAt("pj", { kind: "center", groupId: gid(0) }); // refusé : rien à enregistrer
    expect(save).not.toHaveBeenCalled();
  });

  it("pièce jointe, page inconnue, zone disparue : rien n'est ouvert", () => {
    app.layout = layout([["a"], ["x"]]);
    const before = app.layout;
    expect(app.openPageAt("pj", { kind: "center", groupId: gid(0) })).toBe(false);
    expect(app.openPageAt("inconnue", { kind: "center", groupId: gid(0) })).toBe(false);
    expect(app.openPageAt("c", { kind: "bar", groupId: "zone-disparue", index: 0 })).toBe(false);
    expect(app.layout).toBe(before);
  });
});
