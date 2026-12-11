// Actions IA de la pilule de sélection (lot 9, plan IA §1.4 et §7 Q6, Q8, Q13) :
// Réécrire, Raccourcir, Développer, Traduire. Le résultat REMPLACE la sélection
// sur place, en flux, sur fond « shimmer », puis Garder / Abandonner.
//
// Principe : le document n'est PAS modifié pendant la génération. La plage
// sélectionnée est suivie dans un champ d'état (`aiInlineField`, recalée à
// chaque modification) et seulement DÉCORÉE :
// - en attente du premier morceau : le texte d'origine, sur fond animé ;
// - dès le premier morceau : le texte d'origine est masqué par un widget qui
//   affiche la réponse reçue jusqu'ici (même fond animé), puis, à la fin, un
//   fond fixe (suggestion à garder ou non).
// Conséquences, voulues :
// - Abandonner (ou Échap, ou une erreur) retire les décorations : le texte est
//   identique à l'octet, sans rien à « restaurer » ;
// - l'autosave, les autres colonnes et le disque ne voient jamais le texte en
//   cours (rien n'est écrit tant qu'on n'a pas gardé, plan §1.5) ;
// - Garder applique UNE transaction (plage d'origine ⇒ réponse) isolée dans
//   l'historique : un seul Ctrl+Z la défait ;
// - toute modification qui touche la plage (frappe, collage, Ctrl+Z, texte
//   remplacé par une autre colonne ou depuis le disque) termine la session
//   proprement : demande annulée, décorations retirées, le texte de
//   l'utilisateur reste tel qu'il l'a modifié. Une modification ailleurs ne
//   fait que décaler la plage.
// Indépendant du mode (riche ou Markdown) : le champ est déclaré dans les
// extensions de base de l'éditeur, pas dans celles d'un mode.
//
// Stop (bouton) : arrête la génération ; la réponse partielle reste proposée
// (Garder / Abandonner), ou la session se ferme si rien n'est encore arrivé.
// Échap : annule tout (comme Abandonner).
//
// IME : pendant une composition, les morceaux reçus sont mis de côté et
// appliqués à la fin de la composition (`compositionend`) ; Échap pendant une
// composition appartient à l'IME.
//
// Après relecture (fix lot 9) :
// - verrou : dès que la réponse s'affiche (flux ou terminée), les frappes,
//   Entrée, suppressions, coupes et collages qui touchent la plage sont
//   ignorés (la session reste) ; Ctrl+C / Ctrl+X sur la plage copient la
//   suggestion affichée, jamais le texte d'origine masqué. Ctrl+Z, les
//   modifications externes (autre colonne, disque) ferment toujours la
//   session (arrêt propre) ;
// - Garder recopie les blancs de tête et de queue de la sélection autour de la
//   réponse (Rust la renvoie rognée) et passe par les gardes des blocs
//   affichés (`atomicBlockGuard`, `tableGuard`…) comme un collage
//   (`input.paste.ai`) ; refusé si la réponse casserait un tableau ou un
//   diagramme affiché ;
// - pas d'action sur plusieurs plages, ni sur une sélection qui touche un bloc
//   de code, un diagramme ou un tableau (`aiBlockedReason`).
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { EditorState, type Extension, Prec, StateEffect, StateField, type Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType, keymap } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { guardEdit, renderedBlocks, touchesBlock } from "./atomicBlocks";
import type { AiLangCode } from "../ai/actions";
import { neutralizeRemoteImages } from "../ai/render";
import { fenceRanges } from "./code/runGuard";
import type { AiFrontError, AiRun, AiRunHandlers, AiRunRequest, AiUiPhase } from "../ai/service.svelte";

/** Actions qui remplacent la sélection (pilule). « Expliquer » va au panneau. */
export type AiInlineAction = "rewrite" | "shorten" | "expand" | "translate";

export const INLINE_ACTIONS: readonly AiInlineAction[] = ["rewrite", "shorten", "expand", "translate"];

/** Contexte envoyé de chaque côté de la sélection (Rust tronque aussi, plan §1.5). */
export const CONTEXT_CHARS = 1000;

/** Où en est la session : en attente du 1er morceau, en flux, terminée (à garder ou non). */
export type AiInlineStatus = "pending" | "streaming" | "done";

export interface AiInlineSession {
  /** Plage d'origine dans le document COURANT (recalée à chaque modification). */
  from: number;
  to: number;
  /** Texte d'origine (pour vérification ; le document n'est jamais modifié avant Garder). */
  original: string;
  /** Réponse reçue jusqu'ici. */
  text: string;
  status: AiInlineStatus;
  phase: AiUiPhase;
  action: AiInlineAction;
  /**
   * Relecture R1b : la suggestion contient un bloc de code absent de la
   * sélection ; un premier Garder l'a signalé, le suivant l'applique.
   */
  confirm?: boolean;
}

/** Ce que l'hôte (PagePane) fournit : le service IA et la page. */
export interface AiInlineHost {
  pageId: string;
  ensureConsent(): Promise<boolean>;
  run(req: AiRunRequest, handlers: AiRunHandlers): AiRun;
  /** Message court (erreur de l'assistant, génération interrompue). */
  onNotice?(kind: "info" | "error", message: string): void;
}

// ------------------------------------------------------------------ état

const startEffect = StateEffect.define<{ from: number; to: number; action: AiInlineAction }>();
const updateEffect = StateEffect.define<Partial<Pick<AiInlineSession, "text" | "status" | "phase" | "confirm">>>();
/** Fin voulue de la session (Garder, Abandonner, Échap, erreur) : jamais « perdue ». */
const endEffect = StateEffect.define<null>();

/** Une modification (plage `fromA..toA` de l'ancien document) touche-t-elle la session ? */
function touches(s: Pick<AiInlineSession, "from" | "to">, fromA: number, toA: number): boolean {
  if (fromA === toA) return fromA > s.from && fromA < s.to; // insertion : seulement à l'intérieur
  return fromA < s.to && toA > s.from;
}

/**
 * Réponse habillée des blancs de tête et de queue de la sélection d'origine
 * (Rust renvoie une réponse rognée) : une sélection « Para\n » suivie d'un
 * tableau garde son saut de ligne, un titre ne se colle pas au paragraphe
 * suivant. Sélection faite de blancs seulement : réponse telle quelle.
 */
/**
 * Texte gardé : réponse habillée des blancs de la sélection (`fitToOriginal`),
 * images distantes absentes de la sélection changées en liens (R1b, S1).
 */
export function keptText(original: string, text: string): string {
  return neutralizeRemoteImages(fitToOriginal(original, text), original);
}

/** La réponse contient un bloc de code (``` ou ~~~) que la sélection n'avait pas (R1b). */
export function addsCode(original: string, text: string): boolean {
  return fenceRanges(text).length > 0 && fenceRanges(original).length === 0;
}

export function fitToOriginal(original: string, text: string): string {
  const body = text.replace(/\r\n?/g, "\n").trim();
  if (!original.trim() || !body) return body;
  const lead = /^\s*/.exec(original)![0];
  const trail = /\s*$/.exec(original)![0];
  return lead + body + trail;
}

const CODE_NODES = new Set(["FencedCode", "CodeBlock", "HTMLBlock", "Table"]);

/**
 * Raison pour laquelle la pilule n'offre pas d'action IA sur la sélection
 * (info-bulle), ou null : plusieurs plages, ou sélection qui touche un bloc de
 * code (Mermaid compris), du HTML, un tableau (rendu ou non).
 */
export function aiBlockedReason(state: EditorState): string | null {
  const sel = state.selection;
  if (sel.ranges.length > 1) return "Une seule sélection à la fois pour l'assistant";
  const { from, to } = sel.main;
  if (from >= to) return null;
  if (touchesBlock(state.facet(renderedBlocks), from, to)) return "Indisponible sur un tableau ou un diagramme";
  let hit = false;
  syntaxTree(state).iterate({
    from,
    to,
    enter: (n) => {
      if (hit) return false;
      if (CODE_NODES.has(n.name) && n.from < to && n.to > from) hit = true;
      return !hit;
    },
  });
  // Le haut de la plage peut être DANS un nœud qui commence avant elle.
  if (!hit) {
    for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(from, 1); n; n = n.parent) {
      if (CODE_NODES.has(n.name)) {
        hit = true;
        break;
      }
    }
  }
  return hit ? "Indisponible dans un bloc de code ou un tableau" : null;
}

/** Événements de l'utilisateur bloqués sur la plage verrouillée (frappe, Entrée, suppression, coupe, collage, dépôt). */
const LOCKED_EVENTS = ["input", "delete", "move.drop"];

/**
 * Verrou de la plage (réponse affichée) : une modification de l'utilisateur
 * qui la touche est ignorée, la session reste. Les fins voulues (Garder) et
 * les autres origines (annuler, modification externe) passent.
 */
const lockFilter = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged) return tr;
  const s = tr.startState.field(aiInlineField, false);
  if (!s || s.status === "pending") return tr;
  if (tr.effects.some((e) => e.is(endEffect))) return tr;
  if (!LOCKED_EVENTS.some((e) => tr.isUserEvent(e))) return tr;
  let hit = false;
  tr.changes.iterChangedRanges((fromA, toA) => {
    if (!hit && touches(s, fromA, toA)) hit = true;
  });
  return hit ? { effects: tr.effects.filter((e) => !e.is(startEffect)) } : tr;
});

/** Texte copié d'une sélection qui touche la plage : la suggestion affichée à la place de l'original. */
export function copiedText(state: EditorState): string | null {
  const s = state.field(aiInlineField, false);
  const { from, to } = state.selection.main;
  if (!s || s.status === "pending" || from >= to || to <= s.from || from >= s.to) return null;
  const doc = state.doc;
  const before = from < s.from ? doc.sliceString(from, s.from) : "";
  const after = to > s.to ? doc.sliceString(s.to, to) : "";
  return before + fitToOriginal(s.original, s.text) + after;
}

export const aiInlineField = StateField.define<AiInlineSession | null>({
  create: () => null,
  update(s, tr) {
    for (const e of tr.effects) {
      if (e.is(endEffect)) return null;
    }
    for (const e of tr.effects) {
      if (e.is(startEffect)) {
        const { from, to, action } = e.value;
        // Effet appliqué sur le document de départ de la transaction.
        s = { from, to, original: tr.startState.sliceDoc(from, to), text: "", status: "pending", phase: "listen", action };
      }
    }
    if (!s) return s;
    if (tr.docChanged) {
      let hit = false;
      tr.changes.iterChangedRanges((fromA, toA) => {
        if (!hit && touches(s!, fromA, toA)) hit = true;
      });
      if (hit) return null;
      const from = tr.changes.mapPos(s.from, 1);
      const to = tr.changes.mapPos(s.to, -1);
      if (from !== s.from || to !== s.to) s = { ...s, from, to };
    }
    for (const e of tr.effects) {
      if (e.is(updateEffect)) s = { ...s, ...e.value };
    }
    return s;
  },
  provide: (f) => [
    EditorView.decorations.from(f, decorationsOf),
    EditorView.atomicRanges.of((view) => {
      const s = view.state.field(f, false);
      return s && s.status !== "pending" ? Decoration.set([Decoration.mark({}).range(s.from, s.to)]) : Decoration.none;
    }),
  ],
});

/** Session en cours, ou null. */
export function aiSession(state: EditorState): AiInlineSession | null {
  return state.field(aiInlineField, false) ?? null;
}

/** La session s'est terminée dans cette transaction sans fin voulue (plage touchée). */
export function sessionLost(tr: Transaction): boolean {
  const before = tr.startState.field(aiInlineField, false);
  const after = tr.state.field(aiInlineField, false);
  return !!before && !after && !tr.effects.some((e) => e.is(endEffect));
}

// ------------------------------------------------------------ décorations

class AiOutWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly done: boolean,
  ) {
    super();
  }
  eq(o: AiOutWidget) {
    return o.text === this.text && o.done === this.done;
  }
  toDOM() {
    const el = document.createElement("span");
    this.fill(el);
    return el;
  }
  updateDOM(el: HTMLElement) {
    this.fill(el);
    return true;
  }
  private fill(el: HTMLElement) {
    el.className = `cm-ai-out ${this.done ? "cm-ai-done" : "cm-ai-gen"}`;
    el.dataset.testid = "ai-inline-out";
    // Annoncée une fois terminée (aria-busy pendant le flux).
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.setAttribute("aria-atomic", "true");
    el.setAttribute("aria-busy", this.done ? "false" : "true");
    el.textContent = this.text;
    if (!this.done) {
      const caret = document.createElement("span");
      caret.className = "cm-ai-caret";
      caret.setAttribute("aria-hidden", "true");
      el.appendChild(caret);
    }
  }
  ignoreEvent() {
    return false;
  }
}

const pendingMark = Decoration.mark({ class: "cm-ai-gen", attributes: { "data-testid": "ai-inline-pending" } });

function decorationsOf(s: AiInlineSession | null): DecorationSet {
  if (!s || s.from >= s.to) return Decoration.none;
  if (s.status === "pending") return Decoration.set([pendingMark.range(s.from, s.to)]);
  return Decoration.set([Decoration.replace({ widget: new AiOutWidget(fitToOriginal(s.original, s.text), s.status === "done") }).range(s.from, s.to)]);
}

const theme = EditorView.baseTheme({
  "@keyframes cm-ai-shimmer": {
    from: { backgroundPosition: "0% 50%" },
    to: { backgroundPosition: "200% 50%" },
  },
  ".cm-ai-gen": {
    background: "linear-gradient(90deg, var(--ai-shimmer-1, #cdebec), var(--ai-shimmer-2, #e3dcff), var(--ai-shimmer-1, #cdebec)) 0 50% / 200% 100%",
    animation: "cm-ai-shimmer 1.6s linear infinite",
    borderRadius: "3px",
  },
  ".cm-ai-done": {
    background: "linear-gradient(90deg, var(--ai-gen-bg-1, #eef8f8), var(--ai-gen-bg-2, #f3f0ff))",
    boxShadow: "0 0 0 1px var(--ai-rim, rgba(15, 124, 128, 0.25))",
    borderRadius: "3px",
  },
  ".cm-ai-out": { whiteSpace: "pre-wrap" },
  ".cm-ai-caret": {
    display: "inline-block",
    width: "2px",
    height: "1em",
    marginLeft: "1px",
    verticalAlign: "text-bottom",
    background: "var(--ai-violet, #7c5cff)",
  },
});

// ------------------------------------------------------------- contrôleur

/**
 * Une session à la fois par éditeur. Les rappels du service sont liés à un
 * jeton : ceux d'une demande remplacée, arrêtée ou abandonnée sont ignorés.
 */
export class AiInlineController {
  private token: object | null = null;
  private run: AiRun | null = null;
  /** Morceau reçu pendant une composition IME, appliqué à sa fin. */
  private deferred: Partial<Pick<AiInlineSession, "text" | "status" | "phase" | "confirm">> | null = null;
  private flushQueued = false;
  private view: EditorView | null = null;

  constructor(private readonly getHost: () => AiInlineHost | null | undefined) {}

  /** Extensions à déclarer dans le constructeur de l'éditeur (jamais après coup). */
  extension(): Extension {
    return [
      aiInlineField,
      lockFilter,
      theme,
      EditorView.domEventHandlers({
        copy: (e, view) => this.copy(e, view, false),
        cut: (e, view) => this.copy(e, view, true),
        compositionend: () => {
          // CodeMirror termine la composition après cet événement : vidage différé.
          setTimeout(() => this.queueFlush(), 0);
          return false;
        },
      }),
      Prec.highest(
        keymap.of([
          {
            key: "Escape",
            run: (view) => {
              if (!aiSession(view.state) || view.composing) return false;
              this.discard();
              return true;
            },
          },
        ]),
      ),
      EditorView.updateListener.of((u) => {
        this.view = u.view;
        if (u.transactions.some(sessionLost)) this.lost();
        if (this.deferred && !u.view.composing) this.queueFlush();
      }),
    ];
  }

  /** Vue de l'éditeur (à appeler une fois la vue créée). */
  attach(view: EditorView): void {
    this.view = view;
    // État repris d'un instantané (mémoire d'onglet) : jamais de session sans demande.
    if (aiSession(view.state)) view.dispatch({ effects: endEffect.of(null) });
  }

  get session(): AiInlineSession | null {
    return this.view ? aiSession(this.view.state) : null;
  }

  /** Une demande est en cours (rappels attendus). */
  get running(): boolean {
    return this.run !== null;
  }

  /**
   * Lance une action sur la sélection principale. `false` : lecture seule,
   * sélection vide, pas d'hôte, traduction sans langue, ou sélection refusée
   * (`aiBlockedReason` : plusieurs plages, code, tableau, diagramme).
   */
  start(action: AiInlineAction, lang?: AiLangCode | null): boolean {
    const view = this.view;
    const host = this.getHost();
    if (!view || !host || view.state.readOnly) return false;
    if (action === "translate" && !lang) return false;
    const { from, to } = view.state.selection.main;
    if (from >= to || aiBlockedReason(view.state)) return false;
    this.abort();
    if (aiSession(view.state)) view.dispatch({ effects: endEffect.of(null) });
    const token = {};
    this.token = token;
    view.dispatch({ effects: startEffect.of({ from, to, action }) });
    void this.launch(token, host, action, lang ?? null);
    return true;
  }

  private async launch(token: object, host: AiInlineHost, action: AiInlineAction, lang: AiLangCode | null) {
    let ok = false;
    try {
      ok = await host.ensureConsent();
    } catch {
      ok = false;
    }
    const view = this.view;
    if (this.token !== token || !view) return;
    const s = aiSession(view.state);
    if (!ok || !s) return this.end();
    const doc = view.state.doc;
    const req: AiRunRequest = {
      action,
      pageId: host.pageId,
      noteText: doc.toString(),
      cursor: s.from,
      selection: s.original,
      before: doc.sliceString(Math.max(0, s.from - CONTEXT_CHARS), s.from),
      after: doc.sliceString(s.to, Math.min(doc.length, s.to + CONTEXT_CHARS)),
      targetLang: action === "translate" ? lang : null,
    };
    const live = () => this.token === token;
    this.run = host.run(req, {
      onPhase: (phase) => {
        if (live()) this.update({ phase });
      },
      onDelta: (_chunk, full) => {
        if (live()) this.update({ text: full, status: "streaming", phase: "write", confirm: false });
      },
      onDone: (full) => {
        if (!live()) return;
        this.run = null;
        if (!full.trim()) {
          host.onNotice?.("error", "L'assistant n'a rien proposé.");
          return this.end();
        }
        this.update({ text: full, status: "done", phase: "done" });
      },
      onError: (err: AiFrontError) => {
        if (!live()) return;
        this.run = null;
        if (err.code !== "cancelled") host.onNotice?.("error", err.message);
        this.end();
      },
    });
  }

  private update(v: Partial<Pick<AiInlineSession, "text" | "status" | "phase" | "confirm">>) {
    const view = this.view;
    if (!view || !aiSession(view.state)) return;
    if (view.composing) {
      this.deferred = { ...this.deferred, ...v };
      return;
    }
    if (this.deferred) {
      v = { ...this.deferred, ...v };
      this.deferred = null;
    }
    view.dispatch({ effects: updateEffect.of(v) });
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
      if (aiSession(view.state)) view.dispatch({ effects: updateEffect.of(v) });
    });
  }

  /**
   * Garder : la réponse remplace la plage, en UNE étape d'annulation. `false` :
   * rien à garder (génération en cours, lecture seule, pas de session).
   */
  keep(): boolean {
    const view = this.view;
    const s = this.session;
    if (!view || !s || s.status !== "done" || view.state.readOnly) return false;
    const insert = keptText(s.original, s.text);
    if (!insert) return false;
    // Code ajouté par l'assistant : confirmation (« Garder quand même »).
    if (!s.confirm && addsCode(s.original, s.text)) {
      view.dispatch({ effects: updateEffect.of({ confirm: true }) });
      this.getHost()?.onNotice?.("info", "La suggestion contient du code : vérifiez-la, puis Garder quand même.");
      return false;
    }
    // Blocs affichés (tableau, diagramme) : même contrôle que la garde, à
    // l'avance ; un refus laisserait la session fermée sans rien appliquer.
    const g = guardEdit(view.state.facet(renderedBlocks), s.from, s.to, insert, view.state.doc);
    if (g.kind === "select" || g.kind === "reject") {
      this.getHost()?.onNotice?.("error", "Impossible de garder ici : un tableau ou un diagramme serait cassé.");
      return false;
    }
    this.token = null;
    this.deferred = null;
    // `input.paste.ai` : passe par les gardes des blocs (atomicBlockGuard,
    // tableGuard, editFilter) comme un collage ; « externe » pour runGuard.
    view.dispatch({
      changes: { from: s.from, to: s.to, insert },
      effects: endEffect.of(null),
      selection: { anchor: s.from + insert.length },
      scrollIntoView: true,
      userEvent: "input.paste.ai",
      annotations: isolateHistory.of("full"),
    });
    return true;
  }

  /** Copie / coupe sur la plage : la suggestion affichée, jamais l'original masqué ; rien n'est coupé. */
  private copy(e: ClipboardEvent, view: EditorView, cut: boolean): boolean {
    const text = copiedText(view.state);
    if (text === null) return false;
    e.preventDefault();
    e.clipboardData?.setData("text/plain", text);
    void cut; // coupe : copie seulement, la plage est verrouillée
    return true;
  }

  /** Abandonner (ou Échap) : demande annulée, texte d'origine intact, sélection rendue. */
  discard(): void {
    const view = this.view;
    const s = this.session;
    this.abort();
    if (!view || !s) return;
    view.dispatch({ effects: endEffect.of(null), selection: { anchor: s.from, head: s.to } });
  }

  /** Stop : arrête la génération ; la réponse partielle reste proposée, sinon la session se ferme. */
  stop(): void {
    const s = this.session;
    const run = this.run;
    if (!s || !run) return;
    // Jeton retiré AVANT l'annulation : l'erreur `cancelled` du service est ignorée.
    this.run = null;
    this.token = null;
    run.cancel();
    const text = this.deferred?.text ?? s.text;
    this.deferred = null;
    if (text.trim()) this.update({ text, status: "done", phase: "done" });
    else this.end();
  }

  /** Annule la demande en cours sans toucher à l'état (changement de page, destruction). */
  abort(): void {
    const run = this.run;
    this.run = null;
    this.token = null;
    this.deferred = null;
    run?.cancel();
  }

  /** Ferme la session sans rien garder (demande annulée), sans rendre la sélection. */
  close(): void {
    this.end();
  }

  /**
   * Changement d'onglet, de page ou de panneau : session fermée, et message
   * « Suggestion abandonnée » s'il y en avait une (en cours ou non gardée).
   */
  abandon(): void {
    const had = !!this.session;
    this.end();
    if (had) this.getHost()?.onNotice?.("info", "Suggestion abandonnée.");
  }

  private end() {
    this.abort();
    const view = this.view;
    if (view && aiSession(view.state)) view.dispatch({ effects: endEffect.of(null) });
  }

  /** Plage touchée par une autre modification : arrêt propre. */
  private lost() {
    const wasRunning = this.run !== null;
    const host = this.getHost();
    this.abort();
    if (wasRunning) host?.onNotice?.("info", "Génération arrêtée : le texte sélectionné a été modifié.");
  }

  destroy(): void {
    this.abort();
    this.view = null;
  }
}

/** Contexte d'« Expliquer » (panneau) : sélection et texte autour. */
export function explainContext(state: EditorState): { noteText: string; selection: string; before: string; after: string; cursor: number } | null {
  const { from, to } = state.selection.main;
  if (from >= to) return null;
  const doc = state.doc;
  return {
    noteText: doc.toString(),
    selection: doc.sliceString(from, to),
    before: doc.sliceString(Math.max(0, from - CONTEXT_CHARS), from),
    after: doc.sliceString(to, Math.min(doc.length, to + CONTEXT_CHARS)),
    cursor: from,
  };
}
