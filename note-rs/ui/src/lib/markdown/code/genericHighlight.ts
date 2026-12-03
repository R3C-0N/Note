// Coloration générique en mode riche (1.3.0, lot 2) : applique `genericLex`
// aux blocs ``` SANS langage (pas de `CodeInfo`), aux blocs indentés et au
// `code en ligne`. Les blocs avec langage ont la coloration complète
// (highlight.ts) ; un bloc à langage inconnu (```foo) n'est pas coloré
// (l'info dit que ce n'est pas du code « générique »).
// - Exclus (D12) : cellules de tableau (nœud `Table`), blocs affichés comme
//   widgets (`renderedBlocks` : diagrammes Mermaid, tableaux de repli), donc
//   rien sur les blocs Mermaid.
// - Parcours limité aux `visibleRanges` ; un bloc est lexé depuis son début
//   (état des commentaires `/* */`) jusqu'à la fin de la partie visible.
// - Ajouté dans `modeExt("rich")` seulement : rien en mode Markdown.
import { syntaxTree } from "@codemirror/language";
import type { Range } from "@codemirror/state";
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { renderedBlocks } from "../atomicBlocks";
import { type GenericTok, genericLex } from "./genericLex";

const marks: Record<GenericTok, Decoration> = {
  kw: Decoration.mark({ class: "cm-gtok-kw" }),
  str: Decoration.mark({ class: "cm-gtok-str" }),
  num: Decoration.mark({ class: "cm-gtok-num" }),
  com: Decoration.mark({ class: "cm-gtok-com" }),
};

function build(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const widgets = state.facet(renderedBlocks);
  const inWidget = (pos: number) => widgets.some((b) => pos >= b.from && pos <= b.to);
  const out: Range<Decoration>[] = [];
  const seen = new Set<number>();
  const lex = (from: number, to: number, visTo: number, inline: boolean) => {
    if (from >= to || seen.has(from)) return;
    seen.add(from);
    const end = Math.min(to, inline ? to : doc.lineAt(Math.min(visTo, doc.length)).to);
    for (const t of genericLex(doc.sliceString(from, end), { inline })) {
      if (t.to > t.from) out.push(marks[t.kind].range(from + t.from, from + t.to));
    }
  };
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        const name = node.name;
        if (name === "Table") return false;
        if (name === "FencedCode" || name === "CodeBlock") {
          if (inWidget(node.from)) return false;
          if (name === "FencedCode" && node.node.getChild("CodeInfo")) return false;
          // Bloc indenté : un `CodeText` par ligne ; lexé d'un seul tenant (commentaires sur plusieurs lignes).
          const text = node.node.getChildren("CodeText");
          if (text.length) lex(text[0].from, text[text.length - 1].to, to, false);
          return false;
        }
        if (name === "InlineCode") {
          if (inWidget(node.from)) return false;
          const cm = node.node.getChildren("CodeMark");
          if (cm.length >= 2) lex(cm[0].to, cm[cm.length - 1].from, to, true);
          return false;
        }
      },
    });
  }
  return Decoration.set(out, true);
}

export const genericHighlightPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state) || u.startState.facet(renderedBlocks) !== u.state.facet(renderedBlocks)) {
        this.decorations = build(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);
