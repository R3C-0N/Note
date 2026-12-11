// Blocs atomiques du mode « Richtext » : lignes entières remplacées par un
// widget de bloc (diagramme Mermaid, tableau). Mécanique commune :
// - `renderedBlocks` : les blocs affichés, fournis par le StateField de chaque
//   extension (livePreview n'y pose ni style, ni marques cachées, ni préfixes) ;
// - `guardEdit` / `atomicBlockGuard` : une modification de l'utilisateur ne
//   casse jamais un bloc affiché (ses lignes sont invisibles), y compris un
//   déplacement de ligne (Alt+↑/↓) ou de texte à la souris (`move.drop`) ;
// - `snapOutOfBlocks` : jamais de curseur À L'INTÉRIEUR d'un bloc affiché ;
// - `ComposeGap` : une composition IME / touche morte contre un bloc ne s'y
//   colle pas ;
// - `blockDecorations` / `touchesBlock` : décorations et règle de recalcul.
// `atomicBlocks` réunit garde, curseur et composition (une seule instance,
// dédoublonnée par CodeMirror, quelle que soit l'extension qui l'ajoute).
import { type ChangeDesc, type ChangeSet, type ChangeSpec, EditorSelection, EditorState, type Extension, Facet, type SelectionRange, type StateEffect, type Text, type TransactionSpec } from "@codemirror/state";
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate, type WidgetType } from "@codemirror/view";

export interface AtomicBlock {
  /** Début de la première ligne du bloc. */
  from: number;
  /** Fin de sa dernière ligne. */
  to: number;
  /**
   * Le bloc absorbe la ligne non vide qui le suit (un tableau : toute ligne
   * collée dessous devient une rangée) : le texte écrit sous lui doit en être
   * séparé par une ligne vide (voir `guardEdit`).
   */
  gapAfter?: boolean;
}

/** Blocs affichés comme widgets (toutes extensions confondues), dans l'ordre du document. */
export const renderedBlocks = Facet.define<readonly AtomicBlock[], readonly AtomicBlock[]>({
  combine: (values) => (values.length === 1 ? values[0] : values.flat().sort((a, b) => a.from - b.from)),
});

/** La plage `[from, to]` touche un bloc (bornes comprises). */
export const touchesBlock = (blocks: readonly AtomicBlock[], from: number, to: number) => blocks.some((b) => from <= b.to && to >= b.from);

/** Le bloc est entièrement couvert par la sélection principale (non vide). */
export function isBlockSelected(state: EditorState, b: AtomicBlock): boolean {
  const sel = state.selection.main;
  return !sel.empty && sel.from <= b.from && sel.to >= b.to;
}

/** Widgets de bloc remplaçant chaque bloc (plages atomiques). */
export function blockDecorations<B extends AtomicBlock>(state: EditorState, blocks: readonly B[], widget: (b: B, selected: boolean) => WidgetType): DecorationSet {
  return Decoration.set(blocks.map((b) => Decoration.replace({ widget: widget(b, isBlockSelected(state, b)), block: true }).range(b.from, b.to)));
}

/** Le bloc affiché exactement sélectionné (clic dessus), ou `null`. */
export function selectedBlockIn<B extends AtomicBlock>(state: EditorState, blocks: readonly B[] | undefined): B | null {
  const sel = state.selection.main;
  if (sel.empty || !blocks) return null;
  return blocks.find((b) => b.from === sel.from && b.to === sel.to) ?? null;
}

/**
 * Résultat de `guardEdit` : modification acceptée ; acceptée avec un saut de
 * ligne en plus (`newline` : avant ou après le texte inséré ; `pad` : texte
 * ajouté s'il n'est pas un simple saut de ligne) ; refusée avec le bloc
 * sélectionné (`select`) ; refusée sans rien d'autre (`reject`).
 */
export type GuardResult<B extends AtomicBlock = AtomicBlock> =
  | { kind: "ok" }
  | { kind: "insert"; from: number; to: number; insert: string; cursor: number; newline: "before" | "after"; pad?: string }
  | { kind: "select"; block: B }
  | { kind: "reject"; block: B };

/** Longueur maximale relue après une modification pour trouver la ligne sous un bloc. */
const LOOKAHEAD = 2000;

/**
 * Bloc `gapAfter` : la ligne sous le bloc, vide avant la modification, ne doit
 * pas devenir une ligne de texte collée à lui (elle en ferait partie). Texte
 * tapé ou collé ⇒ une ligne vide de plus avant lui ; suppression qui y
 * remonterait du texte ⇒ bloc sélectionné. `null` : rien à dire (règles
 * communes de `guardEdit`).
 */
function guardGap<B extends AtomicBlock>(b: B, fromA: number, toA: number, insert: string, doc: Text): GuardResult<B> | null {
  const len = doc.length;
  if (fromA < b.to) return null;
  const next = b.to < len ? doc.lineAt(b.to + 1) : null;
  if (next ? next.text.trim() !== "" || fromA > next.to : fromA > b.to) return null;
  if (fromA === b.to && fromA === toA && insert && !insert.startsWith("\n")) {
    // Contre le bloc : sur une nouvelle ligne, après une ligne vide.
    return { kind: "insert", from: fromA, to: fromA, insert: "\n\n" + insert, cursor: fromA + 2 + insert.length, newline: "before", pad: "\n\n" };
  }
  // Texte qui suivra le bloc après la modification.
  const after = doc.sliceString(b.to, fromA) + insert + doc.sliceString(toA, Math.min(len, toA + LOOKAHEAD));
  if (!after.startsWith("\n")) return null; // collé au bloc : règles communes
  const nl = after.indexOf("\n", 1);
  const line = after.slice(1, nl < 0 ? undefined : nl);
  if (line.trim() === "") return null;
  if (fromA === toA && insert) return { kind: "insert", from: fromA, to: fromA, insert: "\n" + insert, cursor: fromA + 1 + insert.length, newline: "before" };
  return { kind: "select", block: b };
}

/**
 * Une modification de l'utilisateur ne doit pas casser un bloc affiché
 * (ses lignes sont invisibles) :
 * - texte tapé juste avant (`from`) ou juste après (`to`) le bloc : il irait
 *   sur sa première ou sa dernière ligne ⇒ saut de ligne ajouté ;
 * - modification qui entame le bloc, ou qui colle du texte contre lui (Retour
 *   arrière en tête de la ligne suivante, Suppr en fin de la ligne
 *   précédente) ⇒ le bloc entier est sélectionné (une seconde frappe le
 *   supprime, comme une image). Supprimer une ligne ENTIÈRE voisine
 *   (triple-clic puis Suppr, « supprimer la ligne ») ne colle rien : acceptée ;
 * - remplacement qui couvre tout le bloc : accepté, sauf une frappe (`typed`) :
 *   un caractère tapé sur le bloc sélectionné ne le détruit pas (`reject`) ;
 * - bloc `gapAfter` (tableau) : voir `guardGap`.
 */
export function guardEdit<B extends AtomicBlock>(blocks: readonly B[], fromA: number, toA: number, insert: string, doc: Text, typed = false): GuardResult<B> {
  const len = doc.length;
  for (const b of blocks) {
    if (fromA <= b.from && toA >= b.to && toA > fromA) {
      if (typed && insert) return { kind: "reject", block: b };
      continue;
    }
    if (b.gapAfter) {
      const g = guardGap(b, fromA, toA, insert, doc);
      if (g) return g;
    }
    if (fromA === toA) {
      const pos = fromA;
      if (pos === b.from && insert && !insert.endsWith("\n")) {
        return { kind: "insert", from: pos, to: pos, insert: insert + "\n", cursor: pos + insert.length, newline: "after" };
      }
      if (pos === b.to && insert && !insert.startsWith("\n")) {
        return { kind: "insert", from: pos, to: pos, insert: "\n" + insert, cursor: pos + 1 + insert.length, newline: "before" };
      }
      if (pos > b.from && pos < b.to) return { kind: "select", block: b };
      continue;
    }
    // Plage non vide qui ne couvre pas tout le bloc.
    const overlaps = fromA < b.to && toA > b.from;
    // Caractère qui précédera / suivra le bloc après la modification.
    const before = toA === b.from && b.from > 0 && (insert ? insert.slice(-1) : fromA > 0 ? doc.sliceString(fromA - 1, fromA) : "\n");
    const after = fromA === b.to && b.to < len && (insert ? insert[0] : toA < len ? doc.sliceString(toA, toA + 1) : "\n");
    const gluesBefore = before !== false && before !== "\n";
    const gluesAfter = after !== false && after !== "\n";
    if (overlaps || gluesBefore || gluesAfter) return { kind: "select", block: b };
  }
  return { kind: "ok" };
}

/**
 * Changement d'un déplacement de ligne (Alt+↑/↓, `move.line`) qui touche un
 * bloc affiché, ou la ligne vide qui sépare un tableau du texte suivant : il
 * échangerait une ligne invisible du bloc avec du texte (bloc détruit) ou
 * collerait une ligne sous un tableau (elle en deviendrait une rangée).
 */
export function moveTouchesBlock(b: AtomicBlock, fromA: number, toA: number, doc: Text): boolean {
  if (fromA < b.to && toA > b.from) return true;
  if (!b.gapAfter || b.to >= doc.length) return false;
  const next = doc.lineAt(b.to + 1);
  return next.text.trim() === "" && fromA <= next.to && toA >= next.from;
}

/** Déplacement de ligne refusé en entier s'il touche un bloc (`null` : accepté). */
function guardMove(state: EditorState, changes: ChangeDesc, effects: readonly StateEffect<unknown>[]): TransactionSpec | null {
  const blocks = state.facet(renderedBlocks);
  if (!blocks.length) return null;
  let hit = false;
  changes.iterChangedRanges((fromA, toA) => {
    if (!hit && blocks.some((b) => moveTouchesBlock(b, fromA, toA, state.doc))) hit = true;
  });
  return hit ? { effects } : null;
}

/**
 * Texte déplacé à la souris (`move.drop` : suppression à la source, insertion à
 * la cible) : refusé en entier si l'un de ses changements toucherait un bloc
 * affiché (`guardEdit` autre que `ok`) ; corriger une moitié seulement
 * dupliquerait ou perdrait du texte. `null` : accepté.
 */
function guardDrop(state: EditorState, changes: ChangeSet, effects: readonly StateEffect<unknown>[]): TransactionSpec | null {
  const blocks = state.facet(renderedBlocks);
  if (!blocks.length) return null;
  let hit = false;
  changes.iterChanges((fromA, toA, _fB, _tB, ins) => {
    if (!hit && guardEdit(blocks, fromA, toA, ins.toString(), state.doc).kind !== "ok") hit = true;
  });
  return hit ? { effects } : null;
}

/**
 * Garde commune des blocs affichés (`renderedBlocks`), quel que soit le nombre
 * de changements (multi-curseurs, « Remplacer tout ») : chaque changement est
 * contrôlé (`guardEdit`). La transaction d'origine est gardée telle quelle
 * (effets, annotations) ; la correction lui est ajoutée (`sequential`) : saut
 * de ligne en plus, ou changement fautif annulé (son inverse). Rien pendant
 * une composition IME, ni pour l'insertion d'un bloc Mermaid (`input.mermaid`).
 * Une seule instance (dédoublonnée par CodeMirror) quelle que soit l'extension
 * qui l'ajoute.
 */
export const atomicBlockGuard = EditorState.transactionFilter.of((tr): TransactionSpec | readonly TransactionSpec[] => {
  if (tr.docChanged && tr.isUserEvent("move.line")) return guardMove(tr.startState, tr.changes, tr.effects) ?? tr;
  if (tr.docChanged && tr.isUserEvent("move.drop")) return guardDrop(tr.startState, tr.changes, tr.effects) ?? tr;
  if (!tr.docChanged || !(tr.isUserEvent("input") || tr.isUserEvent("delete"))) return tr;
  if (tr.isUserEvent("input.mermaid") || tr.isUserEvent("input.type.compose")) return tr;
  const blocks = tr.startState.facet(renderedBlocks);
  if (!blocks.length) return tr;
  const typed = tr.isUserEvent("input.type");
  const start = tr.startState.doc;
  const fixes: ChangeSpec[] = [];
  let select: AtomicBlock | null = null;
  let count = 0;
  let dropped = 0;
  tr.changes.iterChanges((fromA, toA, fromB, toB, ins) => {
    count++;
    const r = guardEdit(blocks, fromA, toA, ins.toString(), start, typed);
    if (r.kind === "ok") return;
    if (r.kind === "insert") {
      // Positions dans le document APRÈS la transaction (texte inséré en [fromB, toB]).
      fixes.push({ from: r.newline === "before" ? fromB : toB, insert: r.pad ?? "\n" });
      return;
    }
    // Changement refusé : son inverse (texte d'origine rétabli).
    fixes.push({ from: fromB, to: toB, insert: start.sliceString(fromA, toA) });
    dropped++;
    if (r.kind === "select") select ??= r.block;
  });
  if (!fixes.length) return tr;
  if (count === 1 && dropped === 1) {
    // Seul changement refusé : rien ne change dans le document (pas d'autosave,
    // pas d'entrée d'historique) ; le bloc est sélectionné s'il y a lieu.
    const b = select as AtomicBlock | null;
    return b ? { selection: { anchor: b.from, head: b.to }, effects: tr.effects, scrollIntoView: true, userEvent: "select" } : { effects: tr.effects };
  }
  return [tr, { changes: fixes, sequential: true }];
});

/**
 * Sélection sans extrémité À L'INTÉRIEUR d'un bloc affiché (passage du mode
 * Markdown au mode riche, `setText`, annulation…) : un curseur va au bord le
 * plus proche, une extrémité de plage s'étend au bloc entier. `null` : rien à
 * changer. (Un diagramme Mermaid n'est pas affiché quand le curseur est
 * dedans : jamais concerné.)
 */
export function snapOutOfBlocks(state: EditorState): EditorSelection | null {
  const blocks = state.facet(renderedBlocks);
  if (!blocks.length) return null;
  const inside = (p: number) => blocks.find((b) => p > b.from && p < b.to);
  let changed = false;
  const ranges = state.selection.ranges.map((r): SelectionRange => {
    if (r.empty) {
      const b = inside(r.head);
      if (!b) return r;
      changed = true;
      return EditorSelection.cursor(r.head - b.from < b.to - r.head ? b.from : b.to);
    }
    const ba = inside(r.anchor);
    const bh = inside(r.head);
    if (!ba && !bh) return r;
    changed = true;
    const forward = r.head >= r.anchor;
    return EditorSelection.range(ba ? (forward ? ba.from : ba.to) : r.anchor, bh ? (forward ? bh.to : bh.from) : r.head);
  });
  return changed ? EditorSelection.create(ranges, state.selection.mainIndex) : null;
}

/** `snapOutOfBlocks` après chaque transaction qui change le texte ou la sélection (mode riche). */
const snapFilter = EditorState.transactionFilter.of((tr): TransactionSpec | readonly TransactionSpec[] => {
  if (!tr.docChanged && !tr.selection) return tr;
  const sel = snapOutOfBlocks(tr.state);
  return sel ? [tr, { selection: sel, sequential: true }] : tr;
});

interface PendingCompose {
  /** Début du texte composé (suivi à travers les changements). */
  pos: number;
  /** Où la composition a commencé : tête du bloc, bout du bloc, ligne vide sous lui. */
  side: "start" | "end" | "below";
  /** Séparation à insérer devant le texte composé (`end`, `below`). */
  pad: string;
}

/**
 * Composition IME / touche morte contre un bloc affiché. La garde la laisse
 * passer (la réécrire pendant la composition la casserait) : le texte composé
 * tombe donc collé au bloc (sur sa ligne, ou sous un tableau qui l'absorbe ;
 * ce tableau reste en texte pendant ce temps, voir `typingAfter`). À la FIN de
 * la composition, la séparation est ajoutée : saut de ligne après le texte
 * (tête du bloc), ou devant lui (bout du bloc, ligne vide sous un tableau).
 * Un état par vue (plugin) : rien de partagé entre éditeurs.
 */
class ComposeGap {
  pending: PendingCompose | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly view: EditorView) {}

  update(u: ViewUpdate) {
    if (this.pending && u.docChanged) this.pending.pos = u.changes.mapPos(this.pending.pos, -1);
  }

  start() {
    if (this.pending) return;
    const { state } = this.view;
    if (state.selection.ranges.length > 1 || !state.selection.main.empty) return;
    const h = state.selection.main.head;
    for (const b of state.facet(renderedBlocks)) {
      if (h === b.from) this.pending = { pos: h, side: "start", pad: "\n" };
      else if (h === b.to) this.pending = { pos: h, side: "end", pad: b.gapAfter ? "\n\n" : "\n" };
      else if (b.gapAfter && b.to < state.doc.length) {
        const next = state.doc.lineAt(b.to + 1);
        if (next.text.trim() === "" && h >= next.from && h <= next.to) this.pending = { pos: h, side: "below", pad: "\n" };
      }
      if (this.pending) return;
    }
  }

  end() {
    clearTimeout(this.timer);
    // Après CodeMirror, qui lit le texte composé à la fin de la composition.
    this.timer = setTimeout(() => this.finish(), 0);
  }

  finish() {
    const p = this.pending;
    const view = this.view;
    if (!p || view.composing) return; // nouvelle composition commencée : traitée à sa fin
    this.pending = null;
    const { state } = view;
    const sel = state.selection.main;
    if (!sel.empty || state.readOnly) return;
    const head = sel.head;
    // Rien de composé (annulée), ou curseur parti ailleurs : rien à faire.
    if (head <= p.pos || state.sliceDoc(p.pos, head).includes("\n")) return;
    if (p.side === "start") {
      if (state.sliceDoc(head, head + 1) === "\n") return;
      view.dispatch({ changes: { from: head, insert: "\n" }, selection: { anchor: head } });
    } else {
      view.dispatch({ changes: { from: p.pos, insert: p.pad } });
    }
  }

  destroy() {
    clearTimeout(this.timer);
  }
}

const composeGap = ViewPlugin.fromClass(ComposeGap, {
  eventHandlers: {
    compositionstart() {
      this.start();
    },
    compositionend() {
      this.end();
    },
  },
});

/** Garde, curseur et composition des blocs affichés (à ajouter avec chaque StateField de blocs). */
export const atomicBlocks: Extension = [atomicBlockGuard, snapFilter, composeGap];
