// Barre d'outils des tableaux MODIFIABLES (lot 9, décision « D — structure »
// du 02/12/2026) : au-dessus du tableau où se trouve la sélection, en mode
// riche, éditeur (ou barre) focalisé, jamais en lecture seule.
// - Actions : rangée au-dessus / en dessous, colonne à gauche / à droite,
//   alignement de la colonne courante (gauche, centre, droite ; « gauche »
//   vaut aussi pour une colonne sans alignement `---`, qui s'affiche à
//   gauche : bouton enfoncé, et le choisir remet `---`, le Markdown le plus
//   simple, sans toucher à une colonne déjà en `:---`),
//   supprimer la rangée (pas l'en-tête), la colonne (pas la dernière : la
//   barre désigne alors « Supprimer le tableau »), le tableau.
// - Pas de raccourci clavier (décision de l'utilisateur). Navigation au
//   clavier DANS la barre : on l'atteint par Échap puis Tab depuis l'éditeur
//   (sortie habituelle de CodeMirror ; la barre est le premier élément
//   focalisable après le texte) ; ←/→, Début/Fin passent d'un bouton à
//   l'autre (un seul bouton dans l'ordre de tabulation), Entrée / Espace
//   agissent, Échap rend le focus au texte.
// - Chaque action passe par une opération pure de `edit.ts`, fait UNE
//   transaction (`input.table` / `delete.table`, `TABLE_EVENTS` : la garde
//   des cellules la laisse passer), isolée dans l'historique (un Ctrl+Z
//   l'annule, et rien qu'elle) et place le curseur dans la cellule touchée.
//   Le curseur reste dans le tableau : l'alignement automatique du lot 7
//   (`align.ts`) n'a lieu qu'en le quittant.
// - `mousedown` bloqué sur la barre : le focus et la sélection de l'éditeur
//   restent en place.
// - Tooltip CodeMirror (comme la bulle de lien) : même fonction `create`,
//   donc le même DOM tant que la barre est montrée (boutons mis à jour par
//   `update`). Placée SOUS la pilule de mise en forme (z-index, app.css).
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { EditorSelection, type EditorState, StateEffect, StateField } from "@codemirror/state";
import { EditorView, type Rect, type Tooltip, type TooltipView, ViewPlugin, type ViewUpdate, showTooltip, tooltips } from "@codemirror/view";
import {
  type ColumnAlign,
  type ParsedTable,
  type TableEdit,
  cellAt,
  deleteColumn,
  deleteRow,
  deleteTable,
  insertColumn,
  insertRow,
  rowCount,
  setAlign,
  withinCaps,
} from "./edit";
import { nearLines, tablesNear } from "./guard";
import { lineEl } from "./handles";

/** Temps accordé à l'analyse syntaxique à chaque transaction (le reste suit l'analyse en tâche de fond). */
const PARSE_BUDGET = 5;

/** Tableau sous la sélection et cellule courante. */
export interface ToolbarTarget {
  t: ParsedTable;
  /** Rangée logique (0 = en-tête ; ligne de délimitation : 0). */
  row: number;
  col: number;
  /** Curseur sur la ligne de délimitation. */
  delim: boolean;
  head: number;
}

/**
 * Tableau modifiable qui contient toute la sélection principale, ou `null`
 * (hors tableau, lecture seule, mode Markdown : extension absente).
 */
export function toolbarTarget(state: EditorState, budget = PARSE_BUDGET): ToolbarTarget | null {
  if (state.readOnly) return null;
  const { from, to, head } = state.selection.main;
  // Pas de test du `|` sur la ligne du curseur : une rangée d'une seule cellule
  // peut s'écrire sans `|` (`tablesNear` cherche lui-même un `|` alentour).
  const t = tablesNear(state, from, to, budget).find((x) => from >= x.from && to <= x.to);
  if (!t) return null;
  const c = cellAt(t, head);
  if (c) return { t, row: c.row, col: c.col, delim: false, head };
  if (head < t.delim.from || head > t.delim.to) return null;
  let col = t.delim.cells.findIndex((s) => head <= s.end);
  if (col < 0 || col >= t.cols) col = t.cols - 1;
  return { t, row: 0, col, delim: true, head };
}

/** Actions de la barre (attribut `data-act` des boutons). */
export type ToolbarAction =
  | "row-above"
  | "row-below"
  | "col-left"
  | "col-right"
  | "align-left"
  | "align-center"
  | "align-right"
  | "delete-row"
  | "delete-col"
  | "delete-table";

/**
 * Suppression du tableau (`deleteTable`) et des lignes vides qui l'entourent :
 * le texte d'avant et celui d'après restent séparés par UNE ligne vide (curseur
 * dessus) ; en tête de document, il ne reste aucune ligne vide avant le texte
 * d'après (curseur au début) ; en fin de document, aucune ligne vide après le
 * texte d'avant (curseur à sa fin ; la fin de ligne finale du fichier est
 * gardée s'il en avait une).
 */
export function removeTable(state: EditorState, t: ParsedTable): TableEdit {
  const doc = state.doc;
  const blank = (n: number) => doc.line(n).text.trim() === "";
  let before = doc.lineAt(t.from).number - 1; // dernière ligne non vide avant le tableau (0 : aucune)
  while (before >= 1 && blank(before)) before--;
  let after = doc.lineAt(t.to).number + 1; // première ligne non vide après le tableau (> lines : aucune)
  while (after <= doc.lines && blank(after)) after++;
  const del = deleteTable(t).changes[0];
  const hasBefore = before >= 1;
  const hasAfter = after <= doc.lines;
  const from = hasBefore ? doc.line(before).to : 0;
  const to = hasAfter ? doc.line(after).from : doc.length;
  const insert = hasBefore && hasAfter ? "\n\n" : hasBefore && doc.sliceString(doc.length - 1) === "\n" ? "\n" : "";
  const pos = hasBefore ? from + (hasAfter ? 1 : 0) : 0;
  return { changes: [{ ...del, from: Math.min(from, del.from), to: Math.max(to, del.to), insert }], selection: { anchor: pos, head: pos } };
}

/** Opération de `act` sur la cible, ou `null` (refusée : en-tête, dernière colonne, plafonds). */
export function toolbarEdit(state: EditorState, target: ToolbarTarget, act: ToolbarAction): TableEdit | null {
  const { t, row, col, head } = target;
  switch (act) {
    case "row-above":
      return insertRow(t, row, "above", col);
    case "row-below":
      return insertRow(t, row, "below", col);
    case "col-left":
      return insertColumn(t, col, "left", row);
    case "col-right":
      return insertColumn(t, col, "right", row);
    case "align-left":
    case "align-center":
    case "align-right": {
      const now = t.align[col] ?? null;
      // « Gauche » : déjà affichée à gauche (`---` ou `:---`) ⇒ rien ; sinon `---` (pas de `:`).
      if (act === "align-left" && (now === null || now === "left")) return null;
      const align: ColumnAlign = act === "align-left" ? "none" : act === "align-center" ? "center" : "right";
      // Curseur sur la délimitation : ramené dans la cellule d'en-tête de la colonne.
      const pos = target.delim ? t.header.cells[Math.min(col, t.header.cells.length - 1)].from : head;
      return setAlign(t, col, align, pos);
    }
    case "delete-row":
      return target.delim ? null : deleteRow(t, row, col);
    case "delete-col":
      return deleteColumn(t, col, row);
    case "delete-table":
      return removeTable(state, t);
  }
}

/**
 * Applique l'action `act` au tableau sous la sélection : une transaction,
 * isolée dans l'historique. `false` si rien n'a été fait.
 */
export function runToolbarAction(view: EditorView, act: ToolbarAction): boolean {
  const target = toolbarTarget(view.state, 50);
  if (!target) return false;
  const e = toolbarEdit(view.state, target, act);
  if (!e) return false;
  const del = act === "delete-row" || act === "delete-col" || act === "delete-table";
  view.dispatch({
    changes: e.changes,
    selection: EditorSelection.range(e.selection.anchor, e.selection.head),
    userEvent: del ? "delete.table" : "input.table",
    annotations: isolateHistory.of("full"),
    scrollIntoView: true,
  });
  return true;
}

// ------------------------------------------------------------------ boutons

interface ButtonSpec {
  act: ToolbarAction;
  label: string;
  icon: string;
  danger?: boolean;
}

// Icônes 16 × 16, trait `currentColor` (aucune donnée de l'utilisateur dedans).
const ICON = {
  rowAbove: '<path d="M8 1.5v5M5.5 4h5"/><rect x="2" y="9" width="12" height="5" rx="1"/>',
  rowBelow: '<rect x="2" y="2" width="12" height="5" rx="1"/><path d="M8 9.5v5M5.5 12h5"/>',
  colLeft: '<path d="M1.5 8h5M4 5.5v5"/><rect x="9" y="2" width="5" height="12" rx="1"/>',
  colRight: '<rect x="2" y="2" width="5" height="12" rx="1"/><path d="M9.5 8h5M12 5.5v5"/>',
  alignLeft: '<path d="M2 4h12M2 8h7M2 12h10"/>',
  alignCenter: '<path d="M2 4h12M4.5 8h7M3 12h10"/>',
  alignRight: '<path d="M2 4h12M7 8h7M4 12h10"/>',
  delRow: '<rect x="2" y="5" width="12" height="6" rx="1"/><path d="M6 6.5l4 3M10 6.5l-4 3"/>',
  delCol: '<rect x="5" y="2" width="6" height="12" rx="1"/><path d="M6.5 6l3 4M9.5 6l-3 4"/>',
  delTable: '<rect x="2" y="2" width="12" height="12" rx="1.5"/><path d="M2 6h12M6 2v12M8.5 8.5l4 4M12.5 8.5l-4 4"/>',
};

const GROUPS: ButtonSpec[][] = [
  [
    { act: "row-above", label: "Insérer une rangée au-dessus", icon: ICON.rowAbove },
    { act: "row-below", label: "Insérer une rangée en dessous", icon: ICON.rowBelow },
  ],
  [
    { act: "col-left", label: "Insérer une colonne à gauche", icon: ICON.colLeft },
    { act: "col-right", label: "Insérer une colonne à droite", icon: ICON.colRight },
  ],
  [
    { act: "align-left", label: "Aligner la colonne à gauche", icon: ICON.alignLeft },
    { act: "align-center", label: "Centrer la colonne", icon: ICON.alignCenter },
    { act: "align-right", label: "Aligner la colonne à droite", icon: ICON.alignRight },
  ],
  [
    { act: "delete-row", label: "Supprimer la rangée", icon: ICON.delRow, danger: true },
    { act: "delete-col", label: "Supprimer la colonne", icon: ICON.delCol, danger: true },
    { act: "delete-table", label: "Supprimer le tableau", icon: ICON.delTable, danger: true },
  ],
];

/** Raison de la désactivation d'un bouton (infobulle), ou `null` s'il est actif. */
function disabledReason(target: ToolbarTarget, act: ToolbarAction): string | null {
  const { t, row } = target;
  const rows = rowCount(t);
  switch (act) {
    case "row-above":
      if (row === 0) return "Pas de rangée au-dessus de l'en-tête";
      return withinCaps(t.cols, rows + 1) ? null : "Tableau trop grand pour une rangée de plus";
    case "row-below":
      return withinCaps(t.cols, rows + 1) ? null : "Tableau trop grand pour une rangée de plus";
    case "col-left":
    case "col-right":
      return withinCaps(t.cols + 1, rows) ? null : "Tableau trop grand pour une colonne de plus";
    case "delete-row":
      return row === 0 ? "La rangée d'en-tête ne se supprime pas : « Supprimer le tableau » reste possible" : null;
    case "delete-col":
      return t.cols <= 1 ? "Dernière colonne : utilisez « Supprimer le tableau »" : null;
    default:
      return null;
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";

function iconEl(markup: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5"); // comme les icônes de la pilule de mise en forme
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = markup; // constantes du module
  return svg;
}

function createToolbar(view: EditorView): TooltipView {
  const dom = document.createElement("div");
  dom.className = "cm-table-toolbar";
  dom.dataset.testid = "table-toolbar";
  dom.setAttribute("role", "toolbar");
  dom.setAttribute("aria-label", "Tableau");
  dom.setAttribute("aria-orientation", "horizontal");
  const buttons: HTMLButtonElement[] = [];
  // Garder le focus et la sélection de l'éditeur au clic (boutons, séparateurs, fond).
  dom.addEventListener("mousedown", (e) => e.preventDefault());

  GROUPS.forEach((group, g) => {
    if (g) {
      const sep = document.createElement("span");
      sep.className = "cm-table-toolbar-sep";
      sep.setAttribute("aria-hidden", "true");
      dom.appendChild(sep);
    }
    for (const spec of group) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = spec.danger ? "cm-table-toolbar-btn cm-table-toolbar-danger" : "cm-table-toolbar-btn";
      b.dataset.act = spec.act;
      b.dataset.label = spec.label;
      b.setAttribute("aria-label", spec.label);
      b.title = spec.label;
      b.tabIndex = -1;
      b.appendChild(iconEl(spec.icon));
      b.addEventListener("click", () => {
        const fromKeyboard = dom.contains(document.activeElement);
        runToolbarAction(view, spec.act);
        // Barre retirée (tableau supprimé) ou bouton devenu inactif : retour au texte.
        if (fromKeyboard ? !b.isConnected || b.disabled : !view.hasFocus) view.focus();
      });
      buttons.push(b);
      dom.appendChild(b);
    }
  });

  /** Bouton du parcours au clavier (seul dans l'ordre de tabulation). */
  let current = 0;
  const enabled = () => buttons.filter((b) => !b.disabled);
  const setCurrent = (b: HTMLButtonElement | undefined, focus: boolean) => {
    if (!b) return;
    current = buttons.indexOf(b);
    buttons.forEach((x) => (x.tabIndex = x === b ? 0 : -1));
    if (focus) b.focus();
  };
  dom.addEventListener("keydown", (e) => {
    const list = enabled();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    let next: HTMLButtonElement | undefined;
    if (e.key === "ArrowRight") next = list[(i + 1) % list.length];
    else if (e.key === "ArrowLeft") next = list[(i - 1 + list.length) % list.length];
    else if (e.key === "Home") next = list[0];
    else if (e.key === "End") next = list[list.length - 1];
    else if (e.key === "Escape") {
      e.preventDefault();
      view.focus();
      return;
    } else return;
    e.preventDefault();
    setCurrent(next, true);
  });
  dom.addEventListener("focusin", (e) => {
    if (e.target instanceof HTMLButtonElement) setCurrent(e.target, false);
  });

  const refresh = (state: EditorState) => {
    const target = state.field(toolbarField, false)?.target;
    if (!target) return;
    const align = target.t.align[target.col] ?? null;
    const lastCol = target.t.cols <= 1;
    for (const b of buttons) {
      const act = b.dataset.act as ToolbarAction;
      const reason = disabledReason(target, act);
      b.disabled = reason !== null;
      b.title = reason ?? b.dataset.label!;
      if (act.startsWith("align-")) {
        // Sans alignement (`---`), la colonne s'affiche à gauche : « gauche » enfoncé.
        const on = act.slice(6) === (align ?? "left");
        b.classList.toggle("cm-table-toolbar-on", on);
        b.setAttribute("aria-pressed", String(on));
      }
      // Dernière colonne : « Supprimer le tableau » désigné à sa place.
      if (act === "delete-table") b.classList.toggle("cm-table-toolbar-suggest", lastCol);
    }
    const cur = buttons[current];
    if (!cur || cur.disabled) setCurrent(enabled()[0], dom.contains(document.activeElement) && document.activeElement === cur);
    else setCurrent(cur, false);
  };
  refresh(view.state);

  return {
    dom,
    offset: { x: 0, y: TOOLBAR_GAP },
    // Jamais écrasée en hauteur par CodeMirror (zone trop basse) : elle se place ailleurs.
    resize: false,
    getCoords(pos: number) {
      const target = view.state.field(toolbarField, false)?.target;
      const head = view.state.selection.main.head;
      const rowFrom = target && !target.delim ? view.state.doc.lineAt(head).from : pos;
      return toolbarAnchor(lineRect(view, pos), lineRect(view, rowFrom) ?? safeCoords(view, head), pageSpace(view), dom.offsetHeight || 42) ?? safeCoords(view, pos) ?? (null as unknown as Rect); // `null` : masquée (CodeMirror le prévoit)
    },
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet || u.transactions.some((tr) => tr.reconfigured) || u.startState.field(toolbarField, false) !== u.state.field(toolbarField, false)) {
        refresh(u.state);
      }
    },
  };
}

// ------------------------------------------------------------- placement
//
// Zone de la barre : le conteneur défilant de la page (`.scroll` de PagePane,
// trouvé comme le plus proche parent à défilement vertical), borné à la
// fenêtre. Sans cette borne, la zone des tooltips serait toute la fenêtre
// (`.cm-scroller` est en `overflow: visible`) et la barre pourrait passer sur
// la barre d'onglets. La borne vaut pour tous les tooltips de l'éditeur en
// mode riche (bulle de lien comprise).
//
// Ancre (choix du lot 9) : au-dessus de l'EN-TÊTE quand il est affiché avec la
// place pour la barre au-dessus ; sinon (en-tête sorti de la vue, long
// tableau), au-dessus de la RANGÉE DU CURSEUR, qui n'est donc jamais masquée.
// Pas de place au-dessus de cette rangée non plus (haut de la zone) :
// CodeMirror la bascule sous cette rangée (la rangée suivante est alors
// couverte, jamais celle du curseur).

/** Écart (px) entre la barre et la rangée d'ancrage. */
const TOOLBAR_GAP = 6;

/** Parent à défilement vertical le plus proche, mis en cache par éditeur. */
const scrollers = new WeakMap<EditorView, HTMLElement | null>();
function scrollParent(view: EditorView): HTMLElement | null {
  const known = scrollers.get(view);
  if (known !== undefined && (known === null || known.contains(view.dom))) return known;
  let found: HTMLElement | null = null;
  for (let p = view.dom.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === "auto" || o === "scroll") {
      found = p;
      break;
    }
  }
  if (view.dom.isConnected) scrollers.set(view, found);
  return found;
}

/** Zone permise des tooltips : conteneur défilant de la page ∩ fenêtre. */
export function pageSpace(view: EditorView): Rect {
  const win = view.dom.ownerDocument.defaultView ?? window;
  const space = { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight };
  const sc = scrollParent(view);
  const b = sc?.getBoundingClientRect();
  if (!b || (b.width === 0 && b.height === 0)) return space; // pas de mise en page (jsdom)
  return { left: Math.max(space.left, b.left), top: Math.max(space.top, b.top), right: Math.min(space.right, b.right), bottom: Math.min(space.bottom, b.bottom) };
}

/** Rectangle (fenêtre) de la ligne affichée qui contient `pos`, ou `null`. */
function lineRect(view: EditorView, pos: number): Rect | null {
  const el = lineEl(view, pos);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width || r.height ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null;
}

function safeCoords(view: EditorView, pos: number): Rect | null {
  try {
    return view.coordsAtPos(pos);
  } catch {
    return null;
  }
}

/**
 * Rectangle d'ancrage de la barre (haute de `height` px) : l'en-tête s'il est
 * dans la zone avec la place au-dessus, sinon la rangée du curseur.
 */
export function toolbarAnchor(header: Rect | null, row: Rect | null, space: Rect, height: number): Rect | null {
  const room = height + TOOLBAR_GAP;
  if (header && header.top - room >= space.top && header.top < space.bottom) return header;
  return row ?? header;
}

// ----------------------------------------------------------------- état

/** Éditeur (ou barre) focalisé : la barre n'est montrée que dans ce cas. */
const setToolbarShown = StateEffect.define<boolean>();

interface ToolbarState {
  target: ToolbarTarget | null;
  tooltip: Tooltip | null;
  shown: boolean;
}

const tooltipFor = (target: ToolbarTarget | null): Tooltip | null =>
  target ? { pos: target.t.from, above: true, create: createToolbar } : null;

/**
 * L'arbre syntaxique n'est pas encore complet autour de la sélection, jusqu'à
 * `hi` (marge comprise : même règle que `tablesNearOrBusy`).
 */
export const treePending = (state: EditorState) => {
  const { from, to } = state.selection.main;
  return !syntaxTreeAvailable(state, nearLines(state, from, to).hi);
};

/** Barre au-dessus du tableau sous la sélection (voir l'en-tête du module). */
export const toolbarField = StateField.define<ToolbarState>({
  // Cible calculée seulement barre montrée (éditeur focalisé) : l'autre zone,
  // qui reçoit le texte synchronisé, ne relit pas le tableau à chaque frappe.
  create: () => ({ target: null, tooltip: null, shown: false }),
  update(value, tr) {
    let shown = value.shown;
    for (const e of tr.effects) if (e.is(setToolbarShown)) shown = e.value;
    if (!shown) return value.shown || value.target ? { target: null, tooltip: null, shown } : value;
    const reparse = syntaxTree(tr.startState) !== syntaxTree(tr.state);
    const ro = tr.startState.readOnly !== tr.state.readOnly;
    if (value.shown && !tr.docChanged && !tr.selection && !reparse && !ro && !tr.reconfigured) return value;
    const target = toolbarTarget(tr.state);
    if (!target && value.target && value.tooltip && tr.docChanged && !tr.state.readOnly && treePending(tr.state)) {
      // Analyse en retard sur la frappe (long document) : la dernière cible est gardée,
      // ancre déplacée avec le texte, plutôt qu'une barre qui clignote. Les boutons
      // relisent le tableau au clic (`runToolbarAction`).
      return { target: value.target, tooltip: { ...value.tooltip, pos: tr.changes.mapPos(value.tooltip.pos, -1) }, shown };
    }
    const same = !!target && !!value.target && target.t.from === value.target.t.from;
    // Même position : même objet (CodeMirror ne le replace pas) ; sinon nouvel objet, même DOM (`create` commun).
    return { target, tooltip: same ? value.tooltip : tooltipFor(target), shown };
  },
  provide: (f) => showTooltip.from(f, (v) => (v.shown ? v.tooltip : null)),
});

/** Suit le focus de l'éditeur et de la barre (qui est dans `view.dom`), comme `linkBubbleFocus`. */
const toolbarFocus = ViewPlugin.fromClass(
  class {
    private timer = 0;
    private destroyed = false;
    private readonly onIn = () => {
      // Pendant une mise à jour de la vue, un dispatch lèverait une erreur : différé.
      if ((this.view as unknown as { updateState?: number }).updateState) queueMicrotask(() => this.sync());
      else this.sync();
    };
    private readonly onOut = () => {
      clearTimeout(this.timer);
      // Le focus passe peut-être du texte à la barre : attendre qu'il soit posé.
      this.timer = window.setTimeout(() => this.sync(), 0);
    };
    constructor(readonly view: EditorView) {
      view.dom.addEventListener("focusin", this.onIn);
      view.dom.addEventListener("focusout", this.onOut);
      // État repris (mémoire d'onglet) : `shown` relu sur le focus réel.
      queueMicrotask(() => this.sync());
    }
    sync() {
      const v = this.view;
      if (this.destroyed || !v.dom.isConnected) return;
      const inside = v.dom.contains(v.dom.ownerDocument.activeElement);
      const f = v.state.field(toolbarField, false);
      if (f && f.shown !== inside) v.dispatch({ effects: setToolbarShown.of(inside) });
    }
    destroy() {
      this.destroyed = true;
      clearTimeout(this.timer);
      this.view.dom.removeEventListener("focusin", this.onIn);
      this.view.dom.removeEventListener("focusout", this.onOut);
    }
  },
);

/** Barre d'outils des tableaux (mode riche, `tableRich()`). */
export const tableToolbar = [toolbarField, toolbarFocus, tooltips({ tooltipSpace: pageSpace })];
