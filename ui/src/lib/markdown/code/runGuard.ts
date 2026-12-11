// Garde « modification externe » du bouton Exécuter (1.3.0, lot 7, plan §3.8,
// décision D9) : après une modification d'un bloc ``` qui n'a pas été tapée
// dans cet éditeur, le bouton reste grisé `RUN_GUARD_MS` (2 s), le temps de
// voir ce qui a changé avant de lancer quoi que ce soit.
// - Externe : transaction marquée `External` (texte remplacé de l'extérieur :
//   synchronisation, autre colonne de la vue scindée, rechargement depuis le
//   disque, état repris), ou `Transaction.remote`, ou collage / dépôt
//   (`input.paste`, `input.drop`, collage de tableau `input.table` de
//   `table/pasteGrid.ts` : le texte vient d'ailleurs), ou sans
//   événement d'origine utilisateur (`input`, `delete`, `move`, `undo`,
//   `redo`, `select`). Une frappe, un Entrée, une suppression ne grisent rien.
// - Le champ ne connaît pas les blocs : il garde les plages modifiées (dans le
//   document courant, recalées à chaque modification) avec leur heure, au
//   plus `MAX_TOUCHES` ; `runBlockedUntil` regarde au moment de la question
//   si l'une d'elles touche le bloc (l'arbre syntaxique est alors à jour,
//   ce qu'il n'est pas toujours pendant la transaction).
// - `isTrustedEvent` : seul point qui lit `event.isTrusted` (geste réel de
//   l'utilisateur), isolé pour être remplacé dans les tests (jsdom ne crée
//   que des événements non fiables).
import { invertedEffects } from "@codemirror/commands";
import { Annotation, type EditorState, type Extension, Facet, StateEffect, StateField, Transaction } from "@codemirror/state";
import { type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { CodeFence } from "./fence";

/** Texte remplacé de l'extérieur (`MarkdownEditor.setText`, écart d'un état repris…). */
export const External = Annotation.define<boolean>();

/** Durée (ms) pendant laquelle Exécuter reste grisé après une modification externe du bloc. */
export const RUN_GUARD_MS = 2000;
/** Plages gardées au plus ; au-delà, fondues en une seule (plus large : plus prudent). */
const MAX_TOUCHES = 32;

interface Touch {
  from: number;
  to: number;
  /** `Date.now()` de la modification. */
  at: number;
}

const USER_EVENTS = ["input", "delete", "move", "undo", "redo", "select"];

/** Transaction qui modifie le texte sans que ce soit une frappe dans cet éditeur. */
export function isExternalChange(tr: Transaction): boolean {
  if (!tr.docChanged) return false;
  if (tr.annotation(External) || tr.annotation(Transaction.remote)) return true;
  if (tr.isUserEvent("input.paste") || tr.isUserEvent("input.drop") || tr.isUserEvent("input.table")) return true;
  return !USER_EVENTS.some((e) => tr.isUserEvent(e));
}

export const runGuardField = StateField.define<readonly Touch[]>({
  create: () => [],
  update(list, tr) {
    if (!tr.docChanged) return list;
    const now = Date.now();
    const next: Touch[] = [];
    for (const t of list) {
      if (now - t.at >= RUN_GUARD_MS) continue;
      next.push({ from: tr.changes.mapPos(t.from, -1), to: tr.changes.mapPos(t.to, 1), at: t.at });
    }
    if (isExternalChange(tr)) {
      tr.changes.iterChangedRanges((_fa, _ta, from, to) => next.push({ from, to, at: now }));
    }
    if (next.length > MAX_TOUCHES) {
      return [{ from: Math.min(...next.map((t) => t.from)), to: Math.max(...next.map((t) => t.to)), at: Math.max(...next.map((t) => t.at)) }];
    }
    return next.length || list.length ? next : list;
  },
});

/**
 * Heure (`Date.now()`) jusqu'à laquelle Exécuter reste grisé pour le bloc
 * `f` (clôtures comprises) ; 0 si aucune modification externe récente ne le
 * touche. Sans le champ (éditeur d'un autre type) : 0.
 */
export function runBlockedUntil(state: EditorState, f: Pick<CodeFence, "from" | "to">): number {
  const list = state.field(runGuardField, false);
  if (!list) return 0;
  let at = 0;
  for (const t of list) if (t.from <= f.to && t.to >= f.from && t.at > at) at = t.at;
  return at ? at + RUN_GUARD_MS : 0;
}

/** Geste réel de l'utilisateur (clic, ou Entrée / Espace sur le bouton focalisé) ; jamais un événement fabriqué par un script. */
export function isTrustedEvent(e: Event): boolean {
  return e.isTrusted === true;
}

// --------------------------------------------- provenance IA (relecture R1b)
//
// Blocs de code écrits par l'assistant : Garder de la pilule, du menu « / » et
// des extras (`input.paste.ai`), « Insérer dans la note » du panneau
// (`ai.insert`). Leurs plages (clôtures comprises) sont gardées dans l'état,
// recalées à chaque modification, en mémoire seulement (tant que la note est
// ouverte). Le PREMIER Exécuter d'un tel bloc demande une confirmation qui
// montre le code (`code/toolbar.ts`) ; une fois confirmé, la plage n'est plus
// marquée. Les blocs écrits par l'utilisateur ne demandent rien (D13).
// - Blocs reconnus largement (`fenceRanges`) : clôture précédée de `>`, d'une
//   puce, d'un numéro ou d'une indentation quelconque (citation, liste
//   imbriquée). Trop large reste sans effet : seul un bloc exécutable qui
//   touche une plage marquée demande la confirmation.
// - Historique : une modification qui efface ou entame une plage marquée la
//   rend à son annulation (`invertedEffects`) : annuler puis rétablir un
//   Garder, ou annuler la suppression d'un bloc, garde la marque.
// - Vue scindée : chaque éditeur publie le texte de ses plages marquées sous
//   la clé de sa note (`aiCodeNote`) ; un texte reçu de l'extérieur
//   (`External` : autre colonne, disque) qui contient l'un de ces textes dans
//   la partie changée est marqué à son tour. Confirmer dans une colonne ne
//   retire pas la marque de l'autre (elle redemandera).
// - Limites acceptées : un copier-coller manuel du bloc, ou la note rouverte,
//   perd la marque.

/** Événements d'insertion d'un texte écrit par l'assistant. */
export const AI_INSERT_EVENTS = ["input.paste.ai", "ai.insert"] as const;

/**
 * Préfixe de conteneurs avant une clôture : indentation quelconque, `>` de
 * citation, puces et numéros de liste, imbriqués à volonté.
 */
const CONTAINERS = String.raw`(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])))*[ \t]*`;
const FENCE_OPEN = new RegExp(`^${CONTAINERS}(\`{3,}|~{3,})(.*)$`);
const FENCE_CLOSE = new RegExp(`^${CONTAINERS}(\`{3,}|~{3,})[ \\t]*$`);

/**
 * Plages (relatives à `text`) des blocs ``` / ~~~ du texte, clôtures
 * comprises ; un bloc non fermé va jusqu'au bout. Volontairement large
 * (citations, listes, indentation au-delà de 3 espaces) : tout bloc que
 * l'éditeur pourrait lire comme un `FencedCode` est couvert.
 */
export function fenceRanges(text: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  let pos = 0;
  let open: { from: number; marker: string } | null = null;
  for (const line of text.split(/\n/)) {
    const end = pos + line.length;
    if (open) {
      const c = FENCE_CLOSE.exec(line);
      if (c && c[1][0] === open.marker[0] && c[1].length >= open.marker.length) {
        out.push({ from: open.from, to: end });
        open = null;
      }
    } else {
      const m = FENCE_OPEN.exec(line);
      if (m && !(m[1][0] === "`" && m[2].includes("`"))) open = { from: pos, marker: m[1] };
    }
    pos = end + 1;
  }
  if (open) out.push({ from: open.from, to: text.length });
  return out;
}

type Range = { from: number; to: number };

function mapRange(r: Range, m: { mapPos(pos: number, assoc?: number): number }): Range | undefined {
  const from = m.mapPos(r.from, 1);
  const to = m.mapPos(r.to, -1);
  return to > from ? { from, to } : undefined;
}

/** Plage confirmée par l'utilisateur (Exécuter accepté) : n'est plus marquée. */
export const clearAiCode = StateEffect.define<Range>();
/** Plage marquée (rendue par l'historique). */
export const addAiCode = StateEffect.define<Range>({ map: (v, m) => mapRange(v, m) });

/**
 * Clé de la note de l'éditeur (vue scindée : les éditeurs d'une même note
 * partagent leurs plages marquées) ; `null` : pas de partage.
 */
export const aiCodeNote = Facet.define<() => string | null, () => string | null>({
  combine: (v) => v[0] ?? (() => null),
});

/** Durée (ms) pendant laquelle les plages d'un éditeur fermé restent publiées. */
export const SHARE_LINGER_MS = 30_000;

/** Textes des plages marquées, par note puis par éditeur (en mémoire seulement). */
const shared = new Map<string, Map<object, readonly string[]>>();

/** Plages triées, fusionnées quand elles se chevauchent ou se touchent. */
function normalize(list: Range[]): Range[] {
  if (list.length < 2) return list;
  const sorted = [...list].sort((a, b) => a.from - b.from);
  const out: Range[] = [sorted[0]];
  for (const r of sorted.slice(1)) {
    const last = out[out.length - 1];
    if (r.from <= last.to) out[out.length - 1] = { from: last.from, to: Math.max(last.to, r.to) };
    else out.push(r);
  }
  return out;
}

/** Texte reçu de l'extérieur : occurrences, dans la partie changée, des textes marqués par un éditeur de la même note. */
function sharedMatches(tr: Transaction): Range[] {
  if (!tr.docChanged || !tr.annotation(External)) return [];
  const key = tr.startState.facet(aiCodeNote)();
  const byEditor = key ? shared.get(key) : undefined;
  if (!byEditor?.size) return [];
  const texts = new Set<string>();
  for (const l of byEditor.values()) for (const t of l) if (t.trim()) texts.add(t);
  if (!texts.size) return [];
  const doc = tr.newDoc;
  const out: Range[] = [];
  tr.changes.iterChangedRanges((_fa, _ta, fromB, toB) => {
    if (toB <= fromB) return;
    for (const t of texts) {
      const start = Math.max(0, fromB - t.length);
      const win = doc.sliceString(start, Math.min(doc.length, toB + t.length));
      for (let i = win.indexOf(t); i >= 0; i = win.indexOf(t, i + 1)) {
        const from = start + i;
        if (from < toB && from + t.length > fromB) out.push({ from, to: from + t.length });
      }
    }
  });
  return out;
}

export const aiCodeField = StateField.define<readonly Range[]>({
  create: () => [],
  update(list, tr) {
    let next = list as Range[];
    let changed = false;
    if (tr.docChanged && list.length) {
      next = [];
      for (const r of list) {
        const m = mapRange(r, tr.changes);
        if (m) next.push(m);
      }
      changed = true;
    }
    const added: Range[] = [];
    if (tr.docChanged && AI_INSERT_EVENTS.some((e) => tr.isUserEvent(e))) {
      tr.changes.iterChanges((_fa, _ta, fromB, _tb, ins) => {
        for (const r of fenceRanges(ins.toString())) added.push({ from: fromB + r.from, to: fromB + r.to });
      });
    }
    added.push(...sharedMatches(tr));
    for (const e of tr.effects) if (e.is(addAiCode)) added.push(e.value);
    if (added.length) {
      next = normalize([...next, ...added.filter((r) => r.to > r.from && r.to <= tr.newDoc.length)]);
      changed = true;
    }
    for (const e of tr.effects) {
      if (!e.is(clearAiCode)) continue;
      // Seule la plage confirmée est retirée : un autre bloc fusionné avec elle reste marqué.
      const c = e.value;
      const kept: Range[] = [];
      for (const r of next) {
        if (r.to <= c.from || r.from >= c.to) kept.push(r);
        else {
          if (r.from < c.from) kept.push({ from: r.from, to: c.from });
          if (r.to > c.to) kept.push({ from: c.to, to: r.to });
        }
      }
      next = kept;
      changed = true;
    }
    return changed ? next : list;
  },
});

/**
 * Annulation d'une modification qui efface ou entame une plage marquée : la
 * plage d'avant est rendue (positions du document d'avant, celui que
 * l'annulation rétablit). Vaut aussi pour Rétablir : annuler un Garder
 * efface le bloc, le rétablir le remarque.
 */
const aiCodeHistory = invertedEffects.of((tr) => {
  if (!tr.docChanged) return [];
  const list = tr.startState.field(aiCodeField, false);
  if (!list?.length) return [];
  const out: StateEffect<Range>[] = [];
  for (const r of list) {
    let hit = false;
    tr.changes.iterChangedRanges((fromA, toA) => {
      if (fromA < r.to && toA > r.from) hit = true;
    });
    if (hit) out.push(addAiCode.of(r));
  }
  return out;
});

/** Publie le texte des plages marquées de cet éditeur sous la clé de sa note (vue scindée). */
const aiCodeShare = ViewPlugin.fromClass(
  class {
    private readonly token = {};
    private key: string | null = null;
    constructor(view: EditorView) {
      this.sync(view.state);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.startState.field(aiCodeField, false) !== u.state.field(aiCodeField, false)) this.sync(u.state);
    }
    private sync(state: EditorState) {
      const key = state.facet(aiCodeNote)();
      if (this.key !== null && this.key !== key) this.drop(this.key);
      this.key = key;
      if (!key) return;
      const list = state.field(aiCodeField, false) ?? [];
      if (!list.length) return this.drop(key);
      let byEditor = shared.get(key);
      if (!byEditor) shared.set(key, (byEditor = new Map()));
      byEditor.set(
        this.token,
        list.map((r) => state.doc.sliceString(r.from, r.to)),
      );
    }
    private drop(key: string) {
      const byEditor = shared.get(key);
      if (!byEditor) return;
      byEditor.delete(this.token);
      if (!byEditor.size) shared.delete(key);
    }
    destroy() {
      // L'autre colonne reçoit encore le dernier enregistrement de celle-ci
      // (envoyé à la fermeture) : la publication reste un moment.
      const key = this.key;
      if (key) setTimeout(() => this.drop(key), SHARE_LINGER_MS);
    }
  },
);

/** Provenance IA : champ, historique (Annuler / Rétablir), partage entre colonnes d'une même note. */
export const aiCodeProvenance: Extension = [aiCodeField, aiCodeHistory, aiCodeShare];

/** Le bloc `f` (clôtures comprises) a-t-il été écrit par l'assistant et pas encore confirmé ? */
export function isAiCode(state: EditorState, f: { from: number; to: number }): boolean {
  const list = state.field(aiCodeField, false);
  return !!list && list.some((r) => r.from < f.to && r.to > f.from);
}
