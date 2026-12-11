// Rendu Mermaid : chargement à la demande (chunk séparé, `import("mermaid")` au
// premier diagramme affiché), thème clair/sombre de l'app, export SVG/PNG.
//
// CSP de l'app (tauri.conf.json) : `script-src 'self'` sans `unsafe-eval`, pas
// de `blob:`. Mermaid ne s'en sert pas en `securityLevel: "strict"` ; le PNG
// passe par une image `data:` (img-src l'autorise) dessinée sur un canvas.
//
// Plusieurs éditeurs peuvent rendre en même temps : la configuration de Mermaid
// est globale (`initialize`), donc chaque rendu (configuration + rendu) passe
// dans une file : aucun état propre à un widget n'est partagé, les id SVG sont
// uniques (compteur).
import type { Mermaid, MermaidConfig } from "mermaid";

export type Theme = "light" | "dark";

export type RenderResult = { ok: true; svg: string } | { ok: false; error: string };

let loading: Promise<Mermaid> | null = null;

/** Mermaid, chargé une fois (import dynamique : chunk à part). */
export function loadMermaid(): Promise<Mermaid> {
  loading ??= import("mermaid").then((m) => m.default);
  // Échec (chunk introuvable) : un nouvel essai au prochain rendu.
  loading.catch(() => (loading = null));
  return loading;
}

/** Thème courant de l'app (`<html data-theme>`). */
export function currentTheme(): Theme {
  return typeof document !== "undefined" && document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

const themeSubs = new Set<(t: Theme) => void>();
let themeObserver: MutationObserver | null = null;
let lastTheme: Theme = "light";

/**
 * Suit le thème de l'app (attribut `data-theme` de `<html>`, comme la barre
 * d'outils) ; renvoie la fonction d'arrêt. Un seul MutationObserver pour tous
 * les abonnés (un par diagramme affiché), retiré quand il n'y en a plus.
 */
export function watchTheme(cb: (t: Theme) => void): () => void {
  if (typeof MutationObserver === "undefined" || typeof document === "undefined") return () => {};
  if (!themeObserver) {
    lastTheme = currentTheme();
    themeObserver = new MutationObserver(() => {
      const t = currentTheme();
      if (t === lastTheme) return;
      lastTheme = t;
      for (const f of [...themeSubs]) f(t);
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }
  themeSubs.add(cb);
  return () => {
    themeSubs.delete(cb);
    if (!themeSubs.size) {
      themeObserver?.disconnect();
      themeObserver = null;
    }
  };
}

/** Couleurs de repli (jetons d'app.css), si une variable CSS n'est pas lisible. */
const FALLBACK: Record<Theme, Record<string, string>> = {
  light: { surface: "#ffffff", soft: "#f5f7f8", text: "#15181c", muted: "#5e6670", accent: "#0f7c80", "accent-soft": "#cdebec", "accent-line": "#9ccfd1", "surface-2": "#f1f3f5" },
  dark: { surface: "#191c20", soft: "#20242a", text: "#eceff2", muted: "#8d959e", accent: "#4fb9bd", "accent-soft": "#1d4a4c", "accent-line": "#2f7a7d", "surface-2": "#23272c" },
};

const HEX = /^#[0-9a-f]{3,8}$/i;

function token(theme: Theme, name: string): string {
  if (typeof document !== "undefined" && currentTheme() === theme) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();
    if (HEX.test(v)) return v;
  }
  return FALLBACK[theme][name];
}

/** Couleur de fond des diagrammes (cadre, export PNG/SVG). */
export function backgroundColor(theme: Theme): string {
  return token(theme, "surface");
}

/** Police des diagrammes : une police système, la même à l'écran et dans un PNG exporté. */
const FONT = '"Segoe UI", system-ui, sans-serif';

/** Configuration Mermaid pour un thème de l'app (thème `base` + couleurs d'app.css). */
export function mermaidConfig(theme: Theme): MermaidConfig {
  const t = (n: string) => token(theme, n);
  return {
    startOnLoad: false,
    securityLevel: "strict",
    // Erreur de syntaxe : message dans le cadre, pas de « bombe » insérée dans la page.
    suppressErrorRendering: true,
    // Libellés en SVG (<text>), pas en HTML (<foreignObject>) : un SVG avec du
    // HTML dessiné sur un canvas le « souille » et l'export PNG échoue.
    htmlLabels: false,
    fontFamily: FONT,
    theme: "base",
    darkMode: theme === "dark",
    themeVariables: {
      darkMode: theme === "dark",
      fontFamily: FONT,
      background: t("surface"),
      primaryColor: t("accent-soft"),
      primaryBorderColor: t("accent"),
      primaryTextColor: t("text"),
      secondaryColor: t("surface-2"),
      tertiaryColor: t("soft"),
      lineColor: t("muted"),
      textColor: t("text"),
      noteBkgColor: t("surface-2"),
      noteTextColor: t("text"),
      noteBorderColor: t("accent-line"),
    },
  };
}

let queue: Promise<unknown> = Promise.resolve();
let seq = 0;

/** Id SVG unique dans la page (plusieurs éditeurs, plusieurs fenêtres). */
export function nextId(): string {
  return `note-mermaid-${++seq}`;
}

// ------------------------------------------------------------------ cache

/**
 * Rendus récents (code + thème ⇒ SVG), bornés : un widget recréé (défilement,
 * `setText` d'une autre zone, changement d'onglet) s'affiche tout de suite, à
 * sa hauteur, sans nouveau rendu ni saut de défilement. Les erreurs aussi.
 */
const CACHE_MAX = 64;
interface CacheEntry {
  result: RenderResult;
  /** Id du SVG en cache (remplacé par un id neuf à chaque réutilisation). */
  id: string;
  size: { width: number; height: number } | null;
  /** Hauteur mesurée du cadre dans l'éditeur (px), si connue. */
  frameHeight?: number;
}
const cache = new Map<string, CacheEntry>();
const cacheKey = (code: string, theme: Theme) => `${theme}:${code}`;

/** Met un rendu en cache (`id` : id du SVG). Exporté pour les tests. */
export function remember(code: string, theme: Theme, id: string, result: RenderResult) {
  const key = cacheKey(code, theme);
  cache.delete(key);
  cache.set(key, { result, id, size: result.ok ? svgSize(result.svg) : null });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

/** Remplace l'id `from` (et ses dérivés : marqueurs, styles) par `to`. */
export function renameSvgId(svg: string, from: string, to: string): string {
  // Ids produits par `nextId` : lettres, chiffres et tirets seulement.
  return svg.split(new RegExp(`${from}(?![0-9])`)).join(to);
}

/**
 * Rendu en cache (synchrone), ou `undefined`. Le SVG reçoit un id neuf : deux
 * copies affichées en même temps (deux zones, même note) restent distinctes.
 */
export function cachedRender(code: string, theme: Theme = currentTheme()): RenderResult | undefined {
  if (!code.trim()) return { ok: false, error: "Diagramme vide" };
  const e = cache.get(cacheKey(code, theme));
  if (!e) return undefined;
  if (!e.result.ok) return e.result;
  return { ok: true, svg: renameSvgId(e.result.svg, e.id, nextId()) };
}

/** Hauteur mesurée du cadre d'un diagramme en cache (estimation de CodeMirror). */
export function cachedFrameHeight(code: string, theme: Theme = currentTheme()): number | undefined {
  const e = cache.get(cacheKey(code, theme));
  if (!e) return undefined;
  if (e.frameHeight) return e.frameHeight;
  return e.size ? e.size.height + 34 : undefined;
}

/** Note la hauteur réelle du cadre (après rendu). */
export function rememberFrameHeight(code: string, theme: Theme, h: number) {
  const e = cache.get(cacheKey(code, theme));
  if (e && h > 0) e.frameHeight = h;
}

/** Vide le cache (tests). */
export function clearRenderCache() {
  cache.clear();
}

/** Message d'erreur lisible (première partie du message de l'analyseur). */
export function errorMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : typeof e === "string" ? e : String((e as { message?: unknown })?.message ?? e);
  const msg = raw.trim();
  return msg ? msg : "Diagramme invalide";
}

/**
 * Rend `code` en SVG pour le thème `theme` (file : un rendu à la fois).
 * Code vide : erreur « Diagramme vide ».
 */
export function renderMermaid(code: string, theme: Theme = currentTheme()): Promise<RenderResult> {
  if (!code.trim()) return Promise.resolve({ ok: false, error: "Diagramme vide" });
  const run = async (): Promise<RenderResult> => {
    let mermaid: Mermaid;
    try {
      mermaid = await loadMermaid();
    } catch (e) {
      return { ok: false, error: `Mermaid n'a pas pu être chargé : ${errorMessage(e)}` };
    }
    const id = nextId();
    try {
      mermaid.initialize(mermaidConfig(theme));
      const { svg } = await mermaid.render(id, code);
      const r: RenderResult = { ok: true, svg };
      remember(code, theme, id, r);
      return r;
    } catch (e) {
      const r: RenderResult = { ok: false, error: errorMessage(e) };
      remember(code, theme, id, r);
      return r;
    } finally {
      // Élément temporaire laissé par un rendu en échec.
      document.getElementById(id)?.remove();
      document.getElementById(`d${id}`)?.remove();
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => undefined);
  return p;
}

// ------------------------------------------------------------------ export

/** Taille naturelle d'un SVG Mermaid (viewBox), en px. */
export function svgSize(svg: string): { width: number; height: number } {
  const vb = /viewBox="\s*[-\d.e]+[\s,]+[-\d.e]+[\s,]+([\d.e]+)[\s,]+([\d.e]+)\s*"/i.exec(svg);
  if (vb) return { width: Math.max(1, Math.ceil(+vb[1])), height: Math.max(1, Math.ceil(+vb[2])) };
  const w = /<svg[^>]*\swidth="([\d.]+)(?:px)?"/i.exec(svg);
  const h = /<svg[^>]*\sheight="([\d.]+)(?:px)?"/i.exec(svg);
  return { width: w ? Math.ceil(+w[1]) : 300, height: h ? Math.ceil(+h[1]) : 150 };
}

/**
 * SVG autonome pour l'export : taille fixe (Mermaid met `width="100%"` et un
 * `max-width` en style), fond de la couleur du thème (`null` : transparent),
 * espace de noms xlink.
 */
export function standaloneSvg(svg: string, background: string | null): string {
  const { width, height } = svgSize(svg);
  return svg.replace(/<svg\b([^>]*)>/i, (_m, attrs: string) => {
    let a = attrs
      .replace(/\swidth="[^"]*"/i, "")
      .replace(/\sheight="[^"]*"/i, "")
      .replace(/\sstyle="[^"]*"/i, "");
    if (!/xmlns=/.test(a)) a += ' xmlns="http://www.w3.org/2000/svg"';
    if (!/xmlns:xlink=/.test(a) && /xlink:/.test(svg)) a += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
    const style = background ? ` style="background-color: ${background}"` : "";
    return `<svg${a} width="${width}" height="${height}"${style}>`;
  });
}

/** URL `data:` d'un SVG (autorisée par la CSP, contrairement à `blob:`). */
export const svgDataUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

/** PNG (data URL) d'un SVG autonome, à l'échelle `scale` (net sur écran haute densité). */
export async function svgToPng(svg: string, background: string, scale = 2): Promise<string> {
  const { width, height } = svgSize(svg);
  const img = new Image();
  img.decoding = "sync";
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("image SVG illisible"));
    img.src = svgDataUrl(svg);
  });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas indisponible");
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  // Lève une SecurityError si le canvas est « souillé » (SVG avec du HTML).
  return canvas.toDataURL("image/png");
}

async function dataUrlToBlob(url: string): Promise<Blob> {
  const [head, data] = url.split(",", 2);
  const mime = /data:([^;]+)/.exec(head)?.[1] ?? "application/octet-stream";
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export type ExportFormat = "svg" | "png";

/** Copie le diagramme (texte SVG, ou image PNG) ; renvoie un message pour l'utilisateur. */
export async function copyDiagram(svg: string, format: ExportFormat, theme: Theme = currentTheme()): Promise<string> {
  const bg = backgroundColor(theme);
  const out = standaloneSvg(svg, bg);
  const clip = globalThis.navigator?.clipboard;
  try {
    if (format === "svg") {
      if (!clip?.writeText) throw new Error("presse-papiers indisponible");
      await clip.writeText(out);
      return "SVG copié";
    }
    if (!clip?.write || typeof ClipboardItem === "undefined") throw new Error("presse-papiers indisponible");
    const blob = await dataUrlToBlob(await svgToPng(out, bg));
    await clip.write([new ClipboardItem({ "image/png": blob })]);
    return "Image copiée";
  } catch (e) {
    return `Copie impossible : ${errorMessage(e)}`;
  }
}

/** Télécharge le diagramme (`diagramme.svg` / `diagramme.png`) ; renvoie un message. */
export async function exportDiagram(svg: string, format: ExportFormat, theme: Theme = currentTheme(), name = "diagramme"): Promise<string> {
  const bg = backgroundColor(theme);
  const out = standaloneSvg(svg, bg);
  try {
    const href = format === "svg" ? svgDataUrl(out) : await svgToPng(out, bg);
    const a = document.createElement("a");
    a.href = href;
    a.download = `${name}.${format}`;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    return format === "svg" ? "SVG exporté" : "PNG exporté";
  } catch (e) {
    return `Export impossible : ${errorMessage(e)}`;
  }
}
