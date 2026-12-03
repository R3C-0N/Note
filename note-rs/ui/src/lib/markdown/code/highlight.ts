// Coloration du code des blocs avec langage (1.3.0, lot 1) : styles des
// arbres montés par `codeLanguages` (languages.ts), dans les deux modes (D1).
// - Couleurs en variables CSS `--code-*` (app.css, thèmes clair et sombre,
//   contraste ≥ 4.5:1 sur `--soft` et `--surface-2`) : changer de thème ne
//   demande aucune reconfiguration.
// - Portée : tout SAUF le Markdown lui-même (`scope`), pour que `meta`,
//   `punctuation`… ne recolorent pas les marques du document. Le Markdown
//   d'un bloc ```markdown est stylé par `mdHighlight` (editor.ts), comme le
//   document.
// - `all` : police à chasse fixe sur tout le code monté (les marques du
//   Markdown parent, dont `CodeText` → monospace, ne descendent pas dans un
//   arbre monté).
import { markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, languageDataProp, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { NodeType } from "@lezer/common";
import { type Highlighter, tags as t } from "@lezer/highlight";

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

/** À ajouter aux extensions de l'éditeur, après la coloration du Markdown. */
export const codeHighlight: Extension = [
  syntaxHighlighting(codeHighlighter),
  // `syntaxHighlighting` ne monte les styles que d'un HighlightStyle : faits ici.
  codeHighlightStyle.module ? EditorView.styleModule.of(codeHighlightStyle.module) : [],
];
