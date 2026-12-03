// @vitest-environment jsdom
// Numéros de ligne des blocs de code (1.3.0, lot 3) : `data-ln` 1..n sur les
// lignes de contenu seulement, identiques curseur dedans ou dehors, suivis à
// l'insertion, gouttière élargie au-delà de 99 lignes ; rien sur Mermaid, les
// tableaux ni en mode Markdown ; jamais dans le texte du DOM.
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

/** Lignes numérotées du DOM : [numéro, texte de la ligne]. */
function numbered(ed: MarkdownEditor): [string, string][] {
  return [...ed.view.contentDOM.querySelectorAll<HTMLElement>(".cm-line.cm-md-code-ln")].map((l) => [l.dataset.ln ?? "", l.textContent ?? ""]);
}

describe("numéros de ligne des blocs de code", () => {
  it("bloc ``` : contenu numéroté 1..n, clôtures sans numéro", () => {
    const ed = make("Avant\n\n```js\nconst a = 1;\n\nreturn a;\n```\n\nAprès\n");
    expect(numbered(ed)).toEqual([
      ["1", "const a = 1;"],
      ["2", ""],
      ["3", "return a;"],
    ]);
    const lines = [...ed.view.contentDOM.querySelectorAll<HTMLElement>(".cm-line.cm-md-codeblock")];
    expect(lines).toHaveLength(5);
    expect(lines[0].hasAttribute("data-ln")).toBe(false);
    expect(lines[4].hasAttribute("data-ln")).toBe(false);
  });

  it("bloc indenté et bloc non fermé numérotés", () => {
    expect(numbered(make("Texte\n\n    un\n    deux\n"))).toEqual([
      ["1", "    un"],
      ["2", "    deux"],
    ]);
    expect(numbered(make("```\nx\ny"))).toEqual([
      ["1", "x"],
      ["2", "y"],
    ]);
  });

  it("numéros identiques curseur dans le bloc (clôtures visibles) ou dehors", () => {
    const ed = make("Avant\n\n```\nun\ndeux\n```\n");
    const outside = numbered(ed);
    ed.view.focus();
    ed.view.dispatch({ selection: { anchor: ed.view.state.doc.toString().indexOf("deux") } });
    expect(ed.view.hasFocus).toBe(true);
    expect(ed.view.contentDOM.textContent).toContain("```"); // clôtures visibles
    expect(numbered(ed)).toEqual(outside);
    expect(outside).toEqual([
      ["1", "un"],
      ["2", "deux"],
    ]);
  });

  it("renumérotation après insertion d'une ligne", () => {
    const ed = make("```\nun\ndeux\n```\n");
    ed.view.dispatch({ changes: { from: 4, insert: "zéro\n" } });
    expect(numbered(ed)).toEqual([
      ["1", "zéro"],
      ["2", "un"],
      ["3", "deux"],
    ]);
  });

  it("gouttière élargie : w3 à partir de 100 lignes, rien en dessous", () => {
    const body = (n: number) => Array.from({ length: n }, (_, i) => `l${i}`).join("\n");
    const small = make("```\n" + body(99) + "\n```\n");
    expect(small.view.contentDOM.querySelector(".cm-md-code-w3")).toBeNull();
    const big = make("```\n" + body(100) + "\n```\n");
    const lines = [...big.view.contentDOM.querySelectorAll<HTMLElement>(".cm-line.cm-md-codeblock")];
    expect(lines.length).toBeGreaterThan(0);
    // Toutes les lignes du bloc rendues (clôtures comprises) portent la classe.
    expect(lines.every((l) => l.classList.contains("cm-md-code-w3"))).toBe(true);
    expect(big.view.contentDOM.querySelector(".cm-md-code-w4")).toBeNull();
  });

  it("rien sur un bloc Mermaid (rendu ou non fermé), un tableau, ni en mode Markdown", () => {
    expect(numbered(make("```mermaid\ngraph TD; A-->B\n```\n\nTexte\n"))).toEqual([]);
    expect(numbered(make("Texte\n\n```mermaid\ngraph TD; A-->B\n"))).toEqual([]);
    expect(numbered(make("| a | b |\n|---|---|\n| `x` | 1 |\n"))).toEqual([]);
    const md = make("```\nun\n```\n\n    deux\n", { mode: "markdown" });
    expect(numbered(md)).toEqual([]);
    expect(md.view.contentDOM.querySelector("[data-ln]")).toBeNull();
  });

  it("les numéros ne sont pas du texte : le DOM d'une ligne ne contient que son code", () => {
    const ed = make("```\nabc\n```\n");
    const line = ed.view.contentDOM.querySelector<HTMLElement>(".cm-md-code-ln")!;
    expect(line.dataset.ln).toBe("1");
    expect(line.textContent).toBe("abc");
    expect(ed.view.contentDOM.textContent).not.toMatch(/1abc|abc1/);
  });
});
