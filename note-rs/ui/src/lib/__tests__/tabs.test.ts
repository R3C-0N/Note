import { describe, expect, it } from "vitest";
import { activate, closePane, closeTab, cycle, emptyTabs, fromSession, openPage, openPane, prune, replaceActive, toSession } from "../tabs";

describe("onglets et panneaux empilés", () => {
  it("openPage active l'onglet existant ou en ajoute un", () => {
    let s = openPage(emptyTabs(), "a");
    s = openPage(s, "b");
    expect(s).toEqual({ tabs: [{ pageId: "a", panes: [] }, { pageId: "b", panes: [] }], active: 1 });
    s = openPage(s, "a");
    expect(s.active).toBe(0);
    expect(s.tabs).toHaveLength(2);
  });

  it("openPane remplace les panneaux après la colonne source", () => {
    let s = openPage(emptyTabs(), "a");
    s = openPane(s, 0, "b");
    s = openPane(s, 1, "c");
    expect(s.tabs[0].panes).toEqual(["b", "c"]);
    s = openPane(s, 0, "d"); // lien suivi depuis la page de l'onglet
    expect(s.tabs[0].panes).toEqual(["d"]);
    const same = openPane(s, 0, "d");
    expect(same).toBe(s);
  });

  it("closePane ferme la colonne et celles qui suivent", () => {
    let s = openPage(emptyTabs(), "a");
    s = openPane(s, 0, "b");
    s = openPane(s, 1, "c");
    expect(closePane(s, 2).tabs[0].panes).toEqual(["b"]);
    expect(closePane(s, 1).tabs[0].panes).toEqual([]);
    expect(closePane(s, 0)).toBe(s);
  });

  it("closeTab garde un onglet actif cohérent", () => {
    let s = openPage(openPage(openPage(emptyTabs(), "a"), "b"), "c");
    s = activate(s, 1);
    expect(closeTab(s, 1)).toMatchObject({ active: 1 });
    expect(closeTab(s, 0)).toMatchObject({ active: 0 });
    expect(closeTab(s, 2)).toMatchObject({ active: 1 });
    expect(closeTab(closeTab(closeTab(s, 0), 0), 0)).toEqual({ tabs: [], active: -1 });
  });

  it("cycle boucle dans les deux sens", () => {
    const s = openPage(openPage(openPage(emptyTabs(), "a"), "b"), "c");
    expect(cycle(s, 1).active).toBe(0);
    expect(cycle(activate(s, 0), -1).active).toBe(2);
  });

  it("replaceActive remplace la page et vide la pile", () => {
    let s = openPane(openPage(emptyTabs(), "a"), 0, "b");
    s = replaceActive(s, "z");
    expect(s.tabs).toEqual([{ pageId: "z", panes: [] }]);
  });

  it("prune retire les pages supprimées (onglets et panneaux)", () => {
    let s = openPage(openPage(emptyTabs(), "a"), "b");
    s = openPane(s, 0, "c");
    s = openPane(s, 1, "d");
    s = activate(s, 0);
    const gone = new Set(["c", "x"]);
    const p = prune(s, (id) => !gone.has(id));
    expect(p.tabs).toEqual([{ pageId: "a", panes: [] }, { pageId: "b", panes: [] }]);
    const p2 = prune(s, (id) => id !== "a");
    expect(p2.tabs.map((t) => t.pageId)).toEqual(["b"]);
    expect(p2.active).toBe(0);
    expect(prune(s, () => true)).toBe(s);
  });

  it("aller-retour session", () => {
    let s = openPane(openPage(emptyTabs(), "a"), 0, "b");
    s = openPage(s, "c");
    const sess = toSession(s, { sidebarCollapsed: null, sidebarWidth: 280, expandedNodes: ["f"] });
    expect(sess).toEqual({
      openTabs: [{ pageId: "a", panes: ["b"] }, { pageId: "c", panes: [] }],
      activeTab: 1,
      sidebarCollapsed: null,
      sidebarWidth: 280,
      expandedNodes: ["f"],
      lastPageId: "c",
    });
    expect(fromSession(sess)).toEqual(s);
    expect(fromSession({ ...sess, activeTab: 9 }).active).toBe(0);
    expect(fromSession({ ...sess, openTabs: [], activeTab: null }).active).toBe(-1);
  });
});
