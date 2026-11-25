// Données et logique du sélecteur d'icône (EmojiPicker.svelte).
//
// - `SUGGESTIONS` : les 32 emoji de la maquette, toujours en tête (synchrones).
// - Jeu complet Unicode 15.0 (1870 emoji, 9 catégories, noms et mots-clés CLDR
//   français) dans `emojiData.ts`, chargé à la demande (`loadEmojiCategories`) :
//   Vite en fait un morceau séparé, hors du démarrage de l'app.
// - Teintes de peau : préférence mémorisée, appliquée aux emoji qui en ont.

export type Emoji = {
  /** Emoji (séquence complète, FE0F compris). */
  e: string;
  /** Nom lisible (français). */
  n: string;
  /** Texte de recherche normalisé (nom + mots-clés, minuscules, sans accents). */
  s: string;
  /** Variantes de teinte claire → foncée (5), si l'emoji en a. */
  t?: string[];
};
export type EmojiCategory = { id: string; label: string; icon: string; emojis: Emoji[] };

/** Minuscules, sans accents (« Cœur » → « coeur », « étoile » → « etoile »). */
export function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/œ/g, "oe")
    .replace(/æ/g, "ae")
    .replace(/[\u00A0\u202F]/g, " ");
}

function make(e: string, n: string, k: string, t?: string[]): Emoji {
  return { e, n, s: normalize(n + " " + k), t };
}

const SUGG: [string, string, string][] = [
  ["🎯", "cible", "objectif target goal"],
  ["📖", "livre ouvert", "lecture book read"],
  ["🎛️", "boutons de commande", "console mixage mixer audio"],
  ["🗒️", "bloc-notes à spirale", "note bloc notepad"],
  ["📓", "carnet", "journal notebook"],
  ["📁", "dossier", "folder"],
  ["💡", "ampoule", "idée idea"],
  ["📝", "mémo", "écrire memo write"],
  ["📌", "punaise", "épingle pin"],
  ["🗂️", "intercalaires", "classeur index"],
  ["🧭", "boussole", "compass"],
  ["🚀", "fusée", "lancement rocket launch"],
  ["🧪", "tube à essai", "test expérience lab"],
  ["🛠️", "marteau et clé", "outils tools"],
  ["📊", "graphique à barres", "stats chart"],
  ["📅", "calendrier", "date calendar"],
  ["✅", "bouton coché", "fait coche done check"],
  ["🔖", "marque-page", "signet bookmark"],
  ["💬", "bulle de dialogue", "discussion chat comment"],
  ["🎨", "palette de peintre", "art design"],
  ["🎵", "note de musique", "musique music"],
  ["🌱", "jeune pousse", "plante grow"],
  ["🔥", "feu", "fire"],
  ["⭐", "étoile", "star"],
  ["🧠", "cerveau", "brain"],
  ["📦", "colis", "paquet box"],
  ["🏠", "maison", "home"],
  ["✈️", "avion", "voyage travel"],
  ["🍳", "cuisson", "cuisine recette cook"],
  ["💼", "porte-documents", "travail mallette work"],
  ["🔒", "cadenas fermé", "privé lock"],
  ["❤️", "cœur rouge", "heart"],
];

/** Emoji de la maquette, en tête du sélecteur. */
export const SUGGESTIONS: EmojiCategory = {
  id: "suggestions",
  label: "Suggestions",
  icon: "⭐",
  emojis: SUGG.map(([e, n, k]) => make(e, n, k)),
};

const MODIFIERS = ["\u{1F3FB}", "\u{1F3FC}", "\u{1F3FD}", "\u{1F3FE}", "\u{1F3FF}"];

/** Variante de teinte « simple » : modificateur après le 1er point de code, sans FE0F. */
function deriveTones(e: string): string[] {
  const cps = [...e.replace(/\uFE0F/g, "")];
  return MODIFIERS.map((m) => cps[0] + m + cps.slice(1).join(""));
}

/** Décode une catégorie de `emojiData.ts` (une ligne par emoji, champs séparés par tabulation). */
export function parseCategory(data: string): Emoji[] {
  const out: Emoji[] = [];
  for (const line of data.split("\n")) {
    if (!line) continue;
    const [e, n, k = "", tone = ""] = line.split("\t");
    const t = tone === "1" ? deriveTones(e) : tone ? tone.split(" ") : undefined;
    out.push(make(e, n, k, t));
  }
  return out;
}

/** Drapeaux de pays / régions (indicateurs régionaux, séquences de tags). */
const REGIONAL_FLAG = /[\u{1F1E6}-\u{1F1FF}]|\u{E0067}/u;
export const isRegionalFlag = (e: string) => REGIONAL_FLAG.test(e);

/**
 * La police sait-elle dessiner un drapeau de pays ? Windows (Segoe UI Emoji) ne le
 * sait pas : « 🇫🇷 » s'y affiche en deux lettres « FR ». On compare la largeur
 * de « 🇫🇷 » à celle d'un emoji simple. Sans canvas (tests), on suppose que oui.
 */
export function flagsSupported(font = '20px "Segoe UI Emoji", sans-serif'): boolean {
  try {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return true;
    ctx.font = font;
    const flag = ctx.measureText("\u{1F1EB}\u{1F1F7}").width;
    const one = ctx.measureText("\u{1F600}").width;
    return !(one > 0 && flag > one * 1.4);
  } catch {
    return true;
  }
}

let loading: Promise<EmojiCategory[]> | null = null;

/** Jeu complet, chargé une fois (morceau séparé), drapeaux de pays retirés si illisibles. */
export function loadEmojiCategories(): Promise<EmojiCategory[]> {
  loading ??= import("./emojiData").then(({ EMOJI_CATEGORIES }) => {
    const flags = flagsSupported();
    return EMOJI_CATEGORIES.map((c) => ({
      id: c.id,
      label: c.label,
      icon: c.icon,
      emojis: parseCategory(c.data).filter((x) => flags || !isRegionalFlag(x.e)),
    })).filter((c) => c.emojis.length > 0);
  });
  loading.catch(() => (loading = null));
  return loading;
}

/**
 * Recherche : chaque mot de la requête doit apparaître dans le nom ou les mots-clés
 * (sans accents ni casse). Les emoji dont le nom commence par la requête passent
 * devant ; doublons (suggestion aussi présente dans une catégorie) retirés.
 */
export function searchEmojis(cats: EmojiCategory[], q: string, limit = 400): Emoji[] {
  const query = normalize(q.trim());
  if (!query) return [];
  const words = query.split(/\s+/);
  const first: Emoji[] = [];
  const rest: Emoji[] = [];
  const seen = new Set<string>();
  for (const c of cats) {
    for (const x of c.emojis) {
      const key = x.e.replace(/\uFE0F/g, "");
      if (seen.has(key)) continue;
      if (x.e !== q.trim() && !words.every((w) => x.s.includes(w))) continue;
      seen.add(key);
      (x.s.startsWith(query) ? first : rest).push(x);
    }
  }
  return first.concat(rest).slice(0, limit);
}

/** Teinte de peau : 0 = jaune (par défaut), 1..5 = claire → foncée. */
export const TONE_SWATCHES = ["✋", "✋🏻", "✋🏼", "✋🏽", "✋🏾", "✋🏿"];
const TONE_KEY = "note.emojiTone";

export function loadTone(): number {
  try {
    const v = Number(localStorage.getItem(TONE_KEY));
    return Number.isInteger(v) && v >= 0 && v <= 5 ? v : 0;
  } catch {
    return 0;
  }
}

export function saveTone(tone: number) {
  try {
    localStorage.setItem(TONE_KEY, String(tone));
  } catch {
    /* stockage indisponible : préférence non mémorisée */
  }
}

/** Emoji affiché / choisi pour la teinte donnée. */
export function withTone(x: Emoji, tone: number): string {
  return tone > 0 && x.t ? x.t[tone - 1] : x.e;
}

/** Ligne de la grille virtualisée : titre de catégorie ou rangée d'emoji. */
export type GridRow =
  | { kind: "h"; id: string; label: string; top: number }
  | { kind: "r"; key: string; emojis: Emoji[]; top: number };

export const ROW_H = 36;
export const HEAD_H = 28;

/** Découpe les catégories en lignes de hauteur fixe (position `top` précalculée). */
export function layoutRows(cats: EmojiCategory[], cols: number): { rows: GridRow[]; height: number } {
  const rows: GridRow[] = [];
  let top = 0;
  for (const c of cats) {
    rows.push({ kind: "h", id: c.id, label: c.label, top });
    top += HEAD_H;
    for (let i = 0; i < c.emojis.length; i += cols) {
      rows.push({ kind: "r", key: `${c.id}:${i}`, emojis: c.emojis.slice(i, i + cols), top });
      top += ROW_H;
    }
  }
  return { rows, height: top };
}

/** Indices [début, fin) des lignes visibles dans [scrollTop, scrollTop + viewport] ± marge. */
export function visibleRange(rows: GridRow[], scrollTop: number, viewport: number, overscan = 120): [number, number] {
  const lo = scrollTop - overscan;
  const hi = scrollTop + viewport + overscan;
  // Recherche dichotomique de la première ligne dont le bas dépasse `lo`.
  let a = 0;
  let b = rows.length;
  while (a < b) {
    const m = (a + b) >> 1;
    const r = rows[m];
    const bottom = r.top + (r.kind === "h" ? HEAD_H : ROW_H);
    if (bottom <= lo) a = m + 1;
    else b = m;
  }
  let end = a;
  while (end < rows.length && rows[end].top < hi) end++;
  return [a, end];
}
