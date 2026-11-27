import { describe, expect, it } from "vitest";
import { activate, closePane, closeTab, cycle, emptyTabs, fromSession, moveTab, openPage, openPane, prune, replaceActive, toSession, type Tabs } from "../tabs";

/** Onglets sans leur identifiant (comparaisons). */
const plain = (s: Tabs) => s.tabs.map((t) => ({ pageId: t.pageId, panes: t.panes }));
const pages = (s: Tabs) => s.tabs.map((t) => t.pageId);

describe("onglets et panneaux empilés", () => {
  it("openPage active l'onglet existant ou en ajoute un", () => {
    let s = openPage(emptyTabs(), "a");
    s = openPage(s, "b");
    expect(plain(s)).toEqual([{ pageId: "a", panes: [] }, { pageId: "b", panes: [] }]);
    expect(s.active).toBe(1);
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
    const b = s.tabs[1].id;
    expect(closeTab(s, 0).tabs[0].id).toBe(b); // les onglets restants gardent leur identifiant
  });

  it("cycle boucle dans les deux sens", () => {
    const s = openPage(openPage(openPage(emptyTabs(), "a"), "b"), "c");
    expect(cycle(s, 1).active).toBe(0);
    expect(cycle(activate(s, 0), -1).active).toBe(2);
  });

  it("replaceActive remplace la page et vide la pile", () => {
    let s = openPane(openPage(emptyTabs(), "a"), 0, "b");
    const id = s.tabs[0].id;
    s = replaceActive(s, "z");
    expect(plain(s)).toEqual([{ pageId: "z", panes: [] }]);
    expect(s.tabs[0].id).toBe(id); // remplacé sur place : même onglet
  });

  it("prune retire les pages supprimées (onglets et panneaux)", () => {
    let s = openPage(openPage(emptyTabs(), "a"), "b");
    s = openPane(s, 0, "c");
    s = openPane(s, 1, "d");
    s = activate(s, 0);
    const gone = new Set(["c", "x"]);
    const p = prune(s, (id) => !gone.has(id));
    expect(plain(p)).toEqual([{ pageId: "a", panes: [] }, { pageId: "b", panes: [] }]);
    expect(p.tabs.map((t) => t.id)).toEqual(s.tabs.map((t) => t.id));
    const p2 = prune(s, (id) => id !== "a");
    expect(pages(p2)).toEqual(["b"]);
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
    const back = fromSession(sess);
    expect(plain(back)).toEqual(plain(s));
    expect(back.active).toBe(s.active);
    expect(new Set(back.tabs.map((t) => t.id)).size).toBe(2); // identifiants neufs et distincts
    expect(fromSession({ ...sess, activeTab: 9 }).active).toBe(0);
    expect(fromSession({ ...sess, openTabs: [], activeTab: null }).active).toBe(-1);
  });

  it("identifiants : distincts, stables (activation, panneaux), même page ouverte deux fois", () => {
    let s = openPage(openPage(emptyTabs(), "a"), "b");
    const ids = s.tabs.map((t) => t.id);
    expect(new Set(ids).size).toBe(2);
    s = openPane(activate(s, 0), 0, "c");
    s = closePane(cycle(s, 1), 1);
    expect(s.tabs.map((t) => t.id)).toEqual(ids);
    const twice = fromSession({ ...toSession(s, { sidebarCollapsed: null, sidebarWidth: null, expandedNodes: [] }), openTabs: [{ pageId: "a", panes: [] }, { pageId: "a", panes: [] }] });
    expect(twice.tabs[0].id).not.toBe(twice.tabs[1].id);
  });

  it("moveTab déplace l'onglet ; l'onglet actif reste le même onglet", () => {
    const s0 = openPage(openPage(openPage(openPage(emptyTabs(), "a"), "b"), "c"), "d"); // actif : d
    // Onglet actif déplacé : l'actif le suit.
    const m1 = moveTab(activate(s0, 1), 1, 3);
    expect(pages(m1)).toEqual(["a", "c", "d", "b"]);
    expect(m1.active).toBe(3);
    // Autre onglet déplacé avant l'actif : l'index de l'actif se recale.
    const m2 = moveTab(activate(s0, 2), 0, 3);
    expect(pages(m2)).toEqual(["b", "c", "d", "a"]);
    expect(m2.tabs[m2.active].pageId).toBe("c");
    const m3 = moveTab(activate(s0, 1), 3, 0);
    expect(pages(m3)).toEqual(["d", "a", "b", "c"]);
    expect(m3.tabs[m3.active].pageId).toBe("b");
    // Mêmes objets onglets (identifiants conservés).
    expect([...m3.tabs].sort((x, y) => x.id.localeCompare(y.id))).toEqual([...s0.tabs].sort((x, y) => x.id.localeCompare(y.id)));
  });

  it("moveTab : bornes, sans effet, sans onglet actif", () => {
    const s = openPage(openPage(openPage(emptyTabs(), "a"), "b"), "c");
    expect(moveTab(s, 1, 1)).toBe(s);
    expect(moveTab(s, -1, 0)).toBe(s);
    expect(moveTab(s, 5, 0)).toBe(s);
    expect(pages(moveTab(s, 0, 99))).toEqual(["b", "c", "a"]); // borné à la fin
    expect(pages(moveTab(s, 2, -4))).toEqual(["c", "a", "b"]); // borné au début
    expect(moveTab(s, 2, 2)).toBe(s);
    const none = { tabs: s.tabs, active: -1 };
    expect(moveTab(none, 0, 2).active).toBe(-1);
    expect(moveTab(emptyTabs(), 0, 0)).toEqual(emptyTabs());
  });
});
