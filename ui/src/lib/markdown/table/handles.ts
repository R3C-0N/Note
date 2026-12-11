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
// Atteindre le bouton : il est HORS du bord (marge gauche pour une rangée,
// au-dessus du tableau pour une colonne), souvent hors du cadre de
// `scrollDOM`. Zone d'accroche élargie (`handleAt` : couloir de `HIT` px du
// bord jusqu'au-delà du bouton), suivi de la souris dans tout le document tant
// qu'une poignée est montrée (`mouseleave` de `scrollDOM` ne la masque plus),
// délai de grâce (`HANDLE_GRACE`) avant de la masquer (sortie du cadre
// comprise), masquage immédiat si le pointeur quitte la fenêtre, et jamais
// masquée tant que le pointeur est sur le bouton.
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

/** Distance (px) au bord sous laquelle la poignée apparaît (dans le tableau). */
const NEAR = 6;
/** Décalage (px) du centre de la poignée de rangée à gauche du tableau (bouton de 16 px : 4 px d'écart). */
const HANDLE_MARGIN = 12;
/**
 * Demi-zone d'accroche (px) du bouton « + » : son demi-côté (8 px) et 4 px de
 * marge. Hors du tableau (marge gauche pour une rangée, au-dessus pour une
 * colonne), le couloir entre le bord et le bouton a cette demi-largeur : le
 * pointeur qui va du bord au bouton ne quitte jamais la poignée.
 */
const HIT = 12;
/** Délai de grâce (ms) avant de masquer la poignée quand le pointeur la quitte (trajet en biais vers le bouton). */
export const HANDLE_GRACE = 300;

/**
 * Poignée la plus proche de (`x`, `y`), ou `null` (loin de tout bord).
 * - Rangée (bord horizontal, bouton à `HANDLE_MARGIN` px à gauche du tableau) :
 *   dans le tableau, à `near` px du bord ; dans la marge gauche jusqu'au-delà
 *   du bouton, à `HIT` px du bord (couloir qui contient le bouton).
 * - Colonne (bord vertical, bouton centré sur le haut du tableau) : dans le
 *   tableau, à `near` px du bord ; au-dessus jusqu'au-delà du bouton, à `HIT` px.
 */
export function handleAt(g: TableGeometry, x: number, y: number, near = NEAR): Handle | null {
  let row: Handle | null = null;
  let col: Handle | null = null;
  let dRow = Infinity;
  let dCol = Infinity;
  const rowTol = x >= g.left && x <= g.right ? near : x < g.left && x >= g.left - HANDLE_MARGIN - HIT ? HIT : -1;
  for (const r of g.rows) {
    const d = Math.abs(y - r.y);
    if (d <= rowTol && d < dRow) [dRow, row] = [d, { kind: "row", index: r.index, at: r.y }];
  }
  const colTol = y >= g.top && y <= g.bottom ? near : y < g.top && y >= g.top - HIT ? HIT : -1;
  for (const c of g.cols) {
    const d = Math.abs(x - c.x);
    if (d <= colTol && d < dCol) [dCol, col] = [d, { kind: "col", index: c.index, at: c.x }];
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
  /** Pointeur sur le bouton « + » : la poignée reste, quoi qu'il arrive au reste. */
  private onButton = false;
  /** Masquage différé (délai de grâce), 0 : aucun. */
  private graceTimer = 0;
  /** Suivi de la souris dans tout le document (poignée montrée : le bouton déborde de `scrollDOM`). */
  private tracking = false;
  private destroyed = false;

  /** Mouvement de la souris (fenêtre) : position retenue, mesure demandée. */
  private move(e: MouseEvent) {
    // Aucun tableau modifiable affiché (grille) : rien à mesurer.
    if (!this.view.plugin(tableGrid)?.count) {
      this.mouse = null;
      if (this.hover) this.show(null);
      return;
    }
    // Glissé (sélection à la souris) : pas de poignée.
    this.mouse = e.buttons ? null : { x: e.clientX, y: e.clientY };
    this.schedule();
  }

  private readonly onMove = (e: MouseEvent) => {
    if (e.target === this.button) {
      this.cancelGrace(); // sur le « + » : la poignée reste
      return;
    }
    this.move(e);
  };
  /**
   * Souris dans le document hors de `scrollDOM` (poignée montrée seulement) :
   * le bouton de rangée est dans la marge gauche, celui de colonne au-dessus
   * du tableau, souvent hors du cadre de l'éditeur. Le trajet du bord au
   * bouton reste suivi.
   */
  private readonly onDocMove = (e: MouseEvent) => {
    const t = e.target;
    if (t instanceof Node && this.view.scrollDOM.contains(t)) return; // déjà vu par `onMove`
    // Sur une bulle de l'éditeur (barre du tableau, lien) ou la pilule de mise en forme : pas de « + » dessous.
    if (t instanceof Element && t.closest(".cm-tooltip, [data-testid='format-pill']")) return;
    this.move(e);
  };
  private readonly onLeave = () => {
    if (!this.hover) {
      this.mouse = null;
      this.show(null);
      return;
    }
    // Poignée montrée : le pointeur va peut-être vers le bouton, hors du cadre
    // de l'éditeur. Le suivi dans le document la confirme (zone d'accroche) ;
    // sinon (pointeur sorti de la fenêtre, plus aucun mouvement) elle se
    // masque au bout du délai de grâce.
    if (!this.onButton) this.startGrace();
  };
  /** Pointeur sorti du document ou fenêtre quittée : rien ne suivra, masquage immédiat. */
  private readonly onDocLeave = () => {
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
    button.addEventListener("mouseenter", () => {
      this.onButton = true;
      this.cancelGrace();
    });
    button.addEventListener("mouseleave", () => {
      this.onButton = false;
      if (this.hover) this.schedule();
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
    this.view.requestMeasure({ key: this, read: () => this.read(), write: (h) => this.apply(h) });
  }

  private cancelGrace() {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = 0;
  }

  /**
   * Résultat d'une mesure. Nouvelle poignée : montrée tout de suite. Plus de
   * poignée sous le pointeur : masquée après le délai de grâce (pointeur qui
   * coupe en biais vers le bouton), sauf glissé, lecture seule ou pointeur
   * sorti (masquage immédiat), et jamais tant que le pointeur est sur le bouton.
   */
  private apply(h: Hover | null) {
    if (this.destroyed) return; // mesure en file après le retrait de l'extension
    if (h || !this.hover) {
      this.show(h);
      return;
    }
    if (this.onButton) return;
    if (!this.mouse || this.view.state.readOnly) {
      this.show(null);
      return;
    }
    this.startGrace();
  }

  /** Masquage au bout du délai de grâce (déjà lancé : gardé tel quel). */
  private startGrace() {
    if (this.graceTimer) return;
    this.graceTimer = window.setTimeout(() => {
      this.graceTimer = 0;
      if (!this.onButton && !this.destroyed) this.show(null);
    }, HANDLE_GRACE);
  }

  private setTracking(on: boolean) {
    if (on === this.tracking) return;
    this.tracking = on;
    const doc = this.view.dom.ownerDocument;
    const win = doc.defaultView ?? window;
    if (on) {
      doc.addEventListener("mousemove", this.onDocMove, true);
      doc.documentElement.addEventListener("mouseleave", this.onDocLeave);
      win.addEventListener("blur", this.onDocLeave);
    } else {
      doc.removeEventListener("mousemove", this.onDocMove, true);
      doc.documentElement.removeEventListener("mouseleave", this.onDocLeave);
      win.removeEventListener("blur", this.onDocLeave);
    }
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
    // Deux tableaux proches (une ligne vide entre eux) : la poignée la plus proche du pointeur.
    let best: Hover | null = null;
    let dBest = Infinity;
    for (const t of tablesNear(view.state, from, to, 0)) {
      const g = geometry(view, t);
      const handle = g && handleAt(g, mouse.x, mouse.y);
      // Insertion refusée au-delà des plafonds (le tableau passerait en rendu de repli) : pas de « + ».
      if (!g || !handle) continue;
      const fits = handle.kind === "row" ? withinCaps(t.cols, rowCount(t) + 1) : withinCaps(t.cols + 1, rowCount(t));
      const d = Math.abs((handle.kind === "row" ? mouse.y : mouse.x) - handle.at);
      if (fits && d < dBest) [dBest, best] = [d, { from: t.from, handle, g }];
    }
    return best;
  }

  /** Phase d'écriture : bouton et trait placés dans le calque (coordonnées de `scrollDOM`). */
  private show(h: Hover | null) {
    if (this.destroyed) return; // écouteurs du document jamais rajoutés après `destroy`
    this.hover = h;
    this.cancelGrace();
    this.setTracking(!!h);
    const { layer, button, guide } = this;
    if (!h) {
      this.onButton = false;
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
    this.cancelGrace();
    this.setTracking(false);
    this.view.scrollDOM.removeEventListener("mousemove", this.onMove);
    this.view.scrollDOM.removeEventListener("mouseleave", this.onLeave);
    window.removeEventListener("scroll", this.onScroll, true);
    window.removeEventListener("resize", this.onScroll);
    this.layer.remove();
  }
}

/** Poignées « + » des tableaux (mode riche, `tableRich()`). */
export const tableHandles = ViewPlugin.fromClass(TableHandles);
