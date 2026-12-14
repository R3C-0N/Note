// @vitest-environment jsdom
// Démarrage progressif (`app.init`) : réglages, registre et espace actif demandés
// en parallèle ; structure affichée (`booted`) dès les réglages lus, pendant
// l'ouverture de l'espace (`loading`) ; arbre et session demandés en parallèle ;
// `data-ready="1"` (signal des E2E) seulement une fois tout chargé ; état de
// Claude Code (`ai_status`) jamais lu pendant le démarrage. Commandes simulées.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import appSrc from "../../App.svelte?raw";
import sidebarSrc from "../../components/Sidebar.svelte?raw";
import groupSrc from "../../components/EditorGroup.svelte?raw";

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
  return { calls, pending, deferred, settle };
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

describe("structure en squelette", () => {
  it("App : squelette pendant le chargement, sélecteur et raccourcis seulement une fois prêt", () => {
    expect(appSrc).toContain("const showPicker = $derived(app.booted && !app.loading && (!app.ws || app.pickerOpen));");
    expect(appSrc).toMatch(/\{:else if app\.loading\}\s*<BootSkeleton \/>/);
    expect(appSrc).toContain("if (!app.ws || app.loading || showPicker) return;");
    expect(appSrc).toContain("aiShortcut(e, !app.ws || app.loading || showPicker || modalOpen())");
    // Repli de la navigation restauré sans animation pendant le chargement.
    expect(appSrc).toContain("const ready = app.booted && !app.loading && !!app.ws && !app.switching;");
  });

  it("arbre et zones : squelette et aria-busy pendant le chargement", () => {
    expect(sidebarSrc).toContain("aria-busy={app.treeLoading}");
    expect(sidebarSrc).toMatch(/\{#if app\.treeLoading && !app\.tree\.length\}[\s\S]*?data-testid="tree-skeleton"/);
    expect(groupSrc).toMatch(/\{#if !cols\.length && app\.ws && \(app\.restoring \|\| app\.loading\)\}[\s\S]*?aria-busy="true"/);
  });

  it("mouvement réduit : les squelettes ne respirent pas (pas d'animation infinie raccourcie)", () => {
    expect(appCss).toMatch(/html\[data-motion="off"\] \.skel \{\s*animation: none !important;/);
    expect(appCss).toMatch(/prefers-reduced-motion: reduce\) \{\s*html\[data-motion="system"\] \.skel \{\s*animation: none !important;/);
  });
});
