// @vitest-environment jsdom
// Démarrage progressif (`app.init`) : réglages, registre et espace actif demandés
// en parallèle ; structure affichée (`booted`) dès les réglages lus, pendant
// l'ouverture de l'espace (`loading`) ; arbre et session demandés en parallèle ;
// `data-ready="1"` (signal des E2E) seulement une fois tout chargé ; état de
// Claude Code (`ai_status`) jamais lu pendant le démarrage. Commandes simulées.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Res = { status: "ok"; data: unknown } | { status: "error"; error: { kind: string; message: string } };

const ipc = vi.hoisted(() => {
  const pending = new Map<string, ((r: unknown) => void)[]>();
  const calls: string[] = [];
  /** Commande simulée : promesse résolue à la main (`settle`). */
  const deferred = (name: string) => () => {
    calls.push(name);
    return new Promise((res) => pending.set(name, [...(pending.get(name) ?? []), res]));
  };
  const settle = (name: string, data: unknown) => {
    const list = pending.get(name) ?? [];
    pending.delete(name);
    for (const r of list) r({ status: "ok", data });
  };
  /** Résout la plus ancienne demande `name` en attente (ordre de réponse choisi). */
  const settleOne = (name: string, data: unknown) => pending.get(name)?.shift()?.({ status: "ok", data });
  /** Fait échouer toutes les demandes `name` en attente. */
  const fail = (name: string) => {
    const list = pending.get(name) ?? [];
    pending.delete(name);
    for (const r of list) r({ status: "error", error: { kind: "io", message: `${name} KO` } });
  };
  const saved: { openTabs: { pageId: string }[] }[] = [];
  return { calls, pending, deferred, settle, settleOne, fail, saved };
});

vi.mock("@tauri-apps/api/path", () => ({ homeDir: () => Promise.resolve("C:\\Users\\x") }));
vi.mock("@tauri-apps/api/window", () => {
  const win = { onCloseRequested: () => Promise.resolve(() => {}), isMaximized: () => Promise.resolve(false), onResized: () => Promise.resolve(() => {}) };
  return { getCurrentWindow: () => win };
});

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const listener = { listen: () => Promise.resolve(() => {}) };
  const events = new Proxy({}, { get: () => listener });
  return {
    ...real,
    events,
    commands: {
      ...real.commands,
      getSettings: ipc.deferred("getSettings"),
      listWorkspaces: ipc.deferred("listWorkspaces"),
      getActiveWorkspace: ipc.deferred("getActiveWorkspace"),
      getTree: ipc.deferred("getTree"),
      listFavorites: ipc.deferred("listFavorites"),
      recent: ipc.deferred("recent"),
      getSession: ipc.deferred("getSession"),
      createQuickNote: ipc.deferred("createQuickNote"),
      markOpened: () => Promise.resolve({ status: "ok", data: null }),
      setSession: (_w: string, s: { openTabs: { pageId: string }[] }) => {
        ipc.saved.push(s);
        return Promise.resolve({ status: "ok", data: s });
      },
      aiStatus: (): Promise<Res> => {
        ipc.calls.push("aiStatus");
        return Promise.resolve({ status: "error", error: { kind: "io", message: "x" } });
      },
    },
  };
});

// Lancé depuis ui/ (npm test, CI).
const appCss = readFileSync(join(process.cwd(), "src", "app.css"), "utf8");

const W = "11111111-1111-4111-8111-111111111111";
const PAGE = "33333333-3333-4333-8333-333333333333";
const WS = { id: W, name: "Notes", icon: "", root: "C:\\notes", missing: false, active: true };
const SETTINGS = { theme: "dark", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false, aiEnabled: true, aiPanelModel: "sonnet", aiInlineModel: "haiku", aiConsent: true, aiDefaultScope: "note" };
const PAGE2 = "44444444-4444-4444-8444-444444444444";
const NEW = "55555555-5555-4555-8555-555555555555";
const node = (id: string, title: string) => ({ id, title, icon: "", isFolder: false, childCount: 0, children: [], attachment: null }) as never;
const session = (ids: string[], width = 300) => ({ openTabs: ids.map((pageId) => ({ pageId, panes: [] })), activeTab: ids.length ? 0 : null, sidebarCollapsed: null, sidebarWidth: width, expandedNodes: [], lastPageId: null });
const tabs = (l: { groups: { tabs: { pageId: string }[] }[] }) => l.groups.flatMap((g) => g.tabs.map((t) => t.pageId));
const NODE = { id: PAGE, title: "Une", icon: "", isFolder: false, childCount: 0, children: [], attachment: null } as never;
const SESSION = { openTabs: [{ pageId: PAGE, panes: [] }], activeTab: 0, sidebarCollapsed: true, sidebarWidth: 300, expandedNodes: [], lastPageId: PAGE };

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

describe("démarrage progressif", () => {
  it("structure affichée dès les réglages ; espace, arbre et session ensuite ; ai_status différé", async () => {
    const { app } = await import("../app.svelte");
    const { ai } = await import("../ai/service.svelte");
    const schedule = vi.spyOn(ai, "scheduleStatusCheck").mockImplementation(() => {});
    delete document.documentElement.dataset.ready;

    const done = app.init();
    await flush();
    // Les trois lectures de départ sont parties ensemble (aucune n'a répondu).
    expect(ipc.calls).toEqual(expect.arrayContaining(["getSettings", "listWorkspaces", "getActiveWorkspace"]));
    expect(app.loading).toBe(true);
    expect(app.booted).toBe(false);

    ipc.settle("getSettings", SETTINGS);
    ipc.settle("listWorkspaces", [WS]);
    await flush();
    // Réglages connus : structure affichée (thème appliqué), espace encore en ouverture.
    expect(app.booted).toBe(true);
    expect(app.theme).toBe("dark");
    expect(app.loading).toBe(true);
    expect(app.ws).toBeNull();
    expect(document.documentElement.dataset.ready).toBeUndefined();

    ipc.settle("getActiveWorkspace", WS);
    await flush();
    // Espace ouvert : arbre et session demandés en parallèle.
    expect(app.ws?.id).toBe(W);
    expect(app.treeLoading).toBe(true);
    expect(app.restoring).toBe(true);
    expect(ipc.calls).toEqual(expect.arrayContaining(["getTree", "getSession"]));

    // Session lue avant l'arbre : barre latérale restaurée tout de suite, onglets
    // seulement une fois l'arbre connu (élagage des pages disparues).
    ipc.settle("getSession", SESSION);
    await flush();
    expect(app.sidebarWidth).toBe(300);
    expect(app.sidebarCollapsedOverride).toBe(true);
    expect(app.restoring).toBe(true);
    expect(document.documentElement.dataset.ready).toBeUndefined();

    ipc.settle("getTree", [NODE]);
    ipc.settle("listFavorites", []);
    ipc.settle("recent", []);
    await done;
    expect(app.treeLoading).toBe(false);
    expect(app.restoring).toBe(false);
    expect(app.loading).toBe(false);
    expect(app.layout.groups[0].tabs.map((t) => t.pageId)).toEqual([PAGE]);
    expect(app.focusedGroup.active).toBe(0);
    expect(document.documentElement.dataset.ready).toBe("1");
    // Claude Code : jamais vérifié pendant le démarrage, lecture programmée après.
    expect(ipc.calls).not.toContain("aiStatus");
    expect(schedule).toHaveBeenCalledTimes(1);
    schedule.mockRestore();
  }, 30_000); // import du store (et de ses dépendances) lent sous jsdom
});

describe("squelettes", () => {
  it("mouvement réduit : les squelettes ne respirent pas (pas d'animation infinie raccourcie)", () => {
    expect(appCss).toMatch(/html\[data-motion="off"\] \.skel \{\s*animation: none !important;/);
    expect(appCss).toMatch(/prefers-reduced-motion: reduce\) \{\s*html\[data-motion="system"\] \.skel \{\s*animation: none !important;/);
  });
});

describe("chargement d'un espace (loadWorkspace)", () => {
  const settleTree = (nodes: unknown[]) => {
    ipc.settle("getTree", nodes);
    ipc.settle("listFavorites", []);
    ipc.settle("recent", []);
  };

  it("arbre lu avant la session (ordre inverse) : onglets restaurés une fois la session lue", async () => {
    const { app } = await import("../app.svelte");
    const done = app.loadWorkspace(WS, true);
    await flush();
    settleTree([node(PAGE, "Une")]);
    await flush();
    expect(app.treeLoading).toBe(false);
    expect(app.restoring).toBe(true);
    expect(tabs(app.layout)).toEqual([]);
    ipc.settle("getSession", session([PAGE], 280));
    await done;
    expect(tabs(app.layout)).toEqual([PAGE]);
    expect(app.sidebarWidth).toBe(280);
    expect(app.restoring).toBe(false);
  }, 30_000);

  it("deux chargements concurrents du même espace : seul le dernier modifie l'état (réponses dans le désordre)", async () => {
    const { app } = await import("../app.svelte");
    const first = app.loadWorkspace(WS, true);
    await flush();
    const second = app.loadWorkspace(WS, true);
    await flush();
    settleTree([node(PAGE, "Une"), node(PAGE2, "Deux")]);
    await flush();
    // Le second répond d'abord, le premier ensuite (périmé : ignoré).
    ipc.settleOne("getSession", session([PAGE], 111)); // demande du premier
    await flush();
    expect(tabs(app.layout)).toEqual([]);
    expect(app.restoring).toBe(true);
    ipc.settleOne("getSession", session([PAGE2], 222)); // demande du second
    await Promise.all([first, second]);
    expect(tabs(app.layout)).toEqual([PAGE2]);
    expect(app.sidebarWidth).toBe(222);
    expect(app.restoring).toBe(false);
    expect(app.treeLoading).toBe(false);
  }, 30_000);

  it("« Nouvelle note » pendant la restauration : la note n'est pas écrasée par la session, session enregistrée complète", async () => {
    const { app } = await import("../app.svelte");
    ipc.saved.length = 0;
    const done = app.loadWorkspace(WS, true);
    await flush();
    settleTree([node(PAGE, "Une")]);
    await flush();
    expect(app.restoring).toBe(true);
    const created = app.newNote(null);
    await flush();
    ipc.settle("createQuickNote", { id: NEW, title: "Sans titre" });
    await flush();
    settleTree([node(PAGE, "Une"), node(NEW, "Sans titre")]);
    await created;
    expect(tabs(app.layout)).toEqual([NEW]);
    // Enregistrement demandé pendant la restauration : reporté (pas de session partielle).
    await new Promise((r) => setTimeout(r, 500));
    expect(ipc.saved).toEqual([]);
    ipc.settle("getSession", session([PAGE]));
    await done;
    // Session restaurée ET nouvelle note gardée (onglet actif).
    expect(tabs(app.layout)).toEqual([PAGE, NEW]);
    expect(app.layout.groups[0].tabs[app.layout.groups[0].active].pageId).toBe(NEW);
    await new Promise((r) => setTimeout(r, 500));
    expect(ipc.saved.map((s) => s.openTabs.map((t) => t.pageId))).toEqual([[PAGE, NEW]]);
  }, 30_000);

  it("session illisible : erreur signalée, chargement terminé quand même (rien d'inerte)", async () => {
    const { app } = await import("../app.svelte");
    app.toasts = [];
    const done = app.loadWorkspace(WS, true);
    await flush();
    ipc.fail("getSession");
    await flush();
    expect(app.sessionPending).toBe(false);
    settleTree([node(PAGE, "Une")]);
    await done;
    expect(app.restoring).toBe(false);
    expect(tabs(app.layout)).toEqual([]);
    expect(app.toasts.some((t) => t.kind === "error")).toBe(true);
  }, 30_000);

  it("arbre illisible : squelette de l'arbre retiré, session restaurée sans les pages inconnues", async () => {
    const { app } = await import("../app.svelte");
    const done = app.loadWorkspace(WS, true);
    await flush();
    ipc.fail("getTree");
    ipc.settle("listFavorites", []);
    ipc.settle("recent", []);
    ipc.settle("getSession", session([PAGE]));
    await done;
    expect(app.treeLoading).toBe(false);
    expect(app.restoring).toBe(false);
    expect(tabs(app.layout)).toEqual([]);
  }, 30_000);
});
