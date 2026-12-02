// Tableaux MODIFIABLES en mode riche (plan du 02/12/2026, approche (b)) : le
// tableau reste du texte Markdown ; des décorations l'habillent en grille.
// - chaque ligne de rangée est une grille CSS (`.cm-md-trow`), avec les mêmes
//   colonnes pour tout le tableau, en poids `fr` calculés sur le texte
//   (`minmax(0, …fr)` : les colonnes se resserrent, le texte revient à la ligne) ;
// - chaque cellule est UNE marque (`.cm-md-tcell`), élément de la grille, qui
//   couvre toute sa zone (`|` qui la précède, espaces de bord, contenu) : les
//   parties cachées (`|`, espaces, cellules en trop) sont DANS la marque, donc
//   jamais des éléments de grille en plus (les marques cachées de CodeMirror
//   sont des `<span>` vides, voir les tâches dans app.css) ; marques fournies
//   en précédence la plus basse pour envelopper la mise en forme en ligne ;
// - cellule vide : widget de remplacement (`.cm-md-tempty`), qui garde sa hauteur ;
// - `<br>` d'une cellule : affiché comme un saut de ligne (widget) ;
// - ligne de délimitation `|---|` : cachée, rendue comme le trait sous l'en-tête ;
//   montrée en texte tant que le curseur y est (tableau tapé à la main : on
//   voit ce qu'on tape sur cette ligne) ;
// - plages atomiques ENTRE les contenus des cellules (sauts de ligne compris) :
//   les flèches passent d'une cellule à l'autre, le curseur ne se pose jamais
//   sur un `|`. La mise en forme en ligne (marques cachées) reste celle de
//   livePreview, qui décore ces lignes comme les autres.
// Seulement les tableaux de premier niveau dans les plafonds (`tableKind`) ;
// les autres : widget de repli (`extension.ts`) ou texte.
//
// Recalcul (plugin) : seulement si un changement touche un tableau (ou la ligne
// qui l'entoure), ajoute ou retire un `|`, si la vue ou l'analyse avance, ou si
// le curseur entre sur une ligne de délimitation ou en sort ; sinon les
// décorations sont simplement déplacées (`map`). Pendant une composition IME /
// touche morte, jamais de recalcul (le widget d'une cellule vide remplacé sous
// la composition l'interromprait) : déplacées, recalculées à sa fin.
import { syntaxTree } from "@codemirror/language";
import { type EditorState, Prec, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { inlineElements } from "../inline";
import { tableSpans } from "./blocks";
import { type Line, type ParsedTable, displayWidth, parseTable, rowCount, rowLine } from "./edit";

class EmptyCellWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-md-tempty";
    s.textContent = String.fromCharCode(0x200b); // espace sans chasse : hauteur d'une ligne de texte
    return s;
  }
  ignoreEvent() {
    return false;
  }
}

class BreakWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-md-br";
    s.appendChild(document.createElement("br"));
    return s;
  }
  ignoreEvent() {
    return false;
  }
}

const hidden = Decoration.replace({});
const empty = Decoration.replace({ widget: new EmptyCellWidget() });
const emptyPoint = Decoration.widget({ widget: new EmptyCellWidget(), side: -1 });
const brk = Decoration.replace({ widget: new BreakWidget() });
const atomicMark = Decoration.mark({});
/**
 * Marque d'une cellule. `inclusive` : les parties cachées à ses bords (`|`,
 * espaces) sont DANS la marque (sinon CodeMirror les rend à côté, éléments de
 * grille en plus). `data-col` : deux cellules voisines ne sont jamais
 * fusionnées en un seul élément (marques égales côte à côte).
 */
const cellMarkCache = new Map<string, Decoration>();
function cellMark(align: string, col: number): Decoration {
  const k = `${align}:${col}`;
  let d = cellMarkCache.get(k);
  if (!d) {
    const cls = align === "none" ? "cm-md-tcell" : `cm-md-tcell cm-md-tcell-${align}`;
    d = Decoration.mark({ class: cls, inclusive: true, attributes: { "data-col": String(col) } });
    cellMarkCache.set(k, d);
  }
  return d;
}

/** `<br>` (et `<br/>`, `<br />`) d'une cellule. */
const BR = /<br\s*\/?>/gi;

/** Plafond d'un poids de colonne : une très longue cellule ne prend pas toute la largeur. */
const MAX_WEIGHT = 30;

/** Colonnes de la grille : poids `fr` d'après la largeur d'affichage du contenu le plus large. */
export function gridColumns(t: ParsedTable): string {
  const weights = Array.from({ length: t.cols }, () => 3);
  for (let r = 0; r < rowCount(t); r++) {
    const line = rowLine(t, r)!;
    line.cells.slice(0, t.cols).forEach((c, k) => {
      const w = displayWidth(line.text.slice(c.from - line.from, c.to - line.from).replace(BR, " "));
      weights[k] = Math.max(weights[k], Math.min(MAX_WEIGHT, w));
    });
  }
  return weights.map((w) => `minmax(0, ${w}fr)`).join(" ");
}

export interface GridBuild {
  decorations: DecorationSet;
  /** Marques des cellules, fournies en précédence la plus basse (à l'extérieur). */
  cells: DecorationSet;
  atomic: DecorationSet;
  /** Nombre de tableaux décorés. */
  count: number;
  /** Zones des tableaux décorés, ligne d'avant et ligne d'après comprises : un changement dedans ⇒ recalcul. */
  zones: [number, number][];
  /** Lignes de délimitation des tableaux décorés. */
  delims: [number, number][];
}

/** Indice de la ligne de délimitation qui contient `pos` (-1 : aucune). */
const delimAt = (delims: readonly [number, number][], pos: number) => delims.findIndex(([a, b]) => pos >= a && pos <= b);

/** Tableaux modifiables dont une partie est dans `[from, to]`. */
export function editableTables(state: EditorState, from = 0, to = state.doc.length): ParsedTable[] {
  const out: ParsedTable[] = [];
  for (const s of tableSpans(state, from, to)) {
    if (s.kind !== "editable") continue;
    const t = parseTable(state.doc.sliceString(s.from, s.to), s.from);
    if (t) out.push(t);
  }
  return out;
}

/** Décorations d'un tableau (ajoutées à `out`, `cells`, `atomic`). */
function decorateTable(state: EditorState, t: ParsedTable, out: Range<Decoration>[], cells: Range<Decoration>[], atomic: Range<Decoration>[]) {
  const doc = state.doc;
  const columns = gridColumns(t);
  const atom = (a: number, b: number) => {
    if (b > a) atomic.push(atomicMark.range(a, b));
  };
  const hide = (a: number, b: number) => {
    if (b > a) out.push(hidden.range(a, b));
  };
  // Code en ligne des cellules : un `<br>` y reste du texte.
  const code = inlineElements(state, t.from, t.to).filter((e) => e.kind === "code");
  const inCode = (a: number, b: number) => code.some((e) => a >= e.from && b <= e.to);

  // Curseur sur la ligne de délimitation : montrée telle quelle, sans plage atomique.
  const head = state.selection.main.head;
  const rawDelim = head >= t.delim.from && head <= t.delim.to;
  // Contenus des cellules, dans l'ordre : les intervalles entre eux sont atomiques.
  let prevEnd = t.from > 0 ? t.from - 1 : t.from;
  const rows: Line[] = [t.header, ...t.rows];
  rows.forEach((line, r) => {
    const cls = r === 0 ? "cm-md-trow cm-md-thead" : r === 1 ? "cm-md-trow cm-md-tbody cm-md-tfirst" : "cm-md-trow cm-md-tbody";
    out.push(Decoration.line({ class: cls, attributes: { style: `grid-template-columns: ${columns}` } }).range(line.from));
    const n = Math.min(t.cols, line.cells.length);
    if (!n) {
      hide(line.from, line.to);
      return;
    }
    for (let k = 0; k < n; k++) {
      const c = line.cells[k];
      const start = k === 0 ? line.from : c.pipeBefore ? c.start - 1 : c.start;
      const next = line.cells[k + 1];
      const end = k === n - 1 ? line.to : next.pipeBefore ? next.start - 1 : next.start;
      const align = t.align[k] ?? "none";
      if (end > start) cells.push(cellMark(align, k).range(start, end));
      hide(start, c.from);
      if (c.to > c.from) {
        hide(c.to, end);
        const text = doc.sliceString(c.from, c.to);
        for (const m of text.matchAll(BR)) {
          const a = c.from + (m.index ?? 0);
          const b = a + m[0].length;
          if (!inCode(a, b)) {
            out.push(brk.range(a, b));
            atom(a, b);
          }
        }
      } else if (end > c.from) {
        out.push(empty.range(c.from, end));
      } else {
        out.push(emptyPoint.range(c.from));
      }
      atom(prevEnd, c.from);
      prevEnd = c.to;
      if (r === 0 && k === n - 1) {
        // Ligne de délimitation : cachée, trait sous l'en-tête (classe de ligne).
        if (rawDelim) {
          atom(prevEnd, t.header.to);
          prevEnd = t.delim.to < doc.length ? t.delim.to + 1 : t.delim.to;
        } else {
          out.push(Decoration.line({ class: "cm-md-tdelim" }).range(t.delim.from));
          hide(t.delim.from, t.delim.to);
        }
      }
    }
  });
  atom(prevEnd, t.to < doc.length ? t.to + 1 : t.to);
}

export function buildGrid(view: EditorView): GridBuild {
  const { state } = view;
  const out: Range<Decoration>[] = [];
  const cells: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const seen = new Set<number>();
  const zones: [number, number][] = [];
  const delims: [number, number][] = [];
  const doc = state.doc;
  for (const { from, to } of view.visibleRanges) {
    for (const t of editableTables(state, from, to)) {
      if (seen.has(t.from)) continue;
      seen.add(t.from);
      decorateTable(state, t, out, cells, atomic);
      zones.push([t.from > 0 ? doc.lineAt(t.from - 1).from : 0, t.to < doc.length ? doc.lineAt(t.to + 1).to : t.to]);
      delims.push([t.delim.from, t.delim.to]);
    }
  }
  return { decorations: Decoration.set(out, true), cells: Decoration.set(cells, true), atomic: Decoration.set(atomic, true), count: zones.length, zones, delims };
}

/** Le changement doit-il faire recalculer la grille (voir l'en-tête du module) ? */
function touchesGrid(u: ViewUpdate, zones: readonly [number, number][]): boolean {
  let hit = false;
  u.changes.iterChanges((fromA, toA, _fB, _tB, ins) => {
    if (hit) return;
    if (zones.some(([a, b]) => fromA <= b && toA >= a)) hit = true;
    else if (ins.toString().includes("|") || u.startState.doc.sliceString(fromA, toA).includes("|")) hit = true;
  });
  return hit;
}

/** Plugin des tableaux modifiables (mode riche). */
export const tableGrid = ViewPlugin.fromClass(
  class {
    decorations!: DecorationSet;
    cells!: DecorationSet;
    atomic!: DecorationSet;
    count = 0;
    zones: [number, number][] = [];
    delims: [number, number][] = [];
    /** Ligne de délimitation sous le curseur (indice dans `delims`, -1 : aucune). */
    rawDelim = -1;
    /** Recalcul repoussé (composition en cours). */
    stale = false;
    destroyed = false;
    constructor(readonly view: EditorView) {
      this.rebuild(view);
    }
    rebuild(view: EditorView) {
      ({ decorations: this.decorations, cells: this.cells, atomic: this.atomic, count: this.count, zones: this.zones, delims: this.delims } = buildGrid(view));
      this.rawDelim = delimAt(this.delims, view.state.selection.main.head);
      this.stale = false;
    }
    map(u: ViewUpdate) {
      this.decorations = this.decorations.map(u.changes);
      this.cells = this.cells.map(u.changes);
      this.atomic = this.atomic.map(u.changes);
      const m = ([a, b]: [number, number]): [number, number] => [u.changes.mapPos(a, -1), u.changes.mapPos(b, 1)];
      this.zones = this.zones.map(m);
      this.delims = this.delims.map(m);
    }
    update(u: ViewUpdate) {
      if (u.view.compositionStarted) {
        // Composition (IME, touche morte) : rien n'est reconstruit sous elle (une
        // modification du texte change aussi la zone affichée : recalcul à la fin).
        if (u.docChanged) this.map(u);
        if (u.docChanged || u.viewportChanged) this.stale = true;
        return;
      }
      const tree = syntaxTree(u.state);
      const old = syntaxTree(u.startState);
      let rebuild = this.stale || u.viewportChanged;
      if (!rebuild && u.docChanged) {
        // Changement loin des tableaux : décorations déplacées ; si l'analyse était incomplète, elle peut en révéler d'autres.
        rebuild = touchesGrid(u, this.zones) || old.length < u.startState.doc.length;
        if (!rebuild) this.map(u);
      } else if (!rebuild && tree !== old) rebuild = true; // l'analyse avance par morceaux
      if (!rebuild && u.selectionSet && this.count) rebuild = delimAt(this.delims, u.state.selection.main.head) !== this.rawDelim;
      if (rebuild) this.rebuild(u.view);
    }
    destroy() {
      this.destroyed = true;
    }
  },
  {
    eventHandlers: {
      compositionend() {
        // Après CodeMirror, qui lit le texte composé à la fin de la composition.
        if (this.stale) setTimeout(() => !this.destroyed && this.stale && !this.view.compositionStarted && this.view.dispatch({}), 0);
      },
    },
    decorations: (v) => v.decorations,
    provide: (plugin) => [
      EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomic ?? Decoration.none),
      // Précédence la plus basse : la marque de cellule enveloppe tout le reste de la zone.
      Prec.lowest(EditorView.decorations.of((view) => view.plugin(plugin)?.cells ?? Decoration.none)),
    ],
  },
);
