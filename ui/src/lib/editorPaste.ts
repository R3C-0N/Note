// Collage (Ctrl+V) de fichiers et d'images dans l'éditeur (décisions du
// 27/11/2026, section 8) : analyse PURE d'un instantané du presse-papiers.
// Aucun appel Tauri, aucun toast ici : le plan est exécuté par l'app
// (`EditorOptions.onPasteFiles`, voir le contrat dans `markdown/editor.ts`).
//
// Mesures WebView2 (étape 0) :
// - fichiers copiés dans l'Explorateur : `types = ["Files"]`, `File` avec chemin
//   ⇒ transport par chemin (`note-drop:<id>` puis `attachFiles`) ;
// - image en pixels (capture, Paint, « Copier l'image ») : un `File`
//   « image.png » en mémoire, SANS chemin : `postMessageWithAdditionalObjects`
//   lève `TypeError … not a file on the disk` ⇒ canal d'octets (`pasteImage`) ;
// - `text/html` lisible, en-tête `SourceURL` inaccessible ;
// - `clipboardData` n'est lisible que pendant l'événement : l'instantané
//   (`snapshotClipboard`) est pris de façon synchrone, avant tout `await`.
//
// Le HTML collé peut peser plusieurs Mo (images `data:`) : tout le parcours
// est linéaire (recherches `indexOf` / regex sans retour arrière, aucune
// balise non fermée ne fait relire la suite), et rien n'est décodé avant la
// décision de l'app (`DataImage.decode`).

/** Au-delà, confirmation avant d'envoyer un contenu sans chemin (= `CONFIRM_PASTE_BYTES` de `pasteTransport.ts`). */
export const CONFIRM_PASTE_BYTES = 50 * 1024 * 1024;
/** Refusé par Rust au-delà, par image (= `MAX_PASTE_BYTES` de `pasteTransport.ts`). */
export const MAX_PASTE_BYTES = 256 * 1024 * 1024;
/** Une image `data:` du HTML au plus (au-delà : `tooLarge`). */
export const MAX_DATA_IMAGE_BYTES = 50 * 1024 * 1024;
/** Cumul des images `data:` d'un collage au plus (au-delà : `tooLarge`). */
export const MAX_DATA_TOTAL_BYTES = 256 * 1024 * 1024;
/** Adresses par appel de `downloadImages` au plus (`MAX_DOWNLOAD_URLS`, `src-tauri/src/download.rs`). */
export const MAX_DOWNLOAD_URLS = 50;
/** Dépôts en attente côté Rust au plus (`MAX_PENDING_DROPS`, `src-tauri/src/drops.rs`). */
export const MAX_PENDING_DROPS = 16;
/** Image `data:` plus petite : image de substitution (« lazy-load », pixel). */
export const PLACEHOLDER_BYTES = 100;
/** `width` / `height` au plus : icône décorative. */
export const DECORATIVE_PX = 16;
/** Taille « petite » pour `role="presentation"` / `alt=""`. */
export const SMALL_PX = 64;
/** Début du HTML examiné pour reconnaître Office (`isOfficeHtml`). */
export const OFFICE_SNIFF_CHARS = 16 * 1024;

/** Fichier du presse-papiers, lu pendant l'événement. */
export interface PasteFile {
  name: string;
  type: string;
  size: number;
  file: File;
}

/** Instantané synchrone du presse-papiers (`snapshotClipboard`). */
export interface ClipboardSnapshot {
  types: readonly string[];
  files: readonly PasteFile[];
  /** `text/plain` (repli : `text/uri-list`), ce que CodeMirror collerait. */
  text: string;
  /** `text/html`, vide s'il n'y en a pas. */
  html: string;
}

/** Image web d'une sélection (`<img src="https://…">`), à télécharger après confirmation. */
export interface RemoteImage {
  url: string;
  /** Hôte en minuscules (sans port), cité dans la confirmation. */
  host: string;
}

/**
 * Image incluse dans le HTML (`<img src="data:…;base64,…">`). Rien n'est
 * décodé à l'analyse : la chaîne base64 (capturée pendant l'événement, elle
 * ne dépend plus du presse-papiers) est gardée, et `decode()` alloue les
 * octets quand l'app les envoie, APRÈS confirmation éventuelle.
 */
export interface DataImage {
  mime: string;
  /** Taille décodée, calculée d'après la longueur base64. */
  size: number;
  /** Octets de l'image (décodage à chaque appel). */
  decode(): Uint8Array;
}

/**
 * Élément écarté. À signaler (toast) : voir `NOTIFIED_REASONS`. Silencieux :
 * `officeRender`, `duplicateOfFile`, `decorative`, `placeholder`,
 * `unreachableImage`.
 */
export type IgnoredReason =
  /** Capture de la sélection ajoutée par Word / Excel / Outlook / PowerPoint / LibreOffice. */
  | "officeRender"
  /** `<img src="file:///…">` (Word : `msohtmlclip`) : pas importé en v1. */
  | "localFileImage"
  /** SVG, ou `data:` qui n'est pas une image en base64 lisible. */
  | "unsupportedImage"
  /**
   * Adresse injoignable hors de son application : `cid:` (Outlook), adresse
   * relative, `blob:`, autre schéma. Silencieux : une signature Outlook ou un
   * document Word en contient à chaque collage.
   */
  | "unreachableImage"
  /** Image `data:` de plus de 50 Mo, cumul `data:` de plus de 256 Mo, fichier sans chemin de plus de 256 Mo. */
  | "tooLarge"
  /** Au-delà de 50 images web (limite de `downloadImages`). */
  | "tooManyRemote"
  /** Au-delà de 16 envois par chemin (`splitByPath`, limite des dépôts en attente). */
  | "tooManyFiles"
  /** « Copier l'image » : l'`<img>` du HTML est l'image déjà fournie en pixels. */
  | "duplicateOfFile"
  /** Icône, emoji, pixel de suivi, image masquée (`isDecorative`). */
  | "decorative"
  /** Image de substitution d'un chargement différé (`data:` de moins de 100 octets). */
  | "placeholder"
  /** Fichier sans chemin qui n'est pas une image (`settleUnpathed`). */
  | "notAnImage";

export interface Ignored {
  reason: IgnoredReason;
  /** Adresse (tronquée), nom de fichier ou type, pour le message. */
  detail?: string;
}

/** Raisons d'un élément écarté à signaler à l'utilisateur. */
export const NOTIFIED_REASONS: ReadonlySet<IgnoredReason> = new Set<IgnoredReason>([
  "localFileImage",
  "unsupportedImage",
  "tooLarge",
  "tooManyRemote",
  "tooManyFiles",
  "notAnImage",
]);

/** Plan d'un collage. */
export interface PastePlan {
  /** Le presse-papiers a du texte : CodeMirror le colle, les liens viennent après. */
  letTextThrough: boolean;
  /** Fichiers à essayer d'abord par chemin (`splitByPath`), dans l'ordre du presse-papiers. */
  files: File[];
  /**
   * Fichiers images qui passeront par le canal d'octets s'ils n'ont pas de
   * chemin. Avant `settleUnpathed` : toutes les images de `files` (cas le pire) ;
   * après : seulement celles qui n'avaient pas de chemin.
   */
  images: File[];
  /** Images web à télécharger après confirmation (sans doublon, 50 au plus). */
  remoteImages: RemoteImage[];
  /** Images `data:`, à décoder (`decode()`) puis envoyer par le canal d'octets. */
  dataImages: DataImage[];
  /**
   * Ordre du HTML entre `dataImages` et `remoteImages` : `htmlOrder[k]` dit
   * d'où vient la k-ième image retenue (liens insérés dans cet ordre).
   */
  htmlOrder: ("data" | "remote")[];
  /**
   * Rang, parmi les `<img src>` du HTML (dans l'ordre), de chaque image
   * retenue (`htmlIndex[k]` pour `htmlOrder[k]`) : le collage formaté place
   * son lien à l'endroit de cette `<img>` (`markdown/htmlPaste.ts`). Absent :
   * plan construit à la main.
   */
  htmlIndex?: number[];
  /** Nombre d'`<img src>` du HTML (accord avec le compte de `htmlToMarkdown`). */
  htmlImgCount?: number;
  ignored: Ignored[];
  /** Contenu sans chemin au-delà de 50 Mo : confirmer, puis `pasteImage(…, true)`. */
  needsConfirmLarge: boolean;
  /** Octets sans chemin : `images` + `dataImages`. */
  totalUnpathedBytes: number;
}

// ------------------------------------------------------------ instantané

/**
 * Lit le presse-papiers d'un événement `paste`, de façon SYNCHRONE (il n'est
 * plus lisible après l'événement). Fichiers : `files`, complétés par
 * `items` (`getAsFile`) ; doublons (même nom, taille et type) retirés, car
 * `getAsFile` rend un nouvel objet pour le même fichier. `null` : pas de
 * `clipboardData`.
 */
export function snapshotClipboard(dt: DataTransfer | null | undefined): ClipboardSnapshot | null {
  if (!dt) return null;
  const types = Array.from(dt.types ?? []);
  const list: File[] = [];
  const keys = new Set<string>();
  const add = (f: File | null | undefined) => {
    if (!f) return;
    const key = `${f.name}\u0000${f.size}\u0000${f.type}`;
    if (keys.has(key)) return;
    keys.add(key);
    list.push(f);
  };
  for (const f of Array.from(dt.files ?? [])) add(f);
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind !== "file") continue;
    try {
      add(item.getAsFile());
    } catch {
      // Élément illisible : ignoré.
    }
  }
  const files = list.map((file) => ({ name: file.name, type: file.type, size: file.size, file }));
  const get = (t: string) => {
    try {
      return dt.getData(t) ?? "";
    } catch {
      return "";
    }
  };
  const text = get("text/plain") || get("text/uri-list");
  const html = types.includes("text/html") ? get("text/html") : "";
  return { types, files, text, html };
}

// ------------------------------------------------------------ HTML (linéaire)

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;
const IMAGE_MIME = /^image\/(png|jpeg|gif|webp|bmp|avif|x-ms-bmp)$/i;

const isSvg = (f: { name: string; type: string }) => /svg/i.test(f.type) || /\.svg$/i.test(f.name);

/** Image acceptée par le canal d'octets (liste de `sniff_image` ; SVG refusé). */
export function isPastableImage(f: { name: string; type: string }): boolean {
  if (isSvg(f)) return false;
  return IMAGE_MIME.test(f.type) || IMAGE_EXT.test(f.name);
}

/**
 * HTML produit par Word, Excel, Outlook, PowerPoint ou LibreOffice. Seuls
 * les 16 premiers Ko sont lus : espaces de noms, `<meta>` et styles `mso-`
 * sont dans l'en-tête.
 */
export function isOfficeHtml(html: string): boolean {
  const head = html.length > OFFICE_SNIFF_CHARS ? html.slice(0, OFFICE_SNIFF_CHARS) : html;
  if (/urn:schemas-microsoft-com:office/i.test(head)) return true;
  if (/[\s;"'{]mso-[a-z]/i.test(head)) return true;
  for (const m of head.matchAll(/<meta\b[^<>]*>/gi)) {
    const tag = m[0];
    if (/ProgId/i.test(tag) && /(Word\.Document|Excel\.Sheet|PowerPoint\.Slide|OneNote)/i.test(tag)) return true;
    if (/name\s*=\s*["']?Generator/i.test(tag) && /(Microsoft|LibreOffice|OpenOffice)/i.test(tag)) return true;
  }
  return false;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z]{1,10});/gi, (all, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

/**
 * Fin (après `>`) d'une balise ouverte en `from`, guillemets d'attributs
 * respectés ; `-1` si elle n'est pas fermée (la suite du HTML est alors dans
 * un attribut : inutile de chercher d'autres balises).
 */
function tagEnd(html: string, from: number): number {
  let quote = "";
  for (let i = from; i < html.length; i++) {
    const c = html[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return i + 1;
  }
  return -1;
}

const NOISE_OPEN = /<!--|<(style|script|noscript|head|title|template)\b/gi;

/**
 * HTML sans commentaires ni `<style>`, `<script>`, `<noscript>`, `<head>`,
 * `<title>`, `<template>`. Linéaire : commentaire non fermé ⇒ la suite est
 * un commentaire ; élément non fermé ⇒ seule sa balise ouvrante est retirée,
 * et ce nom n'est plus cherché (aucune fermeture plus loin).
 */
export function stripNoise(html: string): string {
  let out = "";
  let last = 0;
  const unclosed = new Set<string>();
  NOISE_OPEN.lastIndex = 0;
  for (let m = NOISE_OPEN.exec(html); m; m = NOISE_OPEN.exec(html)) {
    const start = m.index;
    if (m[0] === "<!--") {
      const end = html.indexOf("-->", start + 4);
      out += html.slice(last, start);
      if (end < 0) return out;
      last = end + 3;
      NOISE_OPEN.lastIndex = last;
      continue;
    }
    const name = m[1].toLowerCase();
    const openEnd = tagEnd(html, start + m[0].length);
    if (openEnd < 0) break;
    let end = -1;
    if (!unclosed.has(name)) {
      const close = new RegExp(`</${name}\\s*>`, "gi");
      close.lastIndex = openEnd;
      const c = close.exec(html);
      if (c) end = c.index + c[0].length;
      else unclosed.add(name);
    }
    out += html.slice(last, start);
    last = end < 0 ? openEnd : end;
    NOISE_OPEN.lastIndex = last;
  }
  return out + html.slice(last);
}

/** Attributs d'une balise (noms en minuscules, valeurs aux entités décodées). */
function attributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const body = tag.replace(/^<[a-z]+/i, "").replace(/\/?>$/, "");
  for (const m of body.matchAll(re)) {
    const name = m[1].toLowerCase();
    if (!attrs.has(name)) attrs.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return attrs;
}

/** `<img>` du HTML, dans l'ordre : attributs. */
export function imageTags(html: string): Map<string, string>[] {
  const out: Map<string, string>[] = [];
  const open = /<img(?=[\s/>])/gi;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const end = tagEnd(html, m.index + 4);
    if (end < 0) break;
    out.push(attributes(html.slice(m.index, end)));
    open.lastIndex = end;
  }
  return out;
}

/** Adresses des `<img src>` du HTML, dans l'ordre (entités décodées, espaces retirés). */
export function imageSources(html: string): string[] {
  if (!/<img\b/i.test(html)) return [];
  return imageTags(stripNoise(html))
    .map((a) => (a.get("src") ?? "").trim())
    .filter((s) => s !== "");
}

/** Le HTML n'a aucun texte visible (seulement des balises, dont des `<img>`). */
function hasNoVisibleText(html: string): boolean {
  const clean = stripNoise(html);
  let i = 0;
  while (i < clean.length) {
    const lt = clean.indexOf("<", i);
    const chunk = clean.slice(i, lt < 0 ? clean.length : lt);
    if (decodeEntities(chunk).replace(/[\s ​]/g, "") !== "") return false;
    if (lt < 0) return true;
    const end = tagEnd(clean, lt + 1);
    if (end < 0) return true;
    i = end;
  }
  return true;
}

/** Dimension en pixels (`width="16"`, `width="16px"` ou `style="width: 16px"`), sinon `null`. */
function dimension(attrs: Map<string, string>, name: "width" | "height"): number | null {
  const v = attrs.get(name);
  const fromAttr = v !== undefined ? /^\s*(\d+(?:\.\d+)?)\s*(px)?\s*$/i.exec(v) : null;
  if (fromAttr) return Number(fromAttr[1]);
  const style = attrs.get("style") ?? "";
  const s = new RegExp(`(?:^|[;\\s])${name}\\s*:\\s*(\\d+(?:\\.\\d+)?)px`, "i").exec(style);
  return s ? Number(s[1]) : null;
}

/**
 * Image décorative, ignorée en silence (pas de « Télécharger N images ? »
 * pour des icônes) : `width` ou `height` ≤ 16 px ; classe « emoji » ;
 * `aria-hidden="true"` ; `role="presentation"` ou `alt=""` avec une taille
 * ≤ 64 px ; style `display:none` ou `visibility:hidden`.
 */
export function isDecorative(attrs: Map<string, string>): boolean {
  const w = dimension(attrs, "width");
  const h = dimension(attrs, "height");
  if ((w !== null && w <= DECORATIVE_PX) || (h !== null && h <= DECORATIVE_PX)) return true;
  if (/emoji/i.test(attrs.get("class") ?? "")) return true;
  if ((attrs.get("aria-hidden") ?? "").trim().toLowerCase() === "true") return true;
  const small = (w !== null && w <= SMALL_PX) || (h !== null && h <= SMALL_PX);
  const presentational = (attrs.get("role") ?? "").trim().toLowerCase() === "presentation" || attrs.get("alt") === "";
  if (presentational && small) return true;
  const style = (attrs.get("style") ?? "").replace(/\s+/g, "").toLowerCase();
  return style.includes("display:none") || style.includes("visibility:hidden");
}

/** Hôte d'une adresse `http(s)` sans identifiants, sinon `null`. */
function webHost(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || !u.hostname) return null;
  return u.hostname.toLowerCase();
}

const short = (s: string) => (s.length > 200 ? `${s.slice(0, 200)}…` : s);

type DataParse = { ok: DataImage } | { ignored: Ignored };

/**
 * Analyse `data:image/…;base64,…` SANS décoder : type, forme du base64 et
 * taille décodée (d'après la longueur, espaces exclus). Au-delà de `max` :
 * `tooLarge`. Le décodage (allocation des octets) n'a lieu qu'à `decode()`.
 */
export function parseDataImage(src: string, max = MAX_DATA_IMAGE_BYTES): DataParse {
  const comma = src.indexOf(",");
  const header = comma < 0 ? "" : src.slice(5, comma);
  const params = header.split(";").map((p) => p.trim());
  const mime = (params[0] || "").toLowerCase();
  if (!/^data:/i.test(src) || comma < 0 || !params.slice(1).some((p) => p.toLowerCase() === "base64") || !IMAGE_MIME.test(mime)) {
    return { ignored: { reason: "unsupportedImage", detail: mime || "data:" } };
  }
  // Une passe sur le base64 : caractères, espaces, `=` final.
  let chars = 0;
  let pad = 0;
  for (let i = comma + 1; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12) continue;
    const b64 = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47;
    if (c === 61) pad++;
    else if (!b64 || pad) return { ignored: { reason: "unsupportedImage", detail: mime } };
    chars++;
  }
  if (pad > 2 || chars % 4 === 1 || chars === 0) return { ignored: { reason: "unsupportedImage", detail: mime } };
  const size = Math.floor(((chars - pad) * 3) / 4);
  if (size > max) return { ignored: { reason: "tooLarge", detail: mime } };
  const start = comma + 1;
  return {
    ok: {
      mime,
      size,
      decode() {
        const bin = atob(src.slice(start).replace(/\s+/g, ""));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
      },
    },
  };
}

/** Octets sans chemin et seuil de confirmation. */
function totals(images: readonly File[], data: readonly DataImage[]): Pick<PastePlan, "totalUnpathedBytes" | "needsConfirmLarge"> {
  const total = images.reduce((n, f) => n + f.size, 0) + data.reduce((n, d) => n + d.size, 0);
  return { totalUnpathedBytes: total, needsConfirmLarge: total > CONFIRM_PASTE_BYTES };
}

/** Image du HTML retenue après le premier tri. */
type Candidate = { src: string; data: DataParse | null; ord: number };

const LAZY_ATTRS = ["data-src", "data-lazy-src", "data-original"];

// ------------------------------------------------------------ analyse

/**
 * Analyse un collage. Règles (décisions, section 8, et relecture de L5a) :
 * - texte présent ⇒ CodeMirror le colle (`letTextThrough`), sauf « Copier
 *   l'image » (HTML sans texte visible, seulement des `<img>`, et une image en
 *   pixels) : l'image seule est collée, l'`<img>` du HTML est un doublon ;
 *   avec du texte visible, un seul `image.png` en pixels et une seule `<img>`
 *   retenue : la même image, l'`<img>` est un doublon (texte collé) ;
 * - image de rendu Office ignorée : HTML Office ou LibreOffice, aucune
 *   `<img src="data:">`, du texte et un seul `image.png` sans nom ⇒ ce
 *   fichier est ignoré ;
 * - `<img>` décoratives (`isDecorative`) et images de substitution (`data:`
 *   de moins de 100 octets ; repli sur `data-src` / `data-lazy-src` /
 *   `data-original` s'il désigne une image web) ignorées en silence ;
 *   contenu de `<noscript>` ignoré (doublon d'une image différée) ;
 * - `<img src>` : `http(s)` ⇒ `remoteImages` (sans doublon, 50 au plus),
 *   `data:image/…;base64` ⇒ `dataImages` (50 Mo chacune, 256 Mo en tout ;
 *   décodage paresseux), `file:` ⇒ signalée (`localFileImage`), `cid:`,
 *   relative ou autre ⇒ ignorée en silence (`unreachableImage`) ;
 * - CHOIX v1 : seul `src` est lu. `<img srcset>` sans `src` et
 *   `<picture><source>` ne donnent rien (l'`<img>` de repli d'un `<picture>`
 *   est prise si elle a un `src`) ;
 * - les fichiers vont tous dans `files` (à essayer par chemin) ; les images
 *   parmi eux dans `images` (repli par octets) ;
 * - seuil de 50 Mo calculé au pire (toutes les images sans chemin) ;
 *   `settleUnpathed` le recalcule une fois les chemins connus.
 * `limits` : plafonds des images `data:` (tests ; défaut 50 Mo / 256 Mo).
 */
export function analyzePaste(
  snap: ClipboardSnapshot,
  limits: { dataImage?: number; dataTotal?: number } = {},
): PastePlan {
  const maxData = limits.dataImage ?? MAX_DATA_IMAGE_BYTES;
  const maxTotal = limits.dataTotal ?? MAX_DATA_TOTAL_BYTES;
  const ignored: Ignored[] = [];
  const hasText = snap.text.trim() !== "";
  const html = snap.html && /<img\b/i.test(snap.html) ? snap.html : "";

  // 1. <img> retenues : décoratives, substitutions et doublons écartés.
  const cands: Candidate[] = [];
  const seen = new Set<string>();
  let ordinal = 0;
  for (const attrs of html ? imageTags(stripNoise(html)) : []) {
    let src = (attrs.get("src") ?? "").trim();
    if (!src) continue; // srcset seul : choix v1.
    const ord = ordinal++;
    if (isDecorative(attrs)) {
      ignored.push({ reason: "decorative", detail: short(src) });
      continue;
    }
    let data = /^data:/i.test(src) ? parseDataImage(src, maxData) : null;
    if (data && "ok" in data && data.ok.size < PLACEHOLDER_BYTES) {
      const lazy = LAZY_ATTRS.map((a) => (attrs.get(a) ?? "").trim()).find((u) => webHost(u) !== null);
      if (!lazy) {
        ignored.push({ reason: "placeholder", detail: data.ok.mime });
        continue;
      }
      src = lazy;
      data = null;
    }
    if (seen.has(src)) continue;
    seen.add(src);
    cands.push({ src, data, ord });
  }

  const office = !!snap.html && isOfficeHtml(snap.html);
  const hasDataImg = cands.some((c) => c.data !== null && "ok" in c.data);
  let files = snap.files.map((f) => f.file);
  const only = snap.files.length === 1 ? snap.files[0] : null;
  const anonymousPng = (f: PasteFile | null) => !!f && /^image\.png$/i.test(f.name) && (f.type === "" || /^image\/png$/i.test(f.type));
  if (office && !hasDataImg && hasText && anonymousPng(only)) {
    files = [];
    ignored.push({ reason: "officeRender", detail: only!.name });
  }

  // 2. Doublons d'une image fournie en pixels.
  const fileImages = files.filter((f) => isPastableImage(f));
  const copyImage = fileImages.length > 0 && cands.length > 0 && hasNoVisibleText(html);
  const sameImage = !copyImage && files.length === 1 && anonymousPng(only) && cands.length === 1;
  const dupes = copyImage || sameImage;

  // 3. Classement des <img> retenues.
  const remoteImages: RemoteImage[] = [];
  const dataImages: DataImage[] = [];
  const htmlOrder: ("data" | "remote")[] = [];
  const htmlIndex: number[] = [];
  let dataTotal = 0;
  for (const { src, data, ord } of cands) {
    if (dupes) {
      ignored.push({ reason: "duplicateOfFile", detail: short(src) });
      continue;
    }
    if (data) {
      if ("ignored" in data) ignored.push(data.ignored);
      else if (dataTotal + data.ok.size > maxTotal) ignored.push({ reason: "tooLarge", detail: data.ok.mime });
      else {
        dataTotal += data.ok.size;
        dataImages.push(data.ok);
        htmlOrder.push("data");
        htmlIndex.push(ord);
      }
      continue;
    }
    if (/^file:/i.test(src)) {
      ignored.push({ reason: "localFileImage", detail: short(src) });
      continue;
    }
    const host = webHost(src);
    if (!host) {
      ignored.push({ reason: "unreachableImage", detail: short(src) });
      continue;
    }
    if (remoteImages.length >= MAX_DOWNLOAD_URLS) {
      ignored.push({ reason: "tooManyRemote", detail: short(src) });
      continue;
    }
    remoteImages.push({ url: src, host });
    htmlOrder.push("remote");
    htmlIndex.push(ord);
  }

  return {
    letTextThrough: hasText && !copyImage,
    files,
    images: fileImages,
    remoteImages,
    dataImages,
    htmlOrder,
    htmlIndex,
    htmlImgCount: ordinal,
    ignored,
    ...totals(fileImages, dataImages),
  };
}

/** Le plan demande une action de l'app : import, téléchargement, ou élément écarté à signaler. */
export function hasPasteWork(plan: PastePlan): boolean {
  return (
    plan.files.length > 0 ||
    plan.images.length > 0 ||
    plan.dataImages.length > 0 ||
    plan.remoteImages.length > 0 ||
    plan.ignored.some((i) => NOTIFIED_REASONS.has(i.reason))
  );
}

/** Images web regroupées par hôte (plus nombreuses d'abord), pour « Télécharger N images depuis exemple.com ? ». */
export function groupHosts(remote: readonly RemoteImage[]): { host: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const r of remote) counts.set(r.host, (counts.get(r.host) ?? 0) + 1);
  return [...counts].map(([host, count]) => ({ host, count })).sort((a, b) => b.count - a.count || a.host.localeCompare(b.host));
}

// ------------------------------------------------------------ chemins

/** Envoi par chemin réussi : le lot de fichiers et la valeur rendue par `post` (ex. `dropId`). */
export interface PathedBatch<T> {
  files: File[];
  result: T;
}

/**
 * Sépare les fichiers qui ont un chemin (transport `note-drop:<id>`) de ceux
 * qui n'en ont pas (pixels en mémoire). `post(batch)` tente l'envoi et rend
 * une valeur (ex. le `dropId`) ; exception, `false`, `null` ou `undefined` =
 * échec. Une exception sur UN `File` fait échouer tout l'envoi : on tente
 * d'abord le lot entier (un seul `dropId` : cas de l'Explorateur), puis, s'il
 * échoue, chaque `File` seul, avec au plus `MAX_PENDING_DROPS` envois réussis
 * (Rust ne garde pas plus de dépôts en attente) : les fichiers suivants
 * vont dans `skipped` (non essayés, à signaler : `settleUnpathed`).
 * À appeler PENDANT l'événement `paste`.
 */
export function splitByPath<T>(
  files: readonly File[],
  post: (batch: File[]) => T | false | null | undefined,
): { pathed: PathedBatch<T>[]; unpathed: File[]; skipped: File[] } {
  const attempt = (batch: File[]): T | null => {
    try {
      const r = post(batch);
      return r === false || r === null || r === undefined ? null : r;
    } catch {
      return null;
    }
  };
  if (!files.length) return { pathed: [], unpathed: [], skipped: [] };
  const all = [...files];
  const whole = attempt(all);
  if (whole !== null) return { pathed: [{ files: all, result: whole }], unpathed: [], skipped: [] };
  if (all.length === 1) return { pathed: [], unpathed: all, skipped: [] };
  const pathed: PathedBatch<T>[] = [];
  const unpathed: File[] = [];
  const skipped: File[] = [];
  for (const f of all) {
    if (pathed.length >= MAX_PENDING_DROPS) {
      skipped.push(f);
      continue;
    }
    const r = attempt([f]);
    if (r !== null) pathed.push({ files: [f], result: r });
    else unpathed.push(f);
  }
  return { pathed, unpathed, skipped };
}

/**
 * Plan une fois les chemins connus : `files` vidé (déjà envoyés par chemin),
 * `images` = fichiers sans chemin qui sont des images de 256 Mo au plus
 * (canal d'octets) ; écartés et signalés : non-images (`notAnImage`), SVG
 * (`unsupportedImage`), images trop grandes (`tooLarge`), fichiers non
 * essayés de `splitByPath` (`tooManyFiles`). Seuil de 50 Mo recalculé sur le
 * seul contenu sans chemin.
 */
export function settleUnpathed(plan: PastePlan, unpathed: readonly File[], skipped: readonly File[] = []): PastePlan {
  const images: File[] = [];
  const ignored = [...plan.ignored];
  for (const f of unpathed) {
    if (!isPastableImage(f)) ignored.push({ reason: isSvg(f) ? "unsupportedImage" : "notAnImage", detail: f.name });
    else if (f.size > MAX_PASTE_BYTES) ignored.push({ reason: "tooLarge", detail: f.name });
    else images.push(f);
  }
  for (const f of skipped) ignored.push({ reason: "tooManyFiles", detail: f.name });
  return { ...plan, files: [], images, ignored, ...totals(images, plan.dataImages) };
}

// ------------------------------------------------------------ messages (branchement L5b)

const plural = (n: number, one: string, many: string) => (n > 1 ? many : one);
const quote = (s: string) => `« ${s} »`;
/** Noms cités au plus dans un message ; au-delà : « et N autres ». */
const MAX_NAMES = 3;

/** Liste courte de noms : « a », « b », « c » et 2 autres. */
export function nameList(names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMES).map(quote).join(", ");
  const rest = names.length - MAX_NAMES;
  return rest > 0 ? `${shown} et ${rest} ${plural(rest, "autre", "autres")}` : shown;
}

/** Mégaoctets affichés (Mio arrondis, au moins 1). */
export function megabytes(bytes: number): number {
  return Math.max(1, Math.round(bytes / (1024 * 1024)));
}

/** Confirmation d'un collage sans chemin de plus de 50 Mo : « Coller N images (72 Mo) ? ». */
export function confirmLargeText(count: number, bytes: number): { title: string; message: string; confirmLabel: string } {
  return {
    title: `Coller ${count} ${plural(count, "image", "images")} (${megabytes(bytes)} Mo) ?`,
    message: "Le contenu collé est volumineux : il sera copié dans le dossier de la note.",
    confirmLabel: "Coller",
  };
}

/** Confirmation du téléchargement : « Télécharger N images depuis exemple.com (et 2 autres sites) ? ». */
export function confirmDownloadText(remote: readonly RemoteImage[]): { title: string; message: string; details: string[]; confirmLabel: string } {
  const hosts = groupHosts(remote);
  const others = hosts.length - 1;
  const more = others > 0 ? ` (et ${others} ${plural(others, "autre site", "autres sites")})` : "";
  const n = remote.length;
  return {
    title: `Télécharger ${n} ${plural(n, "image", "images")} depuis ${hosts[0]?.host ?? "le web"}${more} ?`,
    message: "Les images de la sélection ne sont que des adresses : elles seront téléchargées dans le dossier de la note.",
    details: hosts.map((h) => `${h.host} : ${h.count} ${plural(h.count, "image", "images")}`),
    confirmLabel: "Télécharger",
  };
}

const IGNORED_TEXT: Partial<Record<IgnoredReason, (n: number) => string>> = {
  localFileImage: (n) => `${n} ${plural(n, "image locale de Word n'a pas été importée", "images locales de Word n'ont pas été importées")}`,
  unsupportedImage: (n) => `${n} ${plural(n, "image de format non pris en charge ignorée", "images de format non pris en charge ignorées")} (SVG…)`,
  tooLarge: (n) => `${n} ${plural(n, "élément trop volumineux ignoré", "éléments trop volumineux ignorés")}`,
  tooManyRemote: (n) => `${n} ${plural(n, "image web ignorée", "images web ignorées")} (${MAX_DOWNLOAD_URLS} au plus par collage)`,
  tooManyFiles: (n) => `${n} ${plural(n, "fichier non importé", "fichiers non importés")} (trop de fichiers à la fois)`,
  notAnImage: (n) => `${n} ${plural(n, "fichier sans chemin refusé", "fichiers sans chemin refusés")} (seules les images peuvent être collées ainsi)`,
};

/** Phrases du toast récapitulatif pour les éléments écartés à signaler (motifs silencieux omis). */
export function ignoredLines(ignored: readonly Ignored[]): string[] {
  const counts = new Map<IgnoredReason, number>();
  for (const i of ignored) if (NOTIFIED_REASONS.has(i.reason)) counts.set(i.reason, (counts.get(i.reason) ?? 0) + 1);
  return [...counts].map(([r, n]) => `${IGNORED_TEXT[r]!(n)}.`);
}

/** Motif lisible d'un fichier laissé en place par `undoPaste` / `redoPaste` (`PasteKeptCode`). */
export const KEPT_LABEL: Record<string, string> = {
  unknown: "collage trop ancien ou oublié",
  busy: "opération déjà en cours",
  missing: "fichier renommé, déplacé ou supprimé depuis",
  modified: "fichier modifié depuis le collage",
  linkedElsewhere: "une autre page y renvoie",
  nameTaken: "un fichier du même nom occupe la place",
  pageMissing: "la page ou son dossier n'existe plus",
  stashMissing: "le fichier mis de côté a disparu",
  pinned: "gardé dans .note/paste-undo (modifié pendant l'annulation)",
  io: "erreur disque",
};

/** Avertissement après `undoPaste` (`undo`) ou `redoPaste` (`redo`) avec des fichiers laissés en place. */
export function keptText(kept: readonly { name: string; code: string; reason?: string }[], op: "undo" | "redo"): string {
  const parts = kept.slice(0, MAX_NAMES).map((k) => `${k.name ? quote(k.name) : "fichier"} (${KEPT_LABEL[k.code] ?? k.reason ?? k.code})`);
  const rest = kept.length - MAX_NAMES;
  const more = rest > 0 ? ` et ${rest} ${plural(rest, "autre", "autres")}` : "";
  return op === "undo"
    ? `Lien retiré, ${plural(kept.length, "fichier gardé", "fichiers gardés")} : ${parts.join(", ")}${more}.`
    : `Les liens du collage ont été retirés : ${plural(kept.length, "fichier non remis", "fichiers non remis")} : ${parts.join(", ")}${more}.`;
}
