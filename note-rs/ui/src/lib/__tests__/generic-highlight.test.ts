// @vitest-environment jsdom
// Coloration générique en mode riche (1.3.0, lot 2) : présente dans un bloc
// sans langage, un bloc indenté et le code en ligne ; absente d'un bloc avec
// langage, d'un bloc Mermaid, d'une cellule de tableau et du mode Markdown.
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { afterEach, describe, expect, it } from "vitest";
import { type EditorOptions, MarkdownEditor } from "../markdown/editor";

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
