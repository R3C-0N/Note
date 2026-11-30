// @vitest-environment jsdom
// Zones de la vue scindée au niveau `app` (AppState réel, backend simulé) :
// Ctrl+\, « Ouvrir dans une nouvelle colonne », zone active, page déjà ouverte,
// commentaires qui suivent la page, dos replié et panneaux de la zone active.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "$bindings";

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return { ...real, commands: { ...real.commands, setSession: () => ok(null), markOpened: () => ok(null), recent: () => ok([]) } };
});

import { app, zoneShortcut } from "../app.svelte";
import { MAX_GROUPS, newGroup, type Layout } from "../layout";
import { newTab } from "../tabs";

const page = (id: string): TreeNode => ({
  id, title: id, icon: "", parentId: null, sortOrder: 0, createdAt: "", updatedAt: "",
  isFavorite: false, isFolder: false, relativePath: `${id}.md`, childCount: 0, children: [], attachment: null,
});

/** Pages de chaque zone. */
const pages = () => app.layout.groups.map((g) => g.tabs.map((t) => t.pageId));

function layout(groups: string[][], focused = 0): Layout {
  return { groups: groups.map((ps) => newGroup(ps.map((p) => newTab(p)), ps.length ? 0 : -1, 1 / groups.length)), focused };
}

beforeEach(() => {
  vi.useFakeTimers();
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
  app.tree = ["a", "b", "c", "x"].map(page);
  app.commentsPage = null;
  app.commentsGroup = null;
  app.sidebarCollapsedOverride = null;
  app.confirmReq = null;
  app.promptReq = null;
  app.settingsOpen = false;
  app.navForced = false;
  document.body.innerHTML = "";
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("zones (app)", () => {
  it("Ctrl+\\ (splitRight) : l'onglet actif aussi dans une nouvelle colonne à droite, qui devient active", () => {
    app.layout = layout([["a", "b"]]);
    app.layout.groups[0].tabs[0].panes.push("x");
    app.splitRight();
    expect(pages()).toEqual([["a", "b"], ["a"]]);
    expect(app.layout.groups[1].tabs[0].panes).toEqual(["x"]);
    expect(app.layout.focused).toBe(1);
    expect(app.layout.groups[1].tabs[0].id).not.toBe(app.layout.groups[0].tabs[0].id);
  });

  it("splitRight au-delà de MAX_GROUPS : rien ne change, un message le dit", () => {
    app.layout = layout(Array.from({ length: MAX_GROUPS }, () => ["a"]));
    const before = app.layout;
    const toast = vi.spyOn(app, "toast");
    app.splitRight();
    expect(app.layout).toBe(before);
    expect(toast).toHaveBeenCalled();
  });

  it("« Ouvrir dans une nouvelle colonne » : doublon permis, à droite de la zone active", () => {
    app.layout = layout([["a"], ["b"]], 0);
    app.openInNewColumn("b");
    expect(pages()).toEqual([["a"], ["b"], ["b"]]);
    expect(app.layout.focused).toBe(1);
    app.openInNewColumn("inconnue");
    expect(pages()).toEqual([["a"], ["b"], ["b"]]);
  });

  it("ouvrir une page déjà ouverte dans une autre zone : son onglet y est activé, la zone devient active", () => {
    app.layout = layout([["a"], ["b", "x"]], 0);
    app.openPage("x");
    expect(pages()).toEqual([["a"], ["b", "x"]]);
    expect(app.layout.focused).toBe(1);
    expect(app.activeTab?.pageId).toBe("x");
    // Même règle sans nouvel onglet (remplacement) : pas de doublon.
    app.layout = layout([["a"], ["x"]], 0);
    app.openPage("x", { newTab: false });
    expect(pages()).toEqual([["a"], ["x"]]);
    expect(app.layout.focused).toBe(1);
  });

  it("openPage avec groupId (« + » d'une barre) : la page s'ouvre dans cette zone", () => {
    app.layout = layout([["a"], ["b"]], 0);
    app.openPage("c", { groupId: app.layout.groups[1].id });
    expect(pages()).toEqual([["a"], ["b", "c"]]);
    expect(app.layout.focused).toBe(1);
  });

  it("focusGroup : zone active ; inchangé si déjà active", () => {
    app.layout = layout([["a"], ["b"]], 0);
    app.focusGroup(1);
    expect(app.layout.focused).toBe(1);
    const before = app.layout;
    app.focusGroup(1);
    expect(app.layout).toBe(before);
  });

  it("actions d'une barre d'onglets : sur sa zone ; fermer le dernier onglet d'une zone ferme la zone", async () => {
    vi.spyOn(app as unknown as { canClose: (ids: string[]) => Promise<boolean> }, "canClose").mockResolvedValue(true);
    app.layout = layout([["a", "b"], ["c"]], 0);
    const right = app.layout.groups[1].id;
    app.focusGroup(1);
    app.activateTab(1, app.layout.groups[0].id);
    expect(app.layout.focused).toBe(0); // la zone de l'onglet activé devient active
    expect(app.layout.groups[0].active).toBe(1);
    await app.closeTab(0, right);
    expect(pages()).toEqual([["a", "b"]]);
    expect(app.layout.groups[0].size).toBe(1);
  });

  it("resizeGroups / equalizeGroups", () => {
    app.layout = layout([["a"], ["b"]]);
    app.resizeGroups(0, 0.2, 0.1);
    expect(app.layout.groups.map((g) => Math.round(g.size * 10) / 10)).toEqual([0.7, 0.3]);
    app.equalizeGroups();
    expect(app.layout.groups.map((g) => g.size)).toEqual([0.5, 0.5]);
  });

  it("commentaires : à droite de la zone où ils ont été ouverts ; suivent la page ; masqués sinon", () => {
    app.layout = layout([["a"], ["a"], ["b"]], 0);
    const [g0, g1] = app.layout.groups.map((g) => g.id);
    app.openComments("a", null, g1);
    expect(app.commentsGroup).toBe(g1);
    expect(app.commentsHost).toBe(g1);
    // La zone d'ouverture ne montre plus la page : une autre zone qui la montre.
    app.layout = { ...app.layout, groups: app.layout.groups.map((g, i) => (i === 1 ? { ...g, tabs: [newTab("c")], active: 0 } : g)) };
    expect(app.commentsHost).toBe(g0);
    // Plus aucune zone ne la montre : masqué.
    app.layout = { ...app.layout, groups: app.layout.groups.map((g, i) => (i === 0 ? { ...g, tabs: [newTab("c")], active: 0 } : g)) };
    expect(app.commentsHost).toBeNull();
    // Sans zone précisée : zone active.
    app.openComments("b");
    expect(app.commentsGroup).toBe(app.focusedGroup.id);
  });

  it("dos replié : une zone avec panneaux empilés le replie ; le cliquer ferme les panneaux de la zone active", async () => {
    vi.spyOn(app as unknown as { canClose: (ids: string[]) => Promise<boolean> }, "canClose").mockResolvedValue(true);
    app.layout = layout([["a"], ["b"]], 0);
    expect(app.anyStacked).toBe(false);
    app.openPane(0, "x", app.layout.groups[1].id);
    expect(app.anyStacked).toBe(true);
    // Zone active (0) sans panneaux : ceux de la zone qui en a.
    await app.expandSidebar();
    expect(app.layout.groups[1].tabs[0].panes).toEqual([]);
    expect(app.anyStacked).toBe(false);
    // Les deux zones ont des panneaux : seule la zone active est refermée.
    app.openPane(0, "x", app.layout.groups[0].id);
    app.openPane(0, "c", app.layout.groups[1].id);
    app.focusGroup(1);
    await app.expandSidebar();
    expect(app.layout.groups[1].tabs[0].panes).toEqual([]);
    expect(app.layout.groups[0].tabs[0].panes).toEqual(["x"]);
  });
});

/** Événement clavier (window) avec ses modificateurs. */
const keyEv = (key: string, code: string, mods: { ctrl?: boolean; alt?: boolean; shift?: boolean } = {}) =>
  new KeyboardEvent("keydown", { key, code, ctrlKey: !!mods.ctrl, altKey: !!mods.alt, shiftKey: !!mods.shift, cancelable: true });

describe("raccourcis des zones (keydown)", () => {
  it("zoneShortcut : Ctrl+Alt+→, Ctrl+\\ physique, Ctrl+1…8 ; jamais AltGr+8, ni avec Maj", () => {
    expect(zoneShortcut(keyEv("ArrowRight", "ArrowRight", { ctrl: true, alt: true }))).toEqual({ kind: "split" });
    expect(zoneShortcut(keyEv("\\", "Backslash", { ctrl: true }))).toEqual({ kind: "split" });
    // AltGr+8 (AZERTY) = Ctrl+Alt sur la touche « 8 » (Digit8), caractère « \ ».
    expect(zoneShortcut(keyEv("\\", "Digit8", { ctrl: true, alt: true }))).toBeNull();
    // Ctrl+Alt sur la touche Backslash elle-même : pas un raccourci non plus.
    expect(zoneShortcut(keyEv("\\", "Backslash", { ctrl: true, alt: true }))).toBeNull();
    // « \ » produit par une autre touche (disposition) : pas la touche physique.
    expect(zoneShortcut(keyEv("\\", "IntlBackslash", { ctrl: true }))).toBeNull();
    expect(zoneShortcut(keyEv("1", "Digit1", { ctrl: true }))).toEqual({ kind: "group", index: 0 });
    expect(zoneShortcut(keyEv("8", "Numpad8", { ctrl: true }))).toEqual({ kind: "group", index: 7 });
    expect(zoneShortcut(keyEv("9", "Digit9", { ctrl: true }))).toBeNull();
    expect(zoneShortcut(keyEv("ArrowRight", "ArrowRight", { ctrl: true, alt: true, shift: true }))).toBeNull();
    expect(zoneShortcut(keyEv("ArrowRight", "ArrowRight", { ctrl: true }))).toBeNull(); // Ctrl+→ : mot suivant (éditeur)
  });

  it("AltGr+8 : ne scinde pas et laisse passer le caractère (pas de preventDefault)", () => {
    app.layout = layout([["a"]]);
    const e = keyEv("\\", "Digit8", { ctrl: true, alt: true });
    expect(app.zoneKey(e)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
    expect(pages()).toEqual([["a"]]);
  });

  it("Ctrl+Alt+→ et Ctrl+\\ physique : scindent à droite (touche consommée)", () => {
    app.layout = layout([["a"]]);
    const e = keyEv("ArrowRight", "ArrowRight", { ctrl: true, alt: true });
    expect(app.zoneKey(e)).toBe(true);
    expect(e.defaultPrevented).toBe(true);
    expect(pages()).toEqual([["a"], ["a"]]);
    expect(app.zoneKey(keyEv("\\", "Backslash", { ctrl: true }))).toBe(true);
    expect(pages()).toEqual([["a"], ["a"], ["a"]]);
  });

  it("Ctrl+1…8 : zone N active ; zone inexistante : touche laissée", () => {
    app.layout = layout([["a"], ["b"]], 1);
    expect(app.zoneKey(keyEv("1", "Digit1", { ctrl: true }))).toBe(true);
    expect(app.layout.focused).toBe(0);
    const e = keyEv("5", "Digit5", { ctrl: true });
    expect(app.zoneKey(e)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
  });

  it("sous un dialogue modal (confirmation, saisie, réglages, aria-modal) : raccourcis ignorés", () => {
    const tries = () => {
      app.layout = layout([["a"], ["b"]], 1);
      const evs = [keyEv("ArrowRight", "ArrowRight", { ctrl: true, alt: true }), keyEv("\\", "Backslash", { ctrl: true }), keyEv("1", "Digit1", { ctrl: true })];
      const handled = evs.map((e) => app.zoneKey(e));
      return { handled, prevented: evs.some((e) => e.defaultPrevented), pages: pages(), focused: app.layout.focused };
    };
    const none = { handled: [false, false, false], prevented: false, pages: [["a"], ["b"]], focused: 1 };
    app.confirmReq = {} as typeof app.confirmReq;
    expect(tries()).toEqual(none);
    app.confirmReq = null;
    app.promptReq = {} as typeof app.promptReq;
    expect(tries()).toEqual(none);
    app.promptReq = null;
    app.settingsOpen = true;
    expect(tries()).toEqual(none);
    app.settingsOpen = false;
    document.body.innerHTML = '<div role="dialog" aria-modal="true">Mermaid</div>';
    expect(tries()).toEqual(none);
    document.body.innerHTML = "";
    expect(tries().handled).toEqual([true, true, true]);
  });
});

describe("panneau latéral : toujours possible à rouvrir", () => {
  it("dos / dépliage : demande explicite (navForced) ; repli : oubliée", async () => {
    app.layout = layout([["a"], ["b"]]);
    await app.expandSidebar();
    expect(app.navForced).toBe(true);
    expect(app.sidebarCollapsedOverride).toBe(false);
    app.collapseSidebar();
    expect(app.navForced).toBe(false);
    expect(app.sidebarCollapsedOverride).toBe(true);
  });

  it("Ctrl+K (openSearch) : panneaux empilés de toutes les zones refermés, réglage de repli levé, recherche focalisée", async () => {
    vi.spyOn(app as unknown as { canClose: (ids: string[]) => Promise<boolean> }, "canClose").mockResolvedValue(true);
    app.layout = layout([["a"], ["b"]]);
    app.openPane(0, "x", app.layout.groups[0].id);
    app.openPane(0, "c", app.layout.groups[1].id);
    app.sidebarCollapsedOverride = true;
    const focus0 = app.searchFocus;
    await app.openSearch();
    vi.runAllTimers();
    expect(app.anyStacked).toBe(false);
    expect(app.sidebarCollapsedOverride).toBe(false);
    expect(app.navForced).toBe(true);
    expect(app.searchFocus).toBe(focus0 + 1);
  });

  it("openSearch : fermeture annulée (texte non enregistré) ⇒ rien d'autre, pas de boucle", async () => {
    vi.spyOn(app as unknown as { canClose: (ids: string[]) => Promise<boolean> }, "canClose").mockResolvedValue(false);
    app.layout = layout([["a"]]);
    app.openPane(0, "x");
    app.sidebarCollapsedOverride = true;
    await app.openSearch();
    expect(app.anyStacked).toBe(true);
    expect(app.sidebarCollapsedOverride).toBe(true);
  });
});

describe("fermer sans enregistrer : même page dans deux zones", () => {
  it("la page reste ouverte dans l'autre zone : ni abandonnée ni brouillon supprimé ; fermée partout : les deux", async () => {
    app.layout = layout([["a"], ["a"]]);
    app.abandoned = new Set();
    app.drafts = { a: { text: "saisie", conflict: false, error: "refus", W: "W" } };
    vi.spyOn(app as unknown as { flushPages: (ids: string[] | null) => Promise<boolean> }, "flushPages").mockResolvedValue(false);
    const confirm = vi.spyOn(app, "confirm").mockResolvedValue(true);
    await app.closeTab(0, app.layout.groups[1].id);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(pages()).toEqual([["a"]]);
    expect(app.abandoned.has("a")).toBe(false);
    expect(app.drafts.a?.text).toBe("saisie");
    await app.closeTab(0);
    expect(app.abandoned.has("a")).toBe(true);
    expect(app.drafts.a).toBeUndefined();
  });
});
