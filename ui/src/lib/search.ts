// Découpe d'un extrait de recherche selon les plages à surligner (unités UTF-16).
import type { Highlight } from "$bindings";

export interface Segment {
  text: string;
  hit: boolean;
}

export function segments(snippet: string, highlights: Highlight[]): Segment[] {
  const hs = [...highlights]
    .filter((h) => h.end > h.start && h.start < snippet.length)
    .sort((a, b) => a.start - b.start);
  const out: Segment[] = [];
  let pos = 0;
  for (const h of hs) {
    const start = Math.max(h.start, pos);
    const end = Math.min(h.end, snippet.length);
    if (end <= start) continue;
    if (start > pos) out.push({ text: snippet.slice(pos, start), hit: false });
    out.push({ text: snippet.slice(start, end), hit: true });
    pos = end;
  }
  if (pos < snippet.length) out.push({ text: snippet.slice(pos), hit: false });
  return out;
}

/** Dossier d'un résultat (« Projects / Q3 Planning.md » → « Projects »). */
export function folderOf(relativePath: string): string {
  const parts = relativePath.split("/");
  parts.pop();
  if (parts.length && relativePath.endsWith("/_index.md")) parts.pop();
  return parts.join(" / ");
}

/**
 * Recentre un extrait long sur le premier passage trouvé (sinon il serait coupé
 * par l'affichage sur deux lignes) : coupe le début à `before` caractères avant
 * lui, ajoute « … » et décale les plages en conséquence.
 */
export function focusSnippet(snippet: string, highlights: Highlight[], before = 40): { snippet: string; highlights: Highlight[] } {
  const first = Math.min(...highlights.map((h) => h.start));
  if (!highlights.length || first <= before + 10) return { snippet, highlights };
  let cut = first - before;
  const space = snippet.indexOf(" ", cut);
  if (space > 0 && space < first) cut = space + 1;
  const shift = cut - 1; // « … » occupe une unité UTF-16
  return {
    snippet: "…" + snippet.slice(cut),
    highlights: highlights.map((h) => ({ start: Math.max(1, h.start - shift), end: h.end - shift })).filter((h) => h.end > h.start),
  };
}

/**
 * Chemin affiché : le dossier personnel de l'utilisateur COURANT (`home`, fourni
 * par `homeDir()` de Tauri) est abrégé en `~` ; rien d'autre n'est abrégé (autres
 * profils, `Public`, autres lecteurs). Sans `home` connu, le chemin est inchangé.
 * Affichage seulement : le chemin complet reste en info-bulle.
 */
export function displayPath(p: string, home: string | null): string {
  if (!home) return p;
  const norm = (s: string) => s.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const h = norm(home);
  const n = norm(p);
  if (!h || (n !== h && !n.startsWith(h + "\\"))) return p;
  return "~" + p.slice(home.replace(/[\\/]+$/, "").length);
}
