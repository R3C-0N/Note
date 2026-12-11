// @vitest-environment jsdom
// Coloration générique en mode riche (1.3.0, lot 2) : présente dans un bloc
// sans langage, un bloc indenté et le code en ligne ; absente d'un bloc avec
// langage, d'un bloc Mermaid, d'une cellule de tableau et du mode Markdown.
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { afterEach, describe, expect, it } from "vitest";
import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import { genericHighlightPlugin } from "../markdown/code/genericHighlight";
import { codeHighlight, codeHighlightStyle } from "../markdown/code/highlight";
import { codeLanguages } from "../markdown/code/languages";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
});

function make(doc: string, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const ed = new MarkdownEditor(parent, {
    doc,
    mode: "rich",
    spellcheck: false,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: () => {},
    onOpenLink: () => {},
    onSelection: () => {},
    onCommentClick: () => {},
    ...extra,
  });
  editors.push(ed);
  if (ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 10_000) !== syntaxTree(ed.view.state)) ed.view.dispatch({});
  return ed;
}
/** Textes colorés par sorte (kw, str, num, com). */
function tokens(ed: MarkdownEditor) {
  const out: Record<string, string[]> = { kw: [], str: [], num: [], com: [] };
  for (const k of Object.keys(out)) {
    out[k] = [...ed.view.contentDOM.querySelectorAll(`.cm-gtok-${k}`)].map((e) => e.textContent ?? "");
  }
  return out;
}

describe("coloration générique", () => {
  it("bloc ``` sans langage", () => {
    const ed = make('Avant\n\n```\nif x == 0x1F:\n    return "ok" # fin\n/* a\nb */\n```\n');
    expect(tokens(ed)).toEqual({ kw: ["if", "return"], str: ['"ok"'], num: ["0x1F"], com: ["# fin", "/* a", "b */"] });
  });

  it("bloc indenté", () => {
    const ed = make('Texte\n\n    let n = 42; // note\n    echo "x"\n');
    expect(tokens(ed)).toEqual({ kw: ["let", "echo"], str: ['"x"'], num: ["42"], com: ["// note"] });
  });

  it("code en ligne : contenu entre les marques ; pas de # commentaire", () => {
    const ed = make('Lancer `if (x) return "a"` puis `# titre` et `0x10`.\n');
    expect(tokens(ed)).toEqual({ kw: ["if", "return"], str: ['"a"'], num: ["0x10"], com: [] });
  });

  it("code en ligne : un seul élément porte le style du code en ligne, jetons à l'intérieur (fond et arrondi continus)", () => {
    const ed = make("Voir `let n = 42;` ici, puis `x` seul.\n");
    const codes = [...ed.view.contentDOM.querySelectorAll(".cm-md-code")];
    expect(codes.map((e) => e.textContent)).toEqual(["let n = 42;", "x"]);
    expect(tokens(ed)).toEqual({ kw: ["let"], str: [], num: ["42"], com: [] });
    for (const g of ed.view.contentDOM.querySelectorAll('[class*="cm-gtok-"]')) {
      expect(g.closest(".cm-md-code")).toBe(codes[0]);
      expect(g.querySelector(".cm-md-code")).toBeNull();
    }
  });

  it("absente : bloc avec langage (connu ou non), bloc Mermaid, cellule de tableau", () => {
    const ed = make(
      '```js\nif (x) return "a"; // c\n```\n\n```foo\nif x return 1\n```\n\n```mermaid\ngraph TD; A-->B\n```\n\n| a | b |\n|---|---|\n| `if x` | "s" 1 |\n',
    );
    expect(tokens(ed)).toEqual({ kw: [], str: [], num: [], com: [] });
  });

  it("absente en mode Markdown", () => {
    const ed = make('```\nif x: return "ok" # c\n```\n\n`if 1`\n', { mode: "markdown" });
    expect(tokens(ed)).toEqual({ kw: [], str: [], num: [], com: [] });
  });

  it("suit les modifications du texte", () => {
    const ed = make("```\nx\n```\n");
    expect(tokens(ed).kw).toEqual([]);
    ed.view.dispatch({ changes: { from: 4, to: 5, insert: "while true" } });
    expect(tokens(ed).kw).toEqual(["while", "true"]);
  });
});

describe("bloc coupé par un repli (deux plages visibles)", () => {
  it("coloré dans chaque plage : générique et complète", async () => {
    await codeLanguages("js")!.load();
    // Plage repliée d'au moins 20 caractères (sinon CodeMirror ne la retire pas des plages visibles).
    const mid = "x\n".repeat(20);
    const plain = "```\nif a\n" + mid + "return b\n```\n";
    const js = "```js\nif (a) {}\n" + mid + "return 1\n```\n";
    for (const [doc, kw] of [[plain, "cm-gtok-kw"], [js, null]] as const) {
      const hideFrom = doc.indexOf("\nx") + 1;
      const hideTo = doc.lastIndexOf("x") + 1;
      // Repli simulé : remplacement de plusieurs lignes au milieu du bloc.
      const fold = StateField.define<DecorationSet>({
        create: () => Decoration.set([Decoration.replace({ block: false }).range(hideFrom, hideTo)]),
        update: (d) => d,
        provide: (f) => EditorView.decorations.from(f),
      });
      const view = new EditorView({
        parent: document.body.appendChild(document.createElement("div")),
        state: EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage, codeLanguages }), codeHighlight, genericHighlightPlugin, fold] }),
      });
      ensureSyntaxTree(view.state, doc.length, 10_000);
      view.dispatch({});
      expect(view.visibleRanges.length, "deux plages").toBe(2);
      const cls = kw ?? codeHighlightStyle.style([t.keyword])!.split(" ").filter((c) => c !== codeHighlightStyle.style([]))[0];
      const words = [...view.contentDOM.querySelectorAll(`.${cls}`)].map((e) => e.textContent);
      expect(words).toEqual(["if", "return"]);
      view.destroy();
    }
  });
});
