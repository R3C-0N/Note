// @vitest-environment jsdom
// 1.5.0 : pièces jointes du panneau Assistant (module `ai/attachments.ts`,
// service, composeur, bulle de question, avertissement). Commandes `ai_*`
// simulées : aucun IPC, aucun appel à l'IA. `createImageBitmap` et
// `OffscreenCanvas` (absents de jsdom) sont remplacés par des faux qui lisent
// les dimensions dans les octets de l'« image » et écrivent l'encodage choisi
// (type, dimensions) dans les octets produits : la réduction se vérifie sur
// ce qui part dans la requête.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import type { AiStream, AiStreamEvent } from "$bindings";
import AiPanel from "../../components/ai/AiPanel.svelte";
import AiConsent from "../../components/ai/AiConsent.svelte";
import { ai } from "../ai/service.svelte";
import {
  IMAGE_MAX_SIDE,
  MAX_ATTACHMENTS,
  MAX_TOTAL_BYTES,
  classify,
  fitWithin,
  fromBase64,
  imageHeaderSize,
  isLongPaste,
  jpegHasExif,
  payloadOf,
  wireSource,
  mentionText,
  pastedImageName,
  toBase64,
  type AttachSource,
} from "../ai/attachments";

const { browserEntry } = vi.hoisted(() => ({
  async browserEntry(spec: "svelte") {
    const { createRequire } = await import("node:module");
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const pkgPath = createRequire(import.meta.url).resolve("svelte/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const entry: string = pkg.exports["." + spec.slice("svelte".length)].browser;
    return import(/* @vite-ignore */ join(dirname(pkgPath), entry).replaceAll("\\", "/"));
  },
}));
vi.mock("svelte", () => browserEntry("svelte"));

const W = "11111111-1111-4111-8111-111111111111";
const W2 = "22222222-2222-4222-8222-222222222222";
const PAGE = "33333333-3333-4333-8333-333333333333";

const ipc = vi.hoisted(() => ({
  listeners: [] as ((e: { payload: unknown }) => void)[],
  starts: [] as { W: string; request: Record<string, unknown> }[],
  cancels: [] as string[],
  /** Réponse de `aiPickAttachments` / `aiReadDroppedAttachments`. */
  pick: { attachments: [], refused: [] } as { attachments: { name: string; mime: string; kind: string; data: string }[]; refused: { name: string; message: string }[] },
  picks: 0,
  dropped: [] as string[],
  /** Réponse de `aiStart` (par défaut : démarrée). */
  start: { status: "started" } as Record<string, unknown>,
  /** Lecture Rust retenue jusqu'à `release()` (dépôt en cours de lecture). */
  hold: null as Promise<void> | null,
}));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      aiStatus: () => Promise.resolve({ status: "error", error: { kind: "io", message: "x" } }),
      aiStart: (w: string, request: Record<string, unknown>) => {
        ipc.starts.push({ W: w, request });
        return Promise.resolve({ status: "ok", data: ipc.start });
      },
      aiPickAttachments: () => {
        ipc.picks++;
        return Promise.resolve({ status: "ok", data: ipc.pick });
      },
      aiReadDroppedAttachments: async (dropId: string) => {
        ipc.dropped.push(dropId);
        if (ipc.hold) await ipc.hold;
        return { status: "ok", data: ipc.pick };
      },
      aiCancel: (id: string) => {
        ipc.cancels.push(id);
        return Promise.resolve({ status: "ok", data: true });
      },
    },
    events: {
      ...real.events,
      aiStream: {
        listen: (cb: (e: { payload: unknown }) => void) => {
          ipc.listeners.push(cb);
          return Promise.resolve(() => {
            ipc.listeners = ipc.listeners.filter((l) => l !== cb);
          });
        },
      },
    },
  };
});

// ------------------------------------------------------- faux codec d'images

/** « Image » de test : `IMG:<w>x<h>[:alpha]` (dimensions et transparence lues par le faux décodeur). */
const fakeImage = (w: number, h: number, alpha = false, sig: number[] = []) => new Uint8Array([...sig, ...new TextEncoder().encode(`IMG:${w}x${h}${alpha ? ":alpha" : ""}`)]);
const GIF = Array.from("GIF89a", (c) => c.charCodeAt(0));
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
/** PNG avec un vrai en-tête IHDR (dimensions lues par `imageHeaderSize`), puis la charge du faux décodeur. */
function pngImage(w: number, h: number, alpha = false): Uint8Array {
  const be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  return fakeImage(w, h, alpha, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...be(w), ...be(h), 8, 6, 0, 0, 0]);
}
/** JPEG avec un segment EXIF (APP1) puis un SOF0. */
function exifJpeg(w: number, h: number): Uint8Array {
  const exif = [0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0, 0];
  const sof = [0xff, 0xc0, 0x00, 0x0b, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x01, 0x01, 0x11, 0x00];
  return fakeImage(w, h, false, [0xff, 0xd8, ...exif, ...sof]);
}
const encoded: { type: string; w: number; h: number; white: boolean }[] = [];
const decodes: { resizeWidth?: number; resizeHeight?: number }[] = [];
/** Le faux encodeur produit un PNG plus lourd que le plafond (photo transparente). */
const fake = { hugePng: false };

class FakeBitmap {
  constructor(
    public width: number,
    public height: number,
    public alpha: boolean,
  ) {}
  close() {}
}
class FakeCanvas {
  #src: FakeBitmap | null = null;
  #white = false;
  constructor(
    public width: number,
    public height: number,
  ) {}
  getContext() {
    const canvas = this;
    return {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low",
      globalCompositeOperation: "source-over",
      fillStyle: "#000",
      fillRect() {
        if (this.globalCompositeOperation === "destination-over" && this.fillStyle === "#fff") canvas.#white = true;
      },
      drawImage: (img: FakeBitmap) => (this.#src = img),
      getImageData: (_x: number, _y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4).fill(255);
        if (this.#src?.alpha) data[3] = 0;
        return { data };
      },
    };
  }
  async convertToBlob(opts: { type: string }) {
    encoded.push({ type: opts.type, w: this.width, h: this.height, white: this.#white });
    const tag = `ENC:${opts.type}:${this.width}x${this.height}`;
    const big = fake.hugePng && opts.type === "image/png" && this.width > 200;
    return new Blob(big ? [tag, new Uint8Array(4_000_000)] : [tag]);
  }
}

async function blobText(b: Blob): Promise<string> {
  return new TextDecoder().decode(new Uint8Array(await b.arrayBuffer()));
}

beforeEach(() => {
  encoded.length = 0;
  decodes.length = 0;
  fake.hugePng = false;
  vi.stubGlobal("OffscreenCanvas", FakeCanvas);
  vi.stubGlobal("createImageBitmap", async (b: Blob, opts: { resizeWidth?: number; resizeHeight?: number } = {}) => {
    decodes.push(opts);
    const m = /IMG:(\d+)x(\d+)(:alpha)?/.exec(await blobText(b));
    if (!m) throw new Error("illisible");
    return new FakeBitmap(opts.resizeWidth ?? +m[1], opts.resizeHeight ?? +m[2], !!m[3]);
  });
});

// ------------------------------------------------------------------ outils

const tick = () => new Promise((r) => setTimeout(r, 0));
/** Laisse finir les préparations (lecture, réduction). */
async function settle() {
  for (let i = 0; i < 8; i++) await tick();
  flushSync();
}

let cleanup: (() => void)[] = [];

function editor() {
  cleanup.push(ai.registerEditor("g1", PAGE, { getText: () => "Texte de la note", getCursor: () => 0, insertAtCursor: () => true }, W));
}

function panel() {
  const cmp = mount(AiPanel, { target: document.body, props: { onOpenPage: () => {} } });
  cleanup.push(() => unmount(cmp));
  flushSync();
}

const $ = <T extends Element = HTMLElement>(sel: string) => document.body.querySelector<T>(sel);
const $$ = (sel: string) => [...document.body.querySelectorAll<HTMLElement>(sel)];
const byTest = <T extends Element = HTMLElement>(id: string) => $<T>(`[data-testid="${id}"]`);

function type(text: string) {
  const ta = byTest<HTMLTextAreaElement>("ai-input")!;
  ta.value = text;
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}
function click(el: Element | null) {
  (el as HTMLElement).click();
  flushSync();
}
function emit(requestId: string, event: AiStreamEvent) {
  const p: AiStream = { workspaceId: W, requestId, event };
  for (const l of ipc.listeners) l({ payload: p });
  ai.flush();
  flushSync();
}

/** Presse-papiers simulé (jsdom n'a pas de `DataTransfer`). */
function clipboard(opts: { files?: File[]; text?: string }) {
  const files = opts.files ?? [];
  const types = [...(files.length ? ["Files"] : []), ...(opts.text ? ["text/plain"] : [])];
  return {
    types,
    files,
    items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })),
    getData: (t: string) => (t === "text/plain" ? (opts.text ?? "") : ""),
  };
}
function paste(opts: { files?: File[]; text?: string }): Event {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "clipboardData", { value: clipboard(opts) });
  byTest("ai-input")!.dispatchEvent(e);
  return e;
}
function drag(type: "dragenter" | "dragleave" | "drop", files: File[]) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files, dropEffect: "none" } });
  byTest("ai-panel")!.dispatchEvent(e);
  flushSync();
  return e;
}

const file = (name: string, content: Uint8Array | string, type = "") => new File([content as BlobPart], name, { type });
const src = (name: string, size: number, type = ""): AttachSource => ({ name, type, size, read: async () => new Uint8Array(size) });
const sentAttachments = (i = -1) => (ipc.starts.at(i)!.request.attachments ?? []) as { name: string; mime: string; kind: string; data: string }[];
const decoded = (b64: string) => new TextDecoder().decode(fromBase64(b64));
/** Refus affichés (liste cumulée). */
const notices = () => [...document.body.querySelectorAll("[data-testid='ai-attach-notice'] li")].map((li) => li.textContent);

beforeEach(async () => {
  ipc.listeners = [];
  ipc.starts = [];
  ipc.cancels = [];
  ipc.pick = { attachments: [], refused: [] };
  ipc.picks = 0;
  ipc.dropped = [];
  ipc.start = { status: "started" };
  ipc.hold = null;
  ai.dispose();
  ai.setWriter(null);
  await ai.updatePrefs({ enabled: true });
  await ai.init();
  ai.setWorkspace(null);
  ai.setWorkspace(W);
  ai.conversations = {};
  ai.scope = "note";
  ai.cli = "unknown";
  ai.phase = "idle";
  await ai.acceptConsent();
});

afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  ai.dispose();
  ai.clearAttachments();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

// ------------------------------------------------------------------ module

describe("module : types, tailles, mentions", () => {
  it("classement des types : images directes, à ré-encoder, SVG refusé, PDF, texte, inconnu", () => {
    expect(classify("a.png", "")).toMatchObject({ ok: true, kind: "image", reencode: false });
    expect(classify("a.JPG", "")).toMatchObject({ ok: true, kind: "image", mediaType: "image/jpeg" });
    expect(classify("a.bmp", "image/bmp")).toMatchObject({ ok: true, kind: "image", reencode: true });
    expect(classify("a.avif", "")).toMatchObject({ ok: true, kind: "image", reencode: true });
    expect(classify("a.svg", "image/svg+xml")).toEqual({ ok: false, message: "« a.svg » : les images SVG ne sont pas acceptées." });
    expect(classify("x", "image/svg+xml").ok).toBe(false);
    expect(classify("doc.pdf", "")).toMatchObject({ ok: true, kind: "pdf" });
    for (const n of ["main.rs", "a.ts", "notes.md", "data.json", "Dockerfile", "script.ps1"]) expect(classify(n, "")).toMatchObject({ ok: true, kind: "text" });
    expect(classify("sans-extension", "text/plain")).toMatchObject({ ok: true, kind: "text" });
    expect(classify("archive.zip", "application/zip")).toEqual({ ok: false, message: "« archive.zip » : type de fichier non pris en charge (images, PDF ou fichiers texte)." });
    expect(classify("app.exe", "").ok).toBe(false);
  });

  it("réduction dans un carré de 1568 px, proportions gardées, jamais agrandie", () => {
    expect(fitWithin(4000, 3000, IMAGE_MAX_SIDE)).toEqual({ width: 1568, height: 1176 });
    expect(fitWithin(1000, 5000, IMAGE_MAX_SIDE)).toEqual({ width: 314, height: 1568 });
    expect(fitWithin(800, 600, IMAGE_MAX_SIDE)).toEqual({ width: 800, height: 600 });
  });

  it("base64 aller-retour, long collage, nom d'une capture collée, mention", () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 256);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
    expect(isLongPaste("court")).toBe(false);
    expect(isLongPaste("x".repeat(1000))).toBe(true);
    expect(isLongPaste(Array(10).fill("l").join("\n"))).toBe(true);
    expect(pastedImageName("image.png", "image/png", [])).toBe("Image collée 1.png");
    expect(pastedImageName("image.png", "image/png", [{ name: "Image collée 1.png" }])).toBe("Image collée 2.png");
    expect(pastedImageName("photo.jpg", "image/jpeg", [])).toBe("photo.jpg");
    expect(mentionText({ kind: "image", name: "a.png" })).toBe("[image jointe : a.png]");
    expect(mentionText({ kind: "pdf", name: "b.pdf" })).toBe("[fichier joint : b.pdf]");
  });
});

// ---------------------------------------------------------------- panneau

describe("panneau : joindre", () => {
  it("collage d'une capture : réduite à 1568 px (JPEG), carte avec miniature data:, libellé et « Retirer »", async () => {
    editor();
    panel();
    const e = paste({ files: [file("image.png", fakeImage(4000, 3000), "image/png")] });
    expect(e.defaultPrevented).toBe(true);
    flushSync();
    // Carte aussitôt, en préparation.
    expect($$("[data-testid='ai-attachment']")).toHaveLength(1);
    expect(byTest("ai-attachment")!.getAttribute("aria-busy")).toBe("true");
    await settle();
    const card = byTest("ai-attachment")!;
    expect(card.getAttribute("aria-busy")).toBe("false");
    expect(card.getAttribute("aria-label")).toMatch(/^Image : Image collée 1\.png, image · 1568 × 1176 · /);
    const img = card.querySelector("img")!;
    expect(img.getAttribute("src")).toMatch(/^data:image\/jpeg;base64,/);
    expect(decoded(img.getAttribute("src")!.split(",")[1])).toBe("ENC:image/jpeg:96x72");
    expect(card.querySelector("button")!.getAttribute("aria-label")).toBe("Retirer Image collée 1.png");
    expect(encoded).toContainEqual({ type: "image/jpeg", w: 1568, h: 1176, white: true });
  });

  it("image transparente ⇒ PNG ; petite image gardée telle quelle ; BMP ré-encodée même petite ; la signature fait foi", async () => {
    editor();
    panel();
    paste({ files: [file("logo.png", fakeImage(3000, 1000, true), "image/png")] });
    const gif = fakeImage(300, 200, false, [...GIF, 300 & 255, 300 >> 8, 200, 0]);
    paste({ files: [file("petite.gif", gif, "image/gif")] });
    paste({ files: [file("vieux.bmp", fakeImage(100, 50), "image/bmp")] });
    paste({ files: [file("menteuse.png", fakeImage(40, 30, false, JPEG), "image/png")] });
    await settle();
    type("Compare");
    click(byTest("ai-send"));
    await tick();
    const sent = sentAttachments();
    expect(sent.map((a) => [a.name, a.mime, a.kind])).toEqual([
      ["logo.png", "image/png", "image"],
      ["petite.gif", "image/gif", "image"],
      ["vieux.bmp", "image/jpeg", "image"],
      ["menteuse.png", "image/jpeg", "image"],
    ]);
    expect(decoded(sent[0].data)).toBe("ENC:image/png:1568x523");
    expect(fromBase64(sent[1].data)).toEqual(gif);
    expect(fromBase64(sent[3].data)).toEqual(fakeImage(40, 30, false, JPEG));
    expect(decoded(sent[2].data)).toBe("ENC:image/jpeg:100x50");
  });

  it("dépôt depuis l'Explorateur : cadre en pointillés pendant le glisser, fichiers texte et PDF joints", async () => {
    editor();
    panel();
    expect(byTest("ai-panel")!.dataset.fileDrop).toBe("ai");
    drag("dragenter", []);
    expect($(".ain")!.classList.contains("dropping")).toBe(true);
    const e = drag("drop", [file("main.rs", "fn main() {}\n"), file("doc.pdf", "%PDF-1.7\n…", "application/pdf")]);
    expect(e.defaultPrevented).toBe(true);
    expect($(".ain")!.classList.contains("dropping")).toBe(false);
    await settle();
    const cards = $$("[data-testid='ai-attachment']");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual(["Fichier texte : main.rs, fichier · 1 ligne", expect.stringMatching(/^PDF : doc\.pdf, PDF · /)]);
    expect(cards[0].querySelector(".pre")?.textContent).toContain("fn main()");
  });

  it("bouton « Joindre » nommé : sélecteur natif (Rust), pièces lues par Rust, BMP ré-encodée, refus affichés", async () => {
    editor();
    panel();
    const btn = byTest("ai-attach")!;
    expect(btn.getAttribute("aria-label")).toBe("Joindre");
    expect(btn.tagName).toBe("BUTTON");
    ipc.pick = {
      attachments: [
        { name: "notes.md", mime: "text/plain", kind: "text", data: toBase64(new TextEncoder().encode("# Titre\n")) },
        { name: "scan.bmp", mime: "image/bmp", kind: "image", data: toBase64(fakeImage(2400, 1600)) },
      ],
      refused: [{ name: "a.exe", message: "« a.exe » : type de fichier non pris en charge." }],
    };
    click(btn);
    await settle();
    expect(ipc.picks).toBe(1);
    expect($$("[data-testid='ai-attachment']").map((c) => c.getAttribute("aria-label"))).toEqual([
      "Fichier texte : notes.md, fichier · 1 ligne",
      expect.stringMatching(/^Image : scan\.bmp, image · 1568 × 1045 · /),
    ]);
    expect(notices()).toEqual(["« a.exe » : type de fichier non pris en charge."]);
    // Sélection annulée : rien ne change.
    ipc.pick = { attachments: [], refused: [] };
    click(btn);
    await settle();
    expect($$("[data-testid='ai-attachment']")).toHaveLength(2);
  });

  it("dépôt dans WebView2 : fichiers transmis à Rust par `note-drop:<id>`, jamais de chemin venant de la page", async () => {
    const post = vi.fn();
    vi.stubGlobal("chrome", { webview: { postMessageWithAdditionalObjects: post } });
    editor();
    panel();
    ipc.pick = { attachments: [{ name: "doc.pdf", mime: "application/pdf", kind: "pdf", data: toBase64(new TextEncoder().encode("%PDF-1.7")) }], refused: [] };
    const files = [file("doc.pdf", "ignoré")];
    drag("drop", files);
    await settle();
    expect(post).toHaveBeenCalledOnce();
    const [msg, objs] = post.mock.calls[0];
    expect(msg).toBe(`note-drop:${ipc.dropped[0]}`);
    expect(objs).toEqual(files);
    expect(byTest("ai-attachment")!.getAttribute("aria-label")).toMatch(/^PDF : doc\.pdf, PDF · /);
  });

  it("long texte collé ⇒ pièce « Texte collé 1 » ; texte court collé normalement", async () => {
    editor();
    panel();
    expect(paste({ text: "court" }).defaultPrevented).toBe(false);
    const long = Array.from({ length: 12 }, (_, i) => `ligne ${i}`).join("\n");
    expect(paste({ text: long }).defaultPrevented).toBe(true);
    flushSync();
    expect(byTest("ai-attachment")!.getAttribute("aria-label")).toBe("Fichier texte : Texte collé 1, texte collé · 12 lignes");
  });
});

describe("panneau : refus", () => {
  it("6e pièce refusée avec message ; les 5 premières gardées", async () => {
    editor();
    panel();
    paste({ files: Array.from({ length: 6 }, (_, i) => file(`f${i}.txt`, `t${i}`)) });
    await settle();
    expect($$("[data-testid='ai-attachment']")).toHaveLength(MAX_ATTACHMENTS);
    expect(notices()).toEqual(["5 pièces jointes au plus par message."]);
    expect(byTest("ai-attach-notice")!.getAttribute("role")).toBe("alert");
  });

  it("plus de 20 Mo au total ⇒ refus avec message", async () => {
    await ai.addAttachments([{ ...src("gros.pdf", 15 * 1024 * 1024), read: async () => new TextEncoder().encode("%PDF-1.4" + " ".repeat(15 * 1024 * 1024 - 8)) }]);
    expect(ai.attachments).toHaveLength(1);
    await ai.addAttachments([src("autre.pdf", 6 * 1024 * 1024)]);
    expect(ai.attachments).toHaveLength(1);
    expect(ai.attachNotices).toEqual(["Pièces jointes trop lourdes : 20 Mo au plus par message."]);
    // Un seul fichier au-delà du plafond : refusé sans être lu.
    ai.clearAttachments();
    const read = vi.fn(async () => new Uint8Array(0));
    await ai.addAttachments([{ name: "énorme.txt", type: "", size: MAX_TOTAL_BYTES + 1, read }]);
    expect(read).not.toHaveBeenCalled();
    expect(ai.attachNotices).toEqual(["Pièces jointes trop lourdes : 20 Mo au plus par message."]);
  });

  it("SVG, type inconnu, image illisible, texte binaire ⇒ refus cumulés (liste), rien de joint", async () => {
    editor();
    panel();
    paste({ files: [file("dessin.svg", "<svg/>", "image/svg+xml"), file("a.zip", "PK", "application/zip")] });
    await settle();
    expect($$("[data-testid='ai-attachment']")).toHaveLength(0);
    paste({ files: [file("cassée.png", "pas une image", "image/png")] });
    await settle();
    // NUL loin dans le texte : cherché partout, comme Rust.
    const late = new Uint8Array(20_000).fill(0x41);
    late[15_000] = 0;
    paste({ files: [file("bin.txt", late)] });
    await settle();
    expect(notices()).toEqual([
      "« dessin.svg » : les images SVG ne sont pas acceptées.",
      "« a.zip » : type de fichier non pris en charge (images, PDF ou fichiers texte).",
      "« cassée.png » : image illisible.",
      "« bin.txt » : fichier texte illisible (UTF-8 attendu).",
    ]);
    expect($$("[data-testid='ai-attachment']")).toHaveLength(0);
    click(byTest("ai-attach-notice")!.querySelector("button"));
    expect(byTest("ai-attach-notice")).toBeNull();
  });
});

describe("panneau : retrait, envoi, historique", () => {
  it("« Retirer » enlève la carte (et la pièce n'est pas envoyée)", async () => {
    editor();
    panel();
    paste({ files: [file("a.txt", "A"), file("b.txt", "B")] });
    await settle();
    click($$("[data-testid='ai-attachment-remove']")[0]);
    expect($$("[data-testid='ai-attachment']").map((c) => c.querySelector(".nm")!.textContent)).toEqual(["b.txt"]);
    type("Lis");
    click(byTest("ai-send"));
    await tick();
    expect(sentAttachments().map((a) => a.name)).toEqual(["b.txt"]);
  });

  it("envoi : la requête contient les pièces (base64), cartes vidées, miniature dans la bulle de la question", async () => {
    editor();
    panel();
    paste({ files: [file("image.png", fakeImage(2000, 1000), "image/png"), file("é.md", "Café ☕\n")] });
    await settle();
    type("Décris");
    click(byTest("ai-send"));
    await tick();
    expect(ipc.starts).toHaveLength(1);
    const sent = sentAttachments();
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ name: "Image collée 1.png", mime: "image/jpeg", kind: "image" });
    expect(decoded(sent[0].data)).toBe("ENC:image/jpeg:1568x784");
    expect(sent[1]).toMatchObject({ name: "é.md", mime: "text/plain", kind: "text" });
    expect(decoded(sent[1].data)).toBe("Café ☕\n");
    expect(ipc.starts[0].request.question).toBe("Décris");
    flushSync();
    expect(byTest("ai-attachments")).toBeNull();
    expect(ai.attachments).toEqual([]);
    const bubble = byTest("ai-user-attachments")!;
    const items = [...bubble.querySelectorAll("li")];
    expect(items.map((li) => li.getAttribute("aria-label"))).toEqual(["[image jointe : Image collée 1.png]", "[fichier joint : é.md]"]);
    expect(items[0].querySelector("img")!.getAttribute("src")).toMatch(/^data:image\/jpeg;base64,/);
    // Jamais le contenu dans la conversation.
    expect(JSON.stringify(ai.messages)).not.toContain(sent[0].data);
    expect(JSON.stringify(ai.messages)).not.toContain(sent[1].data);
  });

  it("pièces sans question : envoi possible, consigne par défaut", async () => {
    editor();
    panel();
    paste({ files: [file("a.txt", "A")] });
    await settle();
    expect(byTest("ai-send")!.getAttribute("aria-disabled")).toBe("false");
    click(byTest("ai-send"));
    await tick();
    expect(ipc.starts[0].request.question).toBe("Que contiennent les pièces jointes ?");
    expect(byTest("ai-user-msg")).toBeNull();
  });

  it("envoi impossible tant qu'une image est en préparation", async () => {
    editor();
    panel();
    paste({ files: [file("image.png", fakeImage(10, 10), "image/png")] });
    flushSync();
    type("Q");
    expect(byTest("ai-send")!.getAttribute("aria-disabled")).toBe("true");
    await settle();
    expect(byTest("ai-send")!.getAttribute("aria-disabled")).toBe("false");
  });

  it("question suivante : l'historique n'a que la mention des pièces, sans contenu ni pièce renvoyée", async () => {
    editor();
    panel();
    paste({ files: [file("plan.pdf", "%PDF-1.7 secret", "application/pdf")] });
    await settle();
    type("Résume le PDF");
    click(byTest("ai-send"));
    await tick();
    emit(ipc.starts[0].request.requestId as string, { type: "delta", text: "Résumé." });
    emit(ipc.starts[0].request.requestId as string, { type: "done" });
    type("Et ensuite ?");
    click(byTest("ai-send"));
    await tick();
    const req = ipc.starts[1].request;
    expect(req.attachments ?? []).toEqual([]);
    expect(req.history).toEqual([
      { role: "user", text: "Résume le PDF", attachments: [{ name: "plan.pdf", kind: "pdf" }] },
      { role: "assistant", text: "Résumé." },
    ]);
    expect(JSON.stringify(req)).not.toContain(toBase64(new TextEncoder().encode("%PDF-1.7 secret")));
  });
});

describe("panneau : Stop, changement d'espace", () => {
  it("Stop et Échap gardent les pièces en attente (question suivante) ; fermer le panneau aussi ; « Nouvelle conversation » les vide", async () => {
    editor();
    panel();
    type("Q1");
    click(byTest("ai-send"));
    await tick();
    paste({ files: [file("a.txt", "A"), file("image.png", fakeImage(3000, 3000), "image/png")] });
    flushSync();
    click(byTest("ai-stop"));
    await settle();
    expect($$("[data-testid='ai-attachment']")).toHaveLength(2);
    expect(ai.attachmentsReady).toBe(true);
    type("Q2");
    click(byTest("ai-send"));
    await tick();
    expect(sentAttachments().map((a) => a.name)).toEqual(["a.txt", "Image collée 1.png"]);
    paste({ files: [file("b.txt", "B")] });
    await settle();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flushSync();
    expect(ai.busy).toBe(false);
    expect(ai.attachments.map((a) => a.name)).toEqual(["b.txt"]);
    ai.closePanel();
    expect(ai.attachments.map((a) => a.name)).toEqual(["b.txt"]);
    ai.newConversation();
    expect(ai.attachments).toEqual([]);
  });

  it("changement d'espace : pièces en attente vidées, jamais envoyées dans l'autre espace", async () => {
    editor();
    panel();
    paste({ files: [file("a.txt", "A")] });
    await settle();
    expect(ai.attachments).toHaveLength(1);
    ai.setWorkspace(W2);
    flushSync();
    expect(ai.attachments).toEqual([]);
    expect(byTest("ai-attachments")).toBeNull();
  });
});

describe("avertissement de première utilisation", () => {
  it("mentionne les images et fichiers joints", () => {
    ai.requestConsent();
    const dlg = mount(AiConsent, { target: document.body });
    cleanup.push(() => unmount(dlg));
    flushSync();
    expect(byTest("ai-consent")!.textContent).toContain("les images et fichiers que vous joignez");
  });
});

// --------------------------------------------- relecture de 71764d7 (points 1 à 8)

describe("relecture : collage, dépôt, envoi, contrôles", () => {
  it("1. collage Word / Outlook (texte + capture Office) : le texte est collé, la capture n'est pas jointe ; long ⇒ « Texte collé n »", async () => {
    editor();
    panel();
    const office = (text: string) => {
      const e = new Event("paste", { bubbles: true, cancelable: true });
      const shot = file("image.png", fakeImage(800, 200), "image/png");
      const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office"><body><p class=MsoNormal>${text}</p></body></html>`;
      Object.defineProperty(e, "clipboardData", {
        value: {
          types: ["text/plain", "text/html", "Files"],
          files: [shot],
          items: [{ kind: "file", type: "image/png", getAsFile: () => shot }],
          getData: (t: string) => (t === "text/plain" ? text : t === "text/html" ? html : ""),
        },
      });
      byTest("ai-input")!.dispatchEvent(e);
      return e;
    };
    expect(office("Bonjour").defaultPrevented).toBe(false); // la zone de texte colle le texte
    await settle();
    expect(ai.attachments).toEqual([]);
    const long = Array.from({ length: 12 }, (_, i) => `ligne ${i}`).join("\n");
    expect(office(long).defaultPrevented).toBe(true);
    await settle();
    expect(ai.attachments.map((a) => [a.kind, a.name])).toEqual([["text", "Texte collé 1"]]);
  });

  it("3. dépôt lu par Rust : une carte « Préparation… » par fichier dès le dépôt, envoi bloqué jusqu'à la fin", async () => {
    vi.stubGlobal("chrome", { webview: { postMessageWithAdditionalObjects: vi.fn() } });
    let release = () => {};
    ipc.hold = new Promise<void>((r) => (release = r));
    ipc.pick = { attachments: [{ name: "a.md", mime: "text/plain", kind: "text", data: toBase64(new TextEncoder().encode("A")) }], refused: [{ name: "b.zip", message: "« b.zip » : refusé." }] };
    editor();
    panel();
    drag("drop", [file("a.md", "x"), file("b.zip", "y")]);
    await tick();
    flushSync();
    const cards = $$("[data-testid='ai-attachment']");
    expect(cards).toHaveLength(2);
    expect(cards.map((c) => c.querySelector(".mt")!.textContent)).toEqual(["Préparation…", "Préparation…"]);
    expect(cards.every((c) => c.getAttribute("aria-busy") === "true")).toBe(true);
    type("Q");
    expect(byTest("ai-send")!.getAttribute("aria-disabled")).toBe("true");
    expect(byTest("ai-attach-status")!.textContent).toBe("Préparation des pièces jointes…");
    release();
    await settle();
    expect($$("[data-testid='ai-attachment']").map((c) => c.querySelector(".nm")!.textContent)).toEqual(["a.md"]);
    expect(notices()).toEqual(["« b.zip » : refusé."]);
    expect(byTest("ai-send")!.getAttribute("aria-disabled")).toBe("false");
    expect(byTest("ai-attach-status")!.textContent).toBe("1 pièce jointe prête");
  });

  it("4. pièces gardées jusqu'à l'acceptation : `attachmentRefused` ⇒ elles restent, message affiché ; acceptée ⇒ retirées", async () => {
    editor();
    panel();
    paste({ files: [file("a.txt", "A")] });
    await settle();
    ipc.start = { status: "refused", error: { code: "attachmentRefused", message: "« a.txt » : pièce refusée." } };
    type("Q");
    click(byTest("ai-send"));
    await settle();
    expect(ai.attachments.map((a) => a.name)).toEqual(["a.txt"]);
    expect(byTest("ai-error")!.dataset.code).toBe("attachmentRefused");
    expect(byTest("ai-error")!.textContent).toBe("« a.txt » : pièce refusée.");
    ipc.start = { status: "started" };
    type("Q");
    click(byTest("ai-send"));
    await settle();
    expect(ai.attachments).toEqual([]);
    expect(sentAttachments().map((a) => a.name)).toEqual(["a.txt"]);
  });

  it("4. contrôles alignés sur Rust : PDF qui ne COMMENCE pas par %PDF-, texte vide, fichier vide ⇒ refus", async () => {
    await ai.addAttachments([
      { name: "faux.pdf", type: "application/pdf", size: 10, read: async () => new TextEncoder().encode("xx%PDF-1.7") },
      { name: "blanc.txt", type: "", size: 3, read: async () => new TextEncoder().encode("  \n") },
      { name: "rien.md", type: "", size: 0, read: async () => new Uint8Array(0) },
    ]);
    expect(ai.attachments).toEqual([]);
    expect(ai.attachNotices).toEqual(["« faux.pdf » n'est pas un PDF.", "« blanc.txt » est vide.", "« rien.md » est vide."]);
  });

  it("5. pièce venue de Rust : sa nature et son type font foi, pas l'extension ; UTF-16 converti", async () => {
    const utf16 = new Uint8Array([0xff, 0xfe, ...Array.from("Été", (c) => [c.charCodeAt(0), 0]).flat()]);
    await ai.addAttachments([
      wireSource({ name: "journal.bin", mime: "text/plain", kind: "text", data: toBase64(utf16) }),
      wireSource({ name: "rapport.png", mime: "application/pdf", kind: "pdf", data: toBase64(new TextEncoder().encode("%PDF-1.4")) }),
    ]);
    expect(ai.attachNotices).toEqual([]);
    expect(ai.attachments.map((a) => [a.name, a.kind, a.mediaType])).toEqual([
      ["journal.bin", "text", "text/plain"],
      ["rapport.png", "pdf", "application/pdf"],
    ]);
    expect(decoded(payloadOf(ai.attachments)[0].data)).toBe("Été");
  });

  it("6. image géante : dimensions lues dans l'en-tête, refusée sans décodage ; grande image décodée directement réduite", async () => {
    await ai.addAttachments([{ name: "géante.png", type: "image/png", size: 100, read: async () => pngImage(10_000, 10_000) }]);
    expect(decodes).toEqual([]);
    expect(ai.attachNotices).toEqual(["« géante.png » : image trop grande (50 mégapixels au plus)."]);
    expect(imageHeaderSize(pngImage(4000, 3000))).toEqual({ width: 4000, height: 3000 });
    expect(imageHeaderSize(exifJpeg(640, 480))).toEqual({ width: 640, height: 480 });
    await ai.addAttachments([{ name: "grande.png", type: "image/png", size: 100, read: async () => pngImage(4000, 3000) }]);
    expect(decodes[0]).toMatchObject({ resizeWidth: 1568, resizeHeight: 1176 });
    expect(ai.attachments[0].meta).toMatch(/^image · 1568 × 1176/);
  });

  it("8. repli JPEG d'une image transparente trop lourde en PNG : fond blanc sous l'image ; PNG opaque gardé en PNG s'il tient", async () => {
    await ai.addAttachments([{ name: "capture.png", type: "image/png", size: 100, read: async () => pngImage(2000, 1000) }]);
    expect(ai.attachments[0].mediaType).toBe("image/png");
    ai.clearAttachments();
    encoded.length = 0;
    fake.hugePng = true;
    await ai.addAttachments([{ name: "photo.png", type: "image/png", size: 100, read: async () => pngImage(2000, 1000, true) }]);
    expect(ai.attachments[0].mediaType).toBe("image/jpeg");
    expect(encoded.filter((e) => e.w === 1568)).toEqual([
      { type: "image/png", w: 1568, h: 784, white: false },
      { type: "image/jpeg", w: 1568, h: 784, white: true },
    ]);
  });

  it("JPEG porteur d'EXIF : toujours ré-encodé (GPS retiré), même petit", async () => {
    const jpg = exifJpeg(640, 480);
    expect(jpegHasExif(jpg)).toBe(true);
    await ai.addAttachments([{ name: "photo.jpg", type: "image/jpeg", size: jpg.length, read: async () => jpg }]);
    const sent = payloadOf(ai.attachments)[0];
    expect(decoded(sent.data)).toBe("ENC:image/jpeg:640x480");
    // Sans EXIF : gardé tel quel.
    ai.clearAttachments();
    const plain = fakeImage(640, 480, false, [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 480 >> 8, 480 & 255, 640 >> 8, 640 & 255, 1, 1, 0x11, 0]);
    expect(jpegHasExif(plain)).toBe(false);
    await ai.addAttachments([{ name: "net.jpg", type: "image/jpeg", size: plain.length, read: async () => plain }]);
    expect(fromBase64(payloadOf(ai.attachments)[0].data)).toEqual(plain);
  });
});

describe("relecture : suggestions", () => {
  it("long collage refusé (5 pièces déjà) : pas collé quand même, refus affiché", async () => {
    editor();
    panel();
    paste({ files: Array.from({ length: 5 }, (_, i) => file(`f${i}.txt`, `t${i}`)) });
    await settle();
    const e = paste({ text: "x".repeat(2000) });
    expect(e.defaultPrevented).toBe(true);
    flushSync();
    expect(notices()).toEqual(["5 pièces jointes au plus par message."]);
  });

  it("fichiers collés depuis l'Explorateur : même chemin que le dépôt (note-drop:<id> puis Rust)", async () => {
    const post = vi.fn();
    vi.stubGlobal("chrome", { webview: { postMessageWithAdditionalObjects: post } });
    ipc.pick = { attachments: [{ name: "plan.pdf", mime: "application/pdf", kind: "pdf", data: toBase64(new TextEncoder().encode("%PDF-1.7")) }], refused: [] };
    editor();
    panel();
    const f = file("plan.pdf", "contenu ignoré", "application/pdf");
    paste({ files: [f] });
    await settle();
    expect(post).toHaveBeenCalledWith(`note-drop:${ipc.dropped[0]}`, [f]);
    expect(ai.attachments.map((a) => a.name)).toEqual(["plan.pdf"]);
  });

  it("« Retirer » : le focus passe au « Retirer » suivant, puis au champ quand il n'y a plus de carte", async () => {
    editor();
    panel();
    paste({ files: [file("a.txt", "A"), file("b.txt", "B")] });
    await settle();
    click($$("[data-testid='ai-attachment-remove']")[0]);
    await settle();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Retirer b.txt");
    click($$("[data-testid='ai-attachment-remove']")[0]);
    await settle();
    expect(document.activeElement).toBe(byTest("ai-input"));
  });

  it("assistant indisponible : le panneau n'est pas une zone de dépôt (la garde refuse la copie)", async () => {
    ai.cli = "missing";
    panel();
    expect(byTest("ai-panel")!.hasAttribute("data-file-drop")).toBe(false);
    ai.cli = "unknown";
    flushSync();
    expect(byTest("ai-panel")!.dataset.fileDrop).toBe("ai");
  });
});
