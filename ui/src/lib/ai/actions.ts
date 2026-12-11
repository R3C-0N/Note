// Catalogue des actions de l'assistant (lot 7) : pilule de format, menu « / »,
// extras (« Écrire avec l'IA » en fin de note, graphique, emoji suggéré) et
// suggestions de l'état vide du panneau. Libellés en français (décision Q14).
//
// Le front n'envoie qu'un IDENTIFIANT d'action + des paramètres bornés : les
// prompts système vivent en Rust (`ai/prompt.rs`). Les identifiants ci-dessous
// sont ceux de l'énumération `AiAction` du contrat (bindings).
import type { AiAction, AiLanguage as AiLanguageCode } from "$bindings";

/** Identifiant d'action : l'énumération `AiAction` du contrat (le catalogue
 * `ACTIONS` ci-dessous doit la couvrir entièrement, vérifié par le typage). */
export type AiActionId = AiAction;

/** Où l'action est proposée ; sert aussi au choix du modèle (Q2 : Haiku hors panneau). */
export type AiSurface = "panel" | "pill" | "slash" | "extra";

/** Où va le résultat. */
export type AiOutput =
  /** Remplacement sur place en flux, puis Garder / Abandonner (Q6). */
  | "replace"
  /** Bloc temporaire à la place du « / », puis Garder / Réessayer / Abandonner. */
  | "block"
  /** Réponse dans le panneau. */
  | "panel"
  /** Valeur courte (emoji) proposée à l'utilisateur. */
  | "value";

export interface AiActionDef {
  id: AiActionId;
  label: string;
  /** Texte d'aide (infobulle, ligne secondaire du menu). */
  hint: string;
  /** Mots-clés supplémentaires pour le filtre du menu « / » (sans accents, minuscules). */
  keywords: readonly string[];
  output: AiOutput;
  /** L'action demande une sélection non vide. */
  needsSelection: boolean;
  /** L'action EXIGE une consigne libre (champ) ; `chart` l'accepte sans l'exiger (contrat). */
  needsInstruction: boolean;
  /** Sous-menu de langues (Traduire). */
  needsLanguage: boolean;
}

const def = (d: Partial<AiActionDef> & Pick<AiActionDef, "id" | "label" | "hint" | "output">): AiActionDef => ({
  keywords: [],
  needsSelection: false,
  needsInstruction: false,
  needsLanguage: false,
  ...d,
});

export const ACTIONS: Readonly<Record<AiActionId, AiActionDef>> = {
  chat: def({ id: "chat", label: "Demander", hint: "Poser une question à l'assistant", output: "panel" }),
  rewrite: def({ id: "rewrite", label: "Réécrire", hint: "Reformuler la sélection", output: "replace", needsSelection: true, keywords: ["reformuler", "ameliorer"] }),
  shorten: def({ id: "shorten", label: "Raccourcir", hint: "Dire la même chose en moins de mots", output: "replace", needsSelection: true, keywords: ["resumer", "condenser"] }),
  expand: def({ id: "expand", label: "Développer", hint: "Étoffer la sélection", output: "replace", needsSelection: true, keywords: ["allonger", "detailler"] }),
  translate: def({ id: "translate", label: "Traduire", hint: "Traduire la sélection", output: "replace", needsSelection: true, needsLanguage: true, keywords: ["langue", "anglais", "francais"] }),
  explain: def({ id: "explain", label: "Expliquer", hint: "Expliquer la sélection dans le panneau", output: "panel", needsSelection: true, keywords: ["comprendre"] }),
  write: def({ id: "write", label: "Écrire avec l'IA", hint: "Rédiger à partir d'une consigne", output: "block", needsInstruction: true, keywords: ["rediger", "generer", "ia", "ai"] }),
  continue: def({ id: "continue", label: "Continuer l'écriture", hint: "Poursuivre le texte à partir du curseur", output: "block", keywords: ["suite", "poursuivre"] }),
  summarize: def({ id: "summarize", label: "Résumer la note", hint: "Insérer un résumé de la note", output: "block", keywords: ["synthese", "resume", "tldr"] }),
  chart: def({ id: "chart", label: "Faire un graphique", hint: "Graphique (Mermaid ou image SVG) à partir des données de la note", output: "block", keywords: ["diagramme", "mermaid", "courbe", "barres", "xychart", "svg"] }),
  suggestEmoji: def({ id: "suggestEmoji", label: "Suggérer un emoji", hint: "Proposer une icône pour la page", output: "value", keywords: ["icone"] }),
};

/** Actions de la pilule de format, dans l'ordre d'affichage. */
export const PILL_ACTIONS: readonly AiActionDef[] = [ACTIONS.rewrite, ACTIONS.shorten, ACTIONS.expand, ACTIONS.translate, ACTIONS.explain];

/** Entrées du menu « / » (mode riche), dans l'ordre d'affichage. */
export const SLASH_ACTIONS: readonly AiActionDef[] = [ACTIONS.write, ACTIONS.continue, ACTIONS.summarize, ACTIONS.chart];

/** Extras hors pilule et slash : « Écrire avec l'IA » en fin de note, emoji suggéré. */
export const EXTRA_ACTIONS: readonly AiActionDef[] = [ACTIONS.write, ACTIONS.suggestEmoji];

/** Surface naturelle d'une action (choix du modèle par défaut, Q2). */
export function surfaceOf(id: AiActionId): AiSurface {
  if (id === "chat" || id === "explain") return "panel";
  if (id === "suggestEmoji") return "extra";
  if (PILL_ACTIONS.some((a) => a.id === id)) return "pill";
  return "slash";
}

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .trim();

/**
 * Filtre du menu « / » : `query` est le texte tapé après la barre. Liste vide ⇒
 * le menu se ferme (Q11 : ne jamais bloquer la frappe). Correspondance sur le
 * début d'un mot du libellé ou d'un mot-clé, sans accents ni casse.
 */
export function filterSlash(query: string, items: readonly AiActionDef[] = SLASH_ACTIONS): AiActionDef[] {
  // « / » suivi d'une Espace : l'utilisateur écrit une barre, pas une commande.
  if (/^\s/.test(query)) return [];
  const q = norm(query);
  if (!q) return [...items];
  return items.filter((a) => {
    const words = [...norm(a.label).split(/[^\p{L}\p{N}]+/u), ...a.keywords.map(norm)];
    return norm(a.label).startsWith(q) || words.some((w) => w.startsWith(q));
  });
}

// ---------------------------------------------------------------- langues (Q9)

/** Langue cible de Traduire : l'énumération `AiLanguage` du contrat. */
export type AiLangCode = AiLanguageCode;

export interface AiLanguage {
  code: AiLangCode;
  label: string;
}

/** Ordre de base : FR, EN, ES, DE, IT. */
export const LANGUAGES: readonly AiLanguage[] = [
  { code: "fr", label: "Français" },
  { code: "en", label: "Anglais" },
  { code: "es", label: "Espagnol" },
  { code: "de", label: "Allemand" },
  { code: "it", label: "Italien" },
];

export const isLangCode = (v: unknown): v is AiLangCode => LANGUAGES.some((l) => l.code === v);

/** Langues du sous-menu Traduire, la dernière utilisée en tête (les autres dans l'ordre de base). */
export function orderedLanguages(last: AiLangCode | null = lastLanguage()): AiLanguage[] {
  const first = LANGUAGES.find((l) => l.code === last);
  return first ? [first, ...LANGUAGES.filter((l) => l !== first)] : [...LANGUAGES];
}

const LAST_LANG_KEY = "note.ai.lastLang";
let lastLang: AiLangCode | null = null;

/** Dernière langue de traduction (mémoire, puis préférence locale si disponible). */
export function lastLanguage(): AiLangCode | null {
  if (lastLang) return lastLang;
  try {
    const v = globalThis.localStorage?.getItem(LAST_LANG_KEY);
    if (isLangCode(v)) lastLang = v;
  } catch {
    /* stockage indisponible : mémoire seulement */
  }
  return lastLang;
}

/** Retient la langue choisie (appelé au lancement d'une traduction). */
export function rememberLanguage(code: AiLangCode): void {
  lastLang = code;
  try {
    globalThis.localStorage?.setItem(LAST_LANG_KEY, code);
  } catch {
    /* stockage indisponible : mémoire seulement */
  }
}

/** Réinitialise la mémoire de langue (tests). */
export function resetLanguageMemory(): void {
  lastLang = null;
}

// ---------------------------------------------------- suggestions du panneau vide

export interface AiSuggestion {
  label: string;
  /** Question envoyée telle quelle. */
  question: string;
  scope: "note" | "workspace";
}

export const PANEL_SUGGESTIONS: readonly AiSuggestion[] = [
  { label: "Résumer cette note", question: "Résume cette note en quelques puces.", scope: "note" },
  { label: "Lister les actions à faire", question: "Quelles sont les actions à faire mentionnées dans cette note ?", scope: "note" },
  { label: "Relire et corriger", question: "Relève les fautes et les phrases peu claires de cette note.", scope: "note" },
  { label: "Retrouver dans mes notes", question: "Qu'ai-je déjà écrit sur ce sujet dans mes autres notes ?", scope: "workspace" },
];
