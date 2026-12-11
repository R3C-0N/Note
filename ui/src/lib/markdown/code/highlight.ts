// Coloration du code des blocs avec langage (1.3.0, lot 1) : styles des
// arbres montés par `codeLanguages` (languages.ts), dans les deux modes (D1).
// - Couleurs en variables CSS `--code-*` (app.css, thèmes clair et sombre,
//   contraste ≥ 4.5:1 sur `--soft` et `--surface-2`) : changer de thème ne
//   demande aucune reconfiguration.
// - Portée : le CONTENU des blocs ``` avec info seulement. Pas
//   `syntaxHighlighting` : lang-markdown monte aussi un arbre HTML sur le
//   HTML en ligne (`<u>`, `<span class>`) et les blocs HTML du document, qui
//   seraient colorés comme du code. Un ViewPlugin applique `highlightTree`
//   aux seules plages `CodeText` de ces blocs, avec un surligneur qui ignore
//   le Markdown (`isCodeTree`) : `meta`, `punctuation`… ne recolorent pas
//   un bloc ```markdown, stylé par `mdHighlight` (editor.ts) comme le
//   document.
// - `all` : police à chasse fixe sur tout le code monté (les marques du
//   Markdown parent, dont `CodeText` → monospace, ne descendent pas dans un
//   arbre monté).
import { markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, languageDataProp, syntaxTree } from "@codemirror/language";
import type { Extension, Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { NodeType } from "@lezer/common";
import { type Highlighter, highlightTree, tags as t } from "@lezer/highlight";

export const codeHighlightStyle = HighlightStyle.define(
  [
    { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier], color: "var(--code-kw)" },
    { tag: [t.string, t.special(t.string), t.regexp, t.character, t.attributeValue], color: "var(--code-str)" },
    { tag: [t.number, t.bool, t.null, t.atom, t.unit], color: "var(--code-num)" },
    { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--code-com)", fontStyle: "italic" },
    { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)], color: "var(--code-type)" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: "var(--code-fn)" },
    { tag: [t.propertyName, t.attributeName, t.labelName], color: "var(--code-prop)" },
    { tag: [t.tagName, t.angleBracket], color: "var(--code-tag)" },
    { tag: [t.meta, t.annotation, t.processingInstruction, t.documentMeta], color: "var(--code-meta)" },
    { tag: [t.operator, t.punctuation, t.separator, t.bracket], color: "var(--code-op)" },
    { tag: t.escape, color: "var(--code-esc)" },
    { tag: [t.definition(t.variableName), t.self, t.special(t.variableName)], color: "var(--code-var)" },
    { tag: t.invalid, textDecoration: "underline wavy var(--danger)" },
  ],
  { all: { fontFamily: "var(--mono)" } },
);

/** Vrai pour un arbre qui n'est pas du Markdown (toutes les variantes partagent `markdownLanguage.data`). */
export const isCodeTree = (type: NodeType) => type.prop(languageDataProp) !== markdownLanguage.data;

export const codeHighlighter: Highlighter = {
  style: (tags) => codeHighlightStyle.style(tags),
  scope: isCodeTree,
};

const markCache = new Map<string, Decoration>();
const markOf = (cls: string) => {
  let d = markCache.get(cls);
  if (!d) markCache.set(cls, (d = Decoration.mark({ class: cls })));
  return d;
};

function build(view: EditorView): DecorationSet {
  const { state } = view;
  const tree = syntaxTree(state);
  const out: Range<Decoration>[] = [];
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== "FencedCode") return;
        // Pas de dédoublonnage entre plages visibles : un bloc coupé par un repli est coloré dans chacune.
        if (!node.node.getChild("CodeInfo")) return false;
        for (const text of node.node.getChildren("CodeText")) {
          const a = Math.max(text.from, from);
          const b = Math.min(text.to, to);
          if (a < b) highlightTree(tree, codeHighlighter, (f, e, cls) => void out.push(markOf(cls).range(f, e)), a, b);
        }
        return false;
      },
    });
  }
  return Decoration.set(out, true);
}

const codeHighlightPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = build(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

/** À ajouter aux extensions de l'éditeur (les deux modes). */
export const codeHighlight: Extension = [
  codeHighlightPlugin,
  // Styles du HighlightStyle (classes générées) montés ici : il n'est pas passé à `syntaxHighlighting`.
  codeHighlightStyle.module ? EditorView.styleModule.of(codeHighlightStyle.module) : [],
];
