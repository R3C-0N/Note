// Fichiers collés ou déposés (en copie) rattachés à l'historique d'annulation
// (décisions du 27/11/2026, section 8). La transaction qui insère les liens
// porte `pasteCreated` ; `invertedEffects` range `pasteRemoved` dans l'entrée
// d'historique, et inversement. Ctrl+Z, qui retire les liens, prévient donc
// l'appelant (`onPasteUndo` : mettre les fichiers de côté) ; Ctrl+Y, qui les
// remet, aussi (`onPasteRedo` : les remettre en place).
//
// ATTENTION : à déclarer dans le constructeur de `MarkdownEditor` (voir
// `restoredState`). Les effets rangés dans l'historique survivent à la mémoire
// d'onglet (EditorState gardé vivant, reconfiguré) ; les écouteurs, eux,
// viennent toujours de l'éditeur courant.
//
// ATTENTION : les rappels (`onPasteUndo`, `onPasteRedo`) s'exécutent PENDANT
// la mise à jour de la vue (écouteur `updateListener`). L'appelant (L5) les
// traite en asynchrone, sans aucun `dispatch` synchrone (CodeMirror refuse un
// dispatch pendant une mise à jour) ; `flushAll()` avant `undoPaste`.
import { invertedEffects } from "@codemirror/commands";
import { type ChangeDesc, type EditorState, type Extension, StateEffect, StateField, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/**
 * Collage (ou dépôt) : jetons rendus par le coeur (`paste_image`,
 * `attach_files` en copie) et plage du texte inséré (liens et sauts de ligne
 * ajoutés autour), dans le document courant.
 */
export interface PasteRec {
  readonly tokens: readonly string[];
  readonly from: number;
  readonly to: number;
}

/** Rappels de l'éditeur courant (lus à chaque transaction, jamais gardés). */
export interface PasteHandlers {
  /** Ctrl+Z vient de retirer les liens de `rec` : mettre ses fichiers de côté (`undoPaste`). */
  onPasteUndo?: (rec: PasteRec) => void;
  /**
   * Ctrl+Y vient de remettre les liens de `rec` (plage du texte remis) :
   * remettre ses fichiers (`redoPaste`). Un `kept` signale un lien cassé :
   * `dropPasteLinks` le retire, hors historique.
   */
  onPasteRedo?: (rec: PasteRec) => void;
}

/** Une plage est-elle entamée par ces changements (recouverte, coupée, ou insertion à l'intérieur) ? */
function touched(from: number, to: number, changes: ChangeDesc): boolean {
  let hit = false;
  changes.iterChangedRanges((fA, tA) => {
    if (fA < to && tA > from) hit = true;
    else if (fA === tA && fA > from && fA < to) hit = true;
  });
  return hit;
}

/**
 * Plage du texte présent (liens dans le document) à travers une modification :
 * `undefined` si elle est entamée (document remplacé par `setText`, lien
 * modifié). Le texte tapé contre la plage reste dehors.
 */
function mapPresent(rec: PasteRec, changes: ChangeDesc): PasteRec | undefined {
  if (touched(rec.from, rec.to, changes)) return undefined;
  return { tokens: rec.tokens, from: changes.mapPos(rec.from, 1), to: changes.mapPos(rec.to, -1) };
}

/**
 * Liens insérés : transaction du collage, ou rétablissement (Ctrl+Y). Rangé
 * dans la branche « rétablir » (liens absents du document), `from`/`to` y
 * désignent le point de réinsertion : simplement remappés, jamais abandonnés
 * (CodeMirror réinsère le texte où qu'il tombe, les fichiers suivent).
 */
export const pasteCreated = StateEffect.define<PasteRec>({
  map: (rec, changes) => {
    const from = changes.mapPos(rec.from, -1);
    return { tokens: rec.tokens, from, to: Math.max(from, changes.mapPos(rec.to, 1)) };
  },
});

/**
 * Liens retirés : annulation (Ctrl+Z). Rangé dans la branche « annuler »
 * (liens présents), `from`/`to` = plage des liens dans le document courant ;
 * entamée par une modification hors historique (`setText`, synchronisation
 * entre colonnes, rechargement disque), l'effet est abandonné : rien n'est
 * mis de côté.
 */
export const pasteRemoved = StateEffect.define<PasteRec>({ map: mapPresent });

/** Oublie la plage suivie d'un collage (liens retirés hors historique par `dropPasteLinks`). */
const forgetLinks = StateEffect.define<string>();

const keyOf = (tokens: readonly string[]) => tokens.join("\n");

/** Plage couverte par le texte inséré d'une transaction (dans le nouveau document), `null` sans changement. */
function insertedRange(tr: Transaction): { from: number; to: number } | null {
  let from = -1;
  let to = -1;
  tr.changes.iterChanges((_fA, _tA, fB, tB) => {
    if (from < 0 || fB < from) from = fB;
    if (tB > to) to = tB;
  });
  return from < 0 ? null : { from, to };
}

/**
 * Plage des liens d'un effet `pasteCreated` (nouveau document). Un seul
 * effet : tout le texte inséré par la transaction. Plusieurs (collage
 * formaté : un lien à la place de chaque image) : l'insertion qui commence
 * à `rec.from` (position dans le document de départ, comme tout effet de
 * la transaction), pour que chaque image garde sa propre plage.
 */
function createdRange(tr: Transaction, rec: PasteRec): { from: number; to: number } {
  let count = 0;
  for (const e of tr.effects) if (e.is(pasteCreated)) count++;
  let changes = 0;
  tr.changes.iterChangedRanges(() => void changes++);
  if (count <= 1 && changes <= 1) return insertedRange(tr) ?? rec;
  const hit: { from: number; to: number }[] = [];
  tr.changes.iterChanges((fA, tA, fB, tB) => {
    if (!hit.length && fA === rec.from && fA === tA && tB > fB) hit.push({ from: fB, to: tB });
  });
  const at = tr.changes.mapPos(rec.from, -1);
  return hit[0] ?? { from: at, to: at };
}

interface PasteState {
  /** Tous les jetons connus de cet état (liens présents ou fichiers mis de côté) : à relâcher quand l'état disparaît. */
  readonly tokens: ReadonlySet<string>;
  /** Plage des liens présents de chaque collage (clé : jetons), tant qu'elle est intacte. */
  readonly live: ReadonlyMap<string, PasteRec>;
}

const pasteState = StateField.define<PasteState>({
  create: () => ({ tokens: new Set(), live: new Map() }),
  update(value, tr) {
    let { tokens, live } = value;
    if (tr.docChanged && live.size) {
      const next = new Map<string, PasteRec>();
      for (const [k, rec] of live) {
        const m = mapPresent(rec, tr.changes);
        if (m) next.set(k, m);
      }
      live = next;
    }
    for (const e of tr.effects) {
      if (e.is(pasteCreated)) {
        if (e.value.tokens.some((t) => !tokens.has(t))) tokens = new Set([...tokens, ...e.value.tokens]);
        const r = createdRange(tr, e.value);
        if (live === value.live) live = new Map(live);
        (live as Map<string, PasteRec>).set(keyOf(e.value.tokens), { tokens: e.value.tokens, from: r.from, to: r.to });
      } else if (e.is(pasteRemoved) || e.is(forgetLinks)) {
        const k = e.is(forgetLinks) ? e.value : keyOf(e.value.tokens);
        if (!live.has(k)) continue;
        if (live === value.live) live = new Map(live);
        (live as Map<string, PasteRec>).delete(k);
      }
    }
    return tokens === value.tokens && live === value.live ? value : { tokens, live };
  },
});

/**
 * Extension de l'historique des collages. `handlers` est lu à chaque
 * transaction (options courantes de l'éditeur, pas une closure figée).
 */
export function pasteUndo(handlers: () => PasteHandlers): Extension {
  return [
    pasteState,
    invertedEffects.of((tr) => {
      const out: StateEffect<PasteRec>[] = [];
      for (const e of tr.effects) {
        if (e.is(pasteCreated)) {
          const r = createdRange(tr, e.value);
          out.push(pasteRemoved.of({ tokens: e.value.tokens, from: r.from, to: r.to }));
        } else if (e.is(pasteRemoved)) {
          const at = tr.changes.mapPos(e.value.from, -1);
          out.push(pasteCreated.of({ tokens: e.value.tokens, from: at, to: at }));
        }
      }
      return out;
    }),
    EditorView.updateListener.of((u) => {
      for (const tr of u.transactions) {
        const undo = tr.isUserEvent("undo");
        const redo = !undo && tr.isUserEvent("redo");
        if (!undo && !redo) continue;
        for (const e of tr.effects) {
          if (undo && e.is(pasteRemoved)) {
            handlers().onPasteUndo?.(e.value);
          } else if (redo && e.is(pasteCreated)) {
            const r = createdRange(tr, e.value);
            handlers().onPasteRedo?.({ tokens: e.value.tokens, from: r.from, to: r.to });
          }
        }
      }
    }),
  ];
}

/** Jetons connus de cet état (à relâcher par `releasePastes` quand l'état est abandonné). */
export function pasteTokens(state: EditorState): string[] {
  return [...(state.field(pasteState, false)?.tokens ?? [])];
}

/** Plage courante des liens du collage `tokens`, `null` s'ils ne sont plus intacts dans le document. */
export function pasteLinksRange(state: EditorState, tokens: readonly string[]): PasteRec | null {
  return state.field(pasteState, false)?.live.get(keyOf(tokens)) ?? null;
}

/**
 * Retire, hors historique, le texte remis par le rétablissement du collage
 * `tokens` (fichier non remis : lien cassé). Non marqué externe : l'autosave
 * part. `false` : liens déjà retirés ou modifiés depuis (avertir plutôt).
 */
export function dropPasteLinks(view: EditorView, tokens: readonly string[]): boolean {
  const rec = pasteLinksRange(view.state, tokens);
  if (!rec) return false;
  view.dispatch({
    changes: { from: rec.from, to: rec.to },
    effects: forgetLinks.of(keyOf(tokens)),
    annotations: Transaction.addToHistory.of(false),
  });
  return true;
}

