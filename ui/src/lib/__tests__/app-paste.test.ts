// @vitest-environment jsdom
// Lot L5b : collage (Ctrl+V) de fichiers et d'images branché sur l'app
// (`app.pasteIntoPage`), annulation / rétablissement (`undoPasted`,
// `redoPasted`) et relâchement des jetons (`releasePasteTokens`, `viewStates`).
// Commandes du backend et canal d'octets simulés ; pont WebView2 simulé.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachReport, DownloadedImage, PasteReport, PasteUndoReport, TreeNode } from "$bindings";
import { type ClipboardSnapshot, analyzePaste } from "../editorPaste";
import { MarkdownEditor, type TrackedPos } from "../markdown/editor";
import { ViewStates } from "../viewStates";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

type Res<T> = { status: "ok"; data: T } | { status: "error"; error: { kind: string; message: string } };

const calls = vi.hoisted(() => ({
  log: [] as string[],
  attachFiles: [] as unknown[][],
  downloadImages: [] as unknown[][],
  undoPaste: [] as unknown[][],
  redoPaste: [] as unknown[][],
  releasePastes: [] as unknown[][],
  pasteImage: [] as { W: string; pageId: string; bytes: number[]; confirmed: boolean }[],
  /** Réponses, consommées dans l'ordre (sinon : réponse par défaut). */
  attachRes: [] as (Res<unknown> | Promise<Res<unknown>>)[],
  downloadRes: null as Res<unknown> | null,
  undoRes: null as Res<unknown> | null,
  redoRes: null as Res<unknown> | null,
  pasteRes: [] as Res<unknown>[],
  /** Horloge simulée (ms) et dépôts postés : dropId ⇒ instant du post (`drops.rs`, TTL 60 s). */
  clock: 0,
  posted: new Map<string, number>(),
  /** dropId consommés par `attachFiles`. */
  taken: [] as string[],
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
      attachFiles: (...a: unknown[]) => {
        calls.log.push("attachFiles");
        calls.attachFiles.push(a);
        // `drops.take` au début de la commande : inconnu ou expiré ⇒ invalidInput.
        const at = calls.posted.get(a[1] as string);
        calls.posted.delete(a[1] as string);
        if (at === undefined || calls.clock - at > 60_000) {
          return Promise.resolve({ status: "error", error: { kind: "invalidInput", message: `dépôt « ${a[1]} » inconnu, expiré ou déjà utilisé` } });
        }
        calls.taken.push(a[1] as string);
        return Promise.resolve(calls.attachRes.shift() ?? { status: "ok", data: { imported: [], failed: [], cancelled: false, links: [], undoTokens: [] } });
      },
      downloadImages: (...a: unknown[]) => (calls.log.push("downloadImages"), calls.downloadImages.push(a), Promise.resolve(calls.downloadRes)),
      undoPaste: (...a: unknown[]) => (calls.log.push("undoPaste"), calls.undoPaste.push(a), Promise.resolve(calls.undoRes ?? { status: "ok", data: { done: a[1], kept: [] } })),
      redoPaste: (...a: unknown[]) => (calls.log.push("redoPaste"), calls.redoPaste.push(a), Promise.resolve(calls.redoRes ?? { status: "ok", data: { done: a[1], kept: [] } })),
      releasePastes: (...a: unknown[]) => (calls.log.push("releasePastes"), calls.releasePastes.push(a), ok(null)),
    },
  };
});

vi.mock("../pasteTransport", async (importOriginal) => {
  const real = await importOriginal<typeof import("../pasteTransport")>();
  return {
    ...real,
    pasteImage: async (W: string, pageId: string, bytes: Uint8Array, confirmed = false) => {
      calls.log.push("pasteImage");
      calls.pasteImage.push({ W, pageId, bytes: Array.from(bytes), confirmed });
      return calls.pasteRes.shift() ?? { status: "ok", data: report("Image collée.png", "tok-img") };
    },
  };
});

function report(name: string, token: string | null): PasteReport {
  return { id: `id-${name}`, name, link: `![${name}](<${name}>)`, undoToken: token } as PasteReport;
}

const attach = (links: string[], tokens: string[], p: Partial<AttachReport> = {}): Res<AttachReport> => ({
  status: "ok",
  data: { imported: [], failed: [], cancelled: false, links, undoTokens: tokens, ...p } as AttachReport,
});
const ok = <T>(data: T): Res<T> => ({ status: "ok", data });
const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle() {
  for (let i = 0; i < 6; i++) await tick();
}

const node = (id: string, parentId: string | null, attachment = false): TreeNode =>
  ({
    id, title: id, icon: "", parentId, sortOrder: 0, createdAt: "", updatedAt: "",
    isFavorite: false, isFolder: false, relativePath: `${id}.md`, childCount: 0, children: [],
    attachment: attachment ? { id, name: `${id}.pdf`, parentId, sortOrder: 0, relativePath: `${id}.pdf` } : null,
  }) as unknown as TreeNode;

/** Fichier ; `onDisk` : transmissible par chemin au pont simulé. */
const onDisk = new WeakSet<File>();
function file(name: string, type: string, opts: { disk?: boolean; size?: number; bytes?: number[] } = {}): File {
  const f = new File([new Uint8Array(opts.bytes ?? [1, 2, 3, 4])], name, { type });
  if (opts.size !== undefined) Object.defineProperty(f, "size", { value: opts.size });
  if (opts.disk) onDisk.add(f);
  return f;
}

let post: ReturnType<typeof vi.fn>;
function bridge() {
  post = vi.fn((msg: string, objs: ArrayLike<File>) => {
    if (!Array.from(objs).every((f) => onDisk.has(f))) throw new TypeError("additional File object is not a file on the disk");
    calls.posted.set(msg.replace("note-drop:", ""), calls.clock);
  });
  (globalThis as { chrome?: unknown }).chrome = { webview: { postMessageWithAdditionalObjects: post } };
}

function snap(p: { files?: File[]; text?: string; html?: string }): ClipboardSnapshot {
  const files = (p.files ?? []).map((f) => ({ name: f.name, type: f.type, size: f.size, file: f }));
  return { types: [], files, text: p.text ?? "", html: p.html ?? "" };
}

function tracked(): TrackedPos & { released: number } {
  const t = {
    pos: 0,
    stale: false,
    released: 0,
    release() {
      t.released++;
    },
  };
  return t;
}

function target(over: Partial<{ readOnly: boolean; insert: boolean; current: string | null; pageId: string; W: string }> = {}) {
  const inserted: { links: string[]; tokens: string[] }[] = [];
  return {
    inserted,
    W: over.W ?? "W",
    pageId: over.pageId ?? "A",
    currentPageId: () => (over.current === undefined ? (over.pageId ?? "A") : over.current),
    readOnly: () => !!over.readOnly,
    insertLinks: (_at: TrackedPos, links: readonly string[], tokens: readonly string[]) => {
      if (over.insert === false) return false;
      inserted.push({ links: [...links], tokens: [...tokens] });
      return true;
    },
  };
}

async function fresh() {
  const { app } = await import("../app.svelte");
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
  app.tree = [node("A", null), node("P", null, true)];
  app.toasts = [];
  app.imports = [];
  app.switching = false;
  app.dropping = false;
  app.confirmReq = null;
  Object.assign(calls, {
    log: [], attachFiles: [], downloadImages: [], undoPaste: [], redoPaste: [], releasePastes: [], pasteImage: [],
    attachRes: [], downloadRes: null, undoRes: null, redoRes: null, pasteRes: [], clock: 0, posted: new Map(), taken: [],
  });
  vi.spyOn(app, "flushAll").mockImplementation(async () => (calls.log.push("flushAll"), true));
  return app;
}

/** Répond à la confirmation affichée ; renvoie son titre. */
async function answerConfirm(app: Awaited<ReturnType<typeof fresh>>, yes: boolean): Promise<string> {
  await settle();
  const req = app.confirmReq;
  if (!req) throw new Error("aucune confirmation affichée");
  const title = req.title;
  req.resolve(yes);
  await settle();
  return title;
}

const PNG = [0x89, 0x50, 0x4e, 0x47, ...Array.from({ length: 140 }, (_, i) => i)];
const PNG_B64 = btoa(String.fromCharCode(...PNG));

// Premier chargement de l'app (et de CodeMirror) lent sous charge : hors du délai des tests.
beforeAll(async () => {
  await import("../app.svelte");
}, 60_000);

beforeEach(() => {
  vi.restoreAllMocks();
  bridge();
});
afterEach(() => {
  delete (globalThis as { chrome?: unknown }).chrome;
});

describe("app.pasteIntoPage", () => {
  it("fichiers seuls (Explorateur) : un attachFiles pour le lot, liens et jetons insérés en une fois", async () => {
    const app = await fresh();
    const a = file("a.pdf", "application/pdf", { disk: true });
    const b = file("b.png", "image/png", { disk: true });
    calls.attachRes.push(attach(["[a](<a.pdf>)", "![b](<b.png>)"], ["t1", "t2"]));
    const t = target();
    const at = tracked();
    const pending = app.pasteIntoPage(t, analyzePaste(snap({ files: [a, b] })), at);
    // Transmis PENDANT l'appel (synchrone), un seul message pour le lot.
    expect(post).toHaveBeenCalledTimes(1);
    expect(await pending).toBe("inserted");
    const dropId = String(post.mock.calls[0][0]).replace("note-drop:", "");
    expect(calls.attachFiles).toEqual([["W", dropId, "A", "copy"]]);
    expect(t.inserted).toEqual([{ links: ["[a](<a.pdf>)", "![b](<b.png>)"], tokens: ["t1", "t2"] }]);
    expect(calls.pasteImage).toEqual([]);
    expect(at.released).toBe(1);
    expect(app.toasts).toEqual([]);
  });

  it("capture d'écran (sans chemin) : envoyée par octets, lien et jeton insérés", async () => {
    const app = await fresh();
    const cap = file("image.png", "image/png", { bytes: [9, 8, 7] });
    const t = target();
    expect(await app.pasteIntoPage(t, analyzePaste(snap({ files: [cap] })), tracked())).toBe("inserted");
    expect(calls.attachFiles).toEqual([]);
    expect(calls.pasteImage).toEqual([{ W: "W", pageId: "A", bytes: [9, 8, 7], confirmed: false }]);
    expect(t.inserted).toEqual([{ links: ["![Image collée.png](<Image collée.png>)"], tokens: ["tok-img"] }]);
  });

  it("texte + image data: : décodée au moment de l'envoi, lien inséré", async () => {
    const app = await fresh();
    const plan = analyzePaste(snap({ text: "Bonjour", html: `<p>Bonjour</p><img src="data:image/png;base64,${PNG_B64}">` }));
    expect(plan.letTextThrough).toBe(true);
    const t = target();
    expect(await app.pasteIntoPage(t, plan, tracked())).toBe("inserted");
    expect(calls.pasteImage.map((c) => c.bytes)).toEqual([PNG]);
    expect(t.inserted).toHaveLength(1);
  });

  it("plus de 50 Mo : « Coller 1 image (60 Mo) ? » ; accepté ⇒ envoyé avec confirmation", async () => {
    const app = await fresh();
    const big = file("image.png", "image/png", { size: 60 * 1024 * 1024 });
    const t = target();
    const pending = app.pasteIntoPage(t, analyzePaste(snap({ files: [big] })), tracked());
    expect(await answerConfirm(app, true)).toBe("Coller 1 image (60 Mo) ?");
    expect(await pending).toBe("inserted");
    expect(calls.pasteImage).toHaveLength(1);
    expect(calls.pasteImage[0].confirmed).toBe(true);
  });

  it("plus de 50 Mo refusé : aucun envoi, rien d'inséré, « Collage des images annulé »", async () => {
    const app = await fresh();
    const big = file("image.png", "image/png", { size: 60 * 1024 * 1024 });
    const t = target();
    const at = tracked();
    const pending = app.pasteIntoPage(t, analyzePaste(snap({ files: [big] })), at);
    await answerConfirm(app, false);
    expect(await pending).toBe("empty");
    expect(calls.pasteImage).toEqual([]);
    expect(t.inserted).toEqual([]);
    expect(at.released).toBe(1);
    expect(app.toasts.map((x) => [x.kind, x.text])).toEqual([["warn", "Collage des images annulé."]]);
  });

  it("images web : confirmation par hôte, téléchargées ; un échec ⇒ lien omis et toast récapitulatif", async () => {
    const app = await fresh();
    const html = `<p>t</p><img src="https://exemple.com/a.png"><img src="https://cdn.autre.org/b.png"><img src="https://exemple.com/c.png">`;
    const res: DownloadedImage[] = [
      { url: "https://exemple.com/a.png", pasted: report("a.png", "ta"), failure: null },
      { url: "https://cdn.autre.org/b.png", pasted: null, failure: { code: "httpStatus", message: "HTTP 404" } },
      { url: "https://exemple.com/c.png", pasted: report("c.png", null), failure: null },
    ];
    calls.downloadRes = ok(res);
    const t = target();
    const pending = app.pasteIntoPage(t, analyzePaste(snap({ text: "t", html })), tracked());
    expect(await answerConfirm(app, true)).toBe("Télécharger 3 images depuis exemple.com (et 1 autre site) ?");
    expect(await pending).toBe("inserted");
    expect(calls.downloadImages).toEqual([["W", "A", ["https://exemple.com/a.png", "https://cdn.autre.org/b.png", "https://exemple.com/c.png"]]]);
    expect(t.inserted).toEqual([{ links: ["![a.png](<a.png>)", "![c.png](<c.png>)"], tokens: ["ta"] }]);
    expect(app.toasts).toHaveLength(1);
    expect(app.toasts[0].kind).toBe("error");
    expect(app.toasts[0].text).toContain("1 image web non téléchargée : HTTP 404");
  });

  it("téléchargement refusé : downloadImages non appelé, rien d'inséré", async () => {
    const app = await fresh();
    const t = target();
    const pending = app.pasteIntoPage(t, analyzePaste(snap({ text: "t", html: `<p>t</p><img src="https://exemple.com/a.png">` })), tracked());
    expect(await answerConfirm(app, false)).toBe("Télécharger 1 image depuis exemple.com ?");
    expect(await pending).toBe("empty");
    expect(calls.downloadImages).toEqual([]);
    expect(t.inserted).toEqual([]);
  });

  it("échecs partiels : un lot en échec n'arrête pas les autres ; ordre du presse-papiers ; un seul toast", async () => {
    const app = await fresh();
    const a = file("a.pdf", "application/pdf", { disk: true });
    const mem = file("image.png", "image/png", { bytes: [5] });
    const b = file("b.pdf", "application/pdf", { disk: true });
    const txt = file("notes.txt", "text/plain");
    calls.attachRes.push({ status: "error", error: { kind: "io", message: "disque plein" } });
    calls.attachRes.push(attach(["[b](<b.pdf>)"], ["tb"]));
    const t = target();
    expect(await app.pasteIntoPage(t, analyzePaste(snap({ files: [a, mem, b, txt] })), tracked())).toBe("inserted");
    // Lot entier refusé (fichier en mémoire), puis un envoi par fichier avec chemin.
    expect(calls.attachFiles).toHaveLength(2);
    expect(calls.pasteImage.map((c) => c.bytes)).toEqual([[5]]);
    // Image (2e du presse-papiers) avant b.pdf (3e).
    expect(t.inserted).toEqual([{ links: ["![Image collée.png](<Image collée.png>)", "[b](<b.pdf>)"], tokens: ["tok-img", "tb"] }]);
    expect(app.toasts).toHaveLength(1);
    expect(app.toasts[0].kind).toBe("error");
    expect(app.toasts[0].text).toContain("« a.pdf » non importé");
    expect(app.toasts[0].text).toContain("1 fichier sans chemin refusé");
  });

  it("insertion périmée : jetons relâchés et toast", async () => {
    const app = await fresh();
    const t = target({ insert: false });
    expect(await app.pasteIntoPage(t, analyzePaste(snap({ files: [file("image.png", "image/png")] })), tracked())).toBe("notInserted");
    expect(calls.releasePastes).toEqual([["W", ["tok-img"]]]);
    expect(app.toasts.at(-1)?.text).toContain("Liens non insérés");
  });

  it("page changée pendant l'import : liens non insérés, jetons relâchés", async () => {
    const app = await fresh();
    const t = target({ current: null });
    expect(await app.pasteIntoPage(t, analyzePaste(snap({ files: [file("image.png", "image/png")] })), tracked())).toBe("notInserted");
    expect(t.inserted).toEqual([]);
    expect(calls.releasePastes).toEqual([["W", ["tok-img"]]]);
  });

  it("lecture seule : refus (toast), rien de transmis, position relâchée", async () => {
    const app = await fresh();
    const { PASTE_READ_ONLY } = await import("../app.svelte");
    const at = tracked();
    expect(await app.pasteIntoPage(target({ readOnly: true }), analyzePaste(snap({ files: [file("a.pdf", "application/pdf", { disk: true })] })), at)).toBe("refused");
    expect(post).not.toHaveBeenCalled();
    expect(at.released).toBe(1);
    expect(app.toasts.map((x) => x.text)).toEqual([PASTE_READ_ONLY]);
  });

  it("page pièce jointe : refus (toast)", async () => {
    const app = await fresh();
    const { PASTE_ON_ATTACHMENT } = await import("../app.svelte");
    expect(await app.pasteIntoPage(target({ pageId: "P" }), analyzePaste(snap({ files: [file("image.png", "image/png")] })), tracked())).toBe("refused");
    expect(calls.pasteImage).toEqual([]);
    expect(app.toasts.map((x) => x.text)).toEqual([PASTE_ON_ATTACHMENT]);
  });

  it("espace de travail changé pendant l'import : rien d'inséré, toast", async () => {
    const app = await fresh();
    const { PASTE_WS_CHANGED } = await import("../app.svelte");
    let resolve!: (v: Res<unknown>) => void;
    calls.attachRes.push(new Promise((r) => (resolve = r)));
    const t = target();
    const at = tracked();
    const pending = app.pasteIntoPage(t, analyzePaste(snap({ files: [file("a.pdf", "application/pdf", { disk: true })] })), at);
    await settle();
    app.ws = { id: "W2", name: "Autre", icon: "", root: "C:\\tmp\\w2", missing: false, active: true };
    resolve(attach(["[a](<a.pdf>)"], ["t1"]));
    expect(await pending).toBe("aborted");
    expect(t.inserted).toEqual([]);
    expect(at.released).toBe(1);
    expect(app.toasts.map((x) => x.text)).toEqual([PASTE_WS_CHANGED]); // un seul toast
  });

  it("lots avec chemin lancés AVANT les confirmations, en parallèle : aucun dépôt n'expire derrière une confirmation", async () => {
    const app = await fresh();
    const a = file("a.pdf", "application/pdf", { disk: true });
    const mem = file("image.png", "image/png", { bytes: [5] });
    const b = file("b.pdf", "application/pdf", { disk: true });
    calls.attachRes.push(attach(["[a](<a.pdf>)"], ["ta"]), attach(["[b](<b.pdf>)"], ["tb"]));
    calls.downloadRes = ok<DownloadedImage[]>([{ url: "https://exemple.com/w.png", pasted: report("w.png", "tw"), failure: null }]);
    const t = target();
    const plan = analyzePaste(snap({ files: [a, mem, b], text: "x", html: `<p>x</p><img src="https://exemple.com/w.png">` }));
    const pending = app.pasteIntoPage(t, plan, tracked());
    // Les deux lots ont reçu leur attachFiles pendant l'appel, avant toute confirmation.
    expect(calls.attachFiles).toHaveLength(2);
    expect(calls.taken).toHaveLength(2);
    // L'utilisateur réfléchit plus de 60 s devant la confirmation.
    calls.clock += 61_000;
    await answerConfirm(app, true);
    expect(await pending).toBe("inserted");
    expect(t.inserted[0].links).toEqual(["[a](<a.pdf>)", "![Image collée.png](<Image collée.png>)", "[b](<b.pdf>)", "![w.png](<w.png>)"]);
    expect(app.toasts).toEqual([]);
  });

  it("mock d'expiration : un attachFiles appelé après 60 s échoue (garde-fou du test)", async () => {
    await fresh();
    calls.posted.set("vieux", 0);
    calls.clock = 61_000;
    const { commands } = await import("../api");
    const r = await commands.attachFiles("W", "vieux", "A", "copy");
    expect(r.status).toBe("error");
  });

  it("aucun dropId orphelin : chaque lot posté reçoit son attachFiles, même si le collage est abandonné", async () => {
    const app = await fresh();
    const files = [file("a.pdf", "application/pdf", { disk: true }), file("image.png", "image/png", { size: 60 * 1024 * 1024 }), file("b.pdf", "application/pdf", { disk: true })];
    const pending = app.pasteIntoPage(target(), analyzePaste(snap({ files })), tracked());
    const postedIds = post.mock.calls.filter((c) => !Array.from(c[1] as File[]).some((f) => !onDisk.has(f))).map((c) => String(c[0]).replace("note-drop:", ""));
    expect(postedIds).toHaveLength(2);
    expect(calls.attachFiles.map((c) => c[1])).toEqual(postedIds);
    // Bascule d'espace pendant la confirmation : abandon, mais les dépôts sont déjà consommés.
    await settle();
    app.ws = { id: "W2", name: "Autre", icon: "", root: "C:\\tmp\\w2", missing: false, active: true };
    await answerConfirm(app, true);
    expect(await pending).toBe("aborted");
    expect(calls.posted.size).toBe(0);
  });

  it("une confirmation déjà ouverte : la nouvelle demande est refusée, le collage se termine (position relâchée)", async () => {
    const app = await fresh();
    const first = app.confirm({ title: "Autre question", message: "", confirmLabel: "OK" });
    const at = tracked();
    const t = target();
    expect(await app.pasteIntoPage(t, analyzePaste(snap({ text: "t", html: `<p>t</p><img src="https://exemple.com/a.png">` })), at)).toBe("empty");
    expect(calls.downloadImages).toEqual([]);
    expect(at.released).toBe(1);
    expect(app.confirmReq?.title).toBe("Autre question");
    app.confirmReq!.resolve(true);
    expect(await first).toBe(true);
  });

  it("motifs silencieux seuls (rendu Office ignoré, icônes) : aucun toast", async () => {
    const app = await fresh();
    const plan = analyzePaste(snap({ text: "t", html: `<p>t</p><img class="emoji" src="https://twemoji.example/1.png"><img src="cid:x@y" width="300">` }));
    expect(await app.pasteIntoPage(target(), plan, tracked())).toBe("empty");
    expect(app.toasts).toEqual([]);
  });
});

describe("annulation, rétablissement, relâchement", () => {
  it("Ctrl+Z : flushAll PUIS undoPaste(W, jetons) ; fichier gardé ⇒ toast avec le motif", async () => {
    const app = await fresh();
    calls.undoRes = ok<PasteUndoReport>({ done: [], kept: [{ token: "t1", name: "a.png", code: "linkedElsewhere", reason: "" }] });
    await app.undoPasted("W", { tokens: ["t1"], from: 0, to: 5 });
    expect(calls.log).toEqual(["flushAll", "undoPaste"]);
    expect(calls.undoPaste).toEqual([["W", ["t1"]]]);
    expect(app.toasts.at(-1)?.text).toContain("« a.png » (une autre page y renvoie)");
  });

  it("Ctrl+Z puis Ctrl+Y rapprochés : undoPaste PUIS redoPaste côté Rust (opérations du même collage en série)", async () => {
    const app = await fresh();
    let flushDone!: (v: boolean) => void;
    vi.spyOn(app, "flushAll").mockImplementation(() => (calls.log.push("flushAll"), new Promise<boolean>((r) => (flushDone = r))));
    const drop = vi.fn(() => true);
    const rec = { tokens: ["t1"], from: 0, to: 5 };
    const u = app.undoPasted("W", rec);
    const r = app.redoPasted("W", { ...rec }, drop);
    await settle();
    expect(calls.log).toEqual(["flushAll"]); // redo attend la fin de l'annulation
    flushDone(true);
    await Promise.all([u, r]);
    expect(calls.log).toEqual(["flushAll", "undoPaste", "redoPaste"]);
    expect(drop).not.toHaveBeenCalled();
  });

  it("deux collages différents : opérations indépendantes", async () => {
    const app = await fresh();
    let flushDone!: (v: boolean) => void;
    vi.spyOn(app, "flushAll").mockImplementation(() => new Promise<boolean>((r) => (flushDone = r)));
    const u = app.undoPasted("W", { tokens: ["t1"], from: 0, to: 5 });
    await app.redoPasted("W", { tokens: ["t2"], from: 0, to: 5 }, () => true);
    expect(calls.redoPaste).toEqual([["W", ["t2"]]]);
    flushDone(true);
    await u;
    expect(calls.undoPaste).toEqual([["W", ["t1"]]]);
  });

  it("Ctrl+Z avec flushAll en échec et rien de listé : message sans « () »", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(false);
    vi.spyOn(app, "unsavedTitles").mockReturnValue([]);
    await app.undoPasted("W", { tokens: ["t1"], from: 0, to: 5 });
    expect(app.toasts.at(-1)?.text).toBe("Lien retiré, fichiers gardés : des modifications ne sont pas enregistrées.");
  });

  it("Ctrl+Z avec du texte non enregistré : undoPaste non appelé (fichiers gardés), avertissement", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(false);
    await app.undoPasted("W", { tokens: ["t1"], from: 0, to: 5 });
    expect(calls.undoPaste).toEqual([]);
    expect(app.toasts.at(-1)?.kind).toBe("warn");
  });

  it("Ctrl+Z / Ctrl+Y d'un autre espace de travail : rien", async () => {
    const app = await fresh();
    const drop = vi.fn(() => true);
    await app.undoPasted("W-ancien", { tokens: ["t1"], from: 0, to: 5 });
    await app.redoPasted("W-ancien", { tokens: ["t1"], from: 0, to: 5 }, drop);
    expect(calls.log).toEqual([]);
    expect(drop).not.toHaveBeenCalled();
  });

  it("Ctrl+Y : redoPaste ; fichier non remis (kept) ⇒ dropLinks et toast", async () => {
    const app = await fresh();
    calls.redoRes = ok<PasteUndoReport>({ done: [], kept: [{ token: "t1", name: "a.png", code: "nameTaken", reason: "" }] });
    const drop = vi.fn(() => true);
    await app.redoPasted("W", { tokens: ["t1"], from: 0, to: 5 }, drop);
    expect(calls.redoPaste).toEqual([["W", ["t1"]]]);
    expect(drop).toHaveBeenCalledWith(["t1"]);
    expect(app.toasts.at(-1)?.text).toContain("un fichier du même nom occupe la place");
  });

  it("Ctrl+Y sans kept : liens gardés", async () => {
    const app = await fresh();
    const drop = vi.fn(() => true);
    await app.redoPasted("W", { tokens: ["t1"], from: 0, to: 5 }, drop);
    expect(drop).not.toHaveBeenCalled();
    expect(app.toasts).toEqual([]);
  });

  it("releasePasteTokens : relâchés dans W ; espace changé : rien (Rust a purgé)", async () => {
    const app = await fresh();
    app.releasePasteTokens("W", ["t1"]);
    app.releasePasteTokens("W-ancien", ["t2"]);
    app.releasePasteTokens("W", []);
    await settle();
    expect(calls.releasePastes).toEqual([["W", ["t1"]]]);
  });

  it("viewStates : état jeté (débordement, forgetTab, clear) ⇒ releasePastes de ses jetons ; remplacement : jetons repris gardés", async () => {
    const app = await fresh();
    const editors: MarkdownEditor[] = [];
    const snapWith = (tokens: string[]) => {
      const ed = new MarkdownEditor(document.body.appendChild(document.createElement("div")), {
        doc: "", mode: "markdown", spellcheck: false, lang: "fr-FR", defaultEol: "\n",
        onChange: () => {}, onOpenLink: () => {}, onSelection: () => {}, onCommentClick: () => {},
      });
      editors.push(ed);
      ed.insertLinks(0, ["![a](<a.png>)"], tokens);
      return ed.snapshot();
    };
    const vs = new ViewStates(1);
    vs.onDiscard = (v, by) => app.releaseView(v, by);
    const scroll = { top: 0, anchor: null };
    vs.save("t1|0|A", { editor: snapWith(["a1"]), scroll, W: "W" });
    vs.save("t2|0|B", { editor: snapWith(["b1"]), scroll, W: "W" }); // débordement : t1 jeté
    expect(calls.releasePastes).toEqual([["W", ["a1"]]]);
    const shared = snapWith(["b1", "b2"]);
    vs.save("t2|0|B", { editor: shared, scroll, W: "W" }); // remplacement : b1 encore porté
    expect(calls.releasePastes).toEqual([["W", ["a1"]]]);
    vs.forgetTab("t2");
    expect(calls.releasePastes).toEqual([["W", ["a1"]], ["W", ["b1", "b2"]]]);
    vs.save("t3|0|C", { editor: snapWith(["c1"]), scroll, W: "W-ancien" });
    vs.clear(); // espace d'un autre état : rien
    expect(calls.releasePastes).toHaveLength(2);
    editors.forEach((e) => e.destroy());
  });
});

describe("de bout en bout avec un vrai éditeur", () => {
  it("Ctrl+V texte + image web : texte collé par CodeMirror, image téléchargée après confirmation, lien après le texte ; Ctrl+Z ⇒ undoPaste", async () => {
    const app = await fresh();
    calls.downloadRes = ok<DownloadedImage[]>([{ url: "https://exemple.com/a.png", pasted: report("a.png", "ta"), failure: null }]);
    const { undo } = await import("@codemirror/commands");
    const ed: MarkdownEditor = new MarkdownEditor(document.body.appendChild(document.createElement("div")), {
      doc: "abc",
      mode: "rich",
      spellcheck: false,
      lang: "fr-FR",
      defaultEol: "\n",
      onChange: () => {},
      onOpenLink: () => {},
      onSelection: () => {},
      onCommentClick: () => {},
      onPasteFiles: (plan, at) =>
        void app.pasteIntoPage(
          { W: "W", pageId: "A", currentPageId: () => "A", readOnly: () => ed.view.state.readOnly, insertLinks: (a, l, t) => ed.insertLinks(a, l, t) },
          plan,
          at,
        ),
      onPasteUndo: (rec) => queueMicrotask(() => void app.undoPasted("W", rec)),
    });
    ed.view.dispatch({ selection: { anchor: 3 } });
    const data = new Map([["text/plain", " XY"], ["text/html", `<p>XY</p><img src="https://exemple.com/a.png">`]]);
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { types: [...data.keys()], files: [], items: [], getData: (k: string) => data.get(k) ?? "" } });
    ed.view.contentDOM.dispatchEvent(ev);
    expect(ed.lfText).toBe("abc XY");
    await answerConfirm(app, true);
    expect(ed.lfText).toBe("abc XY\n![a.png](<a.png>)");
    expect(undo(ed.view)).toBe(true);
    await settle();
    expect(ed.lfText).toBe("abc XY");
    expect(calls.undoPaste).toEqual([["W", ["ta"]]]);
    ed.destroy();
  });
  it("vrai éditeur : Ctrl+V capture, Ctrl+Z, puis Ctrl+Y avec kept ⇒ liens du collage retirés (dropLinks)", async () => {
    const app = await fresh();
    calls.redoRes = ok<PasteUndoReport>({ done: [], kept: [{ token: "tok-img", name: "Image collée.png", code: "nameTaken", reason: "" }] });
    const { redo, undo } = await import("@codemirror/commands");
    let ed!: MarkdownEditor;
    ed = new MarkdownEditor(document.body.appendChild(document.createElement("div")), {
      doc: "abc",
      mode: "markdown",
      spellcheck: false,
      lang: "fr-FR",
      defaultEol: "\n",
      onChange: () => {},
      onOpenLink: () => {},
      onSelection: () => {},
      onCommentClick: () => {},
      onPasteFiles: (plan, at) =>
        void app.pasteIntoPage(
          { W: "W", pageId: "A", currentPageId: () => "A", readOnly: () => ed.view.state.readOnly, insertLinks: (a, l, t) => ed.insertLinks(a, l, t) },
          plan,
          at,
        ),
      onPasteUndo: (rec) => queueMicrotask(() => void app.undoPasted("W", rec)),
      onPasteRedo: (rec) => queueMicrotask(() => void app.redoPasted("W", rec, (t) => ed.dropLinks(t))),
    });
    ed.view.dispatch({ selection: { anchor: 3 } });
    const img = file("image.png", "image/png");
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { types: ["Files"], files: [img], items: [], getData: () => "" } });
    ed.view.contentDOM.dispatchEvent(ev);
    await settle();
    expect(ed.lfText).toBe("abc\n![Image collée.png](<Image collée.png>)");
    expect(undo(ed.view)).toBe(true);
    expect(redo(ed.view)).toBe(true); // rapprochés : l'ordre côté Rust est garanti
    await settle();
    expect(calls.log.filter((x) => x !== "pasteImage")).toEqual(["flushAll", "undoPaste", "redoPaste"]);
    expect(ed.lfText).toBe("abc");
    expect(app.toasts.at(-1)?.text).toContain("Les liens du collage ont été retirés");
    ed.destroy();
  });
});
