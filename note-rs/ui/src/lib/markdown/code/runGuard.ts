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
import { Annotation, type EditorState, StateEffect, StateField, Transaction } from "@codemirror/state";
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

/** Événements d'insertion d'un texte écrit par l'assistant. */
export const AI_INSERT_EVENTS = ["input.paste.ai", "ai.insert"] as const;

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/** Plages (relatives à `text`) des blocs ``` / ~~~ du texte, clôtures comprises ; un bloc non fermé va jusqu'au bout. */
export function fenceRanges(text: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  let pos = 0;
  let open: { from: number; marker: string } | null = null;
  for (const line of text.split(/\n/)) {
    const end = pos + line.length;
    if (open) {
      const t = line.trim();
      if (t.length >= open.marker.length && t[0] === open.marker[0] && /^(`+|~+)$/.test(t)) {
        out.push({ from: open.from, to: end });
        open = null;
      }
    } else {
      const m = FENCE_OPEN.exec(line);
      if (m && !(m[1][0] === "`" && line.slice(m[0].length).includes("`"))) open = { from: pos, marker: m[1] };
    }
    pos = end + 1;
  }
  if (open) out.push({ from: open.from, to: text.length });
  return out;
}

/** Plage confirmée par l'utilisateur (Exécuter accepté) : n'est plus marquée. */
export const clearAiCode = StateEffect.define<{ from: number; to: number }>();

export const aiCodeField = StateField.define<readonly { from: number; to: number }[]>({
  create: () => [],
  update(list, tr) {
    let next = list;
    if (tr.docChanged && list.length) {
      const mapped: { from: number; to: number }[] = [];
      for (const r of list) {
        const from = tr.changes.mapPos(r.from, 1);
        const to = tr.changes.mapPos(r.to, -1);
        if (to > from) mapped.push({ from, to });
      }
      next = mapped;
    }
    if (tr.docChanged && AI_INSERT_EVENTS.some((e) => tr.isUserEvent(e))) {
      const added: { from: number; to: number }[] = [];
      tr.changes.iterChanges((_fa, _ta, fromB, _tb, ins) => {
        for (const r of fenceRanges(ins.toString())) added.push({ from: fromB + r.from, to: fromB + r.to });
      });
      if (added.length) next = [...next, ...added];
    }
    for (const e of tr.effects) {
      if (e.is(clearAiCode)) {
        const c = e.value;
        next = next.filter((r) => !(r.from <= c.to && r.to >= c.from));
      }
    }
    return next;
  },
});

/** Le bloc `f` (clôtures comprises) a-t-il été écrit par l'assistant et pas encore confirmé ? */
export function isAiCode(state: EditorState, f: { from: number; to: number }): boolean {
  const list = state.field(aiCodeField, false);
  return !!list && list.some((r) => r.from <= f.to && r.to >= f.from);
}
