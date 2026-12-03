// @vitest-environment jsdom
// Entrée dans un bloc ``` (1.3.0, relecture du lot 1) : indentation de la
// ligne coupée recopiée, préfixe de citation / liste gardé, le curseur reste
// dans le bloc ; même résultat que le langage soit chargé (Python, JS) ou
// inconnu, dans les deux modes.
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { runScopeHandlers } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { type EditorMode, MarkdownEditor } from "../markdown/editor";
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
  const pos = doc.indexOf("|");
  const parent = document.body.appendChild(document.createElement("div"));
  const ed = new MarkdownEditor(parent, {
    doc: doc.replace("|", ""),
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
  ed.view.dispatch({ selection: { anchor: pos } });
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

  it("fin de ligne d'ouverture d'un bloc cité : préfixe gardé", () => {
    expect(enter("> ```python|\n> x\n> ```\n", "markdown").text).toBe("> ```python\n> |\n> x\n> ```\n");
  });
});
