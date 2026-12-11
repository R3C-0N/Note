// @vitest-environment jsdom
// Entrée dans un bloc ``` (1.3.0, relecture du lot 1) : indentation de la
// ligne coupée recopiée, préfixe de citation / liste gardé, le curseur reste
// dans le bloc ; même résultat que le langage soit chargé (Python, JS) ou
// inconnu, dans les deux modes.
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { type EditorMode, MarkdownEditor } from "../markdown/editor";
import { codeBlockEnter, codeEnter } from "../markdown/code/enter";
import { codeLanguages } from "../markdown/code/languages";
import { fencedCodeAt } from "../markdown/inline";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

beforeAll(async () => {
  await Promise.all([codeLanguages("python")!.load(), codeLanguages("js")!.load()]);
});

const editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
});

/** Entrée au `|` de `doc` ; rend le texte avec `|` au curseur, et si le curseur est resté dans le bloc. */
function enter(doc: string, mode: EditorMode) {
  // Deux `|` : sélection entre les deux.
  const pos = doc.indexOf("|");
  const pos2 = doc.indexOf("|", pos + 1);
  const anchor = pos2 < 0 ? pos : pos2 - 1;
  const parent = document.body.appendChild(document.createElement("div"));
  const ed = new MarkdownEditor(parent, {
    doc: doc.replaceAll("|", ""),
    mode,
    spellcheck: false,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: () => {},
    onOpenLink: () => {},
    onSelection: () => {},
    onCommentClick: () => {},
  });
  editors.push(ed);
  if (ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 10_000) !== syntaxTree(ed.view.state)) ed.view.dispatch({});
  ed.view.dispatch({ selection: { anchor, head: pos } });
  runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Enter" }), "editor");
  const s = ed.view.state;
  ensureSyntaxTree(s, s.doc.length, 10_000);
  const head = s.selection.main.head;
  const f = fencedCodeAt(s, head);
  const inBlock = !!f && s.doc.lineAt(head).number > f.openLine.number && (!f.closeLine || s.doc.lineAt(head).number < f.closeLine.number);
  return { text: s.doc.sliceString(0, head) + "|" + s.doc.sliceString(head), inBlock };
}

const CASES: [string, string, string][] = [
  ["Python à 4 espaces : pas de passage à 2", "```L\nif x:|\n    y = 1\n```\n", "```L\nif x:\n|\n    y = 1\n```\n"],
  ["indentation recopiée", "```L\n    y = 1|\n```\n", "```L\n    y = 1\n    |\n```\n"],
  ["pas d'indentation de continuation", "```L\nfoo(a,|\n```\n", "```L\nfoo(a,\n|\n```\n"],
  ["citation : préfixe gardé", "> ```L\n> if x:|\n> ```\n", "> ```L\n> if x:\n> |\n> ```\n"],
  ["citation : préfixe et indentation", "> ```L\n>     y = 1|\n> ```\n", "> ```L\n>     y = 1\n>     |\n> ```\n"],
  ["liste", "- item\n  ```L\n  if x:|\n  ```\n", "- item\n  ```L\n  if x:\n  |\n  ```\n"],
  ["liste indentée dans le bloc", "- item\n  ```L\n      y = 1|\n  ```\n", "- item\n  ```L\n      y = 1\n      |\n  ```\n"],
  ["liste dans une citation", "> - item\n>   ```L\n>   x = 1|\n>   ```\n", "> - item\n>   ```L\n>   x = 1\n>   |\n>   ```\n"],
  ["liste numérotée", "1. item\n   ```L\n   x = (1,|\n   ```\n", "1. item\n   ```L\n   x = (1,\n   |\n   ```\n"],
  ["milieu de ligne", "```L\n  ab|cd\n```\n", "```L\n  ab\n  |cd\n```\n"],
  ["tabulations recopiées telles quelles", "```L\n\t\tx = 1|\n```\n", "```L\n\t\tx = 1\n\t\t|\n```\n"],
  ["tabulation et espaces mêlés", "> ```L\n>\t  x|\n> ```\n", "> ```L\n>\t  x\n>\t  |\n> ```\n"],
  ["espaces après le curseur retirés", "```L\n  ab|   cd\n```\n", "```L\n  ab\n  |cd\n```\n"],
  ["ligne blanche : rien de blanc laissé derrière", "```L\n    |\n```\n", "```L\n\n    |\n```\n"],
  ["sélection remplacée, préfixe de citation gardé", "> ```L\n>   ab|cd|ef\n> ```\n", "> ```L\n>   ab\n>   |ef\n> ```\n"],
  ["sélection sur deux lignes du bloc", "> ```L\n> a|b\n> c|d\n> ```\n", "> ```L\n> a\n> |d\n> ```\n"],
];

describe("Entrée dans un bloc ```", () => {
  for (const mode of ["rich", "markdown"] as const) {
    for (const lang of ["python", "js", "zzzz"]) {
      describe(`${mode}, ${lang}`, () => {
        for (const [name, doc, want] of CASES) {
          it(name, () => {
            const r = enter(doc.replace("```L", "```" + lang), mode);
            expect(r.text).toBe(want.replace("```L", "```" + lang));
            expect(r.inBlock).toBe(true);
          });
        }
      });
    }
  }

  it("plusieurs curseurs : chaque plage traitée ; une hors bloc → Entrée habituelle pour toutes", () => {
    const view = (doc: string, ranges: [number, number][]) =>
      new EditorView({
        parent: document.body.appendChild(document.createElement("div")),
        state: EditorState.create({
          doc,
          selection: EditorSelection.create(ranges.map(([a, h]) => EditorSelection.range(a, h))),
          extensions: [EditorState.allowMultipleSelections.of(true), codeEnter, markdown({ base: markdownLanguage, codeLanguages })],
        }),
      });
    const doc = "> ```python\n>     a = 1\n>   bb = 2\n> ```\n";
    const v = view(doc, [
      [doc.indexOf("1") + 1, doc.indexOf("1") + 1],
      [doc.indexOf("bb") + 1, doc.indexOf("bb") + 2],
    ]);
    ensureSyntaxTree(v.state, v.state.doc.length, 10_000);
    expect(codeBlockEnter(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("> ```python\n>     a = 1\n>     \n>   b\n>   = 2\n> ```\n");
    expect(v.state.selection.ranges.map((r) => v.state.doc.lineAt(r.head).text)).toEqual([">     ", ">   = 2"]);
    v.destroy();
    const out = "Texte\n\n```python\nx\n```\n";
    const w = view(out, [[2, 2], [out.indexOf("x") + 1, out.indexOf("x") + 1]]);
    ensureSyntaxTree(w.state, w.state.doc.length, 10_000);
    expect(codeBlockEnter(w)).toBe(false);
    w.destroy();
  });

  it("fin de ligne d'ouverture d'un bloc cité : préfixe gardé", () => {
    expect(enter("> ```python|\n> x\n> ```\n", "markdown").text).toBe("> ```python\n> |\n> x\n> ```\n");
  });

  it("fin de ligne d'ouverture dans une liste : marqueur remplacé par des espaces, `>` gardé", () => {
    for (const mode of ["rich", "markdown"] as const) {
      expect(enter("- ```py|\n  x\n  ```\n", mode)).toEqual({ text: "- ```py\n  |\n  x\n  ```\n", inBlock: true });
      expect(enter("1. ```py|\n   x\n   ```\n", mode)).toEqual({ text: "1. ```py\n   |\n   x\n   ```\n", inBlock: true });
      expect(enter("> - ```py|\n>   x\n>   ```\n", mode)).toEqual({ text: "> - ```py\n>   |\n>   x\n>   ```\n", inBlock: true });
    }
  });

  it("Mermaid : casse exacte comme le rendu (```Mermaid est un bloc de code ordinaire)", () => {
    const run = (doc: string) => {
      const v = new EditorView({
        parent: document.body.appendChild(document.createElement("div")),
        state: EditorState.create({ doc: doc.replace("|", ""), selection: { anchor: doc.indexOf("|") }, extensions: [markdown({ base: markdownLanguage })] }),
      });
      ensureSyntaxTree(v.state, v.state.doc.length, 10_000);
      const r = codeBlockEnter(v);
      v.destroy();
      return r;
    };
    expect(run("```mermaid\n  a|\n```\n")).toBe(false);
    expect(run("```Mermaid\n  a|\n```\n")).toBe(true);
  });
});
