// Diagrammes Mermaid en mode « Richtext » : chaque bloc ```mermaid fermé est
// remplacé par son diagramme rendu (widget de bloc, donc fourni par un
// StateField : un ViewPlugin ne peut pas remplacer des sauts de ligne). Le
// bloc est atomique ; on édite son code dans la fenêtre ✎ (code | aperçu).
// Mode « Markdown » : extension absente, le code reste du texte.
import { syntaxTree } from "@codemirror/language";
import { type ChangeSpec, EditorState, type Extension, Prec, StateField, type TransactionSpec } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType, keymap } from "@codemirror/view";
import { swallowLinkClick } from "./dom";
import { type MermaidBlock, enterOnFence, findMermaidBlocks, guardEdit, isRendered, mermaidBlockAt } from "./blocks";
import { cachedFrameHeight, cachedRender, copyDiagram, currentTheme, exportDiagram, type RenderResult, rememberFrameHeight, renderMermaid, watchTheme } from "./render";

/** Fenêtres (Svelte) chargées à la demande : hors du bundle principal. */
const windows = () => import("./windows");

/** Ouvre la fenêtre d'édition du bloc Mermaid qui contient `pos`. */
export function openBlockEditor(view: EditorView, pos: number) {
  void windows().then((w) => w.openMermaidEditor(view, pos));
}

/** Ouvre la galerie de modèles ; le modèle choisi est inséré au curseur. */
export function openGallery(view: EditorView) {
  void windows().then((w) => w.openMermaidGallery(view));
}

// ----------------------------------------------------------------- widget

/** Contrôleur d'un cadre de diagramme (un par élément DOM, aucun état partagé). */
class Frame {
  code: string;
  svg: string | null = null;
  private token = 0;
  private stopTheme: () => void;
  readonly stage: HTMLElement;
  readonly status: HTMLElement;
  private statusTimer: ReturnType<typeof setTimeout> | undefined;
  private outside: ((e: MouseEvent) => void) | null = null;

  constructor(
    readonly dom: HTMLElement,
    readonly view: EditorView,
    code: string,
  ) {
    this.code = code;
    this.stage = dom.querySelector<HTMLElement>(".cm-mermaid-stage")!;
    this.status = dom.querySelector<HTMLElement>(".cm-mermaid-status")!;
    this.stopTheme = watchTheme(() => this.render());
    this.render();
  }

  setCode(code: string) {
    if (code === this.code) return;
    this.code = code;
    this.render();
  }

  /** Rendu : synchrone depuis le cache (widget recréé), sinon asynchrone. */
  render() {
    const token = ++this.token;
    const theme = currentTheme();
    const hit = cachedRender(this.code, theme);
    if (hit) return this.show(hit, theme);
    this.dom.classList.add("cm-mermaid-busy");
    void renderMermaid(this.code, theme).then((r) => {
      if (token !== this.token) return; // rendu périmé (code ou thème changé entre-temps)
      this.show(r, theme);
      // Hauteur changée : nouvelle mesure de CodeMirror (défilement, positions).
      if (this.dom.isConnected) this.view.requestMeasure();
    });
  }

  private show(r: RenderResult, theme: "light" | "dark") {
    this.dom.classList.remove("cm-mermaid-busy");
    if (r.ok) {
      this.svg = r.svg;
      this.dom.classList.remove("cm-mermaid-invalid");
      this.stage.innerHTML = r.svg;
    } else {
      this.svg = null;
      this.dom.classList.add("cm-mermaid-invalid");
      const box = document.createElement("div");
      box.className = this.code.trim() ? "cm-mermaid-error" : "cm-mermaid-empty";
      if (this.code.trim()) {
        const title = document.createElement("strong");
        title.textContent = "Erreur de syntaxe Mermaid";
        const pre = document.createElement("pre");
        pre.textContent = r.error;
        box.append(title, pre);
      } else {
        box.textContent = "Diagramme vide — ✎ Éditer pour l'écrire";
      }
      this.stage.replaceChildren(box);
    }
    // Hauteur réelle notée pour les widgets recréés plus tard (estimatedHeight).
    const code = this.code;
    requestAnimationFrame(() => {
      if (this.dom.isConnected && this.code === code) rememberFrameHeight(code, theme, this.dom.offsetHeight);
    });
  }

  flash(msg: string) {
    this.status.textContent = msg;
    this.status.classList.add("on");
    clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => this.status.classList.remove("on"), 2200);
  }

  /** Menu « ⋯ » : ouvert, il se ferme au premier clic ailleurs dans la page. */
  setMenu(open: boolean) {
    this.dom.classList.toggle("cm-mermaid-menu-open", open);
    this.dom.querySelector(".cm-mermaid-more")?.setAttribute("aria-expanded", String(open));
    if (open && !this.outside) {
      this.outside = (e: MouseEvent) => {
        const t = e.target as Node | null;
        if (!t || !this.dom.querySelector(".cm-mermaid-bar")?.contains(t)) this.setMenu(false);
      };
      document.addEventListener("mousedown", this.outside, true);
    } else if (!open && this.outside) {
      document.removeEventListener("mousedown", this.outside, true);
      this.outside = null;
    }
  }

  get menuOpen() {
    return this.dom.classList.contains("cm-mermaid-menu-open");
  }

  destroy() {
    this.token++;
    this.stopTheme();
    this.setMenu(false);
    clearTimeout(this.statusTimer);
  }
}

const frames = new WeakMap<HTMLElement, Frame>();

/** Bloc dont le widget est `dom` (position relue au moment de l'action). */
function blockOf(view: EditorView, dom: HTMLElement): MermaidBlock | null {
  let pos: number;
  try {
    pos = view.posAtDOM(dom);
  } catch {
    return null;
  }
  return mermaidBlockAt(view.state, pos);
}

function button(cls: string, label: string, text: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `cm-mermaid-btn ${cls}`;
  b.title = label;
  b.setAttribute("aria-label", label);
  b.textContent = text;
  return b;
}

const MENU: { act: string; label: string }[] = [
  { act: "copy-svg", label: "Copier en SVG" },
  { act: "copy-png", label: "Copier en PNG" },
  { act: "export-svg", label: "Exporter en SVG…" },
  { act: "export-png", label: "Exporter en PNG…" },
];

class MermaidWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly selected: boolean,
  ) {
    super();
  }
  eq(o: MermaidWidget) {
    return o.code === this.code && o.selected === this.selected;
  }
  /** Même cadre : pas de nouveau rendu si seul l'état sélectionné change. */
  updateDOM(dom: HTMLElement, _view: EditorView, from: WidgetType) {
    const frame = frames.get(dom);
    if (!(from instanceof MermaidWidget) || !frame) return false;
    dom.classList.toggle("cm-mermaid-selected", this.selected);
    frame.setCode(this.code);
    return true;
  }
  /** Hauteur réelle si le diagramme a déjà été affiché (pas de saut au défilement). */
  get estimatedHeight() {
    return cachedFrameHeight(this.code) ?? 220;
  }
  ignoreEvent() {
    return true; // souris et clavier gérés par le cadre lui-même
  }
  destroy(dom: HTMLElement) {
    frames.get(dom)?.destroy();
    frames.delete(dom);
  }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = this.selected ? "cm-mermaid cm-mermaid-selected" : "cm-mermaid";
    dom.contentEditable = "false";
    dom.setAttribute("role", "figure");
    dom.setAttribute("aria-label", "Diagramme Mermaid");

    const bar = document.createElement("div");
    bar.className = "cm-mermaid-bar";
    const edit = button("cm-mermaid-edit", "Éditer le diagramme", "✎ Éditer");
    const zoom = button("cm-mermaid-zoom", "Agrandir (zoom, plein écran)", "⤢");
    const more = button("cm-mermaid-more", "Copier ou exporter", "⋯");
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    const menu = document.createElement("div");
    menu.className = "cm-mermaid-menu";
    menu.setAttribute("role", "menu");
    for (const m of MENU) {
      const it = document.createElement("button");
      it.type = "button";
      it.className = "cm-mermaid-menu-item";
      it.setAttribute("role", "menuitem");
      it.dataset.act = m.act;
      it.textContent = m.label;
      menu.appendChild(it);
    }
    bar.append(edit, zoom, more, menu);

    const stage = document.createElement("div");
    stage.className = "cm-mermaid-stage";
    const status = document.createElement("div");
    status.className = "cm-mermaid-status";
    status.setAttribute("role", "status");
    dom.append(bar, stage, status);

    const frame = new Frame(dom, view, this.code);
    frames.set(dom, frame);

    // Liens du diagramme : jamais suivis (voir `swallowLinkClick`).
    dom.addEventListener("click", swallowLinkClick, true);
    dom.addEventListener("auxclick", swallowLinkClick, true);
    dom.addEventListener("mousedown", (e) => {
      const t = e.target as HTMLElement;
      if (e.button !== 0) return;
      if (t.closest("button")) {
        e.preventDefault(); // garde le focus (et la sélection) de l'éditeur
        return;
      }
      // Clic sur le diagramme : le bloc entier est sélectionné (Suppr le retire).
      e.preventDefault();
      frame.setMenu(false);
      const b = blockOf(view, dom);
      if (!b) return;
      view.dispatch({ selection: { anchor: b.from, head: b.to }, userEvent: "select.pointer" });
      view.focus();
    });
    dom.addEventListener("dblclick", (e) => {
      if ((e.target as HTMLElement).closest("button")) return;
      const b = blockOf(view, dom);
      if (b) openBlockEditor(view, b.from);
    });
    dom.addEventListener("click", (e) => {
      const t = (e.target as HTMLElement).closest("button");
      if (!t) return;
      e.preventDefault();
      if (t === edit) {
        frame.setMenu(false);
        const b = blockOf(view, dom);
        if (b) openBlockEditor(view, b.from);
      } else if (t === zoom) {
        frame.setMenu(false);
        const b = blockOf(view, dom);
        if (b) void windows().then((w) => w.openMermaidViewer(view, b.code));
      } else if (t === more) {
        frame.setMenu(!frame.menuOpen);
      } else if (t.dataset.act) {
        frame.setMenu(false);
        const svg = frame.svg;
        if (!svg) return frame.flash("Rien à copier : diagramme invalide");
        const [kind, fmt] = t.dataset.act.split("-") as ["copy" | "export", "svg" | "png"];
        void (kind === "copy" ? copyDiagram(svg, fmt) : exportDiagram(svg, fmt)).then((msg) => frame.flash(msg));
      }
    });
    dom.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && frame.menuOpen) {
        e.stopPropagation();
        frame.setMenu(false);
      }
    });
    return dom;
  }
}

// ------------------------------------------------------------- StateField

interface MermaidState {
  /** Tous les blocs Mermaid fermés. */
  all: MermaidBlock[];
  /** Ceux affichés comme diagrammes (voir `isRendered`). */
  blocks: MermaidBlock[];
  deco: DecorationSet;
}

function build(state: EditorState): MermaidState {
  const all = findMermaidBlocks(state);
  const blocks = all.filter((b) => isRendered(state, b));
  const sel = state.selection.main;
  const deco = Decoration.set(
    blocks.map((b) =>
      Decoration.replace({
        widget: new MermaidWidget(b.code, !sel.empty && sel.from <= b.from && sel.to >= b.to),
        block: true,
      }).range(b.from, b.to),
    ),
  );
  return { all, blocks, deco };
}

/** La sélection principale touche un bloc (bornes comprises). */
const touchesBlock = (blocks: readonly MermaidBlock[], from: number, to: number) => blocks.some((b) => from <= b.to && to >= b.from);

export const mermaidField = StateField.define<MermaidState>({
  create: build,
  update(value, tr) {
    if (tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state)) return build(tr.state);
    if (tr.selection) {
      // Sélection seule : nouveau calcul seulement si elle touche un bloc, avant ou après.
      const a = tr.startState.selection.main;
      const b = tr.state.selection.main;
      if (touchesBlock(value.all, a.from, a.to) || touchesBlock(value.all, b.from, b.to)) return build(tr.state);
    }
    return value;
  },
  provide: (f) => [EditorView.decorations.from(f, (v) => v.deco), EditorView.atomicRanges.of((view) => view.state.field(f).deco)],
});

/**
 * Les lignes de clôture d'un diagramme affiché ne sont jamais cassées (voir
 * `guardEdit`), quel que soit le nombre de changements (multi-curseurs,
 * « Remplacer tout ») : chaque changement est contrôlé. La transaction
 * d'origine est gardée telle quelle (effets, annotations) ; la correction lui
 * est ajoutée (`sequential`) : saut de ligne en plus, ou changement fautif
 * annulé (son inverse). Rien pendant une composition IME.
 */
const guard = EditorState.transactionFilter.of((tr): TransactionSpec | readonly TransactionSpec[] => {
  if (!tr.docChanged || !(tr.isUserEvent("input") || tr.isUserEvent("delete"))) return tr;
  if (tr.isUserEvent("input.mermaid") || tr.isUserEvent("input.type.compose")) return tr;
  const blocks = tr.startState.field(mermaidField, false)?.blocks;
  if (!blocks?.length) return tr;
  const typed = tr.isUserEvent("input.type");
  const start = tr.startState.doc;
  const fixes: ChangeSpec[] = [];
  let select: MermaidBlock | null = null;
  let count = 0;
  let dropped = 0;
  tr.changes.iterChanges((fromA, toA, fromB, toB, ins) => {
    count++;
    const r = guardEdit(blocks, fromA, toA, ins.toString(), start, typed);
    if (r.kind === "ok") return;
    if (r.kind === "insert") {
      // Positions dans le document APRÈS la transaction (texte inséré en [fromB, toB]).
      fixes.push({ from: r.newline === "before" ? fromB : toB, insert: "\n" });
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
    const b = select as MermaidBlock | null;
    return b ? { selection: { anchor: b.from, head: b.to }, effects: tr.effects, scrollIntoView: true, userEvent: "select" } : { effects: tr.effects };
  }
  return [tr, { changes: fixes, sequential: true }];
});

/** Le bloc rendu exactement sélectionné (clic sur le diagramme), ou `null`. */
function selectedBlock(state: EditorState): MermaidBlock | null {
  const sel = state.selection.main;
  if (sel.empty) return null;
  return state.field(mermaidField, false)?.blocks.find((b) => b.from === sel.from && b.to === sel.to) ?? null;
}

/**
 * Entrée : sur un diagramme sélectionné, ouvre ✎ (au lieu de le remplacer par
 * un saut de ligne) ; au bout d'une ligne ```mermaid, ferme le bloc (s'il ne
 * l'est pas), place le curseur dessous et ouvre la fenêtre d'édition.
 */
function mermaidEnter(view: EditorView): boolean {
  const { state } = view;
  const sel = selectedBlock(state);
  if (sel) {
    openBlockEditor(view, sel.from);
    return true;
  }
  if (state.readOnly) return false;
  const r = enterOnFence(state);
  if (!r) return false;
  if ("existing" in r) {
    const b = r.existing;
    const after = Math.min(b.to + 1, state.doc.length);
    view.dispatch({ selection: { anchor: after }, scrollIntoView: true });
    openBlockEditor(view, b.from);
    return true;
  }
  view.dispatch({
    changes: { from: r.insertAt, insert: r.insert },
    selection: { anchor: r.cursor },
    scrollIntoView: true,
    userEvent: "input.mermaid",
  });
  openBlockEditor(view, r.blockFrom);
  return true;
}

/** Extension du mode riche (à placer avant `richEditing()` : son Entrée passe d'abord). */
export function mermaidRich(): Extension {
  return [mermaidField, guard, Prec.highest(keymap.of([{ key: "Enter", run: mermaidEnter }]))];
}

