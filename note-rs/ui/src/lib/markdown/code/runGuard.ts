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
import { Annotation, type EditorState, StateField, Transaction } from "@codemirror/state";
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
