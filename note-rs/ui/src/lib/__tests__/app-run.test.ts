// Exécution d'un bloc de code (1.3.0, lot 7, plan §5, `app.runCodeBlock`) :
// refus sans appel (espace changé, pièce jointe, bascule, déplacement), page
// enregistrée AVANT la commande (D6), rien lancé si l'enregistrement échoue,
// erreurs de Rust en toast avec leur message, succès « Lancé dans … », un
// seul envoi à la fois par page. Commandes du backend simulées (aucun
// terminal, aucun interpréteur).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "$bindings";
import { RUN_BUSY, RUN_CONFLICT, RUN_REFUSED, RUN_UNSAVED, runLaunchedText } from "../app.svelte";
import type { Autosaver } from "../autosave";
import type { Draft } from "../drafts";

type Err = { kind: string; message: string };

const calls = vi.hoisted(() => ({
  log: [] as string[],
  run: [] as unknown[][],
  runRes: null as null | { status: "ok"; data: unknown } | { status: "error"; error: Err },
  runWait: null as null | Promise<void>,
}));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      getTree: () => ok([]),
      listFavorites: () => ok([]),
      recent: () => ok([]),
      setSession: () => ok(null),
      runCodeBlock: async (...a: unknown[]) => {
        calls.log.push("runCodeBlock");
        calls.run.push(a);
        if (calls.runWait) await calls.runWait;
        return calls.runRes ?? { status: "ok", data: { terminal: "windowsTerminal", interpreter: "Python 3.13.1 (py.exe)" } };
      },
    },
  };
});

const node = (id: string, title: string, attachment: TreeNode["attachment"] = null): TreeNode => ({
  id, title, icon: "", parentId: null, sortOrder: 0, createdAt: "", updatedAt: "",
  isFavorite: false, isFolder: false, relativePath: title, childCount: 0, children: [], attachment,
});

const REQ = { language: "python" as const, code: "print(1)" };

let flushed: (string[] | null)[] = [];
let flushOk = true;

async function fresh() {
  const { app } = await import("../app.svelte");
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
  app.tree = [node("P", "P"), node("pdf", "rapport.pdf", { canOpen: true, isImage: false })];
  app.toasts = [];
  app.switching = false;
  app.dropping = false;
  Object.assign(calls, { log: [], run: [], runRes: null, runWait: null });
  flushed = [];
  flushOk = true;
  vi.spyOn(app, "flushPages").mockImplementation(async (ids) => (calls.log.push("flush"), flushed.push(ids), flushOk));
  return app;
}

const toasts = (app: { toasts: { kind: string; text: string }[] }) => app.toasts.map((t) => `${t.kind}: ${t.text}`);

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("app.runCodeBlock : refus sans appel", () => {
  it("espace de travail changé, pièce jointe, bascule, déplacement", async () => {
    const app = await fresh();
    await app.runCodeBlock("AUTRE", "P", REQ);
    await app.runCodeBlock("W", "pdf", REQ);
    app.switching = true;
    await app.runCodeBlock("W", "P", REQ);
    app.switching = false;
    app.dropping = true;
    await app.runCodeBlock("W", "P", REQ);
    expect(calls.log).toEqual([]);
    expect(toasts(app)).toEqual([
      `warn: ${RUN_REFUSED.wsChanged}`,
      `error: ${RUN_REFUSED.attachment}`,
      `warn: ${RUN_REFUSED.switching}`,
      `warn: ${RUN_REFUSED.moving}`,
    ]);
  });
});

describe("app.runCodeBlock : enregistrement puis commande", () => {
  it("la page est enregistrée AVANT la commande ; arguments transmis tels quels ; toast de succès", async () => {
    const app = await fresh();
    await app.runCodeBlock("W", "P", REQ);
    expect(calls.log).toEqual(["flush", "runCodeBlock"]);
    expect(flushed).toEqual([["P"]]);
    expect(calls.run).toEqual([["W", "P", "python", "print(1)"]]);
    expect(toasts(app)).toEqual(["info: Lancé dans Windows Terminal : Python 3.13.1 (py.exe)"]);
  });

  it("enregistrement impossible : rien n'est lancé", async () => {
    const app = await fresh();
    flushOk = false;
    await app.runCodeBlock("W", "P", REQ);
    expect(calls.log).toEqual(["flush"]);
    expect(toasts(app)).toEqual([`warn: ${RUN_UNSAVED}`]);
  });

  it("conflit en attente (panneau suspendu ou brouillon en conflit) : résoudre d'abord", async () => {
    const app = await fresh();
    flushOk = false;
    const saver = { key: "P", isSuspended: true } as unknown as Autosaver;
    app.savers.add(saver);
    try {
      await app.runCodeBlock("W", "P", REQ);
    } finally {
      app.savers.delete(saver);
    }
    app.drafts = { P: { conflict: true } as unknown as Draft };
    await app.runCodeBlock("W", "P", REQ);
    app.drafts = {};
    expect(calls.log).toEqual(["flush", "flush"]);
    expect(toasts(app)).toEqual([`warn: ${RUN_CONFLICT}`, `warn: ${RUN_CONFLICT}`]);
  });

  it("bascule commencée pendant l'enregistrement : rien n'est lancé", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushPages").mockImplementation(async () => ((app.switching = true), true));
    await app.runCodeBlock("W", "P", REQ);
    expect(calls.run).toEqual([]);
    expect(toasts(app)).toEqual([`warn: ${RUN_REFUSED.switching}`]);
  });

  it("un seul envoi à la fois par page", async () => {
    const app = await fresh();
    let release!: () => void;
    calls.runWait = new Promise<void>((r) => (release = r));
    const first = app.runCodeBlock("W", "P", REQ);
    await app.runCodeBlock("W", "P", REQ);
    expect(toasts(app)).toEqual([`info: ${RUN_BUSY}`]);
    release();
    await first;
    expect(calls.run).toHaveLength(1);
    await app.runCodeBlock("W", "P", REQ);
    expect(calls.run).toHaveLength(2);
  });
});

describe("app.runCodeBlock : erreurs de Rust", () => {
  const cases: [Err, string][] = [
    [{ kind: "unavailable", message: "Python introuvable : installez Python depuis python.org." }, "error: Python introuvable : installez Python depuis python.org."],
    [{ kind: "invalidInput", message: "Le code à exécuter ne correspond à aucun bloc enregistré de cette page. Réessayez après l'enregistrement." }, "error: Le code à exécuter ne correspond à aucun bloc enregistré de cette page. Réessayez après l'enregistrement."],
    [{ kind: "invalidInput", message: "Caractères invisibles refusés." }, "error: Caractères invisibles refusés."],
    [{ kind: "notFound", message: "Dossier de la note introuvable : exécution annulée." }, "error: Dossier de la note introuvable : exécution annulée."],
    [{ kind: "io", message: "écriture des fichiers d'exécution impossible : disque plein" }, "error: Exécution impossible : Erreur disque : écriture des fichiers d'exécution impossible : disque plein"],
    [{ kind: "workspaceChanged", message: "x" }, `warn: ${RUN_REFUSED.wsChanged}`],
  ];
  it.each(cases)("%o ⇒ toast", async (error, expected) => {
    const app = await fresh();
    calls.runRes = { status: "error", error };
    await app.runCodeBlock("W", "P", REQ);
    expect(toasts(app)).toEqual([expected]);
  });
});

describe("app.codeEditorOptions (branchement de PagePane)", () => {
  it("page : onRunCode transmet W et pageId capturés ; onToast en avertissement", async () => {
    const app = await fresh();
    const o = app.codeEditorOptions("W", "P");
    o.onToast!("Copie impossible");
    o.onRunCode!(REQ);
    await vi.waitFor(() => expect(calls.run).toHaveLength(1));
    expect(calls.run[0]).toEqual(["W", "P", "python", "print(1)"]);
    expect(toasts(app)[0]).toBe("warn: Copie impossible");
  });

  it("pièce jointe : pas d'onRunCode (bouton caché)", async () => {
    const app = await fresh();
    expect(app.codeEditorOptions("W", "pdf").onRunCode).toBeUndefined();
    expect(app.codeEditorOptions("W", "pdf").onToast).toBeTypeOf("function");
  });
});

describe("runLaunchedText", () => {
  it("Windows Terminal, console, interpréteur absent", () => {
    expect(runLaunchedText({ terminal: "windowsTerminal", interpreter: "Git Bash" })).toBe("Lancé dans Windows Terminal : Git Bash");
    expect(runLaunchedText({ terminal: "console", interpreter: "WSL" })).toBe("Lancé dans une console : WSL");
    expect(runLaunchedText({ terminal: "console", interpreter: "" })).toBe("Lancé dans une console");
  });
});
