// @vitest-environment jsdom
// Lot 4b : import de fichiers déposés depuis l'Explorateur, branché sur l'arbre
// (`app.importDropped`) et sur l'éditeur (`app.attachDropped` + `dropOnEditor`).
// Lot L6 : dépôt sur l'éditeur aligné sur le collage (jetons d'annulation en
// copie, Ctrl+Z ⇒ undoPaste, Ctrl+Y ⇒ redoPaste ; aucun jeton en déplacement ;
// jetons relâchés si l'insertion échoue ; aucun dépôt orphelin).
// Commandes du backend simulées (aucune app, aucun IPC) ; pont WebView2 simulé.
import { redo, undo } from "@codemirror/commands";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachReport, ImportProgress, ImportReport, TreeNode } from "$bindings";
import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import { type EditorDropTarget, PAGE_CHANGED, READ_ONLY_REFUSAL, dropOnEditor } from "../editorDrop";
import { applyProgress, jobLabel, jobPercent, newJob } from "../importJobs";

// jsdom n'a pas la géométrie des Range : CodeMirror mesure le texte dans un
// requestAnimationFrame qui peut tomber pendant (ou juste après) un test chargé
// (« textRange(...).getClientRects is not a function »). Rectangles vides.
const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

type Res<T> = { status: "ok"; data: T } | { status: "error"; error: { kind: string; message: string } };

/** Promesse résolue à la main (commande « en cours »). */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const calls = vi.hoisted(() => ({
  /** Ordre des appels (flushAll, cancelImport, attachFiles, undoPaste…). */
  log: [] as string[],
  importFiles: [] as unknown[][],
  attachFiles: [] as unknown[][],
  cancelImport: [] as unknown[][],
  undoPaste: [] as unknown[][],
  redoPaste: [] as unknown[][],
  releasePastes: [] as unknown[][],
  getTree: 0,
  /** Réponse de `cancelImport` (`true` : un import de ce dropId est déjà en cours). */
  cancelRes: false,
  /** Réponses en attente, dans l'ordre des appels. */
  pending: [] as { resolve: (v: unknown) => void }[],
}));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  const later = () =>
    new Promise((resolve) => {
      calls.pending.push({ resolve });
    });
  return {
    ...real,
    commands: {
      ...real.commands,
      getTree: () => (calls.getTree++, ok([])),
      listFavorites: () => ok([]),
      recent: () => ok([]),
      setSession: () => ok(null),
      importFiles: (...a: unknown[]) => (calls.importFiles.push(a), later()),
      attachFiles: (...a: unknown[]) => (calls.log.push("attachFiles"), calls.attachFiles.push(a), later()),
      cancelImport: (...a: unknown[]) => (calls.log.push("cancelImport"), calls.cancelImport.push(a), ok(calls.cancelRes)),
      undoPaste: (...a: unknown[]) => (calls.log.push("undoPaste"), calls.undoPaste.push(a), ok({ done: a[1], kept: [] })),
      redoPaste: (...a: unknown[]) => (calls.log.push("redoPaste"), calls.redoPaste.push(a), ok({ done: a[1], kept: [] })),
      releasePastes: (...a: unknown[]) => (calls.log.push("releasePastes"), calls.releasePastes.push(a), ok(null)),
    },
  };
});

const node = (id: string, parentId: string | null, children: TreeNode[] = []): TreeNode => ({
  id, title: id, icon: "", parentId, sortOrder: 0, createdAt: "", updatedAt: "",
  isFavorite: false, isFolder: children.length > 0, relativePath: `${id}.md`, childCount: children.length, children, attachment: null,
});

const files = (...names: string[]) => names.map((name) => ({ name })) as unknown as File[];
const report = (p: Partial<ImportReport> = {}): ImportReport => ({ imported: [], failed: [], cancelled: false, ...p });
const ok = <T>(data: T): Res<T> => ({ status: "ok", data });
const tick = () => new Promise((r) => setTimeout(r, 0));

let post: ReturnType<typeof vi.fn>;

function bridge() {
  post = vi.fn();
  (globalThis as { chrome?: unknown }).chrome = { webview: { postMessageWithAdditionalObjects: post } };
}

async function fresh() {
  const { app } = await import("../app.svelte");
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
  app.tree = [node("A", null), node("F", null, [node("F1", "F")])];
  app.expanded = [];
  app.toasts = [];
  app.imports = [];
  app.switching = false;
  app.dropping = false;
  calls.log = [];
  calls.importFiles = [];
  calls.attachFiles = [];
  calls.cancelImport = [];
  calls.undoPaste = [];
  calls.redoPaste = [];
  calls.releasePastes = [];
  calls.getTree = 0;
  calls.cancelRes = true; // import de l'arbre en cours (tests d'annulation)
  calls.pending = [];
  vi.spyOn(app, "flushAll").mockImplementation(async () => (calls.log.push("flushAll"), true));
  return app;
}

// Premier chargement de l'app (et de CodeMirror) : plus d'une seconde, et
// au-delà des 5 s du délai d'un test quand toute la suite tourne en parallèle.
// Fait une fois, hors du délai des tests (les `import()` suivants sont en cache).
beforeAll(async () => {
  await import("../app.svelte");
}, 60_000);

/** Résout la plus ancienne commande en attente. */
async function answer<T>(data: T) {
  const p = calls.pending.shift();
  if (!p) throw new Error("aucune commande en attente");
  p.resolve(ok(data));
  await tick();
  await tick();
}

const progress = (dropId: string, file: string, done: number, total: number, workspaceId = "W"): ImportProgress => ({ workspaceId, dropId, file, done, total });

describe("import dans l'arbre (app.importDropped)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    bridge();
  });
  afterEach(() => {
    delete (globalThis as { chrome?: unknown }).chrome;
  });

  it("fichiers transmis de façon synchrone sous le dropId cité par importFiles", async () => {
    const app = await fresh();
    const done = app.importDropped(files("a.png", "b.md"), { parentId: "F", index: 1, W: "W" }, "move");
    // Avant tout await : le message WebView2 est déjà parti.
    expect(post).toHaveBeenCalledTimes(1);
    const [msg, sent] = post.mock.calls[0];
    expect(sent).toHaveLength(2);
    const dropId = String(msg).replace("note-drop:", "");
    await tick();
    expect(calls.importFiles).toEqual([["W", dropId, "F", 1, "move"]]);
    expect(app.imports.map((j) => j.dropId)).toEqual([dropId]);
    await answer(report());
    await done;
    expect(app.imports).toEqual([]);
  });

  it("progression filtrée par workspace et dropId", async () => {
    const app = await fresh();
    const done = app.importDropped(files("gros.iso"), { parentId: null, index: 0, W: "W" }, "copy");
    const dropId = app.imports[0].dropId;
    app.onImportProgress(progress("autre", "x.bin", 5, 10));
    app.onImportProgress(progress(dropId, "y.bin", 5, 10, "W2"));
    expect(app.imports[0]).toMatchObject({ file: null, done: null, total: null });
    app.onImportProgress(progress(dropId, "gros.iso", 25, 100));
    expect(app.imports[0]).toMatchObject({ file: "gros.iso", done: 25, total: 100 });
    expect(jobPercent(app.imports[0])).toBe(25);
    await tick();
    await answer(report());
    await done;
  });

  it("un seul toast récapitulatif, arbre relu, dossier visé déplié", async () => {
    const app = await fresh();
    const done = app.importDropped(files("a.png", "lien.lnk"), { parentId: "F", index: 0, W: "W" }, "copy");
    const dropId = app.imports[0].dropId;
    for (let i = 1; i <= 5; i++) app.onImportProgress(progress(dropId, "a.png", i, 5));
    await tick();
    await answer(report({
      imported: [{ id: "x", name: "a.png", kind: "attachment", warning: null }],
      failed: [{ name: "lien.lnk", kind: "invalidImport", message: "lien symbolique" }],
    }));
    const r = await done;
    expect(r?.failed).toHaveLength(1);
    expect(app.toasts).toHaveLength(1);
    expect(app.toasts[0]).toMatchObject({ kind: "error", text: "« lien.lnk » non importé (source refusée : lien symbolique)." });
    expect(calls.getTree).toBe(1);
    expect(app.expanded).toContain("F");
    expect(app.imports).toEqual([]);
  });

  it("import sans incident ⇒ aucun toast ; racine ⇒ rien à déplier", async () => {
    const app = await fresh();
    const done = app.importDropped(files("a.md"), { parentId: null, index: 2, W: "W" }, "copy");
    await tick();
    await answer(report({ imported: [{ id: "p", name: "a.md", kind: "page", warning: null }] }));
    await done;
    expect(app.toasts).toEqual([]);
    expect(app.expanded).toEqual([]);
    expect(calls.getTree).toBe(1);
  });

  it("annulation : cancelImport(W, dropId) une fois, puis rapport partiel « Import annulé »", async () => {
    const app = await fresh();
    const done = app.importDropped(files("a.iso", "b.iso"), { parentId: null, index: 0, W: "W" }, "copy");
    const dropId = app.imports[0].dropId;
    expect(await app.cancelImport(dropId)).toBe(true);
    expect(app.imports[0].cancelling).toBe(true);
    expect(jobLabel(app.imports[0])).toBe("Annulation de l'import…");
    expect(await app.cancelImport(dropId)).toBe(false); // déjà demandé
    expect(await app.cancelImport("inconnu")).toBe(false);
    expect(calls.cancelImport).toEqual([["W", dropId]]);
    await tick();
    await answer(report({ imported: [{ id: "a", name: "a.iso", kind: "attachment", warning: null }], cancelled: true }));
    await done;
    expect(app.toasts.map((t) => t.text)).toEqual(["Import annulé : 1 élément importé conservé."]);
    expect(app.imports).toEqual([]);
  });

  it("plusieurs imports simultanés : chacun sa progression et son toast", async () => {
    const app = await fresh();
    const d1 = app.importDropped(files("a.iso"), { parentId: null, index: 0, W: "W" }, "copy");
    const d2 = app.importDropped(files("b.iso"), { parentId: "F", index: 0, W: "W" }, "copy");
    const [j1, j2] = app.imports.map((j) => j.dropId);
    expect(j1).not.toBe(j2);
    app.onImportProgress(progress(j2, "b.iso", 1, 2));
    expect(app.imports.map((j) => j.file)).toEqual([null, "b.iso"]);
    await tick();
    await answer(report()); // premier
    await d1;
    expect(app.imports.map((j) => j.dropId)).toEqual([j2]);
    await answer(report({ cancelled: true }));
    await d2;
    expect(app.imports).toEqual([]);
    expect(app.toasts.map((t) => t.text)).toEqual(["Import annulé."]);
  });

  it("workspace changé pendant l'import : ni dépliage ni relecture, toast gardé", async () => {
    const app = await fresh();
    const done = app.importDropped(files("a.png"), { parentId: "F", index: 0, W: "W" }, "copy");
    await tick();
    app.ws = { id: "W2", name: "Autre", icon: "", root: "C:\\tmp\\w2", missing: false, active: true };
    app.onImportProgress(progress(app.imports[0].dropId, "a.png", 1, 2)); // workspace du dépôt : suivi
    expect(app.imports[0].file).toBe("a.png");
    await answer(report({ failed: [{ name: "a.png", kind: "io", message: "accès refusé" }] }));
    await done;
    expect(app.expanded).toEqual([]);
    expect(calls.getTree).toBe(0);
    expect(app.toasts).toHaveLength(1);
  });

  it("cible d'un autre workspace (bascule pendant le survol) : rien n'est envoyé", async () => {
    const app = await fresh();
    expect(await app.importDropped(files("a.png"), { parentId: null, index: 0, W: "W-ancien" }, "copy")).toBeNull();
    expect(post).not.toHaveBeenCalled();
    expect(calls.importFiles).toEqual([]);
  });

  it("déplacement interne ou bascule en cours : import refusé, rien d'envoyé", async () => {
    const app = await fresh();
    app.dropping = true;
    expect(await app.importDropped(files("a.png"), { parentId: null, index: 0, W: "W" }, "copy")).toBeNull();
    expect(await app.attachDropped("A", files("a.png"), "copy")).toBeNull();
    app.dropping = false;
    app.switching = true;
    expect(await app.importDropped(files("a.png"), { parentId: null, index: 0, W: "W" }, "copy")).toBeNull();
    expect(await app.attachDropped("A", files("a.png"), "copy")).toBeNull();
    app.switching = false;
    expect(post).not.toHaveBeenCalled();
    expect(calls.importFiles).toEqual([]);
    expect(calls.attachFiles).toEqual([]);
    expect(app.flushAll).not.toHaveBeenCalled();
    expect(app.imports).toEqual([]);
    expect(app.toasts.map((t) => t.text)).toEqual([
      "Import impossible pendant un déplacement.",
      "Import impossible pendant un déplacement.",
      "Import impossible pendant le changement d'espace de travail.",
      "Import impossible pendant le changement d'espace de travail.",
    ]);
  });

  it("annulation après import terminé : ignorée, aucun toast parasite", async () => {
    const app = await fresh();
    const done = app.importDropped(files("a.md"), { parentId: null, index: 0, W: "W" }, "copy");
    const dropId = app.imports[0].dropId;
    await tick();
    await answer(report({ imported: [{ id: "p", name: "a.md", kind: "page", warning: null }] }));
    await done;
    expect(await app.cancelImport(dropId)).toBe(false);
    expect(calls.cancelImport).toEqual([]);
    expect(app.toasts).toEqual([]);
  });

  it("hors WebView2 : toast d'erreur clair, aucun appel", async () => {
    const app = await fresh();
    delete (globalThis as { chrome?: unknown }).chrome;
    expect(await app.importDropped(files("a.png"), { parentId: null, index: 0, W: "W" }, "copy")).toBeNull();
    expect(calls.importFiles).toEqual([]);
    expect(app.imports).toEqual([]);
    expect(app.toasts).toHaveLength(1);
    expect(app.toasts[0].kind).toBe("error");
    expect(app.toasts[0].text).toMatch(/^Import impossible/);
    // Sans fichier : rien du tout.
    expect(await app.importDropped([], { parentId: null, index: 0, W: "W" }, "copy")).toBeNull();
    expect(app.toasts).toHaveLength(1);
  });

  it("erreur de la commande (dropId expiré) : toast typé, arbre relu, progression retirée", async () => {
    const app = await fresh();
    const done = app.importDropped(files("a.png"), { parentId: null, index: 0, W: "W" }, "copy");
    await tick();
    const p = calls.pending.shift()!;
    p.resolve({ status: "error", error: { kind: "invalidInput", message: "dépôt inconnu ou expiré" } });
    expect(await done).toBeNull();
    expect(app.toasts.map((t) => t.text)).toEqual(["Valeur invalide : dépôt inconnu ou expiré"]);
    expect(calls.getTree).toBe(1);
    expect(app.imports).toEqual([]);
  });
});

describe("importJobs", () => {
  it("applyProgress : même liste si rien ne correspond", () => {
    const jobs = [newJob("d1", "W", "tree", 1)];
    expect(applyProgress(jobs, progress("d2", "x", 1, 2))).toBe(jobs);
    expect(applyProgress(jobs, progress("d1", "x", 1, 2, "W2"))).toBe(jobs);
  });

  it("jobPercent / jobLabel", () => {
    expect(jobPercent({ done: null, total: null })).toBeNull();
    expect(jobPercent({ done: 0, total: 0 })).toBeNull();
    expect(jobPercent({ done: 3, total: 4 })).toBe(75);
    expect(jobLabel({ file: null, count: 3, cancelling: false })).toBe("Import de 3 éléments…");
    expect(jobLabel({ file: null, count: 1, cancelling: false })).toBe("Import en cours…");
    expect(jobLabel({ file: "Photos/a.png", count: 1, cancelling: false })).toBe("Import de « Photos/a.png »");
  });
});

// ------------------------------------------------------------------ éditeur

const editors: MarkdownEditor[] = [];

function makeEditor(doc: string, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const ed = new MarkdownEditor(parent, {
    doc,
    mode: "markdown",
    spellcheck: false,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: () => {},
    onOpenLink: () => {},
    onSelection: () => {},
    onCommentClick: () => {},
    ...extra,
  });
  editors.push(ed);
  return ed;
}

/** Cible de dépôt autour d'un vrai éditeur ; `page` / `ro` modifiables par le test. */
function targetFor(ed: MarkdownEditor, state: { page: string | null; ro: boolean; at: number }) {
  const release = vi.fn();
  const target: EditorDropTarget = {
    currentPageId: () => state.page,
    readOnly: () => state.ro,
    dropPos: () => state.at,
    trackPos: (pos) => {
      const t = ed.trackPos(pos);
      return {
        get pos() {
          return t.pos;
        },
        get stale() {
          return t.stale;
        },
        release() {
          release();
          t.release();
        },
      };
    },
    insertLinks: (at, links, tokens) => ed.insertLinks(at, links, tokens),
  };
  return { target, release };
}

/** Liens d'un import sans jeton (déplacement, ou page / dossier). */
const linksOnly = (links: string[]) => ({ links, tokens: [] as string[] });

const ev = (f: File[] | null = files("a.png")) => ({ clientX: 10, clientY: 10, shiftKey: false, files: f });

describe("dépôt sur l'éditeur (dropOnEditor)", () => {
  afterEach(() => {
    editors.splice(0).forEach((e) => e.destroy());
    document.body.innerHTML = "";
    delete (globalThis as { chrome?: unknown }).chrome;
  });

  it("liens insérés à la position SUIVIE (texte tapé avant pendant la copie)", async () => {
    const ed = makeEditor("abc\ndef");
    const state = { page: "P", ro: false, at: 4 }; // début de « def »
    const { target, release } = targetFor(ed, state);
    const attach = deferred<{ links: string[]; tokens: string[] } | null>();
    const toast = vi.fn();
    const done = dropOnEditor(target, ev(), { attach: () => attach.promise, toast, release: vi.fn() });
    ed.view.dispatch({ changes: { from: 0, insert: "XX" } }); // frappe pendant la copie
    attach.resolve(linksOnly(["![a](<a.png>)", "[b](<b.pdf>)"]));
    expect(await done).toBe("inserted");
    expect(ed.text).toBe("XXabc\n![a](<a.png>)\n[b](<b.pdf>)\ndef");
    expect(toast).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("position périmée (document remplacé) ⇒ toast « Liens non insérés », liens copiés", async () => {
    const ed = makeEditor("abc");
    const { target, release } = targetFor(ed, { page: "P", ro: false, at: 1 });
    const attach = deferred<{ links: string[]; tokens: string[] } | null>();
    const toast = vi.fn();
    const copy = vi.fn().mockResolvedValue(true);
    const rel = vi.fn();
    const done = dropOnEditor(target, ev(), { attach: () => attach.promise, toast, copy, release: rel });
    ed.setText("rechargé depuis le disque");
    attach.resolve({ links: ["[b](<b.pdf>)"], tokens: ["tb"] });
    expect(await done).toBe("notInserted");
    expect(rel).toHaveBeenCalledWith(["tb"]); // fichier gardé : plus rien ne le mettra de côté
    expect(ed.text).toBe("rechargé depuis le disque");
    expect(copy).toHaveBeenCalledWith("[b](<b.pdf>)");
    expect(toast).toHaveBeenCalledWith("warn", `Liens non insérés (${PAGE_CHANGED}, copiés dans le presse-papiers) : [b](<b.pdf>)`);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("page changée (même texte, position non périmée) ⇒ toast, rien d'inséré", async () => {
    const ed = makeEditor("même texte");
    const state = { page: "P" as string | null, ro: false, at: 0 };
    const { target, release } = targetFor(ed, state);
    const attach = deferred<{ links: string[]; tokens: string[] } | null>();
    const toast = vi.fn();
    const done = dropOnEditor(target, ev(), { attach: () => attach.promise, toast, release: vi.fn() });
    state.page = "Q";
    attach.resolve(linksOnly(["[[Q]]"]));
    expect(await done).toBe("notInserted");
    expect(ed.text).toBe("même texte");
    expect(toast.mock.calls[0][1]).toBe(`Liens non insérés (${PAGE_CHANGED}) : [[Q]]`);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("lecture seule ⇒ refus, aucun import", async () => {
    const ed = makeEditor("abc");
    const { target } = targetFor(ed, { page: "P", ro: true, at: 0 });
    const attach = vi.fn();
    const toast = vi.fn();
    expect(await dropOnEditor(target, ev(), { attach, toast, release: vi.fn() })).toBe("refused");
    expect(attach).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith("warn", READ_ONLY_REFUSAL);
  });

  it("import en échec (null) ⇒ rien d'inséré, suivi relâché", async () => {
    const ed = makeEditor("abc");
    const { target, release } = targetFor(ed, { page: "P", ro: false, at: 0 });
    expect(await dropOnEditor(target, ev(), { attach: async () => null, toast: vi.fn(), release: vi.fn() })).toBe("failed");
    expect(ed.text).toBe("abc");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("de bout en bout avec app.attachDropped : flush, attachFiles(W, dropId, page, mode), liens insérés", async () => {
    vi.restoreAllMocks();
    bridge();
    const app = await fresh();
    const ed = makeEditor("x");
    const { target } = targetFor(ed, { page: "A", ro: false, at: 1 });
    const done = dropOnEditor(target, { ...ev(files("a.png")), shiftKey: true }, {
      attach: (id, f, mode) => app.attachDropped(id, f, mode),
      toast: (k, t) => app.toast(k, t),
      release: (t) => app.releasePasteTokens("W", t),
    });
    expect(post).toHaveBeenCalledTimes(1); // synchrone
    const dropId = String(post.mock.calls[0][0]).replace("note-drop:", "");
    await tick();
    expect(app.flushAll).toHaveBeenCalled();
    expect(calls.attachFiles).toEqual([["W", dropId, "A", "move"]]);
    const r: AttachReport = { imported: [{ id: "i", name: "a.png", kind: "attachment", warning: null }], failed: [], cancelled: false, links: ["![a.png](<a.png>)"], undoTokens: [] };
    await answer(r);
    expect(await done).toBe("inserted");
    expect(ed.text).toBe("x\n![a.png](<a.png>)");
    expect(app.imports).toEqual([]);
  });

  it("attachDropped : texte non enregistré ⇒ import annulé, dépôt consommé sans import (cancelImport PUIS attachFiles), aucun orphelin", async () => {
    vi.restoreAllMocks();
    bridge();
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockImplementation(async () => (calls.log.push("flushAll"), false));
    calls.cancelRes = false; // pré-annulation notée (cas normal côté Rust)
    for (const mode of ["copy", "move"] as const) {
      calls.log = [];
      post.mockClear();
      const done = app.attachDropped("A", files("a.png"), mode);
      const dropId = String(post.mock.calls[0][0]).replace("note-drop:", "");
      await tick();
      // Pré-annulation enregistrée AVANT la consommation : l'import s'arrête avant le premier élément.
      expect(calls.log).toEqual(["flushAll", "cancelImport", "attachFiles"]);
      expect(calls.cancelImport.at(-1)).toEqual(["W", dropId]);
      expect(calls.attachFiles.at(-1)).toEqual(["W", dropId, "A", mode]);
      expect(app.imports.map((j) => j.dropId)).toEqual([dropId]); // suivi jusqu'à la consommation
      await answer({ ...report({ cancelled: true }), links: [], undoTokens: [] } satisfies AttachReport);
      expect(await done).toBeNull();
      expect(app.imports).toEqual([]);
    }
    expect(app.toasts).toHaveLength(2); // un avertissement par dépôt, rien sur la consommation
    expect(app.toasts.every((t) => t.kind === "warn" && /^Import annulé/.test(t.text))).toBe(true);
    expect(calls.releasePastes).toEqual([]);
  });

  it("attachDropped : texte non enregistré puis consommation en échec ⇒ silencieux (erreur en console), rien d'inséré", async () => {
    vi.restoreAllMocks();
    bridge();
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(false);
    calls.cancelRes = false;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const done = app.attachDropped("A", files("a.png"), "copy");
    await tick();
    calls.pending.shift()!.resolve({ status: "error", error: { kind: "invalidInput", message: "dépôt inconnu, expiré ou déjà utilisé" } });
    expect(await done).toBeNull();
    expect(err).toHaveBeenCalled();
    expect(app.toasts).toHaveLength(1);
    expect(app.imports).toEqual([]);
  });

  it("attachDropped : texte non enregistré, cancelImport rend true (import de ce dropId déjà en cours) ⇒ attachFiles NON appelé, dépôt laissé expirer, journalisé", async () => {
    vi.restoreAllMocks();
    bridge();
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockImplementation(async () => (calls.log.push("flushAll"), false));
    calls.cancelRes = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await app.attachDropped("A", files("a.png"), "move")).toBeNull();
    expect(calls.log).toEqual(["flushAll", "cancelImport"]);
    expect(calls.attachFiles).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/laissé expirer/));
    expect(app.toasts.map((t) => t.kind)).toEqual(["warn"]);
    expect(app.toasts[0].text).toMatch(/^Import annulé/);
    expect(app.imports).toEqual([]);
  });

  it("attachDropped : texte non enregistré mais attachFiles importe malgré tout (pré-annulation non prise) ⇒ toast d'information honnête, pas « Import annulé »", async () => {
    vi.restoreAllMocks();
    bridge();
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(false);
    calls.cancelRes = false;
    const done = app.attachDropped("A", files("a.png", "b.pdf"), "copy");
    await tick();
    await answer({
      ...report({ imported: [{ id: "a", name: "a.png", kind: "attachment", warning: null }, { id: "b", name: "b.pdf", kind: "attachment", warning: null }] }),
      links: ["![a.png](<a.png>)", "[b.pdf](<b.pdf>)"],
      undoTokens: ["ta", "tb"],
    } satisfies AttachReport);
    expect(await done).toBeNull();
    expect(app.toasts).toHaveLength(1);
    expect(app.toasts[0].kind).toBe("info");
    expect(app.toasts[0].text).toMatch(/^2 éléments importés malgré l'annulation \(des modifications ne sont pas enregistrées/);
    expect(app.toasts[0].text).not.toMatch(/Import annulé/);
    expect(calls.releasePastes).toEqual([["W", ["ta", "tb"]]]); // liens non insérés : jetons relâchés
    expect(calls.getTree).toBe(1);
  });

  it("attachDropped : déplacement ET bascule en cours ⇒ « un déplacement » prioritaire (ordre d'avant L6)", async () => {
    vi.restoreAllMocks();
    bridge();
    const app = await fresh();
    app.dropping = true;
    app.switching = true;
    expect(await app.attachDropped("A", files("a.png"), "copy")).toBeNull();
    expect(app.toasts.map((t) => t.text)).toEqual(["Import impossible pendant un déplacement."]);
    expect(post).not.toHaveBeenCalled();
  });

  it("attachDropped : workspace changé pendant l'enregistrement ⇒ toast neutre, attachFiles non appelé", async () => {
    vi.restoreAllMocks();
    bridge();
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockImplementation(async () => {
      app.ws = { id: "W2", name: "Autre", icon: "", root: "C:\tmp\w2", missing: false, active: true };
      return true;
    });
    expect(await app.attachDropped("A", files("a.png"), "copy")).toBeNull();
    // Dépôt inconsommable hors de l'espace actif (attach_files refuse avant drops.take) : Rust l'oublie après 60 s.
    expect(calls.attachFiles).toEqual([]);
    expect(calls.cancelImport).toEqual([]);
    expect(app.toasts).toHaveLength(1);
    expect(app.toasts[0]).toMatchObject({ kind: "info", text: "Import abandonné : l'espace de travail a changé." });
    expect(app.imports).toEqual([]);
  });

  it("attachDropped hors WebView2 : toast d'erreur, ni flush ni commande", async () => {
    vi.restoreAllMocks();
    const app = await fresh();
    expect(await app.attachDropped("A", files("a.png"), "copy")).toBeNull();
    expect(app.flushAll).not.toHaveBeenCalled();
    expect(calls.attachFiles).toEqual([]);
    expect(app.toasts[0].text).toMatch(/^Import impossible/);
  });
});

// ------------------------------------------------------------------ L6 : annulation d'un dépôt

/** Éditeur branché comme `PagePane` : dépôt (`dropOnEditor` + `attachDropped`) et rappels d'historique du collage. */
async function wired(doc: string) {
  const app = await fresh();
  let ed!: MarkdownEditor;
  ed = makeEditor(doc, {
    onPasteUndo: (rec) => queueMicrotask(() => void app.undoPasted("W", rec)),
    onPasteRedo: (rec) => queueMicrotask(() => void app.redoPasted("W", rec, (t) => ed.dropLinks(t))),
    onReleasePastes: (t) => app.releasePasteTokens("W", t),
  });
  const state = { page: "A" as string | null, ro: false, at: doc.length };
  const { target } = targetFor(ed, state);
  const drop = (names: string[], shiftKey = false) =>
    dropOnEditor(target, { clientX: 1, clientY: 1, shiftKey, files: files(...names) }, {
      attach: (id, f, mode) => app.attachDropped(id, f, mode),
      toast: (k, t) => app.toast(k, t),
      release: (t) => app.releasePasteTokens("W", t),
    });
  return { app, ed, state, drop };
}

const attached = (links: string[], undoTokens: string[]): AttachReport => ({
  imported: links.map((l, i) => ({ id: `i${i}`, name: l, kind: "attachment" as const, warning: null })),
  failed: [],
  cancelled: false,
  links,
  undoTokens,
});

describe("dépôt sur l'éditeur aligné sur le collage (L6)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    bridge();
  });
  afterEach(() => {
    editors.splice(0).forEach((e) => e.destroy());
    document.body.innerHTML = "";
    delete (globalThis as { chrome?: unknown }).chrome;
  });

  it("copie : liens insérés AVEC les jetons ; Ctrl+Z ⇒ flushAll PUIS undoPaste(W, jetons) ; Ctrl+Y ⇒ redoPaste, liens remis", async () => {
    const { ed, drop } = await wired("x");
    const done = drop(["a.png", "b.pdf"]);
    await tick();
    expect(calls.attachFiles.at(-1)?.[3]).toBe("copy");
    await answer(attached(["![a.png](<a.png>)", "[b.pdf](<b.pdf>)"], ["ta", "tb"]));
    expect(await done).toBe("inserted");
    expect(ed.lfText).toBe("x\n![a.png](<a.png>)\n[b.pdf](<b.pdf>)");
    expect(ed.pasteTokens()).toEqual(["ta", "tb"]);
    calls.log = [];
    expect(undo(ed.view)).toBe(true);
    for (let i = 0; i < 4; i++) await tick();
    expect(ed.lfText).toBe("x");
    expect(calls.log).toEqual(["flushAll", "undoPaste"]);
    expect(calls.undoPaste).toEqual([["W", ["ta", "tb"]]]);
    expect(redo(ed.view)).toBe(true);
    for (let i = 0; i < 4; i++) await tick();
    expect(calls.redoPaste).toEqual([["W", ["ta", "tb"]]]);
    expect(ed.lfText).toBe("x\n![a.png](<a.png>)\n[b.pdf](<b.pdf>)");
    expect(calls.releasePastes).toEqual([]);
  });

  it("Ctrl+Z puis Ctrl+Y rapprochés après un dépôt : undoPaste PUIS redoPaste (même série que le collage)", async () => {
    const { ed, drop } = await wired("x");
    const done = drop(["a.png"]);
    await tick();
    await answer(attached(["![a.png](<a.png>)"], ["ta"]));
    expect(await done).toBe("inserted");
    calls.log = [];
    undo(ed.view);
    redo(ed.view);
    for (let i = 0; i < 6; i++) await tick();
    expect(calls.log).toEqual(["flushAll", "undoPaste", "redoPaste"]);
  });

  it("déplacement (Maj) : aucun jeton ; Ctrl+Z ne retire que le lien (ni undoPaste ni flushAll)", async () => {
    const { ed, drop } = await wired("x");
    const done = drop(["a.png"], true);
    await tick();
    expect(calls.attachFiles.at(-1)?.[3]).toBe("move");
    await answer(attached(["![a.png](<a.png>)"], []));
    expect(await done).toBe("inserted");
    expect(ed.pasteTokens()).toEqual([]);
    calls.log = [];
    expect(undo(ed.view)).toBe(true);
    for (let i = 0; i < 4; i++) await tick();
    expect(ed.lfText).toBe("x");
    expect(calls.log).toEqual([]);
    expect(redo(ed.view)).toBe(true);
    for (let i = 0; i < 4; i++) await tick();
    expect(calls.redoPaste).toEqual([]);
    expect(ed.lfText).toBe("x\n![a.png](<a.png>)");
  });

  it("déplacement : un jeton rendu malgré tout par Rust est relâché, jamais joint au lien", async () => {
    const app = await fresh();
    const done = app.attachDropped("A", files("a.png"), "move");
    await tick();
    await answer(attached(["![a.png](<a.png>)"], ["inattendu"]));
    expect(await done).toEqual({ links: ["![a.png](<a.png>)"], tokens: [] });
    expect(calls.releasePastes).toEqual([["W", ["inattendu"]]]);
  });

  it("insertion périmée (texte remplacé pendant la copie) : jetons relâchés (releasePastes), toast « Liens non insérés »", async () => {
    const { app, ed, drop } = await wired("abc");
    const done = drop(["a.png"]);
    await tick();
    ed.setText("rechargé");
    await answer(attached(["![a.png](<a.png>)"], ["ta"]));
    expect(await done).toBe("notInserted");
    expect(ed.lfText).toBe("rechargé");
    expect(calls.releasePastes).toEqual([["W", ["ta"]]]);
    expect(app.toasts.at(-1)).toMatchObject({ kind: "warn" });
    expect(app.toasts.at(-1)?.text).toMatch(/^Liens non insérés \(la page a changé/);
  });

  it("page changée ou lecture seule pendant la copie : jetons relâchés, rien d'inséré", async () => {
    for (const change of ["page", "ro"] as const) {
      const { ed, state, drop } = await wired("abc");
      const done = drop(["a.png"]);
      await tick();
      if (change === "page") state.page = "B";
      else state.ro = true;
      await answer(attached(["![a.png](<a.png>)"], [`t-${change}`]));
      expect(await done).toBe("notInserted");
      expect(ed.lfText).toBe("abc");
      expect(calls.releasePastes).toEqual([["W", [`t-${change}`]]]);
    }
  });
});
