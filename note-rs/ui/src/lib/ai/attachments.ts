// Pièces jointes du panneau Assistant (1.5.0, décisions « Pièces jointes dans
// le panneau Assistant »). Interface reprise d'Orchestrator
// (`src/lib/components/attachments.ts`) : cartes au-dessus de la saisie, long
// texte collé qui devient une pièce, fichier texte envoyé en bloc.
//
// - Types : images png, jpeg, gif, webp (bmp, avif ré-encodés ; SVG refusé),
//   fichiers texte / code (UTF-8), PDF. Le reste : refus avec message.
// - Plafonds : MAX_ATTACHMENTS pièces, MAX_TOTAL_BYTES au total par message
//   (octets réellement envoyés, après réduction des images).
// - Images réduites automatiquement : grand côté IMAGE_MAX_SIDE px,
//   `createImageBitmap` + `OffscreenCanvas`, ré-encodage JPEG, ou PNG si
//   l'image a de la transparence. Le contenu n'est jamais injecté dans le DOM :
//   seule la miniature (URL `data:` produite ici, la CSP refuse `blob:`)
//   s'affiche dans une `<img>`.
// - Rien sur disque : les octets restent en mémoire jusqu'à l'envoi, puis
//   l'historique ne garde qu'une mention (`mention`).
//
// Ce module est pur (aucun état) ; l'état des pièces en attente est dans le
// service (`AiService.attachments`).

import type { AiAttachment, AiAttachmentKind, AiAttachmentRef } from "$bindings";

// --------------------------------------------------------------- constantes

/** Pièces par message au plus. */
export const MAX_ATTACHMENTS = 5;
/** Total des pièces d'un message (octets envoyés). */
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
/** Grand côté d'une image envoyée (px). */
export const IMAGE_MAX_SIDE = 1568;
/** Image gardée telle quelle au plus (au-delà : ré-encodée, même petite). */
export const IMAGE_KEEP_BYTES = 3_500_000;
/** Image envoyée au plus après réduction (≈ 5 Mo une fois en base64). */
export const IMAGE_MAX_BYTES = 3_750_000;
/** Fichier image lu au plus avant réduction (décodage en mémoire). */
export const IMAGE_SOURCE_MAX_BYTES = 64 * 1024 * 1024;
/** Grand côté de la miniature (px, deux fois la taille affichée). */
export const THUMB_SIDE = 96;
/** Fichier ou texte collé : caractères au plus (= limite de Rust). */
export const MAX_TEXT_CHARS = 100_000;
/** Qualité JPEG des images ré-encodées. */
export const JPEG_QUALITY = 0.85;
/** Texte collé à partir duquel il devient une pièce (comme Orchestrator). */
export const LONG_PASTE_CHARS = 1000;
export const LONG_PASTE_LINES = 10;

// -------------------------------------------------------------------- types

export type { AiAttachmentKind };

/** Pièce prête à partir (ou en cours de préparation : `ready === false`). */
export interface AiPendingAttachment {
  /** Identifiant local (clé de liste). */
  id: string;
  kind: AiAttachmentKind;
  /** Nom affiché (fichier, ou « Texte collé 1 »). */
  name: string;
  /** Type MIME envoyé (`image/jpeg`, `application/pdf`, `text/plain`…). */
  mediaType: string;
  /** Image / PDF : base64 ; texte : le texte. Vide tant que `ready` est faux. */
  data: string;
  /** Octets envoyés (après réduction ; texte : UTF-8). */
  bytes: number;
  /** Ligne grise de la carte (« image · 1568 × 1176 · 312 Ko »). */
  meta: string;
  /** Miniature : URL `data:image/…` (images), sinon null. */
  thumb: string | null;
  /** Début du texte (cartes de texte), sinon null. */
  preview: string | null;
  /** Dimensions envoyées (images). */
  width?: number;
  height?: number;
  /** Préparation terminée (image réduite, fichier lu). */
  ready: boolean;
}

/** Ce qui reste d'une pièce dans la conversation après l'envoi (jamais le contenu). */
export interface AiAttachmentMention {
  kind: AiAttachmentKind;
  name: string;
  /** Miniature affichée dans la bulle de la question (images). */
  thumb: string | null;
}

/** Pièce telle qu'envoyée avec la question (`AiAttachment` du contrat : base64, texte compris). */
export type AiAttachmentPayload = AiAttachment;

/** Fichier à joindre, lu par l'appelant (`File`) ou par Rust (dépôt, « Joindre »). */
export interface AttachSource {
  name: string;
  /** Type MIME annoncé (souvent vide pour du code sous Windows). */
  type: string;
  size: number;
  /** Lecture des octets (une seule fois, après validation du type). */
  read(): Promise<Uint8Array>;
}

/** Décision sur un type de fichier. */
export type Classified =
  | { ok: true; kind: AiAttachmentKind; mediaType: string; reencode: boolean }
  | { ok: false; message: string };

// ------------------------------------------------------------------ messages

export const MSG = {
  tooMany: `${MAX_ATTACHMENTS} pièces jointes au plus par message.`,
  tooHeavy: "Pièces jointes trop lourdes : 20 Mo au plus par message.",
  svg: (n: string) => `« ${n} » : les images SVG ne sont pas acceptées.`,
  unknown: (n: string) => `« ${n} » : type de fichier non pris en charge (images, PDF ou fichiers texte).`,
  badImage: (n: string) => `« ${n} » : image illisible.`,
  imageTooLarge: (n: string) => `« ${n} » : image trop lourde.`,
  badText: (n: string) => `« ${n} » : fichier texte illisible (UTF-8 attendu).`,
  longText: (n: string) => `« ${n} » : texte trop long (100 000 caractères au plus).`,
  badPdf: (n: string) => `« ${n} » : PDF illisible.`,
  unreadable: (n: string) => `« ${n} » : fichier illisible.`,
} as const;

// ------------------------------------------------------------ classification

const IMAGE_DIRECT: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const IMAGE_REENCODE: Record<string, string> = { bmp: "image/bmp", avif: "image/avif" };
const IMAGE_MIME_DIRECT = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const IMAGE_MIME_REENCODE = new Set(["image/bmp", "image/x-ms-bmp", "image/avif"]);

/** Extensions de fichiers texte et code reconnues. */
const TEXT_EXT = new Set(
  (
    "txt text md markdown mdx csv tsv json jsonc json5 ndjson yaml yml toml ini cfg conf log xml html htm xhtml css scss sass less " +
    "js mjs cjs ts mts cts tsx jsx svelte vue astro py pyi rb rs go java kt kts scala groovy gradle c h cpp hpp cc cxx hh cs fs fsx vb " +
    "ps1 psm1 psd1 sh bash zsh fish bat cmd sql php swift m mm r lua pl pm dart ex exs erl hs ml clj elm zig nim jl " +
    "tex bib rst adoc org properties editorconfig gitignore gitattributes dockerfile makefile cmake proto graphql gql " +
    "diff patch srt vtt rtf csproj sln slnx props targets xaml resx plist"
  ).split(" "),
);
/** Fichiers texte sans extension reconnus par leur nom. */
const TEXT_NAMES = new Set(["dockerfile", "makefile", "readme", "license", "licence", "changelog", "authors", "notice", "copying"]);
const TEXT_MIME = /^(text\/[\w.+-]+|application\/(json|ld\+json|xml|javascript|ecmascript|x-javascript|typescript|x-typescript|x-sh|x-shellscript|x-yaml|yaml|toml|sql|x-sql|graphql|x-httpd-php|x-python|x-ruby|x-perl|rtf))$/i;

function extOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(i + 1).toLowerCase() : i === 0 ? base.slice(1).toLowerCase() : "";
}

/** Type d'un fichier d'après son nom et son type MIME (extension d'abord : Windows annonce mal le code). */
export function classify(name: string, type: string): Classified {
  const ext = extOf(name);
  const mime = (type || "").toLowerCase().split(";")[0].trim();
  if (ext === "svg" || ext === "svgz" || mime.includes("svg")) return { ok: false, message: MSG.svg(name) };
  if (IMAGE_DIRECT[ext]) return { ok: true, kind: "image", mediaType: IMAGE_DIRECT[ext], reencode: false };
  if (IMAGE_REENCODE[ext]) return { ok: true, kind: "image", mediaType: IMAGE_REENCODE[ext], reencode: true };
  if (ext === "pdf") return { ok: true, kind: "pdf", mediaType: "application/pdf", reencode: false };
  if (TEXT_EXT.has(ext)) return { ok: true, kind: "text", mediaType: "text/plain", reencode: false };
  // Extension inconnue ou absente : le type MIME décide.
  if (IMAGE_MIME_DIRECT.has(mime)) return { ok: true, kind: "image", mediaType: mime, reencode: false };
  if (IMAGE_MIME_REENCODE.has(mime)) return { ok: true, kind: "image", mediaType: mime === "image/avif" ? mime : "image/bmp", reencode: true };
  if (mime === "application/pdf") return { ok: true, kind: "pdf", mediaType: mime, reencode: false };
  if (TEXT_MIME.test(mime)) return { ok: true, kind: "text", mediaType: "text/plain", reencode: false };
  if (!ext && TEXT_NAMES.has((name.split(/[\\/]/).pop() ?? "").toLowerCase())) return { ok: true, kind: "text", mediaType: "text/plain", reencode: false };
  return { ok: false, message: MSG.unknown(name) };
}

// ------------------------------------------------------------------ outils

/** Nombre de lignes d'un texte (fin de ligne finale ignorée). */
export function lineCount(text: string): number {
  if (text.length === 0) return 0;
  return text.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

/** Texte collé assez long pour devenir une pièce jointe. */
export function isLongPaste(text: string): boolean {
  return text.length >= LONG_PASTE_CHARS || lineCount(text) >= LONG_PASTE_LINES;
}

/** Taille lisible en français (« 312 Ko », « 1,4 Mo »). */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} Ko`;
  return `${(n / (1024 * 1024)).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} Mo`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n > 1 ? "s" : ""}`;
}

/** Dimensions ramenées dans un carré de `max` px (proportions gardées, jamais agrandies). */
export function fitWithin(width: number, height: number, max: number): { width: number; height: number } {
  const big = Math.max(width, height);
  if (big <= max) return { width, height };
  const k = max / big;
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** base64 ⇒ octets. */
export function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Octets décodés d'une chaîne base64 (sans la décoder). */
export function base64Size(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

/** Octets ⇒ base64 (par morceaux : pas de pile d'arguments géante). */
export function toBase64(bytes: Uint8Array): string {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  return btoa(s);
}

/** Taille UTF-8 d'un texte. */
export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Total des octets envoyés. */
export function totalBytes(list: readonly Pick<AiPendingAttachment, "bytes">[]): number {
  return list.reduce((s, a) => s + a.bytes, 0);
}

function localId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Début d'un texte pour la carte (6 lignes, 400 caractères). */
function previewOf(text: string): string {
  return text.split(/\r?\n/).slice(0, 6).join("\n").slice(0, 400);
}

// ------------------------------------------------------------------ images

/** Image décodée (`ImageBitmap` en vrai). */
export interface DecodedImage {
  width: number;
  height: number;
  close(): void;
}

/**
 * Opérations d'image, remplaçables en test (jsdom n'a ni `createImageBitmap`
 * ni `OffscreenCanvas`).
 */
export interface ImageCodec {
  decode(blob: Blob): Promise<DecodedImage>;
  /**
   * Dessine `img` à `width` × `height` puis encode. `type` absent : PNG si
   * l'image dessinée a de la transparence, sinon JPEG. Rend les octets et le
   * type choisi.
   */
  encode(img: DecodedImage, width: number, height: number, type?: "image/png" | "image/jpeg"): Promise<{ bytes: Uint8Array; type: "image/png" | "image/jpeg" }>;
}

/** Codec du navigateur : `createImageBitmap` + `OffscreenCanvas`, jamais de DOM. */
export const browserCodec: ImageCodec = {
  async decode(blob) {
    if (typeof createImageBitmap !== "function") throw new Error("createImageBitmap indisponible");
    return createImageBitmap(blob);
  },
  async encode(img, width, height, type) {
    if (typeof OffscreenCanvas !== "function") throw new Error("OffscreenCanvas indisponible");
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("contexte 2d indisponible");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img as unknown as CanvasImageSource, 0, 0, width, height);
    let out = type;
    if (!out) out = hasAlpha(ctx.getImageData(0, 0, width, height).data) ? "image/png" : "image/jpeg";
    const blob = await canvas.convertToBlob(out === "image/jpeg" ? { type: out, quality: JPEG_QUALITY } : { type: out });
    return { bytes: new Uint8Array(await blob.arrayBuffer()), type: out };
  },
};

/** Un pixel au moins n'est pas opaque. */
export function hasAlpha(rgba: Uint8ClampedArray): boolean {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return true;
  return false;
}

/**
 * Type d'une image d'après sa signature (le nom peut mentir : un « .png » qui
 * est un JPEG serait refusé par Rust). `null` : signature inconnue.
 */
export function sniffImage(b: Uint8Array): string | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, k) => b[i + k] === x);
  const ascii = (i: number, t: string) => at(i, ...Array.from(t, (c) => c.charCodeAt(0)));
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(0, "BM")) return "image/bmp";
  if (ascii(4, "ftypavif") || ascii(4, "ftypavis")) return "image/avif";
  return null;
}

/** Image prête : octets envoyés, type, dimensions, miniature. */
export interface PreparedImage {
  bytes: Uint8Array;
  mediaType: string;
  width: number;
  height: number;
  thumb: string;
}

/**
 * Réduit une image : grand côté ≤ IMAGE_MAX_SIDE, ré-encodée (JPEG, PNG si
 * transparence) si elle est trop grande, trop lourde ou d'un format à
 * convertir (bmp, avif) ; sinon les octets d'origine (GIF animé gardé).
 * Lève une `Error` dont le message est à afficher.
 */
export async function prepareImage(name: string, bytes: Uint8Array, mediaType: string, reencode: boolean, codec: ImageCodec = browserCodec): Promise<PreparedImage> {
  // La signature fait foi ; inconnue ou à convertir : ré-encodée.
  const sniffed = sniffImage(bytes);
  if (sniffed) mediaType = sniffed;
  if (!sniffed || !IMAGE_MIME_DIRECT.has(sniffed)) reencode = true;
  let img: DecodedImage;
  try {
    img = await codec.decode(new Blob([bytes as BlobPart], { type: mediaType }));
  } catch {
    throw new Error(MSG.badImage(name));
  }
  try {
    if (!(img.width > 0 && img.height > 0)) throw new Error(MSG.badImage(name));
    const fit = fitWithin(img.width, img.height, IMAGE_MAX_SIDE);
    const resize = fit.width !== img.width || fit.height !== img.height;
    let out = { bytes, type: mediaType };
    if (reencode || resize || bytes.length > IMAGE_KEEP_BYTES) {
      const enc = await codec.encode(img, fit.width, fit.height);
      out = enc;
      // Encore trop lourde en PNG (photo avec transparence) : JPEG.
      if (enc.bytes.length > IMAGE_MAX_BYTES && enc.type === "image/png") out = await codec.encode(img, fit.width, fit.height, "image/jpeg");
    }
    if (out.bytes.length > IMAGE_MAX_BYTES) throw new Error(MSG.imageTooLarge(name));
    const t = fitWithin(img.width, img.height, THUMB_SIDE);
    const th = await codec.encode(img, t.width, t.height);
    return { bytes: out.bytes, mediaType: out.type, width: fit.width, height: fit.height, thumb: `data:${th.type};base64,${toBase64(th.bytes)}` };
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("«")) throw e;
    throw new Error(MSG.badImage(name));
  } finally {
    try {
      img.close();
    } catch {
      /* déjà fermée */
    }
  }
}

// -------------------------------------------------------------- préparation

/** Carte d'une pièce en préparation (affichée aussitôt, remplie ensuite). */
export function placeholder(name: string, kind: AiAttachmentKind, mediaType: string): AiPendingAttachment {
  return { id: localId(), kind, name, mediaType, data: "", bytes: 0, meta: "préparation…", thumb: null, preview: null, ready: false };
}

/** Pièce « texte collé » (long collage dans le champ). */
export function pastedText(text: string, taken: readonly Pick<AiPendingAttachment, "name">[]): AiPendingAttachment {
  const names = new Set(taken.map((a) => a.name));
  let n = 1;
  while (names.has(`Texte collé ${n}`)) n++;
  return {
    id: localId(),
    kind: "text",
    name: `Texte collé ${n}`,
    mediaType: "text/plain",
    data: text,
    bytes: utf8Bytes(text),
    meta: `texte collé · ${plural(lineCount(text), "ligne")}`,
    thumb: null,
    preview: previewOf(text),
    ready: true,
  };
}

/**
 * Lit et prépare un fichier déjà classé. Lève une `Error` dont le message est
 * à afficher (illisible, image trop lourde…).
 */
export async function prepareFile(src: AttachSource, c: Extract<Classified, { ok: true }>, codec: ImageCodec = browserCodec): Promise<Omit<AiPendingAttachment, "id">> {
  if (c.kind === "image" && src.size > IMAGE_SOURCE_MAX_BYTES) throw new Error(MSG.imageTooLarge(src.name));
  if (c.kind !== "image" && src.size > MAX_TOTAL_BYTES) throw new Error(MSG.tooHeavy);
  let bytes: Uint8Array;
  try {
    bytes = await src.read();
  } catch {
    throw new Error(MSG.unreadable(src.name));
  }
  const base = { name: src.name, kind: c.kind, ready: true } as const;
  if (c.kind === "image") {
    const img = await prepareImage(src.name, bytes, c.mediaType, c.reencode, codec);
    return {
      ...base,
      mediaType: img.mediaType,
      data: toBase64(img.bytes),
      bytes: img.bytes.length,
      meta: `image · ${img.width} × ${img.height} · ${formatBytes(img.bytes.length)}`,
      thumb: img.thumb,
      preview: null,
      width: img.width,
      height: img.height,
    };
  }
  if (c.kind === "pdf") {
    // Signature « %PDF- » au début (quelques octets parasites tolérés).
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
    if (!head.includes("%PDF-")) throw new Error(MSG.badPdf(src.name));
    return { ...base, mediaType: "application/pdf", data: toBase64(bytes), bytes: bytes.length, meta: `PDF · ${formatBytes(bytes.length)}`, thumb: null, preview: null };
  }
  let text: string;
  try {
    if (bytes.subarray(0, 8192).includes(0)) throw new Error("binaire");
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/, "");
  } catch {
    throw new Error(MSG.badText(src.name));
  }
  if (text.length > MAX_TEXT_CHARS) throw new Error(MSG.longText(src.name));
  return {
    ...base,
    mediaType: "text/plain",
    data: text,
    bytes: bytes.length,
    meta: `fichier · ${plural(lineCount(text), "ligne")}`,
    thumb: null,
    preview: previewOf(text),
  };
}

/** Source lue dans le navigateur (`File` collé, déposé ou choisi). */
export function fileSource(f: File): AttachSource {
  return {
    name: f.name || "image",
    type: f.type,
    size: f.size,
    read: async () => new Uint8Array(await f.arrayBuffer()),
  };
}

/** Image collée sans nom utile (capture d'écran : « image.png ») ⇒ « Image collée n.ext ». */
export function pastedImageName(name: string, type: string, taken: readonly Pick<AiPendingAttachment, "name">[]): string {
  if (name && !/^image\.[a-z0-9]+$/i.test(name)) return name;
  const ext = (/^image\/([a-z0-9]+)/i.exec(type)?.[1] ?? extOf(name) ?? "png").toLowerCase().replace("jpeg", "jpg");
  const names = new Set(taken.map((a) => a.name));
  let n = 1;
  while (names.has(`Image collée ${n}.${ext}`)) n++;
  return `Image collée ${n}.${ext}`;
}

// -------------------------------------------------------- envoi, historique

/** Pièces envoyées avec la question (texte encodé en base64 UTF-8, comme le reste). */
export function payloadOf(list: readonly AiPendingAttachment[]): AiAttachmentPayload[] {
  return list
    .filter((a) => a.ready)
    .map((a) => ({ name: a.name, mime: a.mediaType, kind: a.kind, data: a.kind === "text" ? toBase64(new TextEncoder().encode(a.data)) : a.data }));
}

/** Pièce lue par Rust (dépôt, « Joindre ») : source à préparer comme un fichier de la page. */
export function wireSource(a: Pick<AiAttachmentPayload, "name" | "mime" | "data">): AttachSource {
  return { name: a.name, type: a.mime, size: base64Size(a.data), read: async () => fromBase64(a.data) };
}

/** Mention gardée dans la conversation (jamais le contenu). */
export function mentionOf(a: AiPendingAttachment): AiAttachmentMention {
  return { kind: a.kind, name: a.name, thumb: a.kind === "image" ? a.thumb : null };
}

/** Mention envoyée dans l'historique (= `AiAttachmentRef` : Rust écrit la ligne « [image jointe : nom] »). */
export function refOf(m: Pick<AiAttachmentMention, "kind" | "name">): AiAttachmentRef {
  return { name: m.name, kind: m.kind };
}

/** Texte de la mention (« [image jointe : nom] » / « [fichier joint : nom] »), comme Rust l'écrit. */
export function mentionText(m: Pick<AiAttachmentMention, "kind" | "name">): string {
  return m.kind === "image" ? `[image jointe : ${m.name}]` : `[fichier joint : ${m.name}]`;
}

/** Libellé accessible d'une carte (« Image : capture.png, image · 1568 × 1176 · 312 Ko »). */
export function cardLabel(a: Pick<AiPendingAttachment, "kind" | "name" | "meta">): string {
  const k = a.kind === "image" ? "Image" : a.kind === "pdf" ? "PDF" : "Fichier texte";
  return `${k} : ${a.name}, ${a.meta}`;
}
