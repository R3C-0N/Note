// Mode « Richtext » : le document reste le texte Markdown exact ; des
// décorations masquent TOUJOURS la syntaxe (`**`, `#`, `[[`…), même sous le
// curseur, et affichent cases à cocher, puces, liens. Les marques cachées sont
// des plages atomiques (le curseur les saute) ; l'édition autour d'elles est
// gérée par richEdit. Seules exceptions : les clôtures ``` d'un bloc de code,
// visibles quand le curseur est dans le bloc, et une image dont l'URL est
// refusée (syntaxe visible). Rien n'est réécrit tant que l'utilisateur ne tape
// pas : fidélité à l'octet. Le mode « Markdown » montre la syntaxe brute.
import { syntaxTree } from "@codemirror/language";
import { type EditorState, Facet, type Range, StateEffect, StateField, RangeSetBuilder } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { fencedCodeAt, inlineElements, linePrefix } from "./inline";

// ---------------------------------------------------------------- widgets
class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly pos: number) {
    super();
  }
  eq(o: CheckboxWidget) {
    return o.checked === this.checked && o.pos === this.pos;
  }
  toDOM() {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cb cm-task-box";
    box.checked = this.checked;
    box.dataset.pos = String(this.pos);
    box.setAttribute("aria-label", this.checked ? "Tâche faite" : "Tâche à faire");
    return box;
  }
  ignoreEvent() {
    return false;
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-bullet";
    s.textContent = "•";
    return s;
  }
}

class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-hr-widget";
    return s;
  }
}

/**
 * URL d'aperçu d'une image d'après la destination brute du lien (`![…](dest)`,
 * avec ou sans `<…>`), ou `null` (pas affichée). Réglée par les options de
 * l'éditeur (`EditorOptions.imageUrl`) ; non réglée : aucune image affichée.
 */
export type ImageUrlResolver = (dest: string) => string | null;

export const imageUrlFacet = Facet.define<ImageUrlResolver | null, ImageUrlResolver | null>({
  combine: (values) => values.find((v) => v !== null) ?? null,
});

/**
 * Image affichée comme un bloc : toujours rendue (même sous le curseur) ; un
 * clic la sélectionne entière (`cm-md-img-selected`), Suppr la retire.
 */
class ImageWidget extends WidgetType {
  constructor(readonly src: string, readonly alt: string, readonly selected = false) {
    super();
  }
  eq(o: ImageWidget) {
    return o.src === this.src && o.alt === this.alt && o.selected === this.selected;
  }
  /** Sélection changée : même élément (pas de rechargement de l'image). */
  updateDOM(dom: HTMLElement, _view: EditorView, from: WidgetType) {
    if (!(from instanceof ImageWidget) || from.src !== this.src || dom.tagName !== "IMG") return false;
    (dom as HTMLImageElement).alt = this.alt;
    dom.classList.toggle("cm-md-img-selected", this.selected);
    return true;
  }
  /** Clic : géré par l'éditeur (sélection de l'image entière). */
  ignoreEvent(e: Event) {
    return e.type !== "mousedown";
  }
  /** Hauteur estimée avant chargement (mesure du défilement) : ~ moitié du `max-height` CSS. */
  get estimatedHeight() {
    return 240;
  }
  toDOM() {
    const img = document.createElement("img");
    img.className = this.selected ? "cm-md-img cm-md-img-selected" : "cm-md-img";
    img.src = this.src;
    img.alt = this.alt;
    img.draggable = false;
    img.addEventListener("error", () => img.classList.add("cm-md-img-broken"));
    return img;
  }
}

const hidden = Decoration.replace({});
const bullet = Decoration.replace({ widget: new BulletWidget() });
const rule = Decoration.replace({ widget: new RuleWidget() });
const atomicMark = Decoration.mark({});
const mk = (cls: string, attrs?: Record<string, string>) => Decoration.mark({ class: cls, attributes: attrs });
const lineDeco = (cls: string) => Decoration.line({ class: cls });

const INLINE_CLASS: Record<string, string> = {
  italic: "cm-md-em",
  bold: "cm-md-strong",
  strike: "cm-md-strike",
  highlight: "cm-md-hl",
  code: "cm-md-code",
};

function touches(state: EditorState, focused: boolean, from: number, to: number): boolean {
  if (!focused) return false;
  for (const r of state.selection.ranges) if (r.from <= to && r.to >= from) return true;
  return false;
}

export interface RichBuild {
  decorations: DecorationSet;
  /** Plages atomiques : marques cachées, widgets, préfixes de bloc. */
  atomic: DecorationSet;
  /** Marques cachées (invisibles), sous-ensemble de `atomic` sans les widgets. */
  hidden: DecorationSet;
}

export function buildRich(view: EditorView): RichBuild {
  const { state } = view;
  const focused = view.hasFocus;
  const out: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const hiddenR: Range<Decoration>[] = [];
  const doc = state.doc;
  const atom = (from: number, to: number) => {
    if (to > from) atomic.push(atomicMark.range(from, to));
  };
  // Un plugin ne peut pas remplacer un saut de ligne : masquer ligne par ligne
  // (ex. lien dont le titre est sur la ligne suivante).
  const hide = (from: number, to: number) => {
    for (let pos = from; pos < to; ) {
      const line = doc.lineAt(pos);
      const end = Math.min(to, line.to);
      if (end > pos) {
        out.push(hidden.range(pos, end));
        hiddenR.push(atomicMark.range(pos, end));
        atom(pos, end);
      }
      pos = line.to + 1;
    }
  };
  const blocks: [number, number][] = []; // images remplacées : rien à décorer dedans
  const inBlock = (from: number, to: number) => blocks.some(([a, b]) => from >= a && to <= b);
  const seenLines = new Set<number>();
  const seenFences = new Set<number>();
  const seenEls = new Set<string>();

  for (const { from, to } of view.visibleRanges) {
    // Structure : titres, citations, blocs de code, tâches, séparateurs, images.
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        const name = node.name;
        const heading = /^ATXHeading(\d)$/.exec(name);
        if (heading) {
          out.push(lineDeco(`cm-md-h cm-md-h${heading[1]}`).range(doc.lineAt(node.from).from));
          return;
        }
        if (name === "Image") {
          // Remplacée par l'image (protocole `noteatt`), même sous le curseur (bloc
          // atomique) ; syntaxe visible seulement si l'URL est refusée.
          const resolve = state.facet(imageUrlFacet);
          if (!resolve) return false;
          if (node.node.parent?.name === "Link") return false;
          if (doc.lineAt(node.from).number !== doc.lineAt(node.to).number) return false; // un plugin ne remplace pas un saut de ligne
          const url = node.node.getChild("URL");
          const marks = node.node.getChildren("LinkMark");
          if (!url || marks.length < 2) return false;
          const src = resolve(doc.sliceString(url.from, url.to));
          if (!src) return false;
          const alt = doc.sliceString(marks[0].to, marks[1].from);
          const selected = state.selection.ranges.some((r) => !r.empty && r.from <= node.from && r.to >= node.to);
          out.push(Decoration.replace({ widget: new ImageWidget(src, alt, selected) }).range(node.from, node.to));
          atom(node.from, node.to);
          blocks.push([node.from, node.to]);
          return false;
        }
        if (name === "Task") {
          const tm = node.node.getChild("TaskMarker");
          if (!tm) return;
          const checked = /x/i.test(doc.sliceString(tm.from, tm.to));
          out.push(lineDeco(checked ? "cm-md-task cm-md-task-done" : "cm-md-task").range(doc.lineAt(node.from).from));
          return;
        }
        if (name === "Blockquote") {
          for (let p = node.from; p <= node.to; ) {
            const line = doc.lineAt(p);
            out.push(lineDeco("cm-md-quote").range(line.from));
            p = line.to + 1;
          }
          return;
        }
        if (name === "FencedCode" || name === "CodeBlock") {
          for (let p = node.from; p <= node.to; ) {
            const line = doc.lineAt(p);
            out.push(lineDeco("cm-md-codeblock").range(line.from));
            p = line.to + 1;
          }
          if (name === "FencedCode" && !seenFences.has(node.from)) {
            seenFences.add(node.from);
            // Clôtures ``` cachées tant que le curseur n'est pas dans le bloc.
            const f = fencedCodeAt(state, node.from);
            if (f && !touches(state, focused, f.from, f.to)) {
              hide(f.openLine.from, f.openLine.to);
              if (f.closeLine) hide(f.closeLine.from, f.closeLine.to);
            }
          }
          return false;
        }
        if (name === "HorizontalRule") {
          out.push(rule.range(node.from, node.to));
          atom(node.from, node.to);
          return;
        }
      },
    });

    // Préfixes de bloc : `# `, `> `, puces, numéros, cases à cocher.
    for (let p = from; p <= to; ) {
      const line = doc.lineAt(p);
      p = line.to + 1;
      if (seenLines.has(line.number)) continue;
      seenLines.add(line.number);
      for (const seg of linePrefix(state, line).segs) {
        if (seg.kind === "heading" || seg.kind === "quote") hide(seg.from, seg.to);
        else if (seg.kind === "bullet") {
          out.push(bullet.range(seg.from, seg.markTo));
          atom(seg.from, seg.to);
        } else if (seg.kind === "ordered") {
          out.push(mk("cm-md-listmark").range(seg.from, seg.markTo));
          atom(seg.from, seg.to);
        } else if (seg.kind === "task") {
          const checked = /x/i.test(doc.sliceString(seg.markTo - 2, seg.markTo - 1));
          out.push(Decoration.replace({ widget: new CheckboxWidget(checked, seg.markTo - 3) }).range(seg.from, seg.to));
          atom(seg.from, seg.to);
        }
      }
    }

    // Éléments en ligne : marques cachées, style appliqué au contenu.
    for (const el of inlineElements(state, from, to)) {
      if (el.to < from || el.from > to || inBlock(el.from, el.to)) continue;
      const key = `${el.kind}:${el.from}:${el.to}`;
      if (seenEls.has(key)) continue;
      seenEls.add(key);
      if (el.kind === "link") {
        if (el.close[0] > el.from) out.push(mk("cm-link", { "data-href": el.href ?? "" }).range(el.from, el.close[0]));
      } else if (el.kind === "wikilink") {
        const raw = doc.sliceString(el.from, el.to);
        out.push(mk("cm-wl", { "data-wiki": raw, title: raw.slice(2, -2) }).range(el.from, el.to));
      } else if (INLINE_CLASS[el.kind]) {
        out.push(mk(INLINE_CLASS[el.kind]).range(el.from, el.to));
      } else if (el.kind === "underline") {
        out.push(mk("cm-md-u").range(el.from, el.to));
      } else if (el.kind === "color" && el.color) {
        // Couleur déjà validée (COLOR_RE) : rien ne peut sortir de l'attribut.
        out.push(mk("cm-md-color", { style: `color: ${el.color}` }).range(el.from, el.to));
      } else continue;
      hide(el.open[0], el.open[1]);
      hide(el.close[0], el.close[1]);
    }
  }
  return { decorations: Decoration.set(out, true), atomic: Decoration.set(atomic, true), hidden: Decoration.set(hiddenR, true) };
}

export function buildRichDecorations(view: EditorView): DecorationSet {
  return buildRich(view).decorations;
}

export const richPreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    atomic: DecorationSet;
    hidden: DecorationSet;
    constructor(view: EditorView) {
      ({ decorations: this.decorations, atomic: this.atomic, hidden: this.hidden } = buildRich(view));
    }
    update(u: ViewUpdate) {
      if (
        u.docChanged ||
        u.viewportChanged ||
        u.selectionSet ||
        u.focusChanged ||
        syntaxTree(u.startState) !== syntaxTree(u.state) ||
        u.startState.facet(imageUrlFacet) !== u.state.facet(imageUrlFacet)
      ) {
        ({ decorations: this.decorations, atomic: this.atomic, hidden: this.hidden } = buildRich(u.view));
      }
    }
  },
  {
    decorations: (v) => v.decorations,
    provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomic ?? Decoration.none),
  },
);

/**
 * Styles propres au mode riche (le reste est dans app.css). Thème de base
 * CodeMirror : pas de dépendance à la feuille de l'application.
 */
export const richTheme = EditorView.baseTheme({
  ".cm-md-u": { textDecoration: "underline", textUnderlineOffset: "2px" },
  ".cm-md-img": { cursor: "default" },
  ".cm-md-img-selected": { outline: "2px solid var(--accent, #0f7c80)", outlineOffset: "2px" },
});

// ---------------------------------------------------------------- commentaires
export interface CommentRange {
  from: number;
  to: number;
  threadId: string;
}

export const setCommentRanges = StateEffect.define<CommentRange[]>();

export const commentField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setCommentRanges)) {
        const b = new RangeSetBuilder<Decoration>();
        const len = tr.state.doc.length;
        for (const r of [...e.value].sort((a, z) => a.from - z.from)) {
          if (r.to > r.from && r.to <= len) b.add(r.from, r.to, mk("cm-comment", { "data-thread": r.threadId }));
        }
        deco = b.finish();
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});
