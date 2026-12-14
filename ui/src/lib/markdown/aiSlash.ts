// Menu « / » et bloc « Écrire avec l'IA » (lots 10 et 10b, plan IA §1.4 et §7 Q11, Q13).
//
// Menu « / » (mode riche seulement) :
// - s'ouvre quand l'utilisateur TAPE un « / » en début de ligne ou après un
//   blanc, hors bloc de code, tableau, lien, image, HTML, Mermaid ;
// - ne bloque jamais la frappe : le « / » et la suite sont du texte ordinaire ;
//   le menu filtre ses entrées sur ce qui suit le « / » (`filterSlash`) et se
//   ferme dès qu'aucune ne correspond, sur Échap, si une Espace suit
//   directement le « / », si le curseur sort de la saisie, ou à la perte du
//   focus ; seules ↑ ↓ Entrée Tab sont prises tant qu'il est ouvert ;
// - entrées : Résumer cette note, Continuer l'écriture, Transformer en plan,
//   Écrire avec l'IA… (consigne libre), Faire un graphique, Faire un
//   tableau (action `chart` avec une consigne qui demande un tableau).
// - Graphique (lot 10c) : la réponse a UNE forme (`chartAnswer`) : tableau
//   Markdown ou bloc ```mermaid (insérés tels quels), bloc ```svg (jamais
//   rendu ici ; au Garder, Rust l'assainit et l'écrit à côté de la note,
//   son lien est inséré, rattaché au fichier comme un collage), ou une phrase
//   (rien à insérer, Garder indisponible).
//
// Bloc d'aperçu (session) : la saisie « /… » est MASQUÉE (décoration), un bloc
// s'affiche sous la ligne (widget) avec l'orbe, la réponse en flux, puis
// Garder / Réessayer / Abandonner. Comme pour la pilule (aiInline.ts) :
// - le document n'est PAS modifié tant qu'on n'a pas gardé (autosave, disque et
//   autres colonnes ne voient rien) ; Abandonner (ou Échap) retire les
//   décorations : texte identique à l'octet, la saisie « /… » réapparaît ;
// - Garder remplace la saisie « /… » (ou s'insère au point d'ancrage : fin de
//   note, sous une sélection) en UNE transaction isolée dans l'historique, qui
//   passe par les gardes des blocs affichés comme un collage (`input.paste.ai`) ;
// - une modification qui touche la saisie masquée termine la session
//   proprement (demande annulée) ; ailleurs, elle ne fait que décaler le bloc.
// Même bloc pour « Écrire avec l'IA » en fin de note (petite orbe sous
// l'éditeur) et pour « Faire un graphique » depuis la pilule (sous la sélection).
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Extension, Facet, Prec, StateEffect, StateField, type Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, type Tooltip, type TooltipView, type ViewUpdate, WidgetType, keymap, showTooltip } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { guardEdit, renderedBlocks } from "./atomicBlocks";
import { pasteCreated } from "./pasteUndo";
import { ACTIONS, type AiActionDef, filterSlash } from "../ai/actions";
import { neutralizeRemoteImages } from "../ai/render";
import type { AiFrontError, AiRun, AiRunRequest, AiUiPhase } from "../ai/service.svelte";
import type { AiInlineHost } from "./aiInline";
import { aiSession } from "./aiInline";

// ------------------------------------------------------------------ entrées

export type SlashKind = "summarize" | "continue" | "plan" | "write" | "chart" | "table";

export interface SlashItem extends AiActionDef {
  kind: SlashKind;
}

/** Consigne de « Transformer en plan » (action `write` du contrat). */
export const PLAN_INSTRUCTION =
  "Transforme le texte qui précède le curseur en plan structuré : titres et listes à puces, dans la langue de la note, sans rien inventer.";

/** Entrées du menu « / », dans l'ordre d'affichage. */
export const SLASH_ITEMS: readonly SlashItem[] = [
  { ...ACTIONS.summarize, label: "Résumer cette note", kind: "summarize" },
  { ...ACTIONS.continue, kind: "continue" },
  {
    ...ACTIONS.write,
    label: "Transformer en plan",
    hint: "Plan structuré (titres, puces) du texte qui précède",
    keywords: ["plan", "structurer", "titres", "sommaire"],
    needsInstruction: false,
    kind: "plan",
  },
  { ...ACTIONS.write, label: "Écrire avec l'IA…", keywords: [...ACTIONS.write.keywords, "ecrire", "consigne", "demander"], kind: "write" },
  { ...ACTIONS.chart, kind: "chart" },
  {
    ...ACTIONS.chart,
    label: "Faire un tableau",
    hint: "Tableau Markdown des données de la note",
    keywords: ["tableau", "table", "colonnes", "lignes"],
    kind: "table",
  },
];

/** Consigne de « Faire un tableau » (action `chart` du contrat : la consigne demande un tableau). */
export const TABLE_INSTRUCTION = "Présente les données sous forme de tableau Markdown.";

const KIND_LABEL: Record<SlashKind, string> = {
  summarize: "Résumer cette note",
  continue: "Continuer l'écriture",
  plan: "Transformer en plan",
  write: "Écrire avec l'IA",
  chart: "Faire un graphique",
  table: "Faire un tableau",
};

/** Longueur maximale de la saisie après « / » (au-delà : texte ordinaire). */
const MAX_QUERY = 40;
/** Contexte envoyé (Rust tronque aussi, plan §1.5). */
export const SLASH_BEFORE_CHARS = 20_000;
export const SLASH_AFTER_CHARS = 4_000;

// ------------------------------------------------------------------- hôte

/** Ce que l'hôte ajoute pour le slash et les extras (en plus de `AiInlineHost`). */
export interface AiSlashHostExtras {
  /** Assistant activé (réglage du lot 11) ; absent : activé. */
  enabled?(): boolean;
  /**
   * Disponibilité de l'assistant pas encore connue (état du CLI pas encore lu) :
   * lecture à attendre, puis `enabled` relu. `null` / absent : rien à attendre.
   * Un « / » tapé avant la fin de la lecture ouvre le menu une fois l'assistant
   * disponible, s'il est toujours là.
   */
  whenAvailable?(): Promise<void> | null;
  /** Monte le bloc d'aperçu (AiSlashBlock.svelte) ; renvoie son démontage. Absent : rendu texte minimal. */
  mountSlashBlock?(target: HTMLElement, model: SlashBlockModel): () => void;
  /**
   * Graphique en image SVG (lot 10c) : assainit et écrit le SVG à côté de la
   * note (`aiSaveChartSvg`). Rejet : `Error` dont le message s'affiche dans le
   * bloc. Absent : un SVG ne peut pas être gardé.
   */
  saveChartSvg?(svg: string): Promise<ChartSvgSaved>;
  /** Jetons d'annulation d'images jamais insérées : fichiers relâchés (`releasePastes`). */
  releasePastes?(tokens: readonly string[]): void;
}

/** Ce que `saveChartSvg` rend (sous-ensemble de `ChartSvgReport`). */
export interface ChartSvgSaved {
  markdownLink: string;
  undoToken: string | null;
  removed: number;
}

export type AiSlashHost = AiInlineHost & AiSlashHostExtras;

// ---------------------------------------------------------- menu « / »

/** Mode riche (seul mode où le menu s'ouvre) : fourni par l'extension du mode. */
export const slashOn = Facet.define<boolean, boolean>({ combine: (v) => v.some(Boolean) });

/** L'assistant est-il disponible (hôte présent et activé) ? Lu à la frappe. */
const slashAvailable = Facet.define<() => boolean, () => boolean>({
  combine: (v) => () => v.length > 0 && v.every((f) => f()),
});

export interface SlashMenu {
  /** Position du « / ». */
  from: number;
  /** Texte tapé après le « / ». */
  query: string;
  items: SlashItem[];
  selected: number;
}

const closeMenu = StateEffect.define<null>();
/** Rouvre le menu sur un « / » déjà tapé (position du « / ») : disponibilité connue après coup. */
const reopenMenu = StateEffect.define<number>();
const moveMenu = StateEffect.define<number>();

/** Nœuds où un « / » ne propose jamais l'assistant. */
const NO_SLASH = new Set([
  "FencedCode",
  "CodeBlock",
  "CodeText",
  "InlineCode",
  "HTMLBlock",
  "HTMLTag",
  "CommentBlock",
  "Table",
  "TableRow",
  "TableCell",
  "Link",
  "Image",
  "URL",
  "Autolink",
  "WikiLink",
  "LinkReference",
]);

function blockedNode(state: EditorState, pos: number): boolean {
  const tree = syntaxTree(state);
  for (const side of [-1, 1] as const) {
    for (let n: SyntaxNode | null = tree.resolveInner(pos, side); n; n = n.parent) {
      if (NO_SLASH.has(n.name)) return true;
    }
  }
  return false;
}

/**
 * Un « / » tapé à `pos` (document AVANT la frappe) peut-il ouvrir le menu ?
 * Début de ligne ou après un blanc ; ni lecture seule, ni code, tableau,
 * lien, HTML, diagramme ; ni pendant une action de la pilule ou un bloc ouvert.
 */
export function slashAllowedAt(state: EditorState, pos: number, ignoreAvailability = false): boolean {
  if (!state.facet(slashOn) || state.readOnly || (!ignoreAvailability && !state.facet(slashAvailable)())) return false;
  if (aiSession(state) || state.field(slashSessionField, false)) return false;
  const line = state.doc.lineAt(pos);
  if (pos > line.from && !/\s/.test(state.doc.sliceString(pos - 1, pos))) return false;
  if (state.facet(renderedBlocks).some((b) => pos > b.from && pos < b.to)) return false;
  return !blockedNode(state, pos);
}

/** Position (document de départ) d'un « / » tapé seul dans cette transaction, ou null. */
function typedSlash(tr: Transaction): number | null {
  if (!tr.docChanged || !tr.isUserEvent("input.type")) return null;
  let at: number | null = null;
  let n = 0;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, ins) => {
    n++;
    if (fromA === toA && ins.toString() === "/") at = fromA;
  });
  return n === 1 ? at : null;
}

export const slashMenuField = StateField.define<SlashMenu | null>({
  create: () => null,
  update(m, tr) {
    if (tr.effects.some((e) => e.is(closeMenu))) return null;
    let from: number;
    let prev: SlashMenu | null = m;
    const reopen = m ? undefined : tr.effects.find((e) => e.is(reopenMenu));
    if (reopen) {
      // « / » déjà dans le document : mêmes conditions qu'à la frappe (caractère d'avant, nœud).
      from = reopen.value;
      if (!slashAllowedAt(tr.startState, from)) return null;
      prev = null;
    } else if (!m) {
      const at = typedSlash(tr);
      if (at === null || !slashAllowedAt(tr.startState, at)) return null;
      from = tr.changes.mapPos(at, -1);
      prev = null;
    } else {
      from = tr.changes.mapPos(m.from, 1);
    }
    const doc = tr.newDoc;
    if (doc.sliceString(from, from + 1) !== "/") return null;
    const sel = tr.newSelection;
    if (sel.ranges.length > 1 || !sel.main.empty) return null;
    const head = sel.main.head;
    if (head < from + 1 || head - from - 1 > MAX_QUERY) return null;
    const query = doc.sliceString(from + 1, head);
    if (query.includes("\n")) return null;
    const items = filterSlash(query, SLASH_ITEMS) as SlashItem[];
    if (!items.length) return null;
    let selected = prev && prev.query === query ? prev.selected : 0;
    for (const e of tr.effects) if (e.is(moveMenu)) selected = (((selected + e.value) % items.length) + items.length) % items.length;
    selected = Math.min(selected, items.length - 1);
    if (prev && prev.from === from && prev.query === query && prev.selected === selected && prev.items.length === items.length) return prev;
    return { from, query, items, selected };
  },
});

/** Menu ouvert, ou null. */
export function slashMenu(state: EditorState): SlashMenu | null {
  return state.field(slashMenuField, false) ?? null;
}

// ------------------------------------------------------- session (bloc)

export type SlashStatus = "prompt" | "pending" | "streaming" | "done" | "error";
export type SlashOrigin = "slash" | "end" | "pill";

export interface AiSlashSession {
  id: number;
  /**
   * Saisie « /… » masquée pendant la session (vide : point d'ancrage seul, fin
   * de note ou sous une sélection). Recalée à chaque modification.
   */
  from: number;
  to: number;
  kind: SlashKind;
  origin: SlashOrigin;
  /** Sélection envoyée (graphique depuis la pilule), sinon null. */
  selection: string | null;
  status: SlashStatus;
  phase: AiUiPhase;
  text: string;
  error: string | null;
  /** Image SVG en cours d'enregistrement (Garder d'un graphique SVG). */
  saving?: boolean;
  /** Enregistrement de l'image en échec, réessayable sans relancer l'assistant (message). */
  saveError?: string | null;
  /** Bloc d'aperçu (widget) : modèle partagé avec le composant. */
  model: SlashModel;
}

type SessionPatch = Partial<Pick<AiSlashSession, "status" | "phase" | "text" | "error" | "saving" | "saveError">>;

const startSlash = StateEffect.define<AiSlashSession>();
const updateSlash = StateEffect.define<SessionPatch>();
const endSlash = StateEffect.define<null>();

function touches(s: Pick<AiSlashSession, "from" | "to">, fromA: number, toA: number): boolean {
  if (s.from === s.to) return false;
  if (fromA === toA) return fromA > s.from && fromA < s.to;
  return fromA < s.to && toA > s.from;
}

export const slashSessionField = StateField.define<AiSlashSession | null>({
  create: () => null,
  update(s, tr) {
    if (tr.effects.some((e) => e.is(endSlash))) return null;
    for (const e of tr.effects) if (e.is(startSlash)) s = e.value;
    if (!s) return s;
    if (tr.docChanged) {
      let hit = false;
      tr.changes.iterChangedRanges((fromA, toA) => {
        if (!hit && touches(s!, fromA, toA)) hit = true;
      });
      if (hit) return null;
      const empty = s.from === s.to;
      const from = tr.changes.mapPos(s.from, 1);
      const to = empty ? from : tr.changes.mapPos(s.to, -1);
      if (from !== s.from || to !== s.to) s = { ...s, from, to };
    }
    for (const e of tr.effects) if (e.is(updateSlash)) s = { ...s, ...e.value };
    return s;
  },
  provide: (f) => [
    EditorView.decorations.compute([f], (state) => {
      const s = state.field(f, false);
      return s ? sessionDecorations(s, state.doc.lineAt(s.to).to) : Decoration.none;
    }),
    EditorView.atomicRanges.of((view) => {
      const s = view.state.field(f, false);
      return s && s.from < s.to ? Decoration.set([Decoration.mark({}).range(s.from, s.to)]) : Decoration.none;
    }),
  ],
});

/** Bloc ouvert, ou null. */
export function slashSession(state: EditorState): AiSlashSession | null {
  return state.field(slashSessionField, false) ?? null;
}

function slashSessionLost(tr: Transaction): boolean {
  const before = tr.startState.field(slashSessionField, false);
  const after = tr.state.field(slashSessionField, false);
  return !!before && !after && !tr.effects.some((e) => e.is(endSlash));
}

// --------------------------------------------------------- modèle du bloc

/** Ce que le bloc affiche. */
export interface SlashBlockView {
  status: SlashStatus;
  phase: AiUiPhase;
  kind: SlashKind;
  origin: SlashOrigin;
  label: string;
  text: string;
  error: string | null;
  /** Garder possible (réponse terminée, utilisable, éditeur modifiable). */
  canKeep: boolean;
  /** Pourquoi Garder est indisponible (info-bulle), ou null. */
  keepHint: string | null;
  /**
   * Réponse terminée d'un graphique ou d'un tableau : forme reconnue. Une
   * image SVG n'est jamais rendue avant l'assainissement par Rust : l'aperçu
   * en donne le nombre d'éléments (et le code, en texte).
   */
  chart: ChartAnswer | null;
  /** Image SVG en cours d'enregistrement. */
  saving: boolean;
  /** Enregistrement en échec (Garder devient « Réessayer l'enregistrement »), ou null. */
  saveError: string | null;
  /** Réponse mixte : ce qui sera gardé (« Seul le graphique sera inséré »), ou null. */
  keepNote: string | null;
  /** Consigne libre en cours de saisie (survit au remontage du bloc). */
  draft: string;
}

/** Interface du bloc pour le composant (AiSlashBlock.svelte). */
export interface SlashBlockModel {
  get(): SlashBlockView;
  /** Abonnement (contrat des stores Svelte : appel immédiat). */
  subscribe(fn: (v: SlashBlockView) => void): () => void;
  setDraft(text: string): void;
  submit(instruction: string): void;
  keep(): void;
  retry(): void;
  discard(): void;
  stop(): void;
}

class SlashModel implements SlashBlockModel {
  private listeners = new Set<(v: SlashBlockView) => void>();
  constructor(
    private readonly ctl: AiSlashController,
    private view: SlashBlockView,
    readonly mount: AiSlashHostExtras["mountSlashBlock"],
  ) {}
  get() {
    return this.view;
  }
  set(v: SlashBlockView) {
    const old = this.view;
    if (Object.keys(v).every((k) => old[k as keyof SlashBlockView] === v[k as keyof SlashBlockView])) return;
    this.view = v;
    for (const l of [...this.listeners]) l(v);
  }
  subscribe(fn: (v: SlashBlockView) => void) {
    this.listeners.add(fn);
    fn(this.view);
    return () => void this.listeners.delete(fn);
  }
  setDraft(text: string) {
    this.view = { ...this.view, draft: text };
  }
  submit(instruction: string) {
    this.ctl.submit(this, instruction);
  }
  keep() {
    if (this.ctl.current === this) this.ctl.keep();
  }
  retry() {
    if (this.ctl.current === this) this.ctl.retry();
  }
  discard() {
    if (this.ctl.current === this) this.ctl.discard();
  }
  stop() {
    if (this.ctl.current === this) this.ctl.stop();
  }
}

// -------------------------------------------------------------- décorations

const unmounts = new WeakMap<HTMLElement, () => void>();

class SlashBlockWidget extends WidgetType {
  constructor(readonly model: SlashModel) {
    super();
  }
  eq(o: SlashBlockWidget) {
    return o.model === this.model;
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = "cm-ai-slash";
    el.dataset.testid = "ai-slash-widget";
    el.contentEditable = "false";
    const un = this.model.mount ? this.model.mount(el, this.model) : plainBlock(el, this.model);
    unmounts.set(el, un);
    return el;
  }
  destroy(el: HTMLElement) {
    const un = unmounts.get(el);
    unmounts.delete(el);
    try {
      un?.();
    } catch (e) {
      console.error(e);
    }
  }
  get estimatedHeight() {
    return 96;
  }
  ignoreEvent() {
    return true;
  }
}

/** Rendu minimal (sans composant) : le texte de la réponse. */
function plainBlock(el: HTMLElement, model: SlashModel): () => void {
  const out = document.createElement("div");
  out.className = "cm-ai-slash-plain";
  el.appendChild(out);
  return model.subscribe((v) => {
    out.textContent = v.error ?? (v.chart?.form === "svg" ? svgSummary(v.chart.elements) : v.text);
  });
}

/** Aperçu d'une image SVG avant assainissement (jamais rendue) : « Image SVG · n éléments ». */
export function svgSummary(elements: number): string {
  return `Image SVG · ${elements} élément${elements > 1 ? "s" : ""}`;
}

/**
 * Erreur d'enregistrement d'une image SVG (`saveChartSvg`) : `retryable`
 * (page disparue, espace changé, disque…) garde la réponse et propose
 * « Réessayer l'enregistrement » ; sinon (SVG refusé) la réponse est en erreur.
 */
export class SvgSaveError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "SvgSaveError";
  }
}

const hideMark = Decoration.replace({});

function sessionDecorations(s: AiSlashSession, anchor: number): DecorationSet {
  const ranges = [];
  if (s.from < s.to) ranges.push(hideMark.range(s.from, s.to));
  // Le bloc se place sous la ligne de la saisie (fin de cette ligne).
  ranges.push(Decoration.widget({ widget: new SlashBlockWidget(s.model), block: true, side: 1 }).range(anchor));
  return Decoration.set(ranges, true);
}

const theme = EditorView.baseTheme({
  // `.cm-tooltip` en plus : bat `&light .cm-tooltip` du thème de base (fond clair en mode sombre).
  ".cm-tooltip.cm-ai-slash-menu": {
    minWidth: "240px",
    maxWidth: "320px",
    padding: "4px",
    borderRadius: "10px",
    background: "var(--surface, #fff)",
    boxShadow: "var(--shadow-pop, 0 8px 24px rgba(0,0,0,.18))",
    border: "1px solid var(--border, rgba(0,0,0,.08))",
    font: "13px/1.3 var(--font-ui, system-ui, sans-serif)",
  },
  ".cm-ai-slash-head": { padding: "4px 8px 6px", fontSize: "11px", fontWeight: "600", color: "var(--muted, #888)" },
  ".cm-ai-slash-opt": { display: "flex", flexDirection: "column", gap: "1px", padding: "6px 8px", borderRadius: "7px", cursor: "pointer" },
  ".cm-ai-slash-opt[aria-selected=true]": { background: "var(--hover, rgba(0,0,0,.06))" },
  ".cm-ai-slash-opt .lab": { color: "var(--text, inherit)" },
  ".cm-ai-slash-opt .hint": { fontSize: "11.5px", color: "var(--muted, #888)" },
  ".cm-ai-slash": { padding: "4px 0" },
  ".cm-ai-slash-plain": { whiteSpace: "pre-wrap" },
});

// -------------------------------------------------------- utilitaires purs

/**
 * Bloc ```mermaid de la réponse d'un graphique (texte autour ignoré), ou null
 * si la réponse n'en contient pas (Rust répond alors par une phrase).
 */
export function extractMermaid(text: string): string | null {
  const m = /```[ \t]*mermaid[^\n]*\n([\s\S]*?)\n?```/i.exec(text.replace(/\r\n?/g, "\n"));
  if (!m || !m[1].trim()) return null;
  return "```mermaid\n" + m[1].replace(/\s+$/, "") + "\n```";
}

/**
 * Réponse d'un graphique (action `chart`, lot 10c) : une seule forme gardée.
 * `mixed` : la réponse contient autre chose (texte, autre bloc) qui ne sera
 * pas inséré.
 */
export type ChartAnswer =
  /** Tableau Markdown : inséré tel quel. */
  | { form: "table"; body: string; mixed: boolean }
  /** Bloc ```mermaid : inséré tel quel. */
  | { form: "mermaid"; body: string; mixed: boolean }
  /** Bloc ```svg : contenu (sans clôtures), assaini et écrit par Rust au Garder ; `elements` : balises ouvrantes (avant nettoyage). */
  | { form: "svg"; svg: string; elements: number; mixed: boolean }
  /** Bloc ```svg non fermé (réponse tronquée, arrêtée) : rien à insérer. */
  | { form: "svgIncomplete" }
  /** Une phrase (pas de données exploitables) : rien à insérer. */
  | { form: "sentence"; message: string };

const nl = (text: string) => text.replace(/\r\n?/g, "\n");

/** Le reste de `text` une fois `part` retiré contient-il autre chose que des blancs ? */
const restOf = (text: string, part: string) => {
  const i = text.indexOf(part);
  return i >= 0 && (text.slice(0, i) + text.slice(i + part.length)).trim().length > 0;
};

/** Bloc ```svg de la réponse : contenu (fermé), `incomplete` (ouvert, jamais fermé), ou null. */
export function extractSvg(text: string): { svg: string; raw: string } | "incomplete" | null {
  const t = nl(text);
  const m = /```[ \t]*svg[^\n]*\n([\s\S]*?)\n?```/i.exec(t);
  if (m && /<svg[\s>]/i.test(m[1])) return { svg: m[1].trim(), raw: m[0] };
  if (!m && /```[ \t]*svg[^\n]*(\n|$)/i.test(t)) return "incomplete";
  return null;
}

/** Cellules d'une ligne de tableau (barres de bord retirées, `\|` gardé). */
function tableCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/);
}

/** Ligne de séparation d'un tableau de `n` colonnes (une règle `---` seule n'en est pas une). */
function isTableSeparator(line: string, n: number): boolean {
  if (!line.includes("|") || !line.includes("-")) return false;
  const cells = tableCells(line);
  return cells.length === n && cells.every((c) => /^\s*:?-+:?\s*$/.test(c));
}

/**
 * Premier tableau Markdown (GFM) de la réponse : ligne d'en-tête, ligne de
 * séparation (autant de cellules que l'en-tête), lignes qui suivent tant
 * qu'elles contiennent une barre ; null sans tableau. Les blocs de code sont
 * sautés, sauf ceux sans langage ou ```markdown / ```md (un tableau y est
 * souvent enveloppé).
 */
export function extractTable(text: string): string | null {
  const lines = nl(text).split("\n");
  let fence: { marker: string; skip: boolean } | null = null;
  for (let i = 0; i + 1 < lines.length; i++) {
    const t = lines[i].trim();
    const f = /^(`{3,}|~{3,})\s*([^\s`]*)/.exec(t);
    if (fence && f && t.startsWith(fence.marker) && !f[2]) {
      fence = null;
      continue;
    }
    if (!fence && f) {
      fence = { marker: f[1], skip: !/^(?:|md|markdown)$/i.test(f[2]) };
      continue;
    }
    if (fence?.skip) continue;
    if (!t.includes("|") || !isTableSeparator(lines[i + 1], tableCells(t).length)) continue;
    const out = [lines[i], lines[i + 1]];
    for (let j = i + 2; j < lines.length && lines[j].includes("|") && lines[j].trim() && !/^\s*(`{3,}|~{3,})/.test(lines[j]); j++) out.push(lines[j]);
    return out.map((l) => l.replace(/\s+$/, "")).join("\n");
  }
  return null;
}

/** Forme de la réponse d'un graphique ou d'un tableau ; null si vide. */
export function chartAnswer(text: string): ChartAnswer | null {
  const t = nl(text);
  const mermaidRaw = /```[ \t]*mermaid[^\n]*\n[\s\S]*?\n?```/i.exec(t)?.[0];
  const mermaid = extractMermaid(t);
  if (mermaid) return { form: "mermaid", body: mermaid, mixed: restOf(t, mermaidRaw ?? mermaid) };
  const svg = extractSvg(t);
  if (svg === "incomplete") return { form: "svgIncomplete" };
  if (svg) return { form: "svg", svg: svg.svg, elements: (svg.svg.match(/<[A-Za-z]/g) ?? []).length, mixed: restOf(t, svg.raw) };
  const table = extractTable(t);
  if (table) {
    // Enveloppe ```markdown / ``` autour du tableau : pas « autre chose ».
    const rest = t.replace(table, "").replace(/^\s*(`{3,}|~{3,})[^\n]*$/gm, "");
    return { form: "table", body: table, mixed: rest.trim().length > 0 };
  }
  const message = t.trim();
  return message ? { form: "sentence", message } : null;
}

/** Texte à insérer pour une réponse, ou null s'il n'y a rien d'utilisable (une image SVG passe par `saveChartSvg`). */
export function slashInsertText(kind: SlashKind, text: string): string | null {
  if (kind === "chart" || kind === "table") {
    const c = chartAnswer(text);
    // « Faire un tableau » : un tableau seulement.
    if (kind === "table") return c?.form === "table" ? c.body : null;
    return c && (c.form === "mermaid" || c.form === "table") ? c.body : null;
  }
  const body = text.replace(/\r\n?/g, "\n").trim();
  return body || null;
}

/** La sélection contient-elle des données chiffrées (au moins deux nombres) ? */
export function hasNumbers(text: string): boolean {
  return (text.match(/\d+(?:[.,]\d+)?/g)?.length ?? 0) >= 2;
}

/** Caractères de la note envoyés pour les emojis suggérés (le service n'en lit pas plus). */
export const EMOJI_NOTE_CHARS = 2000;

/**
 * Texte de la note envoyé pour `suggestEmoji` : ses `EMOJI_NOTE_CHARS`
 * premiers caractères (points de code, jamais une moitié de paire). Le titre
 * est lu par le service sur la page.
 */
export function emojiNoteText(text: string): string {
  if (text.length <= EMOJI_NOTE_CHARS) return text;
  return Array.from(text.slice(0, EMOJI_NOTE_CHARS * 2)).slice(0, EMOJI_NOTE_CHARS).join("");
}

/**
 * Emojis d'une réponse de `suggestEmoji` (graphèmes pictographiques, sans
 * doublon, au plus `max`).
 */
export function parseEmojis(text: string, max = 8): string[] {
  const out: string[] = [];
  const graphemes =
    typeof Intl !== "undefined" && "Segmenter" in Intl
      ? Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (s) => s.segment)
      : Array.from(text);
  for (const g of graphemes) {
    if (!/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(g)) continue;
    if (!out.includes(g)) out.push(g);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Change à appliquer pour Garder : `body` à la place de `from..to`, avec des
 * lignes vides autour s'il fait plusieurs lignes (ou si c'est un bloc) et que
 * du texte le touche.
 */
export function insertionFor(state: EditorState, from: number, to: number, body: string, block: boolean): { from: number; to: number; insert: string } {
  const doc = state.doc;
  const multi = block || body.includes("\n");
  if (!multi) return { from, to, insert: body };
  const a = doc.lineAt(from);
  const b = doc.lineAt(to);
  let before = "";
  if (doc.sliceString(a.from, from).trim()) before = "\n\n";
  else if (a.number > 1 && doc.line(a.number - 1).text.trim()) before = "\n";
  let after = "";
  if (doc.sliceString(to, b.to).trim()) after = "\n\n";
  else if (b.number < doc.lines && doc.line(b.number + 1).text.trim()) after = "\n";
  return { from, to, insert: before + body + after };
}

// ------------------------------------------------------------- contrôleur

/**
 * Une session à la fois par éditeur. Comme la pilule : rappels du service liés
 * à un jeton (ceux d'une demande remplacée, arrêtée ou abandonnée sont
 * ignorés), morceaux mis de côté pendant une composition IME.
 */
export class AiSlashController {
  private token: object | null = null;
  private run: AiRun | null = null;
  private deferred: SessionPatch | null = null;
  private flushQueued = false;
  private view: EditorView | null = null;
  private seq = 0;
  /** Consigne de la session (écriture libre, plan). */
  private instruction = "";
  /** Enregistrement d'une image SVG en cours (Garder) ; remplacé ou annulé : résultat relâché. */
  private saveToken: object | null = null;

  constructor(private readonly getHost: () => AiSlashHost | null | undefined) {}

  /** Extensions de base (les deux modes : la session survit le temps d'abandonner). */
  extension(): Extension {
    return [
      slashMenuField,
      slashSessionField,
      slashAvailable.of(() => {
        const h = this.getHost();
        return !!h && (h.enabled?.() ?? true);
      }),
      showTooltip.compute([slashMenuField], (state) => this.tooltip(state)),
      theme,
      Prec.highest(
        keymap.of([
          // Composition IME en cours : ces touches sont à l'IME (choix d'un candidat).
          { key: "ArrowDown", run: (v) => !v.composing && this.move(v, 1) },
          { key: "ArrowUp", run: (v) => !v.composing && this.move(v, -1) },
          { key: "Enter", run: (v) => !v.composing && this.pickSelected(v) },
          { key: "Tab", run: (v) => !v.composing && this.pickSelected(v) },
          {
            key: "Escape",
            run: (view) => {
              if (view.composing) return false;
              if (slashMenu(view.state)) {
                view.dispatch({ effects: closeMenu.of(null) });
                return true;
              }
              if (!slashSession(view.state)) return false;
              this.discard();
              return true;
            },
          },
        ]),
      ),
      EditorView.domEventHandlers({
        blur: (_e, view) => {
          if (slashMenu(view.state)) setTimeout(() => view.dom.isConnected && slashMenu(view.state) && !view.hasFocus && view.dispatch({ effects: closeMenu.of(null) }), 0);
          return false;
        },
        compositionend: () => {
          setTimeout(() => this.queueFlush(), 0);
          return false;
        },
      }),
      EditorView.updateListener.of((u) => {
        this.view = u.view;
        this.awaitAvailability(u);
        if (u.transactions.some(slashSessionLost)) this.lost();
        const s = slashSession(u.state);
        if (s && (s !== slashSession(u.startState) || u.startState.readOnly !== u.state.readOnly)) s.model.set(this.viewOf(s, u.state));
        if (this.deferred && !u.view.composing) this.queueFlush();
      }),
    ];
  }

  /**
   * « / » tapé alors que la disponibilité de l'assistant n'est pas encore connue
   * (état du CLI lu en différé au démarrage) : le menu s'ouvre à la fin de la
   * lecture si l'assistant est disponible et que le « / » est toujours là (texte
   * d'avant inchangé, curseur après lui : vérifié par `slashMenuField`).
   */
  private awaitAvailability(u: ViewUpdate): void {
    if (slashMenu(u.state)) return;
    let at: number | null = null;
    for (const tr of u.transactions) {
      if (at !== null) at = tr.changes.mapPos(at, 1);
      const typed = typedSlash(tr);
      if (typed !== null && slashAllowedAt(tr.startState, typed, true)) at = tr.changes.mapPos(typed, -1);
    }
    if (at === null) return;
    const wait = this.getHost()?.whenAvailable?.();
    if (!wait) return;
    const view = u.view;
    const doc = u.state.doc;
    const pos = at;
    void wait.then(() => {
      if (!view.dom.isConnected || slashMenu(view.state) || slashSession(view.state)) return;
      // Texte modifié avant le « / » : position périmée, pas de menu.
      if (view.state.doc.sliceString(0, pos + 1) !== doc.sliceString(0, pos + 1)) return;
      view.dispatch({ effects: reopenMenu.of(pos) });
    });
  }

  /** Extension du mode riche : le menu « / » ne s'ouvre que là. */
  richExtension(): Extension {
    return slashOn.of(true);
  }

  attach(view: EditorView): void {
    this.view = view;
    // État repris d'un instantané : jamais de bloc ni de menu sans demande.
    if (slashSession(view.state) || slashMenu(view.state)) view.dispatch({ effects: [endSlash.of(null), closeMenu.of(null)] });
  }

  get session(): AiSlashSession | null {
    return this.view ? slashSession(this.view.state) : null;
  }

  /** Modèle du bloc ouvert (pour les rappels du composant). */
  get current(): SlashModel | null {
    return this.session?.model ?? null;
  }

  get running(): boolean {
    return this.run !== null;
  }

  // ------------------------------------------------------------ menu

  private tooltip(state: EditorState): Tooltip | null {
    const m = slashMenu(state);
    if (!m) return null;
    return { pos: m.from, above: false, strictSide: false, arrow: false, create: this.createMenu };
  }

  private readonly createMenu = (view: EditorView): TooltipView => {
    const dom = document.createElement("div");
    dom.className = "cm-ai-slash-menu";
    dom.setAttribute("role", "listbox");
    dom.setAttribute("aria-label", "Assistant IA");
    dom.dataset.testid = "ai-slash-menu";
    dom.addEventListener("mousedown", (e) => e.preventDefault());
    const render = (state: EditorState) => {
      const m = slashMenu(state);
      dom.textContent = "";
      if (!m) return;
      const head = document.createElement("div");
      head.className = "cm-ai-slash-head";
      head.textContent = "Assistant IA";
      head.setAttribute("aria-hidden", "true");
      dom.appendChild(head);
      m.items.forEach((it, i) => {
        const opt = document.createElement("div");
        opt.className = "cm-ai-slash-opt";
        opt.setAttribute("role", "option");
        opt.setAttribute("aria-selected", String(i === m.selected));
        opt.dataset.testid = `ai-slash-opt-${it.kind}`;
        const lab = document.createElement("span");
        lab.className = "lab";
        lab.textContent = it.label;
        const hint = document.createElement("span");
        hint.className = "hint";
        hint.textContent = it.hint;
        opt.append(lab, hint);
        opt.addEventListener("click", () => this.pick(view, it));
        dom.appendChild(opt);
      });
    };
    render(view.state);
    return {
      dom,
      update: (u) => {
        if (slashMenu(u.state) !== slashMenu(u.startState)) render(u.state);
      },
      offset: { x: 0, y: 4 },
    };
  };

  private move(view: EditorView, d: number): boolean {
    if (!slashMenu(view.state)) return false;
    view.dispatch({ effects: moveMenu.of(d) });
    return true;
  }

  private pickSelected(view: EditorView): boolean {
    const m = slashMenu(view.state);
    if (!m) return false;
    this.pick(view, m.items[m.selected]);
    return true;
  }

  /** Choix d'une entrée : le menu se ferme, le bloc s'ouvre sur la saisie « /… ». */
  pick(view: EditorView, item: SlashItem): boolean {
    const m = slashMenu(view.state);
    if (!m) return false;
    const to = view.state.selection.main.head;
    view.dispatch({ effects: closeMenu.of(null) });
    return this.open({ from: m.from, to, kind: item.kind, origin: "slash" });
  }

  // ---------------------------------------------------------- session

  /**
   * Ouvre le bloc sur `from..to` (saisie masquée ; vide : point d'ancrage).
   * `false` : pas d'hôte, assistant désactivé, lecture seule.
   */
  open(spec: { from: number; to: number; kind: SlashKind; origin: SlashOrigin; selection?: string | null }): boolean {
    const view = this.view;
    const host = this.getHost();
    if (!view || !host || view.state.readOnly || !(host.enabled?.() ?? true)) return false;
    this.end();
    this.instruction = spec.kind === "plan" ? PLAN_INSTRUCTION : spec.kind === "table" ? TABLE_INSTRUCTION : "";
    const status: SlashStatus = spec.kind === "write" ? "prompt" : "pending";
    const base = { id: ++this.seq, from: spec.from, to: spec.to, kind: spec.kind, origin: spec.origin, selection: spec.selection ?? null, status, phase: "idle" as AiUiPhase, text: "", error: null };
    const model = new SlashModel(this, { ...this.viewFields(base, view.state), draft: "" }, host.mountSlashBlock);
    const s: AiSlashSession = { ...base, model };
    view.dispatch({ effects: [closeMenu.of(null), startSlash.of(s)] });
    if (status === "pending") this.launch(host);
    return true;
  }

  /** Consigne libre envoyée depuis le bloc. */
  submit(model: SlashModel, instruction: string): void {
    const s = this.session;
    const host = this.getHost();
    if (!s || s.model !== model || !host || s.status !== "prompt") return;
    const text = instruction.trim();
    if (!text) return;
    this.instruction = text;
    this.patch({ status: "pending", phase: "listen", text: "", error: null });
    this.launch(host);
  }

  private launch(host: AiSlashHost) {
    this.abort();
    if (this.session?.saving || this.session?.saveError) this.patch({ saving: false, saveError: null });
    const token = {};
    this.token = token;
    void this.request(token, host);
  }

  private async request(token: object, host: AiSlashHost) {
    let ok = false;
    try {
      ok = await host.ensureConsent();
    } catch {
      ok = false;
    }
    const view = this.view;
    if (this.token !== token || !view) return;
    const s = slashSession(view.state);
    if (!ok || !s) return this.end();
    const doc = view.state.doc;
    const before = doc.sliceString(Math.max(0, s.from - SLASH_BEFORE_CHARS), s.from);
    const after = doc.sliceString(s.to, Math.min(doc.length, s.to + SLASH_AFTER_CHARS));
    const action = s.kind === "plan" || s.kind === "write" ? "write" : s.kind === "table" ? "chart" : s.kind;
    const req: AiRunRequest = {
      action,
      pageId: host.pageId,
      // La saisie « /… » n'est pas du texte de la note.
      noteText: doc.sliceString(0, s.from) + doc.sliceString(s.to),
      cursor: s.from,
      selection: s.selection,
      before,
      after,
      instruction: action === "write" || s.kind === "table" ? this.instruction : null,
    };
    const live = () => this.token === token;
    this.patch({ status: "pending", phase: "listen", text: "", error: null, saving: false, saveError: null });
    this.run = host.run(req, {
      onPhase: (phase) => {
        if (live()) this.update({ phase });
      },
      onDelta: (_chunk, full) => {
        if (live()) this.update({ text: full, status: "streaming", phase: "write" });
      },
      onDone: (full) => {
        if (!live()) return;
        this.run = null;
        this.token = null;
        if (!full.trim()) return this.update({ status: "error", phase: "error", text: "", error: "L'assistant n'a rien proposé." });
        this.update({ text: full, status: "done", phase: "done" });
      },
      onError: (err: AiFrontError, partial: string) => {
        if (!live()) return;
        this.run = null;
        this.token = null;
        if (err.code === "cancelled") return;
        this.update({ status: "error", phase: "error", text: partial, error: err.message });
      },
    });
  }

  private patch(v: SessionPatch) {
    const view = this.view;
    if (view && slashSession(view.state)) view.dispatch({ effects: updateSlash.of(v) });
  }

  private update(v: SessionPatch) {
    const view = this.view;
    if (!view || !slashSession(view.state)) return;
    if (view.composing) {
      this.deferred = { ...this.deferred, ...v };
      return;
    }
    if (this.deferred) {
      v = { ...this.deferred, ...v };
      this.deferred = null;
    }
    view.dispatch({ effects: updateSlash.of(v) });
  }

  private queueFlush() {
    if (this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      const view = this.view;
      if (!this.deferred || !view || view.composing) return;
      const v = this.deferred;
      this.deferred = null;
      if (slashSession(view.state)) view.dispatch({ effects: updateSlash.of(v) });
    });
  }

  private viewFields(s: Omit<AiSlashSession, "model">, state: EditorState): Omit<SlashBlockView, "draft"> {
    const isChart = s.kind === "chart" || s.kind === "table";
    const chart = s.status === "done" && isChart ? chartAnswer(s.text) : null;
    const svgOk = s.kind === "chart" && chart?.form === "svg" && !!this.getHost()?.saveChartSvg;
    const body = s.status === "done" ? slashInsertText(s.kind, s.text) : null;
    const saving = !!s.saving;
    const keepHint =
      s.status !== "done"
        ? null
        : state.readOnly
          ? "Indisponible en lecture seule"
          : saving
            ? "Enregistrement de l'image…"
            : s.kind === "table" && chart && chart.form !== "table" && chart.form !== "sentence"
              ? "La réponse n'est pas un tableau"
              : chart?.form === "svgIncomplete"
                ? "Image SVG incomplète"
                : chart?.form === "svg" && !svgOk
                  ? "Image SVG indisponible ici"
                  : !body && !svgOk
                    ? chart?.form === "sentence"
                      ? "Pas de données à représenter : rien à insérer"
                      : isChart
                        ? "Pas de graphique à insérer"
                        : "Rien à insérer"
                    : null;
    const keepNote =
      !keepHint && chart && "mixed" in chart && chart.mixed ? (chart.form === "table" ? "Seul le tableau sera inséré" : "Seul le graphique sera inséré") : null;
    return {
      status: s.status,
      phase: s.phase,
      kind: s.kind,
      origin: s.origin,
      label: KIND_LABEL[s.kind],
      text: s.text,
      error: s.error,
      canKeep: s.status === "done" && (!!body || svgOk) && !saving && !state.readOnly,
      keepHint,
      chart,
      saving,
      saveError: s.saveError ?? null,
      keepNote,
    };
  }

  private viewOf(s: AiSlashSession, state: EditorState): SlashBlockView {
    return { ...this.viewFields(s, state), draft: s.model.get().draft };
  }

  /**
   * Garder : la réponse remplace la saisie « /… » (ou s'insère au point
   * d'ancrage) en UNE étape d'annulation. `false` : rien à garder, lecture
   * seule, ou un bloc affiché serait cassé (refus annoncé).
   */
  keep(): boolean {
    const view = this.view;
    const s = this.session;
    if (!view || !s || s.status !== "done" || s.saving || view.state.readOnly) return false;
    if (s.kind === "chart") {
      const c = chartAnswer(s.text);
      if (c?.form === "svg") return this.keepSvg(s, c.svg);
    }
    const raw = slashInsertText(s.kind, s.text);
    if (!raw) return false;
    // Images distantes absentes de la note : liens (relecture R1b, S1).
    const body = neutralizeRemoteImages(raw, view.state.doc.toString());
    // « Continuer » d'une seule ligne : dans la phrase ; le reste : en bloc.
    const ch = insertionFor(view.state, s.from, s.to, body, s.kind !== "continue");
    const g = guardEdit(view.state.facet(renderedBlocks), ch.from, ch.to, ch.insert, view.state.doc);
    if (g.kind === "select" || g.kind === "reject") {
      this.getHost()?.onNotice?.("error", "Impossible de garder ici : un tableau ou un diagramme serait cassé.");
      return false;
    }
    this.token = null;
    this.deferred = null;
    view.dispatch({
      changes: ch,
      effects: endSlash.of(null),
      selection: { anchor: ch.from + ch.insert.length },
      scrollIntoView: true,
      userEvent: "input.paste.ai",
      annotations: isolateHistory.of("full"),
    });
    view.focus();
    return true;
  }

  /**
   * Garder un graphique SVG (lot 10c) : Rust assainit et écrit l'image à côté
   * de la note, puis son lien remplace la saisie en UNE étape d'annulation,
   * rattachée au fichier comme un collage (`pasteCreated` : Ctrl+Z met le
   * fichier de côté, Ctrl+Y le remet). Session abandonnée, remplacée ou
   * éditeur en lecture seule entre-temps : lien non inséré, fichier relâché.
   * SVG refusé (`SvgSaveError` non réessayable) : réponse en erreur, message
   * dans le bloc. Autre échec : réponse gardée, message, et Garder devient
   * « Réessayer l'enregistrement » (sans relancer l'assistant). Toute
   * exception à l'insertion : fichier relâché, bloc rendu utilisable.
   */
  private keepSvg(s: AiSlashSession, svg: string): boolean {
    const host = this.getHost();
    if (!host?.saveChartSvg) return false;
    const token = {};
    this.saveToken = token;
    this.patch({ saving: true, saveError: null });
    const release = (t: string | null) => {
      if (t) host.releasePastes?.([t]);
    };
    /** Fin de l'enregistrement pour CETTE session (bloc encore là) : plus « Enregistrement… ». */
    const settle = (patch: SessionPatch = {}) => {
      if (this.saveToken === token) this.saveToken = null;
      if (this.session?.id === s.id) this.patch({ saving: false, ...patch });
    };
    host.saveChartSvg(svg).then(
      (rep) => {
        try {
          const view = this.view;
          const cur = this.session;
          if (this.saveToken !== token || !view || !cur || cur.id !== s.id) return release(rep.undoToken);
          if (view.state.readOnly) {
            settle();
            host.onNotice?.("info", "Note en lecture seule : image non insérée.");
            return release(rep.undoToken);
          }
          this.saveToken = null;
          const ch = insertionFor(view.state, cur.from, cur.to, rep.markdownLink, true);
          const g = guardEdit(view.state.facet(renderedBlocks), ch.from, ch.to, ch.insert, view.state.doc);
          if (g.kind === "select" || g.kind === "reject") {
            settle();
            host.onNotice?.("error", "Impossible de garder ici : un tableau ou un diagramme serait cassé.");
            return release(rep.undoToken);
          }
          const effects: StateEffect<unknown>[] = [endSlash.of(null)];
          if (rep.undoToken) effects.push(pasteCreated.of({ tokens: [rep.undoToken], from: ch.from, to: ch.from + ch.insert.length }));
          view.dispatch({
            changes: ch,
            effects,
            selection: { anchor: ch.from + ch.insert.length },
            scrollIntoView: true,
            userEvent: "input.paste.ai",
            annotations: isolateHistory.of("full"),
          });
          this.token = null;
          this.deferred = null;
          if (rep.removed > 0) host.onNotice?.("info", `Image enregistrée : ${rep.removed} élément(s) retiré(s) par sécurité.`);
          view.focus();
        } catch (e) {
          // Lien non inséré (le document n'a pas changé) : fichier relâché.
          console.error(e);
          release(rep.undoToken);
          try {
            settle({ saveError: "Image non insérée." });
          } catch (e2) {
            console.error(e2);
          }
        }
      },
      (err: unknown) => {
        if (this.saveToken !== token) return;
        const message = err instanceof Error && err.message ? err.message : "Image non enregistrée.";
        if (err instanceof SvgSaveError && !err.retryable) settle({ status: "error", phase: "error", error: message });
        else settle({ saveError: message });
      },
    );
    return true;
  }

  /** Réessayer : même demande, sur le texte courant. */
  retry(): void {
    const s = this.session;
    const host = this.getHost();
    if (!s || !host || s.status === "prompt") return;
    this.launch(host);
  }

  /** Abandonner (ou Échap) : demande annulée, document intact, curseur après la saisie. */
  discard(): void {
    const view = this.view;
    const s = this.session;
    this.abort();
    if (!view || !s) return;
    view.dispatch({ effects: endSlash.of(null), selection: { anchor: s.to } });
    view.focus();
  }

  /**
   * Stop : génération arrêtée, réponse partielle proposée (sinon bloc fermé).
   * Aucune demande lancée encore (consentement en attente) : Abandonner.
   */
  stop(): void {
    const s = this.session;
    const run = this.run;
    if (!s) return;
    if (!run) {
      if (s.status === "pending" || s.status === "streaming") this.discard();
      return;
    }
    this.run = null;
    this.token = null;
    run.cancel();
    const text = this.deferred?.text ?? s.text;
    this.deferred = null;
    if (text.trim()) this.update({ text, status: "done", phase: "done" });
    else this.discard();
  }

  abort(): void {
    const run = this.run;
    this.run = null;
    this.token = null;
    this.deferred = null;
    this.saveToken = null; // image en cours d'enregistrement : relâchée à son arrivée
    run?.cancel();
  }

  /** Ferme le bloc et le menu sans rien garder. */
  close(): void {
    this.end();
  }

  /** Changement d'onglet, de page, de panneau, de mode : « Suggestion abandonnée » s'il y avait un bloc. */
  abandon(): void {
    const had = !!this.session;
    this.end();
    if (had) this.getHost()?.onNotice?.("info", "Suggestion abandonnée.");
  }

  private end() {
    this.abort();
    const view = this.view;
    if (!view) return;
    const effects = [];
    if (slashSession(view.state)) effects.push(endSlash.of(null));
    if (slashMenu(view.state)) effects.push(closeMenu.of(null));
    if (effects.length) view.dispatch({ effects });
  }

  private lost() {
    const wasRunning = this.run !== null;
    const host = this.getHost();
    this.abort();
    if (wasRunning) host?.onNotice?.("info", "Génération arrêtée : le texte a été modifié.");
  }

  destroy(): void {
    this.abort();
    this.view = null;
  }
}
