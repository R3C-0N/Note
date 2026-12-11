import { beforeEach, describe, expect, it } from "vitest";
import type { SessionState } from "$bindings";
import {
  MAX_GROUPS,
  MIN_ZONE_PX,
  activate,
  activeTab,
  allTabs,
  closePane,
  closeTab,
  cycle,
  emptyLayout,
  equalize,
  focus,
  fromSession,
  groupIndex,
  groupShowing,
  minGroupShare,
  moveTab,
  newGroup,
  normalizeSizes,
  openIn,
  openPage,
  openPane,
  prune,
  replaceActive,
  resetGroupIds,
  resize,
  singleGroup,
  split,
  rowRoom,
  fitsAnother,
  zonesNeed,
  toSession,
  type Layout,
} from "../layout";
import { newTab } from "../tabs";

/** Pages de chaque zone. */
const pages = (l: Layout) => l.groups.map((g) => g.tabs.map((t) => t.pageId));
const actives = (l: Layout) => l.groups.map((g) => g.active);
const sizes = (l: Layout) => l.groups.map((g) => Math.round(g.size * 1000) / 1000);

/** Zones faites de ces pages (parts égales), zone active `focused`. */
function layout(groups: string[][], focused = 0, active: number[] = groups.map(() => 0)): Layout {
  return {
    groups: groups.map((ps, i) => newGroup(ps.map((p) => newTab(p)), ps.length ? active[i] : -1, 1 / groups.length)),
    focused,
  };
}

const rest = { sidebarCollapsed: null, sidebarWidth: 280, expandedNodes: ["f"] };

beforeEach(() => resetGroupIds());

describe("zones : bases", () => {
  it("une zone vide au départ ; identifiants de zone g1, g2… réinitialisables", () => {
    const l = emptyLayout();
    expect(l.groups).toHaveLength(1);
    expect(l.groups[0]).toMatchObject({ id: "g1", tabs: [], active: -1, size: 1 });
    expect(activeTab(l)).toBeNull();
    expect(emptyLayout().groups[0].id).toBe("g2");
    resetGroupIds();
    expect(emptyLayout().groups[0].id).toBe("g1");
  });

  it("groupIndex : zone active par défaut, -1 si inconnue", () => {
    const l = layout([["a"], ["b"]], 1);
    expect(groupIndex(l)).toBe(1);
    expect(groupIndex(l, l.groups[0].id)).toBe(0);
    expect(groupIndex(l, "nope")).toBe(-1);
  });

  it("normalizeSizes : somme 1, parts invalides partagées", () => {
    expect(normalizeSizes([2, 2])).toEqual([0.5, 0.5]);
    expect(normalizeSizes([1, Number.NaN, 1])).toEqual([1 / 3, 1 / 3, 1 / 3]);
    expect(normalizeSizes([0, 1])).toEqual([0.5, 0.5]);
    expect(normalizeSizes([])).toEqual([]);
  });

  it("focus : change la zone active, inchangé hors bornes", () => {
    const l = layout([["a"], ["b"]]);
    expect(focus(l, 1).focused).toBe(1);
    expect(focus(l, 0)).toBe(l);
    expect(focus(l, 5)).toBe(l);
  });
});

describe("zones : ouvrir une page", () => {
  it("une seule zone : comme tabs.openPage (active l'onglet existant, sinon en ajoute un)", () => {
    let l = openPage(emptyLayout(), "a");
    l = openPage(l, "b");
    expect(pages(l)).toEqual([["a", "b"]]);
    l = openPage(l, "a");
    expect(pages(l)).toEqual([["a", "b"]]);
    expect(activeTab(l)?.pageId).toBe("a");
  });

  it("page ouverte dans la zone active : activée là, même si elle l'est aussi ailleurs", () => {
    const l = openPage(layout([["a", "x"], ["x"]], 0), "x");
    expect(l.focused).toBe(0);
    expect(actives(l)).toEqual([1, 0]);
  });

  it("page ouverte dans une autre zone seulement : activée là, cette zone devient active", () => {
    const l = openPage(layout([["a"], ["b", "x"]], 0), "x");
    expect(pages(l)).toEqual([["a"], ["b", "x"]]);
    expect(l.focused).toBe(1);
    expect(activeTab(l)?.pageId).toBe("x");
  });

  it("page fermée partout : nouvel onglet dans la zone active", () => {
    const l = openPage(layout([["a"], ["b"]], 1), "c");
    expect(pages(l)).toEqual([["a"], ["b", "c"]]);
    expect(l.focused).toBe(1);
  });

  it("openIn : nouvel onglet (doublon permis) à la position voulue, zone activée", () => {
    const l0 = layout([["a"], ["b", "c"]], 0);
    const l = openIn(l0, 1, "a", 1);
    expect(pages(l)).toEqual([["a"], ["b", "a", "c"]]);
    expect(l.focused).toBe(1);
    expect(activeTab(l)?.pageId).toBe("a");
    expect(activeTab(l)?.id).not.toBe(l0.groups[0].tabs[0].id);
    expect(pages(openIn(l0, 0, "z"))).toEqual([["a", "z"], ["b", "c"]]); // au bout par défaut
    expect(pages(openIn(l0, 0, "z", 99))).toEqual([["a", "z"], ["b", "c"]]);
    expect(openIn(l0, 7, "z")).toBe(l0);
  });

  it("replaceActive, openPane, closePane, cycle : sur la zone active, les autres intactes", () => {
    let l = layout([["a"], ["b", "c"]], 1);
    const other = l.groups[0];
    l = replaceActive(l, "z");
    expect(pages(l)).toEqual([["a"], ["z", "c"]]);
    l = openPane(l, 0, "p");
    expect(l.groups[1].tabs[0].panes).toEqual(["p"]);
    l = closePane(l, 1);
    expect(l.groups[1].tabs[0].panes).toEqual([]);
    l = cycle(l, 1);
    expect(actives(l)).toEqual([0, 1]);
    expect(l.groups[0]).toBe(other);
    // Zone désignée explicitement.
    l = openPane(l, 0, "q", 0);
    expect(l.groups[0].tabs[0].panes).toEqual(["q"]);
  });
});

describe("zones : activer, fermer", () => {
  it("activate : onglet de la zone, qui devient active ; hors bornes : inchangé", () => {
    const l = layout([["a", "b"], ["c"]], 1);
    const m = activate(l, 0, 1);
    expect(m.focused).toBe(0);
    expect(activeTab(m)?.pageId).toBe("b");
    expect(activate(l, 0, 5)).toBe(l);
    expect(activate(l, 9, 0)).toBe(l);
  });

  it("closeTab : la zone garde ses autres onglets", () => {
    const l = closeTab(layout([["a", "b"], ["c"]], 0), 0, 0);
    expect(pages(l)).toEqual([["b"], ["c"]]);
    expect(closeTab(l, 0, 9)).toBe(l);
  });

  it("closeTab : une zone vidée se ferme, sa part va aux autres, la zone active se recale", () => {
    const l = layout([["a"], ["b"], ["c"]], 2);
    const m = closeTab(l, 1, 0);
    expect(pages(m)).toEqual([["a"], ["c"]]);
    expect(sizes(m)).toEqual([0.5, 0.5]);
    expect(m.focused).toBe(1); // la zone active (c) suit sa zone
    const n = closeTab(l, 2, 0); // la zone active part : voisine de gauche
    expect(pages(n)).toEqual([["a"], ["b"]]);
    expect(n.focused).toBe(1);
    const first = closeTab(layout([["a"], ["b"]], 0), 0, 0); // la première part : la suivante
    expect(pages(first)).toEqual([["b"]]);
    expect(first.focused).toBe(0);
    expect(first.groups[0].size).toBe(1);
  });

  it("closeTab : la dernière zone reste, vide", () => {
    const l = closeTab(layout([["a"]]), 0, 0);
    expect(l.groups).toHaveLength(1);
    expect(l.groups[0]).toMatchObject({ tabs: [], active: -1 });
  });
});

describe("zones : déplacer un onglet", () => {
  it("dans une même zone : comme tabs.moveTab", () => {
    const l = layout([["a", "b", "c"], ["x"]], 0, [1, 0]);
    const m = moveTab(l, 0, 1, 0, 2);
    expect(pages(m)).toEqual([["a", "c", "b"], ["x"]]);
    expect(activeTab(m)?.pageId).toBe("b");
    expect(moveTab(l, 0, 1, 0, 1)).toBe(l);
  });

  it("vers une autre zone : garde son identifiant, actif dans la zone d'arrivée, qui devient active", () => {
    const l = layout([["a", "b"], ["x", "y"]], 0, [1, 0]);
    const id = l.groups[0].tabs[1].id;
    const m = moveTab(l, 0, 1, 1, 1);
    expect(pages(m)).toEqual([["a"], ["x", "b", "y"]]);
    expect(m.focused).toBe(1);
    expect(activeTab(m)?.id).toBe(id);
    expect(m.groups[0].active).toBe(0);
  });

  it("vers une autre zone : la zone de départ vidée se ferme", () => {
    const l = layout([["x"], ["a"], ["y"]], 1);
    const m = moveTab(l, 1, 0, 2, 0);
    expect(pages(m)).toEqual([["x"], ["a", "y"]]);
    expect(m.focused).toBe(1);
    expect(activeTab(m)?.pageId).toBe("a");
    const back = moveTab(layout([["a"], ["x"]], 1), 1, 0, 0, 9); // vers la gauche
    expect(pages(back)).toEqual([["a", "x"]]);
    expect(back.focused).toBe(0);
  });

  it("source ou destination invalide : inchangé", () => {
    const l = layout([["a"], ["b"]]);
    expect(moveTab(l, 0, 5, 1, 0)).toBe(l);
    expect(moveTab(l, 0, 0, 7, 0)).toBe(l);
  });
});

describe("zones : scinder, redimensionner", () => {
  it("nouvelle colonne sur une page : nouvel onglet (doublon permis), moitié de la part, zone active", () => {
    const l = layout([["a", "b"]]);
    const r = split(l, { pageId: "a", panes: ["p"] }, 0, "right");
    expect(pages(r)).toEqual([["a", "b"], ["a"]]);
    expect(r.groups[1].tabs[0].panes).toEqual(["p"]);
    expect(r.groups[1].tabs[0].id).not.toBe(l.groups[0].tabs[0].id);
    expect(sizes(r)).toEqual([0.5, 0.5]);
    expect(r.focused).toBe(1);
    const left = split(r, { pageId: "c", panes: [] }, 1, "left");
    expect(pages(left)).toEqual([["a", "b"], ["c"], ["a"]]);
    expect(sizes(left)).toEqual([0.5, 0.25, 0.25]);
    expect(left.focused).toBe(1);
  });

  it("onglet déplacé dans une nouvelle colonne : garde son identifiant ; zone de départ vidée fermée", () => {
    const l = layout([["a", "b"], ["c"]], 0, [1, 0]);
    const id = l.groups[0].tabs[1].id;
    const r = split(l, { group: 0, index: 1 }, 0, "right");
    expect(pages(r)).toEqual([["a"], ["b"], ["c"]]);
    expect(r.groups[1].tabs[0].id).toBe(id);
    expect(r.focused).toBe(1);
    expect(r.groups[0].active).toBe(0);
    // Seul onglet d'une zone, posé à côté d'une autre : la zone de départ part.
    const m = split(layout([["a"], ["c"]], 1), { group: 1, index: 0 }, 0, "left");
    expect(pages(m)).toEqual([["c"], ["a"]]); // c posé à gauche de a
    expect(m.focused).toBe(0);
    expect(sizes(m).reduce((x, y) => x + y, 0)).toBeCloseTo(1);
  });

  it("split : la moitié d'une zone étroite est bornée à MIN_GROUP_SIZE, parts ramenées à 1", () => {
    const l: Layout = { groups: [newGroup([newTab("a")], 0, 0.94), newGroup([newTab("b")], 0, 0.06)], focused: 0 };
    const r = split(l, { pageId: "c", panes: [] }, 1, "right");
    expect(r.groups[1].size).toBeCloseTo(r.groups[2].size);
    expect(r.groups[2].size).toBeGreaterThan(0.06 / 2);
    expect(r.groups.reduce((n, g) => n + g.size, 0)).toBeCloseTo(1);
    // Part brute avant normalisation : 0,05 chacune (et non 0,03).
    expect(r.groups[2].size / r.groups[0].size).toBeCloseTo(0.05 / 0.94);
  });

  it("split sans effet : seul onglet à côté de sa propre zone, ou déjà MAX_GROUPS zones", () => {
    const one = layout([["a"]]);
    expect(split(one, { group: 0, index: 0 }, 0, "right")).toBe(one);
    const full = layout(Array.from({ length: MAX_GROUPS }, (_, i) => [`p${i}`]));
    expect(split(full, { pageId: "z", panes: [] }, 0, "right")).toBe(full);
    expect(split(one, { group: 0, index: 3 }, 0, "right")).toBe(one);
  });

  it("split avec MAX_GROUPS zones : permis pour le seul onglet d'une zone (elle se ferme, le total reste MAX_GROUPS)", () => {
    const full = layout(Array.from({ length: MAX_GROUPS }, (_, i) => (i === 0 ? ["a", "b"] : [`p${i}`])));
    expect(split(full, { group: 0, index: 0 }, 3, "right")).toBe(full);
    const r = split(full, { group: 2, index: 0 }, 5, "left");
    expect(r.groups).toHaveLength(MAX_GROUPS);
    expect(pages(r)).toEqual([["a", "b"], ["p1"], ["p3"], ["p4"], ["p2"], ["p5"], ["p6"], ["p7"]]);
    expect(r.focused).toBe(4);
  });

  it("rowRoom / fitsAnother : largeur des zones, panneau latéral replié", () => {
    expect(rowRoom({ shellInner: 1000, spine: 52, gap: 8, marginX: -6, paddingX: 6 })).toBe(940);
    expect(rowRoom({ shellInner: 0, spine: 52, gap: 8, marginX: 0, paddingX: 0 })).toBe(Infinity);
    expect(fitsAnother(1, zonesNeed(2))).toBe(true);
    expect(fitsAnother(1, zonesNeed(2) - 1)).toBe(false);
  });

  it("resize : déplace la frontière, chaque zone gardant sa part minimale", () => {
    const l = layout([["a"], ["b"], ["c"]]);
    const r = resize(l, 0, 0.1);
    expect(sizes(r)).toEqual([0.433, 0.233, 0.333]);
    expect(sizes(resize(l, 1, 1))).toEqual([0.333, 0.617, 0.05]);
    expect(sizes(resize(l, 0, -1, 0.1))).toEqual([0.1, 0.567, 0.333]);
    expect(resize(l, 2, 0.1)).toBe(l);
    expect(resize(l, 0, Number.NaN)).toBe(l);
    expect(resize(l, 0, 0)).toBe(l);
  });
});

describe("zones : pages disparues", () => {
  it("prune sur toutes les zones ; une zone vidée se ferme ; inchangé si rien n'a disparu", () => {
    const l = layout([["a", "gone"], ["gone"], ["c"]], 2);
    expect(prune(l, () => true)).toBe(l);
    const m = prune(l, (id) => id !== "gone");
    expect(pages(m)).toEqual([["a"], ["c"]]);
    expect(m.focused).toBe(1);
    const all = prune(l, () => false);
    expect(all.groups).toHaveLength(1);
    expect(all.groups[0].tabs).toEqual([]);
  });
});

describe("zones : session", () => {
  it("aller-retour à une zone : miroir hérité = la zone", () => {
    let l = openPane(openPage(emptyLayout(), "a"), 0, "b");
    l = openPage(l, "c");
    const sess = toSession(l, rest);
    expect(sess).toEqual({
      openTabs: [
        { pageId: "a", panes: ["b"] },
        { pageId: "c", panes: [] },
      ],
      activeTab: 1,
      groups: [
        {
          tabs: [
            { pageId: "a", panes: ["b"] },
            { pageId: "c", panes: [] },
          ],
          activeTab: 1,
          size: null,
        },
      ],
      activeGroup: 0,
      sidebarCollapsed: null,
      sidebarWidth: 280,
      expandedNodes: ["f"],
      lastPageId: "c",
    } satisfies SessionState);
    const back = fromSession(sess);
    expect(pages(back)).toEqual(pages(l));
    expect(actives(back)).toEqual(actives(l));
    expect(back.groups[0].tabs[0].panes).toEqual(["b"]);
  });

  it("aller-retour à deux zones : miroir = zones à la suite, onglet actif de la zone active", () => {
    const l0 = layout([["a", "b"], ["c", "a"]], 1, [0, 1]);
    const l = resize(l0, 0, 0.1);
    const sess = toSession(l, rest);
    expect(sess.openTabs.map((t) => t.pageId)).toEqual(["a", "b", "c", "a"]);
    expect(sess.activeTab).toBe(3);
    expect(sess.activeGroup).toBe(1);
    expect(sess.lastPageId).toBe("a");
    expect(sess.groups?.map((g) => g.size)).toEqual([0.6, 0.4]);
    const back = fromSession(sess);
    expect(pages(back)).toEqual([["a", "b"], ["c", "a"]]);
    expect(actives(back)).toEqual([0, 1]);
    expect(back.focused).toBe(1);
    expect(sizes(back)).toEqual([0.6, 0.4]);
    // Identifiants neufs et distincts (onglets et zones).
    expect(new Set(allTabs(back).map((t) => t.id)).size).toBe(4);
    expect(new Set(back.groups.map((g) => g.id)).size).toBe(2);
  });

  it("zone active sans onglet actif : activeTab null", () => {
    const l: Layout = { groups: [newGroup([newTab("a")], -1)], focused: 0 };
    expect(toSession(l, rest).activeTab).toBeNull();
    expect(toSession(emptyLayout(), rest)).toMatchObject({ openTabs: [], activeTab: null, lastPageId: null });
  });

  it("migration : ancienne session (sans zones) → une zone faite de openTabs", () => {
    const old = {
      openTabs: [
        { pageId: "a", panes: ["b"] },
        { pageId: "c", panes: [] },
      ],
      activeTab: 1,
      groups: [],
      activeGroup: null,
      sidebarCollapsed: null,
      sidebarWidth: null,
      expandedNodes: [],
      lastPageId: "c",
    } satisfies SessionState;
    const l = fromSession(old);
    expect(pages(l)).toEqual([["a", "c"]]);
    expect(l.groups[0]).toMatchObject({ active: 1, size: 1 });
    expect(l.focused).toBe(0);
    expect(fromSession({ ...old, activeTab: 9 }).groups[0].active).toBe(0);
    // Champs absents (session JSON antérieure lue telle quelle) : même migration.
    const raw = { ...old } as Partial<SessionState>;
    delete raw.groups;
    delete raw.activeGroup;
    expect(pages(fromSession(raw as SessionState))).toEqual([["a", "c"]]);
    // Session vide : une zone vide.
    const none = fromSession({ ...old, openTabs: [], activeTab: null });
    expect(none.groups).toHaveLength(1);
    expect(none.groups[0]).toMatchObject({ tabs: [], active: -1 });
  });

  it("session bornée : zones vides ignorées, MAX_GROUPS, zone active et parts recalées", () => {
    const g = (p: string, size: number | null) => ({ tabs: [{ pageId: p, panes: [] }], activeTab: 0, size });
    const base = toSession(emptyLayout(), rest);
    const empty = { tabs: [], activeTab: null, size: 0.4 };
    const l = fromSession({ ...base, groups: [g("a", 0.3), empty, g("b", null)], activeGroup: 7 });
    expect(pages(l)).toEqual([["a"], ["b"]]);
    expect(l.focused).toBe(1); // hors bornes : dernière zone non vide (comme Rust)
    expect(sizes(l)).toEqual([0.375, 0.625]); // b sans part : 1/2, puis somme ramenée à 1
    // Zone active recalée après le retrait des zones vides.
    expect(fromSession({ ...base, groups: [empty, g("a", null), g("b", null)], activeGroup: 2 }).focused).toBe(1);
    expect(fromSession({ ...base, groups: [g("a", null), empty, g("b", null)], activeGroup: 1 }).focused).toBe(0);
    expect(fromSession({ ...base, groups: [empty, g("a", null)], activeGroup: 0 }).focused).toBe(0);
    const many = fromSession({ ...base, groups: Array.from({ length: 12 }, (_, i) => g(`p${i}`, 0.1)), activeGroup: 3 });
    expect(many.groups).toHaveLength(MAX_GROUPS);
    expect(many.focused).toBe(3);
    expect(sizes(many).reduce((x, y) => x + y, 0)).toBeCloseTo(1);
  });

  it("au-delà de MAX_GROUPS zones : onglets des zones en trop rabattus dans la dernière, aucun perdu", () => {
    const base = toSession(emptyLayout(), rest);
    const groups = Array.from({ length: 12 }, (_, i) => ({
      tabs: [
        { pageId: "a", panes: [] },
        { pageId: `p${i}`, panes: [] },
      ],
      activeTab: 1,
      size: null,
    }));
    const l = fromSession({ ...base, groups, activeGroup: 10 });
    expect(l.groups).toHaveLength(MAX_GROUPS);
    expect(allTabs(l)).toHaveLength(24);
    expect(pages(l)[MAX_GROUPS - 1]).toEqual(["a", "p7", "a", "p8", "a", "p9", "a", "p10", "a", "p11"]);
    expect(l.focused).toBe(MAX_GROUPS - 1); // la zone active (11e) a été rabattue
    expect(activeTab(l)?.pageId).toBe("p10");
  });

  it("session réécrite par une ancienne app (sans zones) : une seule zone, ni onglet perdu ni ressuscité", () => {
    const two = toSession(layout([["a", "b"], ["c"]], 1), rest);
    // L'ancienne app ignore `groups`, ferme b dans sa barre unique et réécrit.
    const old: SessionState = { ...two, openTabs: two.openTabs.filter((t) => t.pageId !== "b"), activeTab: 1 };
    delete old.groups;
    delete old.activeGroup;
    const l = fromSession(old);
    expect(pages(l)).toEqual([["a", "c"]]);
    expect(activeTab(l)?.pageId).toBe("c");
  });

  it("zone seule : part non enregistrée (toute la largeur) ; plusieurs zones : parts enregistrées", () => {
    expect(toSession(layout([["a"]]), rest).groups?.[0].size).toBeNull();
    expect(toSession(layout([["a"], ["b"]]), rest).groups?.map((g) => g.size)).toEqual([0.5, 0.5]);
  });

  it("singleGroup : une zone faite d'onglets existants", () => {
    const tabs = [newTab("a"), newTab("b")];
    const l = singleGroup({ tabs, active: 1 });
    expect(l.groups[0].tabs).toBe(tabs);
    expect(activeTab(l)?.pageId).toBe("b");
  });
});

describe("zones : affichage (lot 5)", () => {
  it("replaceActive : règle « page déjà ouverte » (pas de doublon), sinon remplacement", () => {
    const l = layout([["a"], ["b", "x"]], 0);
    const m = replaceActive(l, "x");
    expect(pages(m)).toEqual([["a"], ["b", "x"]]);
    expect(m.focused).toBe(1);
    expect(activeTab(m)?.pageId).toBe("x");
    expect(pages(replaceActive(l, "z"))).toEqual([["z"], ["b", "x"]]);
  });

  it("equalize : parts égales ; inchangé si déjà égales", () => {
    const l = resize(layout([["a"], ["b"], ["c"]]), 0, 0.2);
    expect(sizes(equalize(l))).toEqual([0.333, 0.333, 0.333]);
    const eq = layout([["a"], ["b"]]);
    expect(equalize(eq)).toBe(eq);
  });

  it("groupShowing : zone préférée, puis zone active, puis une autre ; panneaux empilés compris", () => {
    const l = layout([["a"], ["b"], ["a"]], 1);
    expect(groupShowing(l, "a", l.groups[2].id)).toBe(2);
    expect(groupShowing(l, "a")).toBe(0);
    expect(groupShowing(l, "b", l.groups[0].id)).toBe(1);
    expect(groupShowing(l, "z")).toBe(-1);
    const p = openPane(l, 0, "z", 0);
    expect(groupShowing(p, "z")).toBe(0);
  });

  it("minGroupShare : MIN_ZONE_PX converti en part, au plus la moitié", () => {
    expect(minGroupShare(3200)).toBeCloseTo(MIN_ZONE_PX / 3200);
    expect(minGroupShare(500)).toBe(0.5);
    expect(minGroupShare(100000)).toBe(0.05);
    expect(minGroupShare(0)).toBe(0.05);
  });
});
