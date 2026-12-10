// @vitest-environment jsdom
// Collage (Ctrl+V) de fichiers et d'images (lot L5a, décisions du 27/11/2026,
// section 8) : analyse pure du presse-papiers (`analyzePaste`) et point
// d'accroche `paste` de l'éditeur (`onPasteFiles`).
import { EditorSelection } from "@codemirror/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONFIRM_PASTE_BYTES,
  type ClipboardSnapshot,
  MAX_PASTE_BYTES,
  type PastePlan,
  analyzePaste,
  MAX_DATA_IMAGE_BYTES,
  MAX_PENDING_DROPS,
  NOTIFIED_REASONS,
  parseDataImage,
  stripNoise,
  groupHosts,
  hasPasteWork,
  isOfficeHtml,
  settleUnpathed,
  snapshotClipboard,
  splitByPath,
} from "../editorPaste";
import { type EditorMode, type EditorOptions, MarkdownEditor, type TrackedPos } from "../markdown/editor";
import * as transport from "../pasteTransport";

// jsdom n'a pas la géométrie des Range (voir editor-drop.test.ts).
const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

// Octets d'image (signature PNG puis remplissage) : 150 octets, au-delà du
// seuil des images de substitution (100 octets).
const PNG_BYTES = Uint8Array.from({ length: 150 }, (_, i) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][i] ?? i);
const PNG_B64 = btoa(String.fromCharCode(...PNG_BYTES));

function file(name: string, type: string, size?: number): File {
  const f = new File([new Uint8Array(4)], name, { type });
  if (size !== undefined) Object.defineProperty(f, "size", { value: size });
  return f;
}

function snap(p: { types?: string[]; files?: File[]; text?: string; html?: string }): ClipboardSnapshot {
  const files = (p.files ?? []).map((f) => ({ name: f.name, type: f.type, size: f.size, file: f }));
  const types = p.types ?? [...(p.text ? ["text/plain"] : []), ...(p.html ? ["text/html"] : []), ...(files.length ? ["Files"] : [])];
  return { types, files, text: p.text ?? "", html: p.html ?? "" };
}

const fragment = (body: string) => `<html><body>\r\n<!--StartFragment-->${body}<!--EndFragment-->\r\n</body></html>`;

const EXCEL_HTML = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">
<head><meta name=ProgId content=Excel.Sheet><meta name=Generator content="Microsoft Excel 15">
<style>td {mso-number-format:General;}</style></head>
<body><table><tr><td>A1</td><td>B1</td></tr></table></body></html>`;

const WORD_LOCAL_HTML = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word">
<head><meta name=ProgId content=Word.Document></head>
<body><p class=MsoNormal>Bonjour<!--[if gte vml 1]><v:imagedata src="file:///C:/Users/x/AppData/Local/Temp/msohtmlclip1/01/clip_image001.png"/><![endif]-->
<![if !vml]><img width=200 height=120 src="file:///C:/Users/x/AppData/Local/Temp/msohtmlclip1/01/clip_image002.png"><![endif]></p></body></html>`;

describe("analyzePaste", () => {
  it("fichiers seuls (Explorateur) : tout par chemin, aucun texte collé", () => {
    const pdf = file("rapport.pdf", "application/pdf");
    const jpg = file("photo.jpg", "image/jpeg");
    const plan = analyzePaste(snap({ types: ["Files"], files: [pdf, jpg] }));
    expect(plan.letTextThrough).toBe(false);
    expect(plan.files).toEqual([pdf, jpg]);
    expect(plan.images).toEqual([jpg]);
    expect(plan.remoteImages).toEqual([]);
    expect(plan.dataImages).toEqual([]);
    expect(plan.ignored).toEqual([]);
    expect(hasPasteWork(plan)).toBe(true);
  });

  it("capture d'écran : un image.png en mémoire, candidat au canal d'octets", () => {
    const img = file("image.png", "image/png");
    const plan = analyzePaste(snap({ types: ["Files"], files: [img] }));
    expect(plan.letTextThrough).toBe(false);
    expect(plan.files).toEqual([img]);
    expect(plan.images).toEqual([img]);
    expect(plan.totalUnpathedBytes).toBe(img.size);
    expect(plan.needsConfirmLarge).toBe(false);
  });

  it("« Copier l'image » : l'image en pixels seule, l'<img> du HTML est un doublon, l'adresse n'est pas collée", () => {
    const img = file("image.png", "image/png");
    const html = fragment(`<img src="https://exemple.com/chat.png" alt="chat"/>`);
    const plan = analyzePaste(snap({ types: ["text/plain", "text/html", "Files"], files: [img], text: "https://exemple.com/chat.png", html }));
    expect(plan.letTextThrough).toBe(false);
    expect(plan.files).toEqual([img]);
    expect(plan.remoteImages).toEqual([]);
    expect(plan.ignored).toEqual([{ reason: "duplicateOfFile", detail: "https://exemple.com/chat.png" }]);
  });

  it("sélection web avec images https de plusieurs hôtes : texte collé, images à télécharger (sans doublon)", () => {
    const html = fragment(
      `<p>Voici &amp; voilà</p><img src="https://exemple.com/a.png"><img src='https://cdn.exemple.org/b.jpg?x=1&amp;y=2'>` +
        `<img src=https://EXEMPLE.com/c.gif><img src="https://exemple.com/a.png"><img alt="sans source">`,
    );
    const plan = analyzePaste(snap({ text: "Voici & voilà", html }));
    expect(plan.letTextThrough).toBe(true);
    expect(plan.files).toEqual([]);
    expect(plan.remoteImages).toEqual([
      { url: "https://exemple.com/a.png", host: "exemple.com" },
      { url: "https://cdn.exemple.org/b.jpg?x=1&y=2", host: "cdn.exemple.org" },
      { url: "https://EXEMPLE.com/c.gif", host: "exemple.com" },
    ]);
    expect(groupHosts(plan.remoteImages)).toEqual([
      { host: "exemple.com", count: 2 },
      { host: "cdn.exemple.org", count: 1 },
    ]);
    expect(hasPasteWork(plan)).toBe(true);
  });

  it("au-delà de 50 images web : les suivantes sont écartées et signalées", () => {
    const html = fragment(Array.from({ length: 52 }, (_, i) => `<img src="https://exemple.com/${i}.png">`).join("") + "<p>t</p>");
    const plan = analyzePaste(snap({ text: "t", html }));
    expect(plan.remoteImages).toHaveLength(50);
    expect(plan.ignored.map((i) => i.reason)).toEqual(["tooManyRemote", "tooManyRemote"]);
  });

  it("HTML avec <img src=data:> : image décodée, envoyée par octets", () => {
    const html = fragment(`<p>Texte</p><img src="data:image/png;base64,${PNG_B64}">`);
    const plan = analyzePaste(snap({ text: "Texte", html }));
    expect(plan.letTextThrough).toBe(true);
    expect(plan.dataImages).toHaveLength(1);
    expect(plan.dataImages[0].mime).toBe("image/png");
    expect(plan.dataImages[0].size).toBe(PNG_BYTES.length);
    expect(Array.from(plan.dataImages[0].decode())).toEqual(Array.from(PNG_BYTES));
    expect(plan.totalUnpathedBytes).toBe(PNG_BYTES.length);
  });

  it("data: SVG, non base64 ou trop grande : écartée et signalée", () => {
    expect(parseDataImage("data:image/svg+xml;base64,PHN2Zy8+")).toEqual({ ignored: { reason: "unsupportedImage", detail: "image/svg+xml" } });
    expect(parseDataImage("data:image/png,%89PNG")).toEqual({ ignored: { reason: "unsupportedImage", detail: "image/png" } });
    expect(parseDataImage(`data:image/png;base64,${PNG_B64}`, 10)).toEqual({ ignored: { reason: "tooLarge", detail: "image/png" } });
    expect(parseDataImage("data:image/png;base64,@@@@")).toEqual({ ignored: { reason: "unsupportedImage", detail: "image/png" } });
  });

  it("Excel (HTML Office) avec image de rendu : seul le texte est collé, rien à importer", () => {
    expect(isOfficeHtml(EXCEL_HTML)).toBe(true);
    const render = file("image.png", "image/png");
    const plan = analyzePaste(snap({ text: "A1\tB1\r\n", html: EXCEL_HTML, files: [render] }));
    expect(plan.letTextThrough).toBe(true);
    expect(plan.files).toEqual([]);
    expect(plan.images).toEqual([]);
    expect(plan.ignored).toEqual([{ reason: "officeRender", detail: "image.png" }]);
    expect(hasPasteWork(plan)).toBe(false);
  });

  it("HTML Office avec une vraie image data: : importée", () => {
    const html = EXCEL_HTML.replace("<table>", `<img src="data:image/png;base64,${PNG_B64}"><table>`);
    const plan = analyzePaste(snap({ text: "A1\tB1", html }));
    expect(plan.dataImages).toHaveLength(1);
    expect(plan.ignored).toEqual([]);
    expect(hasPasteWork(plan)).toBe(true);
    // Heuristique validée : une data: présente ⇒ le image.png n'est plus pris
    // pour un rendu (il est importé lui aussi).
    const render = file("image.png", "image/png");
    expect(analyzePaste(snap({ text: "A1\tB1", html, files: [render] })).files).toEqual([render]);
  });

  it("HTML non Office, texte et image.png : l'image n'est pas prise pour un rendu", () => {
    const img = file("image.png", "image/png");
    const plan = analyzePaste(snap({ text: "Bonjour", html: fragment("<p>Bonjour</p>"), files: [img] }));
    expect(plan.files).toEqual([img]);
    expect(plan.letTextThrough).toBe(true);
  });

  it("Word : <img src=file:///…msohtmlclip…> écartée et signalée, rendu ignoré", () => {
    const render = file("image.png", "image/png");
    const plan = analyzePaste(snap({ text: "Bonjour", html: WORD_LOCAL_HTML, files: [render] }));
    expect(plan.letTextThrough).toBe(true);
    expect(plan.files).toEqual([]);
    expect(plan.ignored).toEqual([
      { reason: "officeRender", detail: "image.png" },
      { reason: "localFileImage", detail: "file:///C:/Users/x/AppData/Local/Temp/msohtmlclip1/01/clip_image002.png" },
    ]);
    // L'app doit le signaler (toast) : le rappel est appelé.
    expect(hasPasteWork(plan)).toBe(true);
  });

  it("seuil de 50 Mo : au pire avant les chemins, recalculé ensuite", () => {
    const big = file("image.png", "image/png", CONFIRM_PASTE_BYTES + 1);
    const plan = analyzePaste(snap({ types: ["Files"], files: [big] }));
    expect(plan.needsConfirmLarge).toBe(true);
    expect(plan.totalUnpathedBytes).toBe(CONFIRM_PASTE_BYTES + 1);
    // Copié depuis l'Explorateur (chemin) : aucune limite, pas de confirmation.
    const pathed = settleUnpathed(plan, []);
    expect(pathed.needsConfirmLarge).toBe(false);
    expect(pathed.images).toEqual([]);
    expect(pathed.files).toEqual([]);
    // Sans chemin : confirmation.
    expect(settleUnpathed(plan, [big]).needsConfirmLarge).toBe(true);
    // Exactement 50 Mo : pas de confirmation.
    expect(analyzePaste(snap({ types: ["Files"], files: [file("image.png", "image/png", CONFIRM_PASTE_BYTES)] })).needsConfirmLarge).toBe(false);
  });

  it("texte seul (ou HTML sans image) : rien à faire", () => {
    expect(hasPasteWork(analyzePaste(snap({ text: "bonjour" })))).toBe(false);
    const plan = analyzePaste(snap({ text: "bonjour", html: fragment("<b>bonjour</b>") }));
    expect(plan.letTextThrough).toBe(true);
    expect(hasPasteWork(plan)).toBe(false);
  });

  it("seuils identiques à ceux du transport", () => {
    expect(CONFIRM_PASTE_BYTES).toBe(transport.CONFIRM_PASTE_BYTES);
    expect(MAX_PASTE_BYTES).toBe(transport.MAX_PASTE_BYTES);
  });
});


/** Base64 de `n` octets (valeur `seed`). */
const b64Of = (n: number, seed: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(seed)));
const GIF_1PX = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

describe("analyzePaste, relecture L5a", () => {
  it("image de substitution « lazy-load » (GIF 1×1 data:) ignorée en silence", () => {
    const plan = analyzePaste(snap({ text: "t", html: fragment(`<p>t</p><img src="data:image/gif;base64,${GIF_1PX}" width="800">`) }));
    expect(plan.dataImages).toEqual([]);
    expect(plan.ignored).toEqual([{ reason: "placeholder", detail: "image/gif" }]);
    expect(hasPasteWork(plan)).toBe(false);
  });

  it("lazy-load avec data-src et <noscript><img></noscript> : une seule image", () => {
    const html = fragment(
      `<p>t</p><img src="data:image/gif;base64,${GIF_1PX}" data-src="https://exemple.com/vraie.jpg" width="800">` +
        `<noscript><img src="https://exemple.com/vraie-800.jpg"></noscript>`,
    );
    const plan = analyzePaste(snap({ text: "t", html }));
    expect(plan.remoteImages).toEqual([{ url: "https://exemple.com/vraie.jpg", host: "exemple.com" }]);
    // Image déjà chargée par le script : le <noscript> n'ajoute pas de doublon.
    const loaded = fragment(`<p>t</p><img src="https://exemple.com/a.jpg"><noscript><img src="https://exemple.com/a-hd.jpg"></noscript>`);
    expect(analyzePaste(snap({ text: "t", html: loaded })).remoteImages.map((r) => r.url)).toEqual(["https://exemple.com/a.jpg"]);
  });

  it("images décoratives ignorées en silence : twemoji, pixel de suivi, icône de 16 px ; vraie image gardée", () => {
    const html = fragment(
      `<p>Bravo <img class="emoji" draggable="false" alt="😀" src="https://twemoji.maxcdn.com/v/14.0.2/72x72/1f600.png"></p>` +
        `<img src="https://track.exemple.net/p.gif" width="1" height="1" style="display:none">` +
        `<img src="https://exemple.com/icone.png" width="16" height="16">` +
        `<img src="https://exemple.com/deco.png" aria-hidden="true">` +
        `<img src="https://exemple.com/puce.png" alt="" style="width: 32px">` +
        `<img src="https://exemple.com/cache.png" style="visibility: hidden">` +
        `<img src="https://exemple.com/photo.jpg" width="800" height="600" alt="">`,
    );
    const plan = analyzePaste(snap({ text: "Bravo", html }));
    expect(plan.remoteImages).toEqual([{ url: "https://exemple.com/photo.jpg", host: "exemple.com" }]);
    expect(plan.ignored.map((i) => i.reason)).toEqual(Array(6).fill("decorative"));
    expect(plan.ignored.every((i) => !NOTIFIED_REASONS.has(i.reason))).toBe(true);
    // Rien que des icônes : aucun dialogue, collage ordinaire.
    const icons = fragment(`<p>ok <img class="emoji" src="https://twemoji.maxcdn.com/1f44d.png"></p>`);
    expect(hasPasteWork(analyzePaste(snap({ text: "ok", html: icons })))).toBe(false);
  });

  it("cid: (Outlook) et adresses relatives : ignorées sans toast", () => {
    const html = fragment(`<p>Cordialement</p><img src="cid:image001.png@01DA1234.56789AB0" width="200"><img src="images/logo.png"><img src="blob:https://x/1">`);
    const plan = analyzePaste(snap({ text: "Cordialement", html }));
    expect(plan.ignored.map((i) => i.reason)).toEqual(["unreachableImage", "unreachableImage", "unreachableImage"]);
    expect(hasPasteWork(plan)).toBe(false);
  });

  it("choix v1 : srcset sans src et <picture><source> ignorés, l'<img> de repli d'un <picture> prise", () => {
    expect(hasPasteWork(analyzePaste(snap({ text: "t", html: fragment(`<p>t</p><img srcset="https://exemple.com/a.png 1x, https://exemple.com/a2.png 2x">`) })))).toBe(false);
    const pic = fragment(`<p>t</p><picture><source srcset="https://exemple.com/a.webp" type="image/webp"><img src="https://exemple.com/a.jpg"></picture>`);
    expect(analyzePaste(snap({ text: "t", html: pic })).remoteImages.map((r) => r.url)).toEqual(["https://exemple.com/a.jpg"]);
  });

  it("data: : rien n'est décodé avant decode()", () => {
    const spy = vi.spyOn(globalThis, "atob");
    try {
      const plan = analyzePaste(snap({ text: "t", html: fragment(`<p>t</p><img src="data:image/png;base64,${PNG_B64}">`) }));
      expect(plan.dataImages[0].size).toBe(PNG_BYTES.length);
      expect(spy).not.toHaveBeenCalled();
      expect(plan.dataImages[0].decode()).toEqual(PNG_BYTES);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("data: : 50 Mo par image et 256 Mo en tout (plafonds réduits ici), au-delà tooLarge signalé", () => {
    expect(MAX_DATA_IMAGE_BYTES).toBe(50 * 1024 * 1024);
    const imgs = [b64Of(200, 1), b64Of(200, 2), b64Of(200, 3), b64Of(400, 4)].map((b) => `<img src="data:image/png;base64,${b}">`);
    const plan = analyzePaste(snap({ text: "t", html: fragment(`<p>t</p>${imgs.join("")}`) }), { dataImage: 300, dataTotal: 500 });
    expect(plan.dataImages.map((d) => d.size)).toEqual([200, 200]);
    expect(plan.ignored).toEqual([
      { reason: "tooLarge", detail: "image/png" },
      { reason: "tooLarge", detail: "image/png" },
    ]);
    expect(hasPasteWork(plan)).toBe(true);
  });

  it("LibreOffice reconnu comme Office pour l'image de rendu", () => {
    const html = `<html><head><meta name="generator" content="LibreOffice/7.6.4.1 (Windows)"/></head><body><p>Bonjour</p></body></html>`;
    expect(isOfficeHtml(html)).toBe(true);
    const plan = analyzePaste(snap({ text: "Bonjour", html, files: [file("image.png", "image/png")] }));
    expect(plan.files).toEqual([]);
    expect(plan.ignored).toEqual([{ reason: "officeRender", detail: "image.png" }]);
  });

  it("isOfficeHtml ne lit que le début du HTML", () => {
    expect(isOfficeHtml(`<html><body>${"x".repeat(20_000)}<p style="mso-bidi-font-size:11pt">a</p></body></html>`)).toBe(false);
  });

  it("image en pixels et une seule <img> avec du texte visible : doublon écarté, texte collé", () => {
    const img = file("image.png", "image/png");
    const html = fragment(`<p>Légende</p><img src="https://exemple.com/chat.png">`);
    const plan = analyzePaste(snap({ text: "Légende", html, files: [img] }));
    expect(plan.letTextThrough).toBe(true);
    expect(plan.files).toEqual([img]);
    expect(plan.remoteImages).toEqual([]);
    expect(plan.ignored).toEqual([{ reason: "duplicateOfFile", detail: "https://exemple.com/chat.png" }]);
  });

  it("HTML de plusieurs Mo, balises non fermées répétées : temps linéaire", () => {
    const img = `<img src="https://exemple.com/a.png">`;
    const cases = [
      img + "<style>".repeat(300_000),
      img + "<script>x".repeat(300_000),
      img + "<noscript>".repeat(300_000),
      img + "<!--".repeat(500_000),
      "<!-- -->".repeat(300_000) + img,
      img + "<img ".repeat(500_000),
      img + '<img src="'.repeat(300_000),
      img + "<a ".repeat(700_000),
      img + "<".repeat(2_000_000),
      `<p style="${"mso-".repeat(500_000)}">t</p>` + img,
    ];
    const t0 = performance.now();
    for (const html of cases) {
      expect(html.length).toBeGreaterThan(1_000_000);
      analyzePaste(snap({ text: "", html, files: [file("image.png", "image/png")] }));
      analyzePaste(snap({ text: "t", html }));
    }
    expect(stripNoise("a<!--b-->c<style>d</style>e<noscript><img src=x></noscript>f<style>g")).toBe("acefg");
    expect(performance.now() - t0).toBeLessThan(5_000);
  });
});

describe("splitByPath / settleUnpathed", () => {
  const notOnDisk = () => {
    throw new TypeError("Failed to execute 'postMessageWithAdditionalObjects': additional File object is not a file on the disk");
  };

  it("lot entier envoyé en une fois (un seul dropId)", () => {
    const a = file("a.pdf", "application/pdf");
    const b = file("b.png", "image/png");
    const calls: File[][] = [];
    const r = splitByPath([a, b], (batch) => (calls.push(batch), "drop-1"));
    expect(calls).toEqual([[a, b]]);
    expect(r).toEqual({ pathed: [{ files: [a, b], result: "drop-1" }], unpathed: [], skipped: [] });
  });

  it("repli un par un : 16 envois au plus, les suivants signalés (tooManyFiles)", () => {
    const mem = file("image.png", "image/png");
    const disk = Array.from({ length: 19 }, (_, i) => file(`f${i}.pdf`, "application/pdf"));
    let n = 0;
    const r = splitByPath([mem, ...disk], (batch) => {
      if (batch.includes(mem)) throw new TypeError("not a file on the disk");
      return `drop-${++n}`;
    });
    expect(r.pathed).toHaveLength(MAX_PENDING_DROPS);
    expect(r.unpathed).toEqual([mem]);
    expect(r.skipped).toEqual(disk.slice(16));
    const plan = settleUnpathed(analyzePaste(snap({ types: ["Files"], files: [mem, ...disk] })), r.unpathed, r.skipped);
    expect(plan.images).toEqual([mem]);
    expect(plan.ignored).toEqual(disk.slice(16).map((f) => ({ reason: "tooManyFiles", detail: f.name })));
  });

  it("fichier sans chemin de plus de 256 Mo : tooLarge signalé", () => {
    const huge = file("image.png", "image/png", MAX_PASTE_BYTES + 1);
    const plan = settleUnpathed(analyzePaste(snap({ types: ["Files"], files: [huge] })), [huge]);
    expect(plan.images).toEqual([]);
    expect(plan.ignored).toEqual([{ reason: "tooLarge", detail: "image.png" }]);
    expect(plan.needsConfirmLarge).toBe(false);
    expect(hasPasteWork(plan)).toBe(true);
  });

  it("lot mixte : exception attrapée, puis chaque File seul", () => {
    const a = file("a.pdf", "application/pdf");
    const mem = file("image.png", "image/png");
    const onDisk = new Set([a]);
    let n = 0;
    const r = splitByPath([a, mem], (batch) => {
      if (!batch.every((f) => onDisk.has(f))) notOnDisk();
      return `drop-${++n}`;
    });
    expect(r.pathed).toEqual([{ files: [a], result: "drop-1" }]);
    expect(r.unpathed).toEqual([mem]);
  });

  it("échec rendu par `false` (hors WebView2) : tout sans chemin ; non-image refusée", () => {
    const mem = file("image.png", "image/png");
    const txt = file("notes.txt", "text/plain");
    const svg = file("logo.svg", "image/svg+xml");
    const plan = analyzePaste(snap({ types: ["Files"], files: [mem, txt, svg] }));
    expect(plan.images).toEqual([mem]);
    const { pathed, unpathed } = splitByPath(plan.files, () => false);
    expect(pathed).toEqual([]);
    const settled = settleUnpathed(plan, unpathed);
    expect(settled.images).toEqual([mem]);
    expect(settled.files).toEqual([]);
    expect(settled.ignored).toEqual([
      { reason: "notAnImage", detail: "notes.txt" },
      { reason: "unsupportedImage", detail: "logo.svg" },
    ]);
  });
});

// ------------------------------------------------------------ éditeur

/** `DataTransfer` minimal (jsdom n'en a pas). */
function clipboard(p: { text?: string; html?: string; files?: File[] }): DataTransfer {
  const data = new Map<string, string>();
  if (p.text !== undefined) data.set("text/plain", p.text);
  if (p.html !== undefined) data.set("text/html", p.html);
  const files = p.files ?? [];
  const types = [...data.keys(), ...(files.length ? ["Files"] : [])];
  return {
    types,
    files: Object.assign([...files], { item: (i: number) => files[i] ?? null }),
    items: [],
    getData: (t: string) => data.get(t) ?? "",
  } as unknown as DataTransfer;
}

/** Événement `paste` (jsdom n'a pas `ClipboardEvent`) envoyé au contenu de l'éditeur. */
function paste(ed: MarkdownEditor, dt: DataTransfer): Event {
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: dt });
  ed.view.contentDOM.dispatchEvent(ev);
  return ev;
}

const editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
});

type Call = { plan: PastePlan; at: TrackedPos; posAtCall: number; docAtCall: string };

function make(doc: string, mode: EditorMode, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const calls: Call[] = [];
  const opts: EditorOptions = {
    doc,
    mode,
    spellcheck: true,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: () => {},
    onOpenLink: () => {},
    onSelection: () => {},
    onCommentClick: () => {},
    onPasteFiles: (plan, at) => void calls.push({ plan, at, posAtCall: at.pos, docAtCall: ed.lfText }),
    ...extra,
  };
  const ed = new MarkdownEditor(parent, opts);
  editors.push(ed);
  return { ed, calls };
}

const IMG_HTML = fragment(`<p>XY</p><img src="https://exemple.com/a.png">`);
const LINK = "![Image collée](<Image collée.png>)";

describe.each<EditorMode>(["rich", "markdown"])("MarkdownEditor, collage (mode %s)", (mode) => {
  it("texte + image : CodeMirror colle le texte, la position suit la fin du texte collé, les liens viennent après", () => {
    const { ed, calls } = make("abc def", mode);
    ed.view.dispatch({ selection: { anchor: 3 } });
    const ev = paste(ed, clipboard({ text: "XY", html: IMG_HTML }));
    expect(calls).toHaveLength(1);
    const { plan, at, posAtCall, docAtCall } = calls[0];
    // Rappel appelé pendant l'événement, avant le collage du texte.
    expect(docAtCall).toBe("abc def");
    expect(posAtCall).toBe(3);
    expect(plan.letTextThrough).toBe(true);
    expect(plan.remoteImages).toEqual([{ url: "https://exemple.com/a.png", host: "exemple.com" }]);
    // CodeMirror a collé le texte (et empêché l'action par défaut lui-même).
    expect(ed.lfText).toBe("abcXY def");
    expect(ev.defaultPrevented).toBe(true);
    expect(at.pos).toBe(5);
    expect(at.stale).toBe(false);
    // Frappe ultérieure exactement à cette position : reste après les liens.
    ed.view.dispatch({ changes: { from: 5, insert: "!" }, userEvent: "input.type" });
    expect(at.pos).toBe(5);
    expect(ed.insertLinks(at, [LINK], ["tok-1"])).toBe(true);
    at.release();
    expect(ed.lfText).toBe(`abcXY\n${LINK}\n! def`);
    expect(ed.pasteTokens()).toEqual(["tok-1"]);
  });

  it("texte + image sur une sélection : texte remplacé, position après le texte", () => {
    const { ed, calls } = make("abc def", mode);
    ed.view.dispatch({ selection: EditorSelection.single(1, 6) });
    paste(ed, clipboard({ text: "XY", html: IMG_HTML }));
    expect(ed.lfText).toBe("aXYf");
    expect(calls[0].at.pos).toBe(3);
    expect(calls[0].at.stale).toBe(false);
  });

  it("Ctrl+A puis collage texte + image : la position n'est pas périmée", () => {
    const { ed, calls } = make("abc", mode);
    ed.view.dispatch({ selection: EditorSelection.single(0, 3) });
    paste(ed, clipboard({ text: "XY", html: IMG_HTML }));
    expect(ed.lfText).toBe("XY");
    expect(calls[0].at.stale).toBe(false);
    expect(calls[0].at.pos).toBe(2);
  });

  it("fichiers seuls : preventDefault, rien de collé, position = curseur", () => {
    const { ed, calls } = make("abc def", mode);
    ed.view.dispatch({ selection: { anchor: 4 } });
    const img = file("image.png", "image/png");
    const ev = paste(ed, clipboard({ files: [img] }));
    expect(ev.defaultPrevented).toBe(true);
    expect(ed.lfText).toBe("abc def");
    expect(calls).toHaveLength(1);
    expect(calls[0].plan.letTextThrough).toBe(false);
    expect(calls[0].plan.files).toEqual([img]);
    expect(calls[0].at.pos).toBe(4);
    expect(ed.insertLinks(calls[0].at, [LINK])).toBe(true);
    expect(ed.lfText).toBe(`abc \n${LINK}\ndef`);
  });

  it("lecture seule avec onPasteRefused : refus signalé seulement s'il y avait à importer", () => {
    const refused: PastePlan[] = [];
    const { ed, calls } = make("abc", mode, { readOnly: true, onPasteRefused: (p) => void refused.push(p) });
    paste(ed, clipboard({ files: [file("image.png", "image/png")] }));
    paste(ed, clipboard({ text: "XY", html: IMG_HTML }));
    paste(ed, clipboard({ text: "texte seul" }));
    paste(ed, clipboard({ text: " A1", html: EXCEL_HTML, files: [file("image.png", "image/png")] }));
    expect(refused).toHaveLength(2);
    expect(calls).toEqual([]);
    expect(ed.lfText).toBe("abc");
  });

  it("lecture seule : rappel non appelé, rien de collé", () => {
    const { ed, calls } = make("abc", mode, { readOnly: true });
    paste(ed, clipboard({ files: [file("image.png", "image/png")] }));
    paste(ed, clipboard({ text: "XY", html: IMG_HTML }));
    expect(calls).toEqual([]);
    expect(ed.lfText).toBe("abc");
  });

  it("texte seul, ou rendu Office seul : rappel non appelé (le tableau Excel est collé formaté)", () => {
    const { ed, calls } = make("", mode);
    paste(ed, clipboard({ text: "bonjour" }));
    paste(ed, clipboard({ text: " A1", html: EXCEL_HTML, files: [file("image.png", "image/png")] }));
    expect(calls).toEqual([]);
    // Collage formaté (1.5.0) : le tableau HTML devient un tableau GFM, sur sa propre ligne.
    expect(ed.lfText).toBe("bonjour\n\n| A1 | B1 |\n| --- | --- |");
  });

  it("sans rappel `onPasteFiles` : comportement inchangé (texte collé, fichiers ignorés)", () => {
    const { ed } = make("", mode, { onPasteFiles: undefined });
    const ev = paste(ed, clipboard({ text: "XY", html: IMG_HTML }));
    expect(ed.lfText).toBe("XY");
    expect(ev.defaultPrevented).toBe(true);
  });

  it("rappel qui lève, avec du texte : le texte reste collé, position relâchée", () => {
    let seen: TrackedPos | null = null;
    const { ed } = make("abc", mode, {
      onPasteFiles: (_p, at) => {
        seen = at;
        throw new Error("boum");
      },
    });
    ed.view.dispatch({ selection: { anchor: 3 } });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      paste(ed, clipboard({ text: "XY", html: IMG_HTML }));
    } finally {
      err.mockRestore();
    }
    expect(ed.lfText).toBe("abcXY");
    expect(seen!.stale).toBe(true);
  });

  it("sélection inversée : position après le texte collé", () => {
    const { ed, calls } = make("abc def", mode);
    ed.view.dispatch({ selection: EditorSelection.single(6, 1) });
    paste(ed, clipboard({ text: "XY", html: IMG_HTML }));
    expect(ed.lfText).toBe("aXYf");
    expect(calls[0].at.pos).toBe(3);
  });

  it("sélections multiples : position après le texte collé à la sélection principale", () => {
    const { ed, calls } = make("abc def", mode);
    ed.view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(5)], 1) });
    paste(ed, clipboard({ text: "XY", html: IMG_HTML }));
    expect(calls[0].at.stale).toBe(false);
    expect(calls[0].at.pos).toBe(ed.view.state.selection.main.head);
    expect(ed.lfText.slice(calls[0].at.pos - 2, calls[0].at.pos)).toBe("XY");
  });

  it("collage en début et en fin de document", () => {
    const start = make("abc", mode);
    start.ed.view.dispatch({ selection: { anchor: 0 } });
    paste(start.ed, clipboard({ text: "XY", html: IMG_HTML }));
    expect(start.ed.lfText).toBe("XYabc");
    expect(start.calls[0].at.pos).toBe(2);
    expect(start.ed.insertLinks(start.calls[0].at, [LINK])).toBe(true);
    expect(start.ed.lfText).toBe(`XY\n${LINK}\nabc`);

    const end = make("abc", mode);
    end.ed.view.dispatch({ selection: { anchor: 3 } });
    paste(end.ed, clipboard({ text: "XY", html: IMG_HTML }));
    expect(end.ed.lfText).toBe("abcXY");
    expect(end.calls[0].at.pos).toBe(5);
    expect(end.ed.insertLinks(end.calls[0].at, [LINK])).toBe(true);
    expect(end.ed.lfText).toBe(`abcXY\n${LINK}`);
  });

  it("rappel qui lève : position relâchée", () => {
    let seen: TrackedPos | null = null;
    const { ed } = make("abc", mode, {
      onPasteFiles: (_p, at) => {
        seen = at;
        throw new Error("boum");
      },
    });
    // L'exception d'un gestionnaire DOM est rapportée par jsdom, pas levée ici.
    const onError = (e: ErrorEvent) => e.preventDefault();
    window.addEventListener("error", onError);
    try {
      paste(ed, clipboard({ files: [file("image.png", "image/png")] }));
    } finally {
      window.removeEventListener("error", onError);
    }
    expect(seen).not.toBeNull();
    expect(seen!.stale).toBe(true);
  });
});

describe("MarkdownEditor, collage en mode riche corrigé par editFilter", () => {
  it("espace final collé dans un gras : sortie des marques, liens après le texte et les marques", () => {
    const { ed, calls } = make("**ab** fin", "rich");
    ed.view.dispatch({ selection: { anchor: 4 } });
    paste(ed, clipboard({ text: "X ", html: IMG_HTML }));
    // editFilter sort l'espace du gras (transaction découpée puis fusionnée).
    expect(ed.lfText).toBe("**abX**  fin");
    const at = calls[0].at;
    expect(at.stale).toBe(false);
    expect(at.pos).toBe(8);
    expect(ed.insertLinks(at, [LINK])).toBe(true);
    expect(ed.lfText).toBe(`**abX** \n${LINK}\n fin`);
  });

  it("collage qui coupe une marque : marque gardée, position après le texte collé et la marque", () => {
    const { ed, calls } = make("a **gras** b", "rich");
    ed.view.dispatch({ selection: EditorSelection.single(5, 12) });
    paste(ed, clipboard({ text: "XY", html: IMG_HTML }));
    const at = calls[0].at;
    expect(at.stale).toBe(false);
    const text = ed.lfText;
    expect(text.slice(0, at.pos).endsWith("XY") || text.slice(0, at.pos).endsWith("XY**")).toBe(true);
  });
});

describe("snapshotClipboard", () => {
  it("lit types, fichiers, texte et HTML", () => {
    const img = file("image.png", "image/png");
    const s = snapshotClipboard(clipboard({ text: "t", html: "<b>t</b>", files: [img] }))!;
    expect(s.types).toEqual(["text/plain", "text/html", "Files"]);
    expect(s.files).toEqual([{ name: "image.png", type: "image/png", size: img.size, file: img }]);
    expect(s.text).toBe("t");
    expect(s.html).toBe("<b>t</b>");
    expect(snapshotClipboard(null)).toBeNull();
  });

  it("complète files par items (getAsFile), sans doublon", () => {
    const img = file("image.png", "image/png");
    const other = file("b.pdf", "application/pdf");
    const dt = clipboard({ files: [img] });
    (dt as unknown as { items: unknown[] }).items = [
      { kind: "file", getAsFile: () => file("image.png", "image/png") },
      { kind: "file", getAsFile: () => other },
      { kind: "string", getAsFile: () => null },
    ];
    const s = snapshotClipboard(dt)!;
    expect(s.files.map((f) => f.file)).toEqual([img, other]);
  });
});
