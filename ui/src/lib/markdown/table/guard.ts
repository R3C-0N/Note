// Garde des cellules des tableaux MODIFIABLES (lot 4) : une modification de
// l'utilisateur ne casse jamais la structure d'un tableau habillé en grille.
// - une frappe n'atteint jamais un `|` de structure, un saut de ligne de
//   rangée ni la ligne de délimitation ; texte tapé ou collé dans une cellule :
//   `|` ⇒ `\|`, saut de ligne ⇒ `<br>` (`cellInsert`), y compris un texte
//   déposé (`input.drop`) ou déplacé à la souris (`move.drop`) ; liens d'un
//   dépôt ou d'un collage de fichiers (`insertLinks` : `input.drop` marqué
//   `isolateHistory` « full ») : séparés par une espace ;
// - position hors de toute cellule (programme) : texte ramené au bout de la
//   cellule voisine ; en tête du tableau : au-dessus, séparé par une ligne vide ;
// - Retour arrière en début de cellule, Suppr en fin de cellule : rien ;
// - suppression qui couvre plusieurs cellules : leur contenu est vidé (la
//   partie hors du tableau est supprimée normalement, sans coller de texte au
//   tableau), y compris à cheval sur plusieurs tableaux (le texte entre eux est
//   supprimé, une ligne vide les sépare toujours) ; qui couvre tout un tableau :
//   ce tableau est supprimé ;
// - déplacement de texte à la souris (`move.drop`) : suppression à la source
//   et insertion à la cible, chacune gardée comme ci-dessus ;
// - ligne vide sous le tableau : règle commune (`guardEdit`, `gapAfter`) ;
// - « rangée en cours de saisie » (voir `lastLineTyping`) : pour taper un
//   tableau à la main en mode riche, la frappe au bout de la DERNIÈRE ligne est
//   du Markdown brut (`|` non échappé) tant que cette ligne est incomplète ;
//   un `|` tapé au début de la ligne vide juste dessous y commence une rangée
//   (si la ligne suivante n'est pas vide, un saut de ligne est ajouté pour ne
//   pas l'avaler) ;
// - Alt+↑/↓ (`move.line`) qui touche un tableau : refusé ; dans une rangée du
//   corps, Alt+↑/↓ passe par la commande du tableau (`moveRow`, `keys.ts`,
//   événement `input.table`), seul déplacement de ligne accepté ;
// - jamais pendant une composition IME (`input.type.compose`), ni pour les
//   commandes du tableau (`TABLE_EVENTS`) ;
// - un TABLEAU collé dans une cellule (HTML, TSV, Markdown : plusieurs
//   valeurs) n'arrive pas ici : le gestionnaire `paste` de l'éditeur remplit
//   les cellules avant CodeMirror (`pasteGrid.ts`, événement `input.table`).
//   Seul le texte d'une seule valeur, ou plusieurs lignes accompagnées de HTML
//   sans tableau (paragraphes), est collé dans la cellule, sauts de ligne en
//   `<br>`.
// La transaction d'origine est gardée (effets, annotations : collage suivi par
// `pasteUndo`) ; la correction lui est ajoutée (`sequential`) : son inverse,
// puis les changements voulus. Un seul Ctrl+Z annule le tout.
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { isolateHistory } from "@codemirror/commands";
import { EditorSelection, EditorState, type Text, type Transaction, type TransactionSpec } from "@codemirror/state";
import { type AtomicBlock, guardEdit, moveTouchesBlock } from "../atomicBlocks";
import { tableSpans } from "./blocks";
import { type Change, type Line, type ParsedTable, cellInsert, parseTable, splitLine } from "./edit";

/** Événements des commandes du tableau : jamais corrigés par la garde. */
export const TABLE_EVENTS = ["input.table", "delete.table"] as const;

/** Temps accordé à l'analyse syntaxique pour reconnaître les tableaux touchés. */
const PARSE_BUDGET = 50;

/**
 * Lignes examinées autour de `[from, to]` : une ligne de marge de chaque côté
 * (ligne vide au-dessus et au-dessous du tableau). `hi` : jusqu'où l'arbre
 * doit être complet pour conclure « aucun tableau » (voir `tablesNearOrBusy`).
 */
export function nearLines(state: EditorState, from: number, to: number): { lo: number; hi: number } {
  const reach = Math.min(state.doc.length, to + 1);
  const a = state.doc.lineAt(Math.max(0, from)).from;
  const lo = a > 0 ? state.doc.lineAt(a - 1).from : 0;
  const b = state.doc.lineAt(reach).to;
  const hi = b < state.doc.length ? state.doc.lineAt(b + 1).to : b;
  return { lo, hi };
}

/**
 * Tableaux modifiables qui touchent `[from, to]` (arbre complété jusqu'à `hi`
 * de `nearLines`, marge comprise, si besoin, en `budget` ms au plus). Arbre
 * toujours incomplet au bout du budget : tableaux de l'arbre partiel (au mieux).
 */
export function tablesNear(state: EditorState, from: number, to: number, budget = PARSE_BUDGET): ParsedTable[] {
  return scanTables(state, from, to, budget, true)!;
}

/**
 * Comme `tablesNear`, mais `null` si l'arbre n'a pas pu être complété sur ces
 * lignes (marge comprise) dans le budget : « pas encore analysé », à ne pas
 * confondre avec « aucun tableau » (touches du tableau, `keys.ts`).
 */
export function tablesNearOrBusy(state: EditorState, from: number, to: number, budget = PARSE_BUDGET): ParsedTable[] | null {
  return scanTables(state, from, to, budget, false);
}

function scanTables(state: EditorState, from: number, to: number, budget: number, partial: boolean): ParsedTable[] | null {
  const out: ParsedTable[] = [];
  const { lo, hi } = nearLines(state, from, to);
  // Aucun `|` dans ces lignes : aucun tableau touché (cas courant, sans analyse).
  if (!state.doc.sliceString(lo, hi).includes("|")) return out;
  // Arbre complété jusqu'à `hi`, dans un temps borné. L'arbre est celui du
  // CONTEXTE d'analyse (`ensureSyntaxTree`), jamais `syntaxTree(state)` quand
  // le contexte dit l'analyse faite : un autre `ensureSyntaxTree` sur le même
  // état (barre d'outils, poignées…) avance le contexte sur place sans mettre
  // à jour l'arbre de l'état, qui reste en retard jusqu'à la transaction
  // suivante — on y chercherait le tableau dans un arbre qui ne le couvre pas.
  const tree = ensureSyntaxTree(state, hi, budget) ?? (partial ? syntaxTree(state) : null);
  if (!tree) return null;
  for (const s of tableSpans(state, Math.max(0, lo - 1), hi, tree)) {
    if (s.kind !== "editable") continue;
    const t = parseTable(state.doc.sliceString(s.from, s.to), s.from);
    if (t) out.push(t);
  }
  return out;
}

/** Fin de la zone gardée d'un tableau : fin de la ligne qui le suit (ligne vide de séparation). */
const reach = (doc: Text, t: ParsedTable) => (t.to < doc.length ? doc.lineAt(t.to + 1).to : t.to);

/** Rangées (en-tête et corps) d'un tableau. */
const rowsOf = (t: ParsedTable): Line[] => [t.header, ...t.rows];

/** Cellule visible dont la zone (entre ses `|`, bornes comprises) contient `[a, b]`. */
export function zoneAt(t: ParsedTable, a: number, b = a): { line: Line; k: number } | null {
  for (const line of rowsOf(t)) {
    if (a < line.from || b > line.to) continue;
    const n = Math.min(t.cols, line.cells.length);
    for (let k = 0; k < n; k++) {
      const c = line.cells[k];
      if (a >= c.start && b <= c.end) return { line, k };
    }
    return null;
  }
  return null;
}

/** Texte inséré dans une cellule : liens d'un dépôt joints par une espace, sinon sauts de ligne ⇒ `<br>` (dans `cellInsert`). */
function cellText(ins: string, drop: boolean): string {
  return drop ? ins.replace(/^\n+|\n+$/g, "").replace(/\n+/g, " ") : ins;
}

/** Bloc de la règle commune de la ligne vide sous le tableau. */
const blockOf = (t: ParsedTable): AtomicBlock => ({ from: t.from, to: t.to, gapAfter: true });

/**
 * « Rangée en cours de saisie » : la dernière ligne du tableau est la ligne de
 * délimitation (on vient de la taper), ou une rangée sans `|` final, ou une
 * rangée qui a moins de cellules que l'en-tête. Une frappe (`input.type`) à
 * son bout est alors du Markdown brut : `| 1 | 2 |` se tape caractère par
 * caractère, `|` compris. Une rangée complète (`|` final, toutes ses
 * cellules) n'est plus en saisie : la frappe à son bout part sous le tableau
 * (règle de la ligne vide).
 */
function lastLineTyping(t: ParsedTable): boolean {
  const last = t.rows[t.rows.length - 1];
  if (!last) return true; // ligne de délimitation
  return !last.trail || last.cells.length < t.cols;
}

interface Ctx {
  doc: Text;
  typed: boolean;
  drop: boolean;
  /** Curseur avant la modification. */
  head: number;
}

/** Changements voulus à la place de `[fromA, toA] → ins` (positions du document d'origine). */
interface Plan {
  changes: Change[];
  /** Curseur voulu : position d'origine, côté, décalage après correspondance. */
  cursor?: { pos: number; assoc: -1 | 1; delta?: number };
  /** Changement à ne pas contrôler (Markdown brut ou tableau entier). */
  raw?: boolean;
}

const keep = (fromA: number, toA: number, ins: string): Plan => ({ changes: [{ from: fromA, to: toA, insert: ins }], raw: true });

/** Règle commune de la ligne vide sous le tableau (`guardEdit`) pour un changement à partir de `t.to`. */
function gapPlan(t: ParsedTable, fromA: number, toA: number, ins: string, ctx: Ctx): Plan {
  const r = guardEdit([blockOf(t)], fromA, toA, ins, ctx.doc, ctx.typed);
  if (r.kind === "ok") return keep(fromA, toA, ins);
  if (r.kind === "insert") return { changes: [{ from: r.from, to: r.to, insert: r.insert }], cursor: { pos: r.from, assoc: 1 }, raw: true };
  return { changes: [] };
}

function planChange(t: ParsedTable, fromA: number, toA: number, ins: string, ctx: Ctx): Plan {
  const { doc } = ctx;
  const len = doc.length;
  // Tableau entier couvert (tout sélectionné, ligne supprimée…) : accepté.
  if (toA > fromA && fromA <= t.from && toA >= t.to) return keep(fromA, toA, ins);
  // Ligne vide juste dessous : une ligne qui commence par `|` y prolonge le tableau ;
  // la ligne qui suit, si elle n'est pas vide, en est séparée (sinon elle deviendrait une rangée).
  const below = t.to < len ? doc.lineAt(t.to + 1) : null;
  if (below && fromA === toA && fromA === below.from && below.text.trim() === "" && ctx.typed && ins.startsWith("|")) {
    const next = below.to < len ? doc.lineAt(below.to + 1) : null;
    if (!next || next.text.trim() === "") return keep(fromA, toA, ins);
    return { changes: [{ from: fromA, to: toA, insert: `${ins}\n` }], cursor: { pos: fromA, assoc: 1, delta: -1 }, raw: true };
  }
  if (fromA > t.to) return gapPlan(t, fromA, toA, ins, ctx);
  if (toA < t.from) return keep(fromA, toA, ins);

  if (fromA === toA) {
    const p = fromA;
    // Bout de la dernière ligne en cours de saisie : Markdown brut.
    if (p === t.to && ctx.typed && lastLineTyping(t)) return keep(p, p, ins);
    const z = zoneAt(t, p);
    if (z) {
      const { line } = z;
      const text = cellInsert(cellText(ins, ctx.drop), line.text.slice(0, p - line.from), line.text.slice(p - line.from));
      return { changes: [{ from: p, to: p, insert: text }], cursor: { pos: p, assoc: 1 } };
    }
    if (p === t.from) {
      if (/^\n*$/.test(ins)) return keep(p, p, ins);
      const body = ins.replace(/\n+$/, "");
      return { changes: [{ from: p, to: p, insert: `${body}\n\n` }], cursor: { pos: p, assoc: 1, delta: -2 }, raw: true };
    }
    if (p === t.to) return gapPlan(t, p, p, ins, ctx);
    // Position de structure (programme) : au bout de la cellule voisine.
    const line = rowsOf(t).find((l) => p >= l.from && p <= l.to) ?? t.header;
    const n = Math.min(t.cols, line.cells.length);
    if (!n) return { changes: [] };
    let k = 0;
    while (k + 1 < n && line.cells[k + 1].from <= p) k++;
    const c = line.cells[k];
    const text = cellInsert(cellText(ins, ctx.drop), line.text.slice(0, c.to - line.from), line.text.slice(c.to - line.from));
    return { changes: [{ from: c.to, to: c.to, insert: text }], cursor: { pos: c.to, assoc: 1 } };
  }

  // Plage dans une seule cellule : remplacée par le texte échappé.
  const z = zoneAt(t, fromA, toA);
  if (z) {
    const { line } = z;
    const text = cellInsert(cellText(ins, ctx.drop), line.text.slice(0, fromA - line.from), line.text.slice(toA - line.from));
    return { changes: [{ from: fromA, to: toA, insert: text }], cursor: { pos: toA, assoc: 1 } };
  }

  const rows = rowsOf(t);
  const lastRow = rows[rows.length - 1];
  const lastCell = lastRow.cells[Math.min(t.cols, lastRow.cells.length) - 1];
  const firstCell = t.header.cells[0];
  // Retour arrière sur la ligne vide sous le tableau : cette ligne seule, si rien ne s'y colle.
  if (below && ctx.head === below.from && toA === below.from && lastCell && fromA >= lastCell.to && !ins) {
    const r = guardEdit([blockOf(t)], t.to, t.to + 1, "", doc);
    return r.kind === "ok" ? { changes: [{ from: t.to, to: t.to + 1, insert: "" }], cursor: { pos: lastCell.to, assoc: -1 }, raw: true } : { changes: [] };
  }
  // Suppr au bout d'une ligne vide au-dessus : cette ligne seule.
  if (t.from > 0 && ctx.head === t.from - 1 && fromA === t.from - 1 && toA <= firstCell.from && !ins) {
    const above = doc.lineAt(t.from - 1);
    return above.length === 0 ? { changes: [{ from: t.from - 1, to: t.from, insert: "" }], cursor: { pos: t.from - 1, assoc: -1 }, raw: true } : { changes: [] };
  }

  return clearAcross([t], fromA, toA, ins, ctx);
}

/**
 * Plage sur plusieurs cellules, d'un ou de plusieurs tableaux (`ts`, dans
 * l'ordre, aucun entièrement couvert) : contenus des cellules touchées vidés,
 * structure gardée ; texte hors des tableaux supprimé, sauf les sauts de ligne
 * qui les bordent ; texte inséré dans la première partie touchée.
 */
function clearAcross(ts: readonly ParsedTable[], fromA: number, toA: number, ins: string, ctx: Ctx): Plan {
  const { doc } = ctx;
  const changes: Change[] = [];
  let cursor: Plan["cursor"];
  let placed = false;
  let pos = fromA; // début du texte hors tableau en cours
  for (const t of ts) {
    if (pos < t.from - 1) {
      // Avant ce tableau : supprimé, sauf le saut de ligne qui le précède.
      changes.push({ from: pos, to: Math.min(toA, t.from - 1), insert: placed ? "" : ins });
      cursor ??= { pos, assoc: 1 };
      placed = true;
    }
    for (const line of rowsOf(t)) {
      const n = Math.min(t.cols, line.cells.length);
      for (let k = 0; k < n; k++) {
        const c = line.cells[k];
        const a = Math.max(fromA, c.from);
        const b = Math.min(toA, c.to);
        const overlap = b > a;
        const inZone = !placed && ins && fromA >= c.start && fromA <= c.end;
        if (!overlap && !inZone) continue;
        let insert = "";
        if (!placed && ins) {
          insert = cellInsert(cellText(ins, ctx.drop), line.text.slice(0, (overlap ? a : fromA) - line.from), line.text.slice((overlap ? b : fromA) - line.from));
          placed = true;
        }
        const from = overlap ? a : fromA;
        const to = overlap ? b : fromA;
        changes.push({ from, to, insert });
        cursor ??= { pos: to, assoc: 1 };
      }
    }
    pos = Math.max(pos, t.to + 1);
  }
  if (toA > pos) {
    // Après le dernier tableau : supprimé, sauf le saut de ligne qui le termine ; le
    // texte qui remonterait sous lui en est séparé par une ligne vide.
    const rest = doc.sliceString(toA, toA + 1);
    changes.push({ from: pos, to: toA, insert: rest && rest !== "\n" ? "\n" : "" });
    cursor ??= { pos, assoc: -1 };
  }
  if (!cursor) return { changes: [] }; // rien que de la structure : Retour arrière / Suppr en bord de cellule
  return { changes, cursor };
}

/** Les lignes du tableau gardent leur structure (mêmes rangées, mêmes `|`) une fois `changes` appliqués. */
function structureKept(t: ParsedTable, newDoc: Text, map: (pos: number, assoc: -1 | 1) => number): boolean {
  const from = map(t.from, 1);
  const to = map(t.to, -1);
  if (to < from) return false;
  const next = parseTable(newDoc.sliceString(from, to), from);
  if (!next || next.cols !== t.cols || next.rows.length !== t.rows.length) return false;
  const lines = [t.header, t.delim, ...t.rows];
  const after = [next.header, next.delim, ...next.rows];
  return lines.every((l, i) => {
    const a = splitLine(l.text);
    const b = splitLine(after[i].text);
    return a.cells.length === b.cells.length && a.trail === b.trail;
  });
}

const skip = (tr: Transaction) =>
  !tr.docChanged ||
  tr.isUserEvent("input.type.compose") ||
  tr.isUserEvent("input.mermaid") ||
  TABLE_EVENTS.some((e) => tr.isUserEvent(e)) ||
  !(tr.isUserEvent("input") || tr.isUserEvent("delete") || tr.isUserEvent("move.line") || tr.isUserEvent("move.drop"));

/** Garde des cellules (voir l'en-tête du module). */
export const tableGuard = EditorState.transactionFilter.of((tr): TransactionSpec | readonly TransactionSpec[] => {
  if (skip(tr)) return tr;
  const start = tr.startState;
  let lo = Infinity;
  let hi = -Infinity;
  tr.changes.iterChangedRanges((a, b) => {
    lo = Math.min(lo, a);
    hi = Math.max(hi, b);
  });
  const tables = tablesNear(start, lo, hi);
  if (!tables.length) return tr;

  if (tr.isUserEvent("move.line")) {
    let hit = false;
    tr.changes.iterChangedRanges((a, b) => {
      if (tables.some((t) => moveTouchesBlock(blockOf(t), a, b, start.doc))) hit = true;
    });
    return hit ? { effects: tr.effects } : tr;
  }

  // Liens d'`insertLinks` (dépôt ou collage de fichiers) : `input.drop` isolé dans l'historique.
  const links = tr.isUserEvent("input.drop") && tr.annotation(isolateHistory) === "full";
  const ctx: Ctx = { doc: start.doc, typed: tr.isUserEvent("input.type"), drop: links, head: start.selection.main.head };
  const covered: ParsedTable[] = [];
  const wanted: Change[] = [];
  const plans: Plan[] = [];
  let same = true;
  tr.changes.iterChanges((fromA, toA, _fB, _tB, inserted) => {
    const ins = inserted.toString();
    const near = tables.filter((x) => fromA <= reach(start.doc, x) && toA >= x.from - 1);
    // Tableau entièrement couvert : supprimé comme du texte.
    const whole = (x: ParsedTable) => toA > fromA && fromA <= x.from && toA >= x.to;
    covered.push(...near.filter(whole));
    const ts = near.filter((x) => !whole(x));
    const plan = !ts.length ? keep(fromA, toA, ins) : ts.length === 1 ? planChange(ts[0], fromA, toA, ins, ctx) : clearAcross(ts, fromA, toA, ins, ctx);
    plans.push(plan);
    const orig = plan.changes.length === 1 && plan.changes[0].from === fromA && plan.changes[0].to === toA && plan.changes[0].insert === ins;
    if (!orig) same = false;
    wanted.push(...plan.changes);
  });
  if (!same && !wanted.length) return { effects: tr.effects }; // tout refusé : rien ne change
  wanted.sort((a, b) => a.from - b.from || a.to - b.to);
  let desired;
  try {
    desired = same ? tr.changes : start.changes(wanted);
  } catch {
    return { effects: tr.effects };
  }
  const newDoc = same ? tr.newDoc : desired.apply(start.doc);
  // Contrôle final, y compris pour un changement gardé tel quel (`same`) : un
  // changement « dans une cellule » qui casserait quand même la structure (ex. :
  // la barre oblique d'un `\|` remplacée) est refusé.
  const checked = tables.filter((t) => !covered.includes(t) && !plans.some((p) => p.raw && p.changes.some((c) => c.from <= t.to && c.to >= t.from)));
  if (!checked.every((t) => structureKept(t, newDoc, (p, a) => desired.mapPos(p, a)))) return { effects: tr.effects };
  if (same) return tr;

  const fix = tr.changes.invert(start.doc).compose(desired);
  let selection: EditorSelection | undefined;
  const c = plans.length === 1 ? plans[0].cursor : undefined;
  if (c) selection = EditorSelection.single(desired.mapPos(c.pos, c.assoc) + (c.delta ?? 0));
  return [tr, { changes: fix, sequential: true, ...(selection ? { selection } : {}) }];
});
