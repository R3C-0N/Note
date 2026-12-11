// Tableaux Markdown en mode « Richtext ».
// - Tableaux de premier niveau dans les plafonds (`tableKind` = `editable`) :
//   MODIFIABLES, texte habillé en grille (`grid.ts`), cellules gardées
//   (`guard.ts`). Ni widget, ni bloc atomique, ni `renderedBlocks`.
// - Au-delà des plafonds (`fallback`) : ce module. Le tableau est remplacé
//   par un vrai `<table>` NON MODIFIABLE (widget de bloc, donc
// fourni par un StateField : un ViewPlugin ne peut pas remplacer des sauts de
// ligne). Bloc atomique, comme une image ou un diagramme Mermaid : un clic le
// sélectionne, Retour arrière / Suppr le sélectionnent puis le suppriment, une
// frappe contre lui part sur une nouvelle ligne (`atomicBlockGuard`). On le
// modifie en mode « Markdown », où l'extension est absente.
//
// Seule exception : le tableau qu'on est en train de TAPER (frappe au clavier
// qui le crée ou le prolonge, curseur dedans) reste du texte tant que le
// curseur y est ou sur la ligne vide juste dessous ; sinon chaque rangée tapée
// serait aussitôt avalée par le widget.
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Transaction } from "@codemirror/state";
import { StateField } from "@codemirror/state";
import { type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { atomicBlocks, blockDecorations, renderedBlocks, touchesBlock } from "../atomicBlocks";
import { type Cell, type InlineNode, type TableBlock, type TableModel, findTables, tableAt } from "./blocks";
import { tableAutoAlign } from "./align";
import { tableGrid } from "./grid";
import { tableGuard } from "./guard";
import { tableHandles } from "./handles";
import { tableKeymap } from "./keys";
import { tableToolbar } from "./toolbar";

// ----------------------------------------------------------------- widget

const TAG: Partial<Record<string, string>> = {
  bold: "strong",
  italic: "em",
  strike: "s",
  highlight: "mark",
  code: "code",
  underline: "u",
};

const CLASS: Partial<Record<string, string>> = {
  bold: "cm-md-strong",
  italic: "cm-md-em",
  strike: "cm-md-strike",
  highlight: "cm-md-hl",
  code: "cm-md-code",
  underline: "cm-md-u",
};

/** Lien suivi au clic comme ailleurs dans l'éditeur (voir `MarkdownEditor.onMouseDown`). */
export function isFollowable(el: Element): boolean {
  if (el.classList.contains("cm-wl")) return !!(el as HTMLElement).dataset.wiki;
  const href = (el as HTMLElement).dataset.href;
  return el.classList.contains("cm-link") && !!href && !/^[a-z]+:/i.test(href);
}

/** Lien suivable sous la cible d'un événement. */
function followableAt(target: EventTarget | null): HTMLElement | null {
  const el = target instanceof Element ? target.closest<HTMLElement>(".cm-wl, .cm-link") : null;
  return el && isFollowable(el) ? el : null;
}

/**
 * DOM d'un contenu de cellule. Uniquement `createElement` / `textContent` /
 * `setAttribute` : un `<b>` ou un `<img onerror>` tapé dans une cellule reste
 * du texte (aucun `innerHTML`).
 */
function appendInline(parent: HTMLElement, nodes: readonly InlineNode[]) {
  for (const n of nodes) {
    if (typeof n === "string") {
      parent.appendChild(document.createTextNode(n));
      continue;
    }
    let el: HTMLElement;
    if (n.kind === "link") {
      // Pas de `<a href>` : la WebView suivrait le lien. Même balisage que livePreview.
      el = document.createElement("span");
      el.className = "cm-link";
      el.setAttribute("data-href", n.href ?? "");
      if (n.href) el.title = n.href;
    } else if (n.kind === "wikilink") {
      el = document.createElement("span");
      el.className = "cm-wl";
      el.setAttribute("data-wiki", n.wiki ?? "");
      el.title = (n.wiki ?? "").slice(2, -2);
    } else if (n.kind === "color") {
      el = document.createElement("span");
      el.className = "cm-md-color";
      if (n.color) el.style.color = n.color; // validée (COLOR_RE), posée par le CSSOM
    } else {
      el = document.createElement(TAG[n.kind] ?? "span");
      const cls = CLASS[n.kind];
      if (cls) el.className = cls;
    }
    appendInline(el, n.children);
    parent.appendChild(el);
  }
}

function cellEl(tag: "th" | "td", cell: Cell, align: TableModel["align"][number]): HTMLTableCellElement {
  const c = document.createElement(tag);
  if (align) c.style.textAlign = align;
  appendInline(c, cell);
  return c;
}

class TableWidget extends WidgetType {
  constructor(
    readonly model: TableModel,
    readonly selected: boolean,
  ) {
    super();
  }
  eq(o: TableWidget) {
    return o.model.key === this.model.key && o.selected === this.selected;
  }
  /** Même tableau : seul l'état sélectionné change (pas de nouveau DOM, défilement gardé). */
  updateDOM(dom: HTMLElement, _view: EditorView, from: WidgetType) {
    if (!(from instanceof TableWidget) || from.model.key !== this.model.key) return false;
    dom.classList.toggle("cm-md-table-selected", this.selected);
    return true;
  }
  get estimatedHeight() {
    return 16 + 36 * (this.model.rows.length + 1);
  }
  /** Seul un clic sur un lien suivable passe à l'éditeur (`onMouseDown` le suit). */
  ignoreEvent(e: Event) {
    return !(e.type === "mousedown" && (e as MouseEvent).button === 0 && !!followableAt(e.target));
  }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = this.selected ? "cm-md-table cm-md-table-selected" : "cm-md-table";
    dom.contentEditable = "false";
    const scroll = document.createElement("div");
    scroll.className = "cm-md-table-scroll";
    const table = document.createElement("table");
    const { align, header, rows } = this.model;
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    header.forEach((c, i) => htr.appendChild(cellEl("th", c, align[i])));
    thead.appendChild(htr);
    table.appendChild(thead);
    if (rows.length) {
      const tbody = document.createElement("tbody");
      for (const r of rows) {
        const tr = document.createElement("tr");
        r.forEach((c, i) => tr.appendChild(cellEl("td", c, align[i])));
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
    }
    scroll.appendChild(table);
    dom.appendChild(scroll);

    dom.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || followableAt(e.target)) return; // lien : suivi par l'éditeur
      // Barre de défilement horizontale (sous le contenu du cadre) : laissée au navigateur.
      if (e.target === scroll && scroll.offsetHeight > scroll.clientHeight && e.offsetY >= scroll.clientHeight) return;
      // Clic ailleurs dans le tableau : le bloc entier est sélectionné (Suppr le retire).
      e.preventDefault();
      let pos: number;
      try {
        pos = view.posAtDOM(dom);
      } catch {
        return;
      }
      const t = tableAt(view.state.field(tableField, false)?.blocks ?? [], pos);
      if (!t) return;
      view.dispatch({ selection: { anchor: t.from, head: t.to }, userEvent: "select.pointer" });
      view.focus();
    });
    return dom;
  }
}

// ------------------------------------------------------------- StateField

interface TableState {
  /** Tous les tableaux de premier niveau. */
  all: TableBlock[];
  /** Ceux affichés comme widgets (tous sauf celui en cours de frappe). */
  blocks: TableBlock[];
  deco: DecorationSet;
  /** Début du tableau en cours de frappe (affiché en texte), ou `null`. */
  typing: number | null;
}

function build(state: EditorState, all: TableBlock[], typing: number | null): TableState {
  const blocks = typing === null ? all : all.filter((t) => t.from !== typing);
  return { all, blocks, deco: blockDecorations(state, blocks, (t, selected) => new TableWidget(t.model, selected)), typing };
}

/** Le curseur est dans le tableau ou sur la ligne vide juste dessous. */
function inTypingZone(state: EditorState, t: TableBlock, head: number): boolean {
  if (head >= t.from && head <= t.to) return true;
  if (t.to >= state.doc.length) return false;
  const next = state.doc.lineAt(t.to + 1);
  return head >= next.from && head <= next.to && next.text.trim() === "";
}

/** Tableau en cours de frappe après `tr` (voir l'en-tête du module). */
function typingAfter(tr: Transaction, all: readonly TableBlock[], prev: number | null): number | null {
  const head = tr.state.selection.main.head;
  let typing = prev === null ? null : tr.changes.mapPos(prev, -1);
  if (tr.docChanged && tr.isUserEvent("input.type")) {
    const t = tableAt(all, head);
    let touched = false;
    if (t) tr.changes.iterChangedRanges((_fa, _ta, fromB, toB) => void (touched ||= fromB <= t.to && toB >= t.from));
    if (t && touched) typing = t.from;
  }
  if (typing === null) return null;
  const t = tableAt(all, typing);
  return t && inTypingZone(tr.state, t, head) ? t.from : null;
}

export const tableField = StateField.define<TableState>({
  create: (state) => build(state, findTables(state, [], "fallback"), null),
  update(value, tr) {
    const reparse = tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state);
    const all = reparse ? findTables(tr.state, value.all, "fallback") : value.all;
    const typing = tr.docChanged || tr.selection || value.typing !== null ? typingAfter(tr, all, value.typing) : null;
    if (reparse || typing !== value.typing) return build(tr.state, all, typing);
    if (tr.selection) {
      // Sélection seule : nouveau calcul seulement si elle touche un tableau, avant ou après.
      const a = tr.startState.selection.main;
      const b = tr.state.selection.main;
      if (touchesBlock(all, a.from, a.to) || touchesBlock(all, b.from, b.to)) return build(tr.state, all, typing);
    }
    return value;
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.deco),
    EditorView.atomicRanges.of((view) => view.state.field(f).deco),
    // Lignes des tableaux affichés : gardées par `atomicBlockGuard`, ignorées par livePreview.
    renderedBlocks.from(f, (v) => v.blocks),
  ],
});

/**
 * Extension du mode riche : tableaux modifiables (grille, garde, touches,
 * alignement du Markdown en quittant le tableau, barre d'outils et poignées
 * « + ») et tableaux de repli (widget en lecture seule, bloc atomique).
 */
export function tableRich(): Extension {
  return [tableField, atomicBlocks, tableGrid, tableGuard, tableKeymap, tableAutoAlign, tableToolbar, tableHandles];
}
