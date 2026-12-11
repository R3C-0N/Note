// Alignement automatique du Markdown d'un tableau MODIFIABLE (lot 7, plan du
// 02/12/2026) : quand la sélection QUITTE un tableau que l'on vient de
// modifier, ou que l'éditeur perd le focus alors qu'elle y est, son texte est
// remis en colonnes avec des espaces (`formatTable`).
//
// - Mode riche seulement : l'extension n'existe que dans `tableRich()` (en mode
//   Markdown, le texte reste tel qu'on le tape).
// - Seulement un tableau MODIFIÉ pendant la visite (frappe, collage, commande
//   du tableau, annulation…) : traverser un tableau au clavier ou à la souris
//   ne réécrit pas le fichier. Changement « externe » (transaction hors
//   historique : `setText` depuis le disque ou l'autre zone, état repris,
//   alignement lui-même) : ne marque rien, ne déclenche rien. L'alignement fait
//   dans une zone arrive dans l'autre par la synchronisation habituelle
//   (`setText` en plusieurs plages : le curseur de l'autre zone reste en place).
// - L'état « tableau modifié » est un champ d'état (`alignField`) : il suit
//   l'`EditorState`, donc la mémoire d'onglet (`snapshot` / `restore`).
// - Une transaction séparée, HORS HISTORIQUE (`addToHistory` faux) : Ctrl+Z
//   annule toujours les frappes faites dans le tableau (l'historique est
//   recalé sur l'alignement), et l'alignement n'est jamais lui-même annulé ni
//   rejoué (pas de va-et-vient). Elle n'est pas marquée « externe » : l'autosave
//   enregistre le texte aligné (`onChange`).
// - Jamais en lecture seule, jamais pendant une composition IME (repoussé à
//   la fin de la composition, tous les tableaux quittés entre-temps compris),
//   jamais pour un tableau de repli ou laissé en texte (`tablesNear` ne rend
//   que les tableaux `editable`), jamais si le tableau est déjà aligné (aucune
//   transaction vide).
// - Une commande qui garde le curseur dans le tableau (Tab qui ajoute une
//   rangée, Entrée, Alt+↑/↓) n'aligne rien : seule la sortie compte.
// - Perte du focus : pas quand le focus reste dans l'éditeur (bulle de lien,
//   dont l'adresse vise des positions du document, barre d'outils du
//   tableau) ; curseur gardé dans sa cellule (`formatTable(t, head)`). Le
//   focus qui sort ensuite de la barre vers l'extérieur compte comme une perte
//   (`focusout` sur `view.dom`).
// - Différé d'une micro-tâche : CodeMirror interdit de répartir une
//   transaction pendant la mise à jour d'une vue. Tout est revérifié à ce
//   moment (vue détruite, mode changé, curseur revenu dans le tableau).
import { Annotation, type EditorState, StateEffect, StateField, Transaction } from "@codemirror/state";
import { type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { type Change, type ParsedTable, formatTable } from "./edit";
import { tablesNear } from "./guard";

/** Marque la transaction d'alignement (tests, autres extensions). */
export const tableAligned = Annotation.define<boolean>();

/** Le tableau qui commence à cette position redevient « modifié » (curseur revenu dedans avant l'alignement). */
const markDirty = StateEffect.define<number>();

/** Tableau modifiable qui contient `pos` (bornes comprises), ou `null`. */
function tableHere(state: EditorState, pos: number): ParsedTable | null {
  return tablesNear(state, pos, pos).find((t) => pos >= t.from && pos <= t.to) ?? null;
}

/** Transaction « externe » (hors historique) : `setText`, état repris, alignement. */
const external = (tr: Transaction) => tr.annotation(Transaction.addToHistory) === false;

const inside = (t: { from: number; to: number }, pos: number) => pos >= t.from && pos <= t.to;

interface Visit {
  /** Début du tableau où est le curseur (suivi à travers les changements). */
  from: number;
  /** Modifié par l'utilisateur depuis que le curseur y est entré. */
  dirty: boolean;
}

interface AlignState {
  visit: Visit | null;
  /** Tableaux modifiés que le curseur vient de quitter (les plus récents), numérotés. */
  exits: readonly { seq: number; from: number }[];
  seq: number;
}

/** Nombre de sorties gardées (le greffon les lit après chaque mise à jour). */
const MAX_EXITS = 16;

/** Visite du tableau sous le curseur et sorties de tableaux modifiés (voir l'en-tête du module). */
export const alignField = StateField.define<AlignState>({
  create(state) {
    const t = tableHere(state, state.selection.main.head);
    return { visit: t ? { from: t.from, dirty: false } : null, exits: [], seq: 0 };
  },
  update(v, tr) {
    const marks = tr.effects.filter((e) => e.is(markDirty));
    if (!tr.docChanged && !tr.selection && !marks.length) return v;
    let visit = v.visit && tr.docChanged ? { ...v.visit, from: tr.changes.mapPos(v.visit.from, 1) } : v.visit;
    let exits = tr.docChanged ? v.exits.map((e) => ({ ...e, from: tr.changes.mapPos(e.from, 1) })) : v.exits;
    let seq = v.seq;
    for (const e of marks) if (visit && visit.from === e.value) visit = { ...visit, dirty: true };
    const ext = external(tr);
    const aligned = !!tr.annotation(tableAligned);
    const hit = (t: ParsedTable) => {
      let h = false;
      if (tr.docChanged) tr.changes.iterChangedRanges((_a, _b, fromB, toB) => void (h ||= fromB <= t.to && toB >= t.from));
      return h;
    };
    const touched = (t: ParsedTable) => !ext && hit(t);
    const now = tableHere(tr.state, tr.state.selection.main.head);
    if (visit && now && now.from === visit.from) {
      // Toujours dans le même tableau ; aligné (perte du focus) : plus rien à faire.
      visit = { from: now.from, dirty: aligned && hit(now) ? false : visit.dirty || touched(now) };
    } else {
      // Sortie (et peut-être entrée dans un autre tableau). Changement externe : rien.
      if (visit && !ext) {
        const old = tableHere(tr.state, visit.from);
        if (old && old.from === visit.from && (visit.dirty || touched(old))) {
          exits = [...exits.filter((e) => e.from !== old.from), { seq: ++seq, from: old.from }].slice(-MAX_EXITS);
        }
      }
      visit = now ? { from: now.from, dirty: touched(now) } : null;
    }
    return { visit, exits, seq };
  },
});

class AutoAlign {
  /** Dernière sortie lue dans `alignField`. */
  private seen: number;
  /** Débuts des tableaux à aligner (suivis), en attente de la micro-tâche ou de la fin d'une composition. */
  private pending: number[] = [];
  /** Perte du focus avec le curseur dans un tableau modifié. */
  private blurred = false;
  private scheduled = false;
  private destroyed = false;

  /**
   * Focus qui quitte l'éditeur depuis un élément de `view.dom` hors du texte
   * (barre d'outils du tableau, lot 9) : CodeMirror ne signale pas cette perte
   * (`focusChanged` l'a déjà été en passant du texte à la barre), elle est donc
   * suivie ici. Un focus qui reste dans l'éditeur ne compte pas.
   */
  private readonly onFocusOut = (e: FocusEvent) => {
    const next = e.relatedTarget;
    if (next instanceof Node && this.view.dom.contains(next)) return;
    if (!this.view.state.field(alignField, false)?.visit?.dirty) return;
    this.blurred = true;
    if (!this.composing()) this.schedule();
  };

  constructor(readonly view: EditorView) {
    this.seen = view.state.field(alignField).seq;
    view.dom.addEventListener("focusout", this.onFocusOut);
  }

  update(u: ViewUpdate) {
    if (u.docChanged && this.pending.length) this.pending = this.pending.map((p) => u.changes.mapPos(p, 1));
    const f = u.state.field(alignField);
    for (const e of f.exits) if (e.seq > this.seen && !this.pending.includes(e.from)) this.pending.push(e.from);
    this.seen = f.seq;
    if (u.focusChanged) this.blurred = !u.view.hasFocus && !!f.visit?.dirty;
    if ((this.pending.length || this.blurred) && !this.composing()) this.schedule();
  }

  private composing() {
    return this.view.composing || this.view.compositionStarted;
  }

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.run();
    });
  }

  /** Aligne les tableaux en attente, si c'est toujours d'actualité, en une transaction. */
  private run() {
    const view = this.view;
    if (this.destroyed || this.composing()) return; // composition : repris à la prochaine mise à jour
    const pending = this.pending;
    const blurred = this.blurred;
    this.pending = [];
    this.blurred = false;
    const { state } = view;
    if (state.readOnly) return;
    const sel = state.selection.main;
    const changes: Change[] = [];
    const done = new Set<number>();
    const effects: StateEffect<number>[] = [];
    let selection: { anchor: number; head: number } | undefined;
    for (const at of pending) {
      const t = tableHere(state, at);
      if (!t || t.from !== at || done.has(t.from)) continue;
      done.add(t.from);
      // Revenu dans le tableau entre-temps : alignement à la prochaine sortie.
      if (inside(t, sel.head)) effects.push(markDirty.of(t.from));
      else changes.push(...formatTable(t).changes);
    }
    // Perte du focus : sauf focus resté dans l'éditeur (bulle de lien).
    const visit = state.field(alignField).visit;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (blurred && visit?.dirty && !view.hasFocus && !(active && view.dom.contains(active)) && !done.has(visit.from)) {
      const t = tableHere(state, visit.from);
      if (t && t.from === visit.from && inside(t, sel.head)) {
        const e = formatTable(t, sel.head);
        // Curseur gardé dans sa cellule (positions justes si rien d'autre n'est aligné avant).
        if (!changes.length && sel.empty && state.selection.ranges.length === 1) selection = e.selection;
        changes.push(...e.changes);
      }
    }
    if (!changes.length && !effects.length) return; // déjà aligné
    changes.sort((a, b) => a.from - b.from || a.to - b.to);
    view.dispatch({
      changes,
      ...(selection ? { selection } : {}),
      effects,
      annotations: [Transaction.addToHistory.of(false), tableAligned.of(true)],
    });
  }

  destroy() {
    this.destroyed = true;
    this.view.dom.removeEventListener("focusout", this.onFocusOut);
  }
}

/** Alignement automatique en quittant un tableau modifié (voir l'en-tête du module). */
export const tableAutoAlign = [alignField, ViewPlugin.fromClass(AutoAlign)];
