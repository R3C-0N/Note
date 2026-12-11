// Édition directe en mode « Richtext » (sur CodeMirror). Le document reste le
// texte Markdown exact ; les marques sont cachées et atomiques (livePreview).
// Ce module règle l'édition autour d'elles :
// - Retour arrière / Suppr sautent une marque cachée au lieu de l'effacer en
//   morceaux ; en début de contenu, Retour arrière retire le préfixe de bloc
//   (titre, citation, puce, case) ; Suppr en fin de ligne fusionne la ligne
//   suivante sans laisser son préfixe en texte ;
// - une suppression qui couperait une paire de marques garde les marques ; un
//   format vidé de son contenu disparaît ; une espace en bord de gras, italique,
//   barré ou surligné passe hors des marques (`**a **` n'est pas du gras) ;
// - formats « en attente » : Ctrl+B… sans sélection, puis frappe ⇒ `**texte**`
//   avec le curseur à l'intérieur ;
// - le curseur ne se place jamais avant un préfixe de bloc caché.
import { insertNewlineContinueMarkup } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import {
  Annotation,
  ChangeSet,
  EditorSelection,
  EditorState,
  type Extension,
  type Line,
  Prec,
  StateEffect,
  StateField,
  Transaction,
  type TransactionSpec,
  findClusterBreak,
} from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { codeBlockEnter } from "./code/enter";
import { type InlineEl, type InlineKind, type PrefixSeg, SPACE_SENSITIVE, inlineElements, linePrefix } from "./inline";
import { richPreview } from "./livePreview";

// ------------------------------------------------------- formats en attente

/** Format à appliquer (ou à interrompre, `remove`) au prochain texte tapé. */
export interface PendingFmt {
  kind: InlineKind;
  /** Texte écrit avant la frappe (marque ouvrante ; pour `remove` : la marque fermante de l'élément). */
  open: string;
  /** Texte écrit après la frappe. */
  close: string;
  /** Interrompt l'élément qui contient le curseur (fermé avant la frappe, rouvert après). */
  remove?: boolean;
  /** Début de l'élément interrompu (ordre d'imbrication). */
  at?: number;
}

export interface Pending {
  /** Position du curseur à laquelle les formats s'appliquent. */
  pos: number;
  fmts: PendingFmt[];
  /**
   * Marques fermantes laissées derrière une espace tapée en fin de format :
   * la frappe suivante les repousse après elle (`**a** ` + `b` ⇒ `**a b**`).
   */
  rejoin?: { from: number; to: number };
}

export const setPending = StateEffect.define<Pending | null>();

/** Transaction écrite par l'édition directe elle-même : pas de correction par le filtre. */
export const RichInternal = Annotation.define<boolean>();

export const pendingField = StateField.define<Pending | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setPending)) return e.value && (e.value.fmts.length || e.value.rejoin) ? e.value : null;
    if (value && (tr.docChanged || tr.selection)) return null;
    return value;
  },
});

/** Formats en attente au curseur (vide sans attente). */
export function pendingAt(state: EditorState): PendingFmt[] {
  const p = state.field(pendingField, false);
  const r = state.selection.main;
  return p && r.empty && r.head === p.pos ? p.fmts : [];
}

/**
 * Caractères de syntaxe Markdown en ligne : tapés avec un format en attente, ils
 * casseraient les marques écrites autour (`***`) ou en ouvriraient d'autres.
 */
const MARK_CHARS = /[*_~=`\\<>[\]|!#]/g;
const WORD = /[\p{L}\p{N}]/u;

/**
 * `text` avec ses caractères de marque échappés ; `_` entre deux lettres reste
 * tel quel (il n'ouvre ni ne ferme rien : `snake_case`). `before` / `after` :
 * caractères voisins du texte écrit.
 */
function escapeMarks(text: string, before: string, after: string): string {
  return text.replace(MARK_CHARS, (c, i: number) => {
    const l = i > 0 ? text[i - 1] : before;
    const r = i + 1 < text.length ? text[i + 1] : after;
    return c === "_" && WORD.test(l) && WORD.test(r) ? c : "\\" + c;
  });
}

/** Formats au contenu littéral (pas d'échappement possible) et caractères qui en sortiraient. */
const LITERAL_STOP: Partial<Record<InlineKind, RegExp>> = { code: /`/, wikilink: /[[\]|]/ };

/**
 * Insère `text` tapé au curseur en appliquant les formats en attente. Appelé par
 * l'`inputHandler` (et les tests) ; `false` : rien en attente, frappe normale.
 *
 * Règle des caractères de marque (`MARK_CHARS`) : ils sont échappés (`\*`,
 * `\#`…, barre oblique cachée en mode riche ; pas `_` entre deux lettres) et
 * le format est gardé. Exception
 * de CommonMark : gras, italique, barré, surligné en attente collés à une
 * lettre (`ab|`) ne peuvent pas commencer par une ponctuation : celle-ci est
 * écrite (échappée si besoin) avant les marques et l'attente continue. Dans du
 * code ou un lien wiki (contenu littéral) : écrits tels quels, sauf ceux qui
 * fermeraient l'élément (`` ` ``, `[`, `]`, `|`) : l'attente est alors
 * abandonnée et la frappe est normale.
 */
export function insertPending(view: EditorView, from: number, to: number, text: string): boolean {
  const { state } = view;
  const p = state.field(pendingField, false);
  if (!p || from !== to || from !== p.pos || state.readOnly || !text) return false;
  const base = { userEvent: "input.type", annotations: RichInternal.of(true), scrollIntoView: true };
  if (/^\s+$/.test(text)) {
    // Espaces : écrites avant les marques (un format ne commence pas par une espace).
    view.dispatch({ ...base, changes: { from, insert: text }, selection: { anchor: from + text.length }, effects: setPending.of({ ...p, pos: from + text.length }) });
    return true;
  }
  const literal = p.fmts.find((f) => !f.remove && LITERAL_STOP[f.kind]);
  if (literal) {
    if (LITERAL_STOP[literal.kind]!.test(text)) return false;
  } else {
    // Juste après une lettre, `**` (`*`, `~~`, `==`) ne peut pas ouvrir devant une
    // ponctuation (règle de flanc CommonMark : `ab**-**` n'est pas du gras) : la
    // ponctuation est écrite avant les marques, comme une espace, l'attente continue.
    const lead = /^[\p{P}\p{S}]+/u.exec(text)?.[0];
    const prev = state.doc.sliceString(Math.max(0, from - 1), from);
    if (lead && !p.rejoin && !p.fmts.some((f) => f.remove) && p.fmts.some((f) => SPACE_SENSITIVE.has(f.kind)) && /[\p{L}\p{N}]/u.test(prev)) {
      const ins = escapeMarks(lead, prev, text.slice(lead.length, lead.length + 1));
      view.dispatch({ ...base, changes: { from, insert: ins }, selection: { anchor: from + ins.length }, effects: setPending.of({ ...p, pos: from + ins.length }) });
      const rest = text.slice(lead.length);
      if (rest) insertPending(view, from + ins.length, from + ins.length, rest);
      return true;
    }
    text = escapeMarks(text, "", "");
  }
  if (p.rejoin) {
    const { from: a, to: b } = p.rejoin;
    const close = state.doc.sliceString(a, b);
    const changes = state.changes([
      { from: a, to: b },
      { from, insert: text + close },
    ]);
    view.dispatch({ ...base, changes, selection: { anchor: from - (b - a) + text.length } });
    return true;
  }
  const adds = p.fmts.filter((f) => !f.remove);
  const removes = p.fmts.filter((f) => f.remove).sort((x, y) => (y.at ?? 0) - (x.at ?? 0));
  const pre = removes.map((f) => f.open).join("") + adds.map((f) => f.open).join("");
  const post =
    adds
      .map((f) => f.close)
      .reverse()
      .join("") +
    removes
      .map((f) => f.close)
      .reverse()
      .join("");
  view.dispatch({ ...base, changes: { from, insert: pre + text + post }, selection: { anchor: from + pre.length + text.length } });
  return true;
}

/**
 * Bascule d'un format au curseur (sélection vide) : sort de l'élément si le
 * curseur est à son bord, rentre dans un élément voisin du même type, sinon
 * met le format en attente (ou l'interrompt s'il est actif).
 * `open`/`close` : marques à écrire pour l'ajouter.
 */
export function toggleAtCursor(state: EditorState, kind: InlineKind, open: string, close: string): TransactionSpec {
  const pos = state.selection.main.head;
  const p = state.field(pendingField, false);
  const cur = p && p.pos === pos ? p.fmts : [];
  const queued = cur.find((f) => f.kind === kind);
  if (queued) return { effects: setPending.of({ pos, fmts: cur.filter((f) => f !== queued) }) };
  const els = inlineElements(state, pos, pos);
  const inside = els.filter((e) => e.kind === kind && e.open[1] <= pos && pos <= e.close[0]).sort((x, y) => y.from - x.from)[0];
  if (inside) {
    if (pos === inside.close[0]) return { selection: { anchor: inside.close[1] } };
    if (pos === inside.open[1]) return { selection: { anchor: inside.open[0] } };
    if (kind === "link" || kind === "wikilink" || kind === "code") return { selection: { anchor: inside.close[1] } };
    const doc = state.doc;
    const fmt: PendingFmt = { kind, open: doc.sliceString(...inside.close), close: doc.sliceString(...inside.open), remove: true, at: inside.from };
    return { effects: setPending.of({ pos, fmts: [...cur, fmt] }) };
  }
  const before = els.find((e) => e.kind === kind && e.close[1] === pos && e.close[0] > e.open[1]);
  if (before && !cur.length) return { selection: { anchor: before.close[0] } };
  const after = els.find((e) => e.kind === kind && e.open[0] === pos && e.close[0] > e.open[1]);
  if (after && !cur.length) return { selection: { anchor: after.open[1] } };
  return { effects: setPending.of({ pos, fmts: [...cur, { kind, open, close }] }) };
}

// ------------------------------------------------------------ marques cachées

function richSets(view: EditorView) {
  const p = view.plugin(richPreview);
  return { hidden: p?.hidden, atomic: view.state.facet(EditorView.atomicRanges).map((f) => f(view)) };
}

/** Début de la suite de marques cachées (invisibles) qui finit à `pos`. */
export function hiddenBefore(view: EditorView, pos: number): number {
  const set = richSets(view).hidden;
  if (!set) return pos;
  for (let p = pos; ; ) {
    let next = p;
    set.between(p, p, (a, b) => {
      if (b === p && a < next) next = a;
    });
    if (next === p) return p;
    p = next;
  }
}

/** Fin de la suite de marques cachées (invisibles) qui commence à `pos`. */
export function hiddenAfter(view: EditorView, pos: number): number {
  const set = richSets(view).hidden;
  if (!set) return pos;
  for (let p = pos; ; ) {
    let next = p;
    set.between(p, p, (a, b) => {
      if (a === p && b > next) next = b;
    });
    if (next === p) return p;
    p = next;
  }
}

/** `pos` repoussé au bord d'une plage atomique qui le contient (comme `skipAtomic`). */
function outOfAtomic(view: EditorView, pos: number, forward: boolean): number {
  for (const set of richSets(view).atomic) {
    set.between(pos, pos, (a, b) => {
      if (a < pos && b > pos) pos = forward ? b : a;
    });
  }
  return pos;
}

const single = (state: EditorState) => state.selection.ranges.length === 1 && state.selection.main.empty;

/** Retour arrière en mode riche (voir l'en-tête du module) ; `false` : comportement par défaut. */
export function richBackspace(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  if (!single(state)) return prefixBackspaceAll(view);
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  const pre = linePrefix(state, line);
  const p = Math.max(hiddenBefore(view, pos), pre.end);
  if (pre.segs.length && p <= pre.end && pos >= pre.end) {
    // Puce imbriquée : désindenter d'abord ; sinon retirer le préfixe le plus intérieur.
    const seg = pre.segs[pre.segs.length - 1];
    const changes = state.changes(outdent(state, line, pre.segs) ?? { from: seg.from, to: seg.to });
    view.dispatch({ changes, selection: { anchor: changes.mapPos(pos, 1) }, userEvent: "delete.backward", scrollIntoView: true });
    return true;
  }
  if (p === line.from && line.from > 0 && !pre.segs.length) {
    // `**a**` puis `**b**` à la ligne : joindre sans coller les marques (`**a****b**`
    // ne serait plus du gras) ; seulement si les deux marques sont du même caractère
    // d'emphase ou de code (`<u>a</u><u>b</u>`, `**a**[b](x)` restent justes collés).
    const prevEnd = line.from - 1;
    const glue = state.doc.sliceString(prevEnd - 1, prevEnd);
    if (
      /[*_~=`]/.test(glue) &&
      state.doc.sliceString(line.from, line.from + 1) === glue &&
      hiddenBefore(view, prevEnd) < prevEnd &&
      hiddenAfter(view, line.from) > line.from
    ) {
      view.dispatch({ changes: { from: prevEnd, to: line.from, insert: " " }, selection: { anchor: prevEnd + 1 }, userEvent: "delete.backward", scrollIntoView: true });
      return true;
    }
  }
  if (p === pos) return false;
  let t: number;
  if (p === line.from) {
    if (p === 0) return true;
    t = p - 1;
  } else {
    t = outOfAtomic(view, findClusterBreak(line.text, p - line.from, false) + line.from, false);
  }
  view.dispatch({ changes: { from: t, to: p }, selection: { anchor: t }, userEvent: "delete.backward", scrollIntoView: true });
  return true;
}

/**
 * Plusieurs curseurs, chacun au début du contenu d'une ligne à préfixe (sur des
 * lignes distinctes) : Retour arrière désindente ou retire le préfixe de chaque
 * ligne, comme pour un seul curseur. Autre cas : `false` (comportement par défaut).
 */
function prefixBackspaceAll(view: EditorView): boolean {
  const { state } = view;
  const seen = new Set<number>();
  for (const r of state.selection.ranges) {
    const line = state.doc.lineAt(r.head);
    const pre = linePrefix(state, line);
    if (!r.empty || seen.has(line.number) || !pre.segs.length || r.head < pre.end || hiddenBefore(view, r.head) > pre.end) return false;
    seen.add(line.number);
  }
  const spec = state.changeByRange((r) => {
    const line = state.doc.lineAt(r.head);
    const segs = linePrefix(state, line).segs;
    const seg = segs[segs.length - 1];
    const changes = state.changes(outdent(state, line, segs) ?? { from: seg.from, to: seg.to });
    return { changes, range: EditorSelection.cursor(changes.mapPos(r.head, 1)) };
  });
  view.dispatch(state.update(spec, { userEvent: "delete.backward", scrollIntoView: true }));
  return true;
}

/**
 * Image sélectionnée (bloc) seule sur sa ligne : Suppr / Retour arrière
 * retirent l'image et sa ligne. Autre sélection : `false`.
 */
export function deleteImageLine(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly || state.selection.ranges.length !== 1) return false;
  const r = state.selection.main;
  const doc = state.doc;
  const line = doc.lineAt(r.from);
  if (r.empty || r.from !== line.from || r.to !== line.to) return false;
  let node: SyntaxNode | null = syntaxTree(state).resolve(r.from, 1);
  while (node && !(node.name === "Image" && node.from === r.from)) node = node.parent;
  if (!node || node.to !== r.to) return false;
  let from = line.from;
  let to = line.to;
  if (line.number < doc.lines) to += 1;
  else if (line.number > 1) from -= 1;
  view.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: "delete.selection", scrollIntoView: true });
  return true;
}

/** Suppr en mode riche (voir l'en-tête du module) ; `false` : comportement par défaut. */
export function richDelete(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly || !single(state)) return false;
  const doc = state.doc;
  const pos = state.selection.main.head;
  const line = doc.lineAt(pos);
  const p = hiddenAfter(view, pos);
  if (p === line.to) {
    if (line.number === doc.lines) return p !== pos;
    const npre = linePrefix(state, doc.line(line.number + 1));
    if (p === pos && !npre.segs.length) return false;
    view.dispatch({ changes: { from: p, to: npre.end }, selection: { anchor: pos }, userEvent: "delete.forward", scrollIntoView: true });
    return true;
  }
  if (p === pos) return false;
  const t = outOfAtomic(view, findClusterBreak(line.text, p - line.from, true) + line.from, true);
  view.dispatch({ changes: { from: p, to: t }, selection: { anchor: pos }, userEvent: "delete.forward", scrollIntoView: true });
  return true;
}

/**
 * Entrée en mode riche : en début de titre, insère une ligne au-dessus (sans
 * couper la marque `# `) ; devant des marques fermantes cachées en fin de
 * ligne, coupe après elles ; derrière des marques ouvrantes en début de
 * contenu, coupe avant elles. Puis laisse faire Entrée habituelle.
 * Dans un bloc ``` (contenu ou fin de la ligne d'ouverture, même dans un
 * élément de liste `- ```py|`) : Entrée du bloc (`codeBlockEnter`), comme
 * en mode Markdown, et non la suite de liste.
 */
export function richEnter(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly || !single(state)) return false;
  if (codeBlockEnter(view)) return true;
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  const pre = linePrefix(state, line);
  const atStart = pos >= pre.end && Math.max(hiddenBefore(view, pos), pre.end) === pre.end;
  const last = pre.segs[pre.segs.length - 1];
  if (atStart && last?.kind === "heading" && line.to > pre.end) {
    view.dispatch({ changes: { from: line.from, insert: state.lineBreak }, selection: { anchor: pos + 1 }, userEvent: "input", scrollIntoView: true });
    return true;
  }
  if (last && LIST_KINDS.has(last.kind) && pos >= pre.end && !/\S/.test(state.doc.sliceString(pre.end, line.to))) {
    // Puce vide : Entrée sort de la liste (désindente d'abord une puce imbriquée).
    const out = outdent(state, line, pre.segs);
    if (out) {
      const changes = state.changes(out);
      view.dispatch({ changes, selection: { anchor: changes.mapPos(pos, 1) }, userEvent: "input", scrollIntoView: true });
      return true;
    }
    const outer = pre.segs.slice(0, -1);
    if (outer.length && outer.every((s) => s.kind === "quote")) {
      // Liste dans une citation : on sort de la liste en restant dans la citation
      // (`> - a` / `>` / `> ` : la ligne `>` sépare la liste du paragraphe suivant).
      const qp = state.doc.sliceString(line.from, last.from);
      const prev = line.number > 1 ? state.doc.line(line.number - 1) : null;
      const gap = prev && /\S/.test(state.doc.sliceString(linePrefix(state, prev).end, prev.to)) ? qp.trimEnd() + state.lineBreak : "";
      const insert = gap + qp;
      view.dispatch({ changes: { from: line.from, to: line.to, insert }, selection: { anchor: line.from + insert.length }, userEvent: "input", scrollIntoView: true });
      return true;
    }
    // Ligne vide avant si la ligne précédente est du texte (sinon la suite s'y rattacherait).
    const prev = line.number > 1 ? state.doc.line(line.number - 1) : null;
    const gap = prev && /\S/.test(prev.text) ? state.lineBreak : "";
    const changes = state.changes({ from: last.from, to: line.to, insert: gap });
    view.dispatch({ changes, selection: { anchor: last.from + gap.length }, userEvent: "input", scrollIntoView: true });
    return true;
  }
  const end = hiddenAfter(view, pos);
  let to = pos;
  if (end === line.to && end > pos) to = end;
  else if (atStart && pos > pre.end) to = pre.end;
  if (to === pos) return false;
  view.dispatch({ selection: { anchor: to } });
  return insertNewlineContinueMarkup(view);
}

const LIST_KINDS: ReadonlySet<string> = new Set(["bullet", "ordered", "task"]);

/**
 * Désindentation d'une puce imbriquée (`  - c` ⇒ `- c`) : au niveau de la puce
 * parente la plus proche au-dessus. `null` : pas de puce indentée.
 */
function outdent(state: EditorState, line: Line, segs: PrefixSeg[]): { from: number; to: number } | null {
  const seg = segs[segs.length - 1];
  if (!LIST_KINDS.has(seg.kind)) return null;
  const start = segs.length > 1 ? segs[segs.length - 2].to : line.from;
  const indent = seg.from - start;
  if (indent <= 0) return null;
  let target = 0;
  for (let n = line.number - 1, seen = 0; n >= 1 && seen < 500; n--, seen++) {
    const l = state.doc.line(n);
    if (!/\S/.test(l.text)) continue;
    const ps = linePrefix(state, l).segs;
    const li = ps.length ? ps[ps.length - 1] : null;
    if (!li || !LIST_KINDS.has(li.kind)) {
      if (l.from + (l.text.length - l.text.trimStart().length) === l.from) break;
      continue;
    }
    const lStart = ps.length > 1 ? ps[ps.length - 2].to : l.from;
    const ind = li.from - lStart;
    if (ind < indent) {
      target = ind;
      break;
    }
  }
  return { from: start + target, to: start + indent };
}

// ------------------------------------------------------- filtres de transaction

/** `[from, to]` privé des plages `keep` (triées, fusionnées). */
function subtract(from: number, to: number, keep: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  let pos = from;
  for (const [a, b] of [...keep].sort((x, y) => x[0] - y[0])) {
    if (b <= pos) continue;
    if (a > pos) out.push([pos, Math.min(a, to)]);
    pos = Math.max(pos, b);
    if (pos >= to) break;
  }
  if (pos < to) out.push([pos, to]);
  return out.filter(([a, b]) => b > a);
}

/**
 * Frappes et suppressions de l'utilisateur : garde les marques qu'une
 * suppression couperait en deux, retire un format vidé, sort les espaces de
 * bord d'un format sensible (voir l'en-tête du module).
 */
const editFilter = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(RichInternal)) return tr;
  if (!(tr.isUserEvent("input") || tr.isUserEvent("delete")) || tr.isUserEvent("input.drop")) return tr;
  const start = tr.startState;
  let lo = Infinity;
  let hi = -Infinity;
  tr.changes.iterChangedRanges((a, b) => {
    lo = Math.min(lo, a);
    hi = Math.max(hi, b);
  });
  const els = inlineElements(start, lo, hi).filter((e) => e.from <= hi && e.to >= lo);
  if (!els.length) return tr;

  // 1. Une suppression ne coupe pas une paire de marques.
  let changes = tr.changes;
  let head = tr.selection ? tr.selection.main.head : tr.changes.mapPos(start.selection.main.head, 1);
  let replaced = false;
  const list: { from: number; to: number; insert: string }[] = [];
  tr.changes.iterChanges((a, b, _c, _d, ins) => void list.push({ from: a, to: b, insert: ins.toString() }));
  if (list.length === 1 && list[0].to > list[0].from) {
    const c = list[0];
    const keep: [number, number][] = [];
    for (const e of els) {
      const covO = c.from <= e.open[0] && c.to >= e.open[1];
      const covC = c.from <= e.close[0] && c.to >= e.close[1];
      if (covO && covC) continue;
      if (c.from < e.open[1] && c.to > e.open[0]) keep.push(e.open);
      if (c.from < e.close[1] && c.to > e.close[0]) keep.push(e.close);
    }
    if (keep.length) {
      const segs = subtract(c.from, c.to, keep);
      if (segs.length) {
        changes = start.changes(segs.map(([a, b], i) => ({ from: a, to: b, insert: i === 0 ? c.insert : "" })));
        head = segs[0][0] + c.insert.length;
        replaced = true;
      }
    }
  }

  // 2. Format vidé ⇒ retiré ; espaces de bord ⇒ hors des marques.
  const doc = changes.apply(start.doc);
  const fixes: { from: number; to?: number; insert?: string }[] = [];
  const used: [number, number][] = [];
  const free = (a: number, b: number) => !used.some(([x, y]) => a < y && b > x);
  let newHead: number | null = null;
  let rejoin: { from: number; to: number } | null = null;
  const typed = tr.isUserEvent("input.type");
  const plan: { e: InlineEl; o0: number; o1: number; c0: number; c1: number; lead: string; trail: string; empty: boolean }[] = [];
  for (const e of els) {
    const o0 = changes.mapPos(e.open[0], 1);
    const o1 = changes.mapPos(e.open[1], -1);
    const c0 = changes.mapPos(e.close[0], 1);
    const c1 = changes.mapPos(e.close[1], -1);
    if (o1 > c0 || doc.sliceString(o0, o1) !== start.doc.sliceString(...e.open) || doc.sliceString(c0, c1) !== start.doc.sliceString(...e.close)) continue;
    const content = doc.sliceString(o1, c0);
    const lead = /^\s+/.exec(content)?.[0] ?? "";
    const trail = /\s+$/.exec(content)?.[0] ?? "";
    if (content === "" || (SPACE_SENSITIVE.has(e.kind) && lead.length === content.length)) {
      if (!free(o0, o1) || !free(c0, c1)) continue;
      used.push([o0, o1], [c0, c1]);
      plan.push({ e, o0, o1, c0, c1, lead: "", trail: "", empty: true });
    } else if (SPACE_SENSITIVE.has(e.kind) && (lead || trail)) {
      if (!free(o0, o1 + lead.length) || !free(c0 - trail.length, c1)) continue;
      used.push([o0, o1 + lead.length], [c0 - trail.length, c1]);
      plan.push({ e, o0, o1, c0, c1, lead, trail, empty: false });
    }
  }
  for (const f of plan) {
    if (f.empty) {
      fixes.push({ from: f.o0, to: f.o1 }, { from: f.c0, to: f.c1 });
      continue;
    }
    if (f.lead) fixes.push({ from: f.o0, insert: f.lead }, { from: f.o1, to: f.o1 + f.lead.length });
    if (f.trail) fixes.push({ from: f.c0 - f.trail.length, to: f.c0 }, { from: f.c1, insert: f.trail });
  }
  if (!replaced && !fixes.length) return tr;
  const userEvent = tr.annotation(Transaction.userEvent);
  const first: TransactionSpec = replaced
    ? { changes, selection: { anchor: head }, effects: tr.effects, scrollIntoView: tr.scrollIntoView, userEvent }
    : tr;
  if (!fixes.length) return first;
  const fix = ChangeSet.of(fixes, doc.length, start.lineBreak);
  for (const f of plan) {
    if (f.empty || newHead !== null) continue;
    if (f.trail && head === f.c0) {
      newHead = fix.mapPos(f.c1, 1);
      if (typed) rejoin = { from: fix.mapPos(f.c0, 1), to: fix.mapPos(f.c1, -1) };
    } else if (f.lead && head === f.o1 + f.lead.length) newHead = fix.mapPos(f.o0, 1);
  }
  if (newHead === null) newHead = fix.mapPos(head, 1);
  return [
    first,
    {
      changes: fix,
      selection: { anchor: newHead },
      effects: rejoin ? setPending.of({ pos: newHead, fmts: [], rejoin }) : [],
      sequential: true,
    },
  ];
});

/**
 * Curseur jamais avant un préfixe de bloc caché (`# `, `> `, puce, case) : il
 * passe au début du contenu, ou à la ligne précédente si l'on vient de là
 * (flèche gauche depuis le début du contenu).
 */
const cursorFilter = EditorState.transactionFilter.of((tr) => {
  const sel = tr.selection;
  if (!sel || sel.ranges.length !== 1 || !sel.main.empty) return tr;
  const head = sel.main.head;
  const doc = tr.newDoc;
  const line = doc.lineAt(head);
  if (!/^\s*([#>*+-]|\d+[.)])/.test(line.text)) return tr;
  const pre = linePrefix(tr.state, line);
  if (head >= pre.end || pre.end === line.from) return tr;
  const old = tr.startState.selection.main;
  let target = pre.end;
  if (!tr.docChanged && old.empty && old.head === pre.end && head < old.head && line.from > 0) target = line.from - 1;
  return [tr, { selection: EditorSelection.cursor(target), sequential: true }];
});

/** Extensions de l'édition directe (mode « Richtext » seulement). */
export function richEditing(): Extension {
  return [
    pendingField,
    // Filtres appliqués du dernier au premier : le curseur est replacé en dernier.
    cursorFilter,
    editFilter,
    EditorView.inputHandler.of((view, from, to, text) => insertPending(view, from, to, text)),
    Prec.highest(
      keymap.of([
        { key: "Backspace", run: deleteImageLine },
        { key: "Delete", run: deleteImageLine },
        { key: "Backspace", run: richBackspace },
        { key: "Delete", run: richDelete },
        { key: "Enter", run: richEnter },
      ]),
    ),
  ];
}
