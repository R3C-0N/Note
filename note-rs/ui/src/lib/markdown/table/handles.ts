// Poignées « + » des tableaux MODIFIABLES (lot 9, décision « D — structure »
// du 02/12/2026) : au survol d'un bord, un « + » apparaît
// - entre deux rangées (et entre l'en-tête et le corps), ainsi qu'après la
//   dernière rangée : un clic y insère une rangée vide ;
// - entre deux colonnes, ainsi qu'après la dernière colonne : un clic y insère
//   une colonne vide.
// Jamais avant l'en-tête (une rangée n'y va pas) ; jamais sur un tableau de
// repli (widget en lecture seule : `tablesNear` ne rend que les tableaux
// `editable`), en lecture seule, ni pendant un glissé de la souris (sélection).
//
// Calque à part dans `view.scrollDOM` (comme les calques de CodeMirror), hors
// du texte : il ne reçoit aucun événement (`pointer-events: none`), sauf le
// bouton « + » lui-même. La sélection à la souris et le clic dans les
// cellules ne sont donc jamais gênés. Le bouton bloque `mousedown` (focus et
// sélection de l'éditeur gardés) ; son clic fait UNE transaction
// (`input.table`, isolée dans l'historique : un Ctrl+Z l'annule) et place le
// curseur dans la nouvelle cellule (colonne, ou rangée, du curseur s'il est
// dans ce tableau).
//
// Position par mesure (`requestMeasure`) : bords des rangées d'après les
// rectangles des lignes affichées (`.cm-line`, `getBoundingClientRect`), bords
// des colonnes d'après la grille d'une rangée affichée (pistes calculées de
// `grid-template-columns`, sinon rectangles des cellules). Recalculée au
// mouvement de la souris, au défilement (de l'éditeur ou d'un parent), au
// redimensionnement de la fenêtre et à chaque changement de géométrie de
// l'éditeur. Rien n'est mesuré quand aucun tableau modifiable n'est affiché
// (`tableGrid.count`), ni quand l'insertion dépasserait les plafonds.
//
// Clavier : pas de poignée (boutons hors de l'ordre de tabulation) ; la barre
// d'outils (`toolbar.ts`) offre les mêmes insertions.
import { isolateHistory } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import { type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { type ParsedTable, cellAt, insertColumn, insertRow, rowCount, rowLine, withinCaps } from "./edit";
import { tableGrid } from "./grid";
import { tablesNear } from "./guard";

/** Bords d'un tableau, en coordonnées de la fenêtre (px). */
export interface TableGeometry {
  left: number;
  right: number;
  top: number;
  bottom: number;
  /** Bords horizontaux : `index` b = entre la rangée b-1 et la rangée b (b = nombre de rangées : bas du tableau). */
  rows: { index: number; y: number }[];
  /** Bords verticaux : `index` k = entre la colonne k-1 et la colonne k (k = nombre de colonnes : bord droit). */
  cols: { index: number; x: number }[];
}

/** Poignée sous la souris. */
export interface Handle {
  kind: "row" | "col";
  /** Bord (voir `TableGeometry`). */
  index: number;
  /** Position du bord (y pour une rangée, x pour une colonne), fenêtre. */
  at: number;
}

/** Distance (px) au bord sous laquelle la poignée apparaît. */
const NEAR = 6;
/** Décalage (px) du centre de la poignée de rangée à gauche du tableau (bouton de 16 px : 4 px d'écart). */
const HANDLE_MARGIN = 12;

/** Poignée la plus proche de (`x`, `y`), ou `null` (loin de tout bord). */
export function handleAt(g: TableGeometry, x: number, y: number, near = NEAR): Handle | null {
  if (x < g.left - near || x > g.right + near || y < g.top - near || y > g.bottom + near) return null;
  let row: Handle | null = null;
  let col: Handle | null = null;
  let dRow = Infinity;
  let dCol = Infinity;
  if (x >= g.left && x <= g.right) {
    for (const r of g.rows) {
      const d = Math.abs(y - r.y);
      if (d <= near && d < dRow) [dRow, row] = [d, { kind: "row", index: r.index, at: r.y }];
    }
  }
  if (y >= g.top && y <= g.bottom) {
    for (const c of g.cols) {
      const d = Math.abs(x - c.x);
      if (d <= near && d < dCol) [dCol, col] = [d, { kind: "col", index: c.index, at: c.x }];
    }
  }
  if (row && col) return dRow <= dCol ? row : col;
  return row ?? col;
}

/** Élément `.cm-line` d'une position affichée, ou `null`. */
export function lineEl(view: EditorView, pos: number): HTMLElement | null {
  if (pos < view.viewport.from || pos > view.viewport.to) return null;
  try {
    const { node } = view.domAtPos(pos);
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
    return el?.closest<HTMLElement>(".cm-line") ?? null;
  } catch {
    return null;
  }
}

/** Bords des colonnes (fenêtre) d'après une rangée affichée : pistes de la grille, sinon cellules. */
function columnEdges(view: EditorView, t: ParsedTable): number[] | null {
  for (let r = 0; r < rowCount(t); r++) {
    const el = lineEl(view, rowLine(t, r)!.from);
    if (!el || !el.classList.contains("cm-md-trow")) continue;
    const rect = el.getBoundingClientRect();
    const tracks = getComputedStyle(el)
      .gridTemplateColumns.split(/\s+/)
      .map((s) => (/^[\d.]+px$/.test(s) ? Number.parseFloat(s) : Number.NaN));
    if (tracks.length === t.cols && tracks.every((w) => Number.isFinite(w))) {
      const edges: number[] = [];
      let x = rect.left;
      for (const w of tracks) edges.push((x += w));
      return edges;
    }
    // Repli : rectangles des cellules (rangée complète seulement).
    const cells = Array.from(el.querySelectorAll<HTMLElement>(":scope > .cm-md-tcell"));
    if (cells.length >= t.cols) return cells.slice(0, t.cols).map((c) => c.getBoundingClientRect().right);
  }
  return null;
}

/**
 * Mesure d'un tableau (phase de lecture de `requestMeasure`) : rectangles des
 * lignes de rangée AFFICHÉES (`.cm-line`, `getBoundingClientRect`). Une rangée
 * hors de la zone rendue par CodeMirror n'a pas de bord (pas de poignée là où
 * rien n'est visible). `null` : aucune rangée affichée.
 */
export function measureTable(view: EditorView, t: ParsedTable): TableGeometry | null {
  const edges = columnEdges(view, t);
  if (!edges) return null;
  const n = rowCount(t);
  const rects = Array.from({ length: n }, (_, r) => lineEl(view, rowLine(t, r)!.from)?.getBoundingClientRect() ?? null);
  const shown = rects.filter((r): r is DOMRect => r !== null);
  if (!shown.length) return null;
  const rows: TableGeometry["rows"] = [];
  // Bord b : haut de la rangée b (entre l'en-tête et le corps : sous la délimitation, trait compris).
  for (let b = 1; b < n; b++) {
    const r = rects[b];
    if (r) rows.push({ index: b, y: r.top });
  }
  const last = rects[n - 1];
  if (last) rows.push({ index: n, y: last.bottom });
  return {
    left: shown[0].left,
    right: edges[edges.length - 1],
    top: shown[0].top,
    bottom: shown[shown.length - 1].bottom,
    rows,
    cols: edges.map((x, i) => ({ index: i + 1, x })),
  };
}

let geometry: (view: EditorView, t: ParsedTable) => TableGeometry | null = measureTable;

/** Tests : remplace la mesure (jsdom n'a pas de mise en page). `null` : mesure réelle. */
export function setHandleGeometry(fn: ((view: EditorView, t: ParsedTable) => TableGeometry | null) | null) {
  geometry = fn ?? measureTable;
}

/** Insère la rangée (bord b : sous la rangée b-1) ou la colonne (bord k : à droite de la colonne k-1) du tableau qui commence à `from`. */
export function insertAtHandle(view: EditorView, from: number, h: Pick<Handle, "kind" | "index">): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const t = tablesNear(state, from, from, 50).find((x) => x.from === from);
  if (!t) return false;
  // Cellule du curseur s'il est dans ce tableau : la nouvelle cellule garde sa colonne (ou sa rangée).
  const head = state.selection.main.head;
  const c = head >= t.from && head <= t.to ? cellAt(t, head) : null;
  const e = h.kind === "row" ? insertRow(t, h.index - 1, "below", c?.col ?? 0) : insertColumn(t, h.index - 1, "right", c?.row ?? 0);
  if (!e) return false;
  view.dispatch({
    changes: e.changes,
    selection: EditorSelection.range(e.selection.anchor, e.selection.head),
    userEvent: "input.table",
    annotations: isolateHistory.of("full"),
    scrollIntoView: true,
  });
  return true;
}

interface Hover {
  from: number;
  handle: Handle;
  g: TableGeometry;
}

class TableHandles {
  readonly layer: HTMLElement;
  readonly button: HTMLButtonElement;
  readonly guide: HTMLElement;
  /** Dernière position de la souris (fenêtre), `null` : hors de l'éditeur ou glissé en cours. */
  private mouse: { x: number; y: number } | null = null;
  private hover: Hover | null = null;
  private destroyed = false;

  private readonly onMove = (e: MouseEvent) => {
    if (e.target === this.button) return; // sur le « + » : la poignée reste
    // Aucun tableau modifiable affiché (grille) : rien à mesurer.
    if (!this.view.plugin(tableGrid)?.count) {
      this.mouse = null;
      if (this.hover) this.show(null);
      return;
    }
    // Glissé (sélection à la souris) : pas de poignée.
    this.mouse = e.buttons ? null : { x: e.clientX, y: e.clientY };
    this.schedule();
  };
  private readonly onLeave = () => {
    this.mouse = null;
    this.show(null);
  };
  private readonly onScroll = () => {
    if (this.mouse || this.hover) this.schedule();
  };

  constructor(readonly view: EditorView) {
    const layer = (this.layer = document.createElement("div"));
    layer.className = "cm-table-handles";
    layer.setAttribute("aria-hidden", "true");
    const guide = (this.guide = document.createElement("div"));
    guide.className = "cm-table-handle-guide";
    const button = (this.button = document.createElement("button"));
    button.type = "button";
    button.className = "cm-table-handle";
    button.tabIndex = -1;
    button.textContent = "+";
    button.dataset.testid = "table-handle";
    button.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    button.addEventListener("click", (e) => {
      e.preventDefault();
      const h = this.hover;
      if (!h) return;
      this.show(null);
      if (insertAtHandle(this.view, h.from, h.handle) && !this.view.hasFocus) this.view.focus();
    });
    layer.append(guide, button);
    this.show(null);
    view.scrollDOM.appendChild(layer);
    view.scrollDOM.addEventListener("mousemove", this.onMove);
    view.scrollDOM.addEventListener("mouseleave", this.onLeave);
    window.addEventListener("scroll", this.onScroll, true);
    window.addEventListener("resize", this.onScroll);
  }

  update(u: ViewUpdate) {
    if (u.state.readOnly) {
      this.show(null);
      return;
    }
    // Souris absente et rien d'affiché : aucune mesure demandée.
    if (!this.mouse && !this.hover) return;
    if (u.docChanged || u.geometryChanged || u.viewportChanged || u.transactions.some((tr) => tr.reconfigured)) this.schedule();
  }

  private schedule() {
    if (this.destroyed) return;
    this.view.requestMeasure({ key: this, read: () => this.read(), write: (h) => this.show(h) });
  }

  /** Phase de lecture : tableau et bord sous la souris. */
  private read(): Hover | null {
    const { view, mouse } = this;
    if (!mouse || view.state.readOnly) return null;
    let pos: number | null = null;
    try {
      pos = view.posAtCoords(mouse, false);
    } catch {
      pos = null; // pas de mise en page (jsdom) : tableaux de la zone affichée
    }
    // Marge d'une ligne : bas du tableau, ligne vide dessous (voir `tablesNear`).
    const [from, to] = pos === null ? [view.viewport.from, view.viewport.to] : [pos, pos];
    for (const t of tablesNear(view.state, from, to, 0)) {
      const g = geometry(view, t);
      const handle = g && handleAt(g, mouse.x, mouse.y);
      // Insertion refusée au-delà des plafonds (le tableau passerait en rendu de repli) : pas de « + ».
      if (!g || !handle) continue;
      const fits = handle.kind === "row" ? withinCaps(t.cols, rowCount(t) + 1) : withinCaps(t.cols + 1, rowCount(t));
      if (fits) return { from: t.from, handle, g };
    }
    return null;
  }

  /** Phase d'écriture : bouton et trait placés dans le calque (coordonnées de `scrollDOM`). */
  private show(h: Hover | null) {
    this.hover = h;
    const { layer, button, guide } = this;
    if (!h) {
      layer.classList.remove("cm-table-handles-on");
      button.removeAttribute("data-kind");
      return;
    }
    const s = this.view.scrollDOM;
    const r = s.getBoundingClientRect();
    const ox = s.scrollLeft - r.left;
    const oy = s.scrollTop - r.top;
    const { handle, g } = h;
    layer.classList.add("cm-table-handles-on");
    button.dataset.kind = handle.kind;
    button.dataset.index = String(handle.index);
    if (handle.kind === "row") {
      const label = handle.index >= g.rows.length ? "Ajouter une rangée à la fin" : "Insérer une rangée ici";
      button.title = label;
      button.setAttribute("aria-label", label);
      // Dans la marge gauche, sans recouvrir la première cellule.
      button.style.left = `${g.left + ox - HANDLE_MARGIN}px`;
      button.style.top = `${handle.at + oy}px`;
      Object.assign(guide.style, { left: `${g.left + ox}px`, top: `${handle.at + oy - 1}px`, width: `${g.right - g.left}px`, height: "2px" });
    } else {
      const label = handle.index >= g.cols.length ? "Ajouter une colonne à la fin" : "Insérer une colonne ici";
      button.title = label;
      button.setAttribute("aria-label", label);
      button.style.left = `${handle.at + ox}px`;
      button.style.top = `${g.top + oy}px`;
      Object.assign(guide.style, { left: `${handle.at + ox - 1}px`, top: `${g.top + oy}px`, width: "2px", height: `${g.bottom - g.top}px` });
    }
  }

  destroy() {
    this.destroyed = true;
    this.view.scrollDOM.removeEventListener("mousemove", this.onMove);
    this.view.scrollDOM.removeEventListener("mouseleave", this.onLeave);
    window.removeEventListener("scroll", this.onScroll, true);
    window.removeEventListener("resize", this.onScroll);
    this.layer.remove();
  }
}

/** Poignées « + » des tableaux (mode riche, `tableRich()`). */
export const tableHandles = ViewPlugin.fromClass(TableHandles);
