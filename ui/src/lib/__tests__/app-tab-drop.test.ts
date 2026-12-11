// @vitest-environment jsdom
// Vue scindée, lot 6, au niveau `app` (AppState réel, backend simulé) : dépôt
// d'un onglet glissé dans une autre zone ou une nouvelle colonne (activation,
// zone vidée fermée, identifiant gardé), menu contextuel des onglets, texte en
// cours du panneau des commentaires.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "$bindings";

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return { ...real, commands: { ...real.commands, setSession: () => ok(null), markOpened: () => ok(null), recent: () => ok([]) } };
});

import { app } from "../app.svelte";
import { allTabs, MAX_GROUPS, newGroup, zonesNeed, type Layout } from "../layout";
import { newTab } from "../tabs";
import { shouldRemember } from "../viewStates";

const page = (id: string): TreeNode => ({
  id, title: id, icon: "", parentId: null, sortOrder: 0, createdAt: "", updatedAt: "",
  isFavorite: false, isFolder: false, relativePath: `${id}.md`, childCount: 0, children: [], attachment: null,
});

const pages = () => app.layout.groups.map((g) => g.tabs.map((t) => t.pageId));
const actives = () => app.layout.groups.map((g) => g.active);

function layout(groups: string[][], focused = 0): Layout {
  return { groups: groups.map((ps) => newGroup(ps.map((p) => newTab(p)), ps.length ? 0 : -1, 1 / groups.length)), focused };
}
const gid = (i: number) => app.layout.groups[i].id;
const tid = (g: number, i: number) => app.layout.groups[g].tabs[i].id;

beforeEach(() => {
  vi.useFakeTimers();
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
  app.tree = ["a", "b", "c", "x", "y"].map(page);
  app.commentsPage = null;
  app.commentsGroup = null;
  app.confirmReq = null;
  app.dropPreview = null;
  app.commentNotes.clear();
  document.body.innerHTML = "";
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("dépôt d'un onglet glissé (app.dropTab)", () => {
  it("barre d'une autre zone : inséré à l'index, actif, sa zone devient active ; identifiant gardé", () => {
    app.layout = layout([["a", "b"], ["x", "y"]], 0);
    const id = tid(0, 1);
    expect(app.dropTab(id, { kind: "bar", groupId: gid(1), index: 1 })).toBe(true);
    expect(pages()).toEqual([["a"], ["x", "b", "y"]]);
    expect(app.layout.groups[1].tabs[1].id).toBe(id);
    expect(actives()).toEqual([0, 1]);
    expect(app.layout.focused).toBe(1);
  });

  it("centre d'une zone : ajouté au bout ; la zone de départ vidée se ferme", () => {
    app.layout = layout([["a"], ["x", "y"]], 0);
    const keep = gid(1);
    app.dropTab(tid(0, 0), { kind: "center", groupId: keep });
    expect(pages()).toEqual([["x", "y", "a"]]);
    expect(app.layout.groups[0].id).toBe(keep);
    expect(app.layout.groups[0].active).toBe(2);
    expect(app.layout.focused).toBe(0);
  });

  it("bord droit : nouvelle colonne avec l'onglet, active ; bord gauche de la zone source (plusieurs onglets) aussi", () => {
    app.layout = layout([["a", "b"]], 0);
    const id = tid(0, 0);
    app.dropTab(id, { kind: "edge", groupId: gid(0), side: "right" });
    expect(pages()).toEqual([["b"], ["a"]]);
    expect(app.layout.focused).toBe(1);
    expect(app.layout.groups[1].tabs[0].id).toBe(id);
    // Ramené au centre de la zone de gauche : la zone vidée se referme.
    app.dropTab(id, { kind: "center", groupId: gid(0) });
    expect(pages()).toEqual([["b", "a"]]);
    expect(actives()).toEqual([1]);
    app.dropTab(tid(0, 1), { kind: "edge", groupId: gid(0), side: "left" });
    expect(pages()).toEqual([["a"], ["b"]]);
    expect(app.layout.focused).toBe(0);
  });

  it("même page dans deux zones : permis", () => {
    app.layout = layout([["a", "b"], ["a"]], 0);
    app.dropTab(tid(0, 0), { kind: "bar", groupId: gid(1), index: 0 });
    expect(pages()).toEqual([["b"], ["a", "a"]]);
  });

  it("refus (8 zones, seul onglet à côté de lui-même, onglet ou zone disparus) : rien ne change", () => {
    app.layout = layout(Array.from({ length: MAX_GROUPS }, () => ["a", "b"]));
    let before = app.layout;
    const toast = vi.spyOn(app, "toast");
    expect(app.dropTab(tid(0, 0), { kind: "edge", groupId: gid(3), side: "left" })).toBe(false);
    expect(app.layout).toBe(before);
    expect(toast).toHaveBeenCalled();
    app.layout = layout([["a"], ["b"]]);
    before = app.layout;
    expect(app.dropTab(tid(0, 0), { kind: "edge", groupId: gid(0), side: "right" })).toBe(false);
    expect(app.dropTab("inconnu", { kind: "center", groupId: gid(1) })).toBe(false);
    expect(app.dropTab(tid(0, 0), { kind: "center", groupId: "zone-disparue" })).toBe(false);
    expect(app.layout).toBe(before);
  });

  it("8 zones : le seul onglet d'une zone peut partir sur un bord (sa zone se ferme, toujours 8 zones)", () => {
    app.layout = layout(Array.from({ length: MAX_GROUPS }, (_, i) => (i === 2 ? ["a"] : ["b"])));
    const id = tid(2, 0);
    expect(app.dropTab(id, { kind: "edge", groupId: gid(5), side: "right" })).toBe(true);
    expect(app.layout.groups).toHaveLength(MAX_GROUPS);
    expect(pages()[5]).toEqual(["a"]);
    expect(app.layout.focused).toBe(5);
  });

  it("une colonne de plus ne tiendrait pas (panneau latéral replié) : bord, « Scinder » et « Ouvrir dans une nouvelle colonne » refusés avec un message ; barre et centre permis", () => {
    vi.spyOn(app, "rowRoom").mockReturnValue(zonesNeed(2) - 1);
    const toast = vi.spyOn(app, "toast");
    app.layout = layout([["a", "b"]], 0);
    const before = app.layout;
    expect(app.dropTab(tid(0, 0), { kind: "edge", groupId: gid(0), side: "right" })).toBe(false);
    app.splitRight();
    app.openInNewColumn("x");
    app.openTabInNewColumn(0, gid(0));
    expect(app.layout).toBe(before);
    expect(toast).toHaveBeenCalledTimes(4);
    expect(toast.mock.calls[0][1]).toMatch(/place/);
    // Juste assez : permis.
    vi.spyOn(app, "rowRoom").mockReturnValue(zonesNeed(2));
    app.splitRight();
    expect(app.layout.groups).toHaveLength(2);
    // Seul onglet d'une zone vers le bord d'une autre : autant de zones, permis même à l'étroit.
    vi.spyOn(app, "rowRoom").mockReturnValue(0);
    expect(app.dropTab(tid(1, 0), { kind: "edge", groupId: gid(0), side: "left" })).toBe(true);
    expect(app.layout.groups).toHaveLength(2);
  });

  it("mémoire par onglet : l'onglet déplacé existe toujours (même id, même page) ⇒ l'état de son ancien panneau est gardé pour le nouveau", () => {
    app.layout = layout([["a", "b"], ["x"]], 0);
    const id = tid(0, 0);
    app.dropTab(id, { kind: "bar", groupId: gid(1), index: 1 });
    expect(shouldRemember({ tabs: allTabs(app.layout), tabId: id, column: 0, pageId: "a", sameWorkspace: true, abandoned: false })).toBe(true);
  });
});

describe("menu contextuel d'un onglet", () => {
  const labels = (i: number, g?: string) => app.tabMenuItems(i, g).map((m) => (m.separator ? "—" : m.label));
  const run = (i: number, label: string, g?: string) => app.tabMenuItems(i, g).find((m) => m.label === label)!.action!();

  it("entrées selon la position de la zone et le nombre d'onglets", () => {
    app.layout = layout([["a", "b"], ["x"], ["y"]], 0);
    expect(labels(0, gid(0))).toEqual(["Ouvrir dans une nouvelle colonne", "Déplacer vers la colonne de droite", "—", "Fermer", "Fermer les autres onglets de la zone"]);
    expect(labels(0, gid(1))).toEqual(["Ouvrir dans une nouvelle colonne", "Déplacer vers la colonne de gauche", "Déplacer vers la colonne de droite", "—", "Fermer"]);
    expect(labels(0, gid(2))).toEqual(["Ouvrir dans une nouvelle colonne", "Déplacer vers la colonne de gauche", "—", "Fermer"]);
    expect(labels(9, gid(0))).toEqual([]);
  });

  it("« Ouvrir dans une nouvelle colonne » : copie (page et panneaux) à droite de la zone de l'onglet", () => {
    app.layout = layout([["a"], ["b", "x"]], 0);
    app.layout.groups[1].tabs[1].panes.push("y");
    run(1, "Ouvrir dans une nouvelle colonne", gid(1));
    expect(pages()).toEqual([["a"], ["b", "x"], ["x"]]);
    expect(app.layout.groups[2].tabs[0].panes).toEqual(["y"]);
    expect(app.layout.focused).toBe(2);
  });

  it("« Déplacer vers la colonne de gauche / droite » : au bout de la zone voisine, actif ; zone vidée fermée", () => {
    app.layout = layout([["a"], ["b", "x"]], 0);
    run(1, "Déplacer vers la colonne de gauche", gid(1));
    expect(pages()).toEqual([["a", "x"], ["b"]]);
    expect(actives()[0]).toBe(1);
    expect(app.layout.focused).toBe(0);
    run(0, "Déplacer vers la colonne de droite", gid(0));
    expect(pages()).toEqual([["x"], ["b", "a"]]);
    run(0, "Déplacer vers la colonne de droite", gid(0));
    expect(pages()).toEqual([["b", "a", "x"]]);
  });

  it("« Fermer les autres onglets de la zone » : une confirmation refusée arrête la série", async () => {
    vi.useRealTimers();
    app.layout = layout([["a", "b", "c", "x"]], 0);
    const seen: string[] = [];
    // canClose (privée) : refus (« Annuler » sur la confirmation) pour la page « c ».
    vi.spyOn(app as unknown as { canClose: (ids: string[]) => Promise<boolean> }, "canClose").mockImplementation(async (ids) => {
      seen.push(ids[0]);
      return ids[0] !== "c";
    });
    await app.closeOtherTabs(1, gid(0));
    expect(seen).toEqual(["a", "c"]); // « x » n'est pas proposé
    expect(pages()).toEqual([["b", "c", "x"]]);
  });

  it("« Fermer » et « Fermer les autres onglets de la zone » (les autres zones intactes)", async () => {
    vi.useRealTimers();
    app.layout = layout([["a", "b", "c"], ["x"]], 0);
    run(1, "Fermer les autres onglets de la zone", gid(0));
    await vi.waitFor(() => expect(pages()).toEqual([["b"], ["x"]]));
    expect(actives()).toEqual([0, 0]);
    run(0, "Fermer", gid(1));
    await vi.waitFor(() => expect(pages()).toEqual([["b"]]));
  });
});

describe("panneau des commentaires : texte en cours gardé (registre de l'app)", () => {
  it("noté puis repris ; rien à garder : oublié ; autre espace de travail : ignoré", () => {
    expect(app.commentNotesOf("a")).toEqual({ draftBody: "", replies: {}, editing: null });
    app.keepCommentNotes("W", "a", { draftBody: "Mon avis", replies: { t1: "Oui", t2: "" }, editing: { thread: "t1", msg: "m1", body: "corrigé" } });
    expect(app.commentNotesOf("a")).toEqual({ draftBody: "Mon avis", replies: { t1: "Oui" }, editing: { thread: "t1", msg: "m1", body: "corrigé" } });
    // Copie : la modifier ne touche pas au registre.
    app.commentNotesOf("a").replies.t1 = "Non";
    expect(app.commentNotesOf("a").replies.t1).toBe("Oui");
    app.keepCommentNotes("W", "a", { draftBody: "", replies: { t1: "" }, editing: null });
    expect(app.commentNotes.has("a")).toBe(false);
    app.keepCommentNotes("AUTRE", "b", { draftBody: "x", replies: {}, editing: null });
    expect(app.commentNotes.has("b")).toBe(false);
  });
});
