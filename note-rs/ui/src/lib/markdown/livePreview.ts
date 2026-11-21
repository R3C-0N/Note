// Mode « Riche » : le document reste le texte Markdown exact ; seules des
// décorations masquent la syntaxe (`**`, `#`, `[[`…) hors de la ligne/du
// segment où se trouve le curseur, et affichent cases à cocher, puces, liens.
// Rien n'est réécrit tant que l'utilisateur ne tape pas : fidélité à l'octet.
import { syntaxTree } from "@codemirror/language";
import { type EditorState, Facet, type Range, StateEffect, StateField, RangeSetBuilder } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";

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

class ImageWidget extends WidgetType {
  constructor(readonly src: string, readonly alt: string) {
    super();
  }
  eq(o: ImageWidget) {
    return o.src === this.src && o.alt === this.alt;
  }
  /** Hauteur estimée avant chargement (mesure du défilement) : ~ moitié du `max-height` CSS. */
  get estimatedHeight() {
    return 240;
  }
  toDOM() {
    const img = document.createElement("img");
    img.className = "cm-md-img";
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
const mk = (cls: string, attrs?: Record<string, string>) => Decoration.mark({ class: cls, attributes: attrs });
const lineDeco = (cls: string) => Decoration.line({ class: cls });

const INLINE: Record<string, { cls: string; marks: string[] }> = {
  Emphasis: { cls: "cm-md-em", marks: ["EmphasisMark"] },
  StrongEmphasis: { cls: "cm-md-strong", marks: ["EmphasisMark"] },
  Strikethrough: { cls: "cm-md-strike", marks: ["StrikethroughMark"] },
  Highlight: { cls: "cm-md-hl", marks: ["HighlightMark"] },
  InlineCode: { cls: "cm-md-code", marks: ["CodeMark"] },
};

function touches(state: EditorState, focused: boolean, from: number, to: number): boolean {
  if (!focused) return false;
  for (const r of state.selection.ranges) if (r.from <= to && r.to >= from) return true;
  return false;
}

function lineTouched(state: EditorState, focused: boolean, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  return touches(state, focused, line.from, line.to);
}

export function buildRichDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const focused = view.hasFocus;
  const out: Range<Decoration>[] = [];
  const doc = state.doc;
  // Un plugin ne peut pas remplacer un saut de ligne : masquer ligne par ligne
  // (ex. lien dont le titre est sur la ligne suivante).
  const hide = (from: number, to: number) => {
    for (let pos = from; pos < to; ) {
      const line = doc.lineAt(pos);
      const end = Math.min(to, line.to);
      if (end > pos) out.push(hidden.range(pos, end));
      pos = line.to + 1;
    }
  };
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        const name = node.name;
        const heading = /^ATXHeading(\d)$/.exec(name);
        if (heading) {
          out.push(lineDeco(`cm-md-h cm-md-h${heading[1]}`).range(doc.lineAt(node.from).from));
          if (!lineTouched(state, focused, node.from)) {
            const m = node.node.getChild("HeaderMark");
            if (m) {
              const end = Math.min(m.to + (doc.sliceString(m.to, m.to + 1) === " " ? 1 : 0), node.to);
              if (end > m.from) hide(m.from, end);
            }
          }
          return;
        }
        const inl = INLINE[name];
        if (inl) {
          out.push(mk(inl.cls).range(node.from, node.to));
          if (!touches(state, focused, node.from, node.to)) {
            const c = node.node.cursor();
            if (c.firstChild()) {
              do {
                if (inl.marks.includes(c.name)) hide(c.from, c.to);
              } while (c.nextSibling());
            }
          }
          return name !== "InlineCode";
        }
        if (name === "WikiLink") {
          const raw = doc.sliceString(node.from, node.to);
          out.push(mk("cm-wl", { "data-wiki": raw, title: raw.slice(2, -2) }).range(node.from, node.to));
          if (!touches(state, focused, node.from, node.to)) {
            hide(node.from, node.from + 2);
            const bar = raw.indexOf("|");
            if (bar > 2 && bar < raw.length - 3) hide(node.from + 2, node.from + bar + 1);
            hide(node.to - 2, node.to);
          }
          return false;
        }
        if (name === "Image") {
          // Remplacée par l'image (protocole `noteatt`) hors du curseur ; la syntaxe
          // reste visible quand le curseur la touche, ou si l'URL est refusée.
          const resolve = state.facet(imageUrlFacet);
          // Pas de widget : comportement d'avant (descente dans les enfants).
          if (!resolve || touches(state, focused, node.from, node.to)) return;
          if (doc.lineAt(node.from).number !== doc.lineAt(node.to).number) return; // un plugin ne remplace pas un saut de ligne
          const url = node.node.getChild("URL");
          const marks = node.node.getChildren("LinkMark");
          if (!url || marks.length < 2) return;
          const src = resolve(doc.sliceString(url.from, url.to));
          if (!src) return;
          const alt = doc.sliceString(marks[0].to, marks[1].from);
          out.push(Decoration.replace({ widget: new ImageWidget(src, alt) }).range(node.from, node.to));
          return false;
        }
        if (name === "Link") {
          const url = node.node.getChild("URL");
          const marks = node.node.getChildren("LinkMark");
          const href = url ? doc.sliceString(url.from, url.to) : "";
          const labelEnd = marks[1] ? marks[1].from : node.to;
          if (marks.length >= 2 && labelEnd > node.from) out.push(mk("cm-link", { "data-href": href }).range(node.from, labelEnd));
          if (!touches(state, focused, node.from, node.to) && marks.length >= 2) {
            hide(marks[0].from, marks[0].to);
            hide(marks[1].from, node.to);
          }
          return false;
        }
        if (name === "Task") {
          const tm = node.node.getChild("TaskMarker");
          if (!tm) return;
          const checked = /x/i.test(doc.sliceString(tm.from, tm.to));
          const line = doc.lineAt(node.from);
          out.push(lineDeco(checked ? "cm-md-task cm-md-task-done" : "cm-md-task").range(line.from));
          const listMark = node.node.parent?.getChild("ListMark");
          const start = listMark ? listMark.from : tm.from;
          const end = Math.min(tm.to + (doc.sliceString(tm.to, tm.to + 1) === " " ? 1 : 0), line.to);
          if (!touches(state, focused, start, tm.to)) {
            out.push(Decoration.replace({ widget: new CheckboxWidget(checked, tm.from) }).range(start, end));
          }
          return;
        }
        if (name === "ListMark") {
          const item = node.node.parent;
          if (item?.getChild("Task")) return;
          const inBullet = item?.parent?.name === "BulletList";
          if (inBullet && !touches(state, focused, node.from, node.to + 1)) out.push(bullet.range(node.from, node.to));
          else out.push(mk("cm-md-listmark").range(node.from, node.to));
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
        if (name === "QuoteMark") {
          if (!lineTouched(state, focused, node.from)) {
            const end = Math.min(node.to + (doc.sliceString(node.to, node.to + 1) === " " ? 1 : 0), doc.lineAt(node.from).to);
            hide(node.from, end);
          }
          return;
        }
        if (name === "FencedCode" || name === "CodeBlock") {
          for (let p = node.from; p <= node.to; ) {
            const line = doc.lineAt(p);
            out.push(lineDeco("cm-md-codeblock").range(line.from));
            p = line.to + 1;
          }
          return false;
        }
        if (name === "HorizontalRule") {
          if (!lineTouched(state, focused, node.from)) out.push(rule.range(node.from, node.to));
          return;
        }
      },
    });
  }
  return Decoration.set(out, true);
}

export const richPreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildRichDecorations(view);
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
        this.decorations = buildRichDecorations(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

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
