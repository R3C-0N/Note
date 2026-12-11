// @vitest-environment jsdom
// Numéros de ligne des blocs de code (1.3.0, lot 3) : `data-ln` 1..n sur les
// lignes de contenu seulement, identiques curseur dedans ou dehors, suivis à
// l'insertion et à l'annulation, gouttière élargie au-delà de 99 lignes
// (w4 dès 1000) ; citation, liste, bloc vide ; rien sur Mermaid, les rangées
// de tableau ni en mode Markdown ; jamais dans le texte du DOM ; décorations
// limitées aux lignes visibles, cache borné.
import { undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState, type Range as CMRange } from "@codemirror/state";
import type { Decoration } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import { codeLineCacheSize, codeLineDecorations } from "../markdown/livePreview";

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

  it("rien sur un bloc Mermaid (rendu, non fermé, ou dans une liste), ni en mode Markdown", () => {
    expect(numbered(make("```mermaid\ngraph TD; A-->B\n```\n\nTexte\n"))).toEqual([]);
    expect(numbered(make("Texte\n\n```mermaid\ngraph TD; A-->B\n"))).toEqual([]);
    // Dans une liste : pas rendu en diagramme (premier niveau seulement), donc pas un widget ;
    // seule l'info `mermaid` l'exclut.
    const inList = make("- élément\n\n  ```mermaid\n  graph TD; A-->B\n  ```\n");
    expect(inList.view.contentDOM.querySelector(".cm-md-codeblock")).not.toBeNull();
    expect(numbered(inList)).toEqual([]);
    const md = make("```\nun\n```\n\n    deux\n", { mode: "markdown" });
    expect(numbered(md)).toEqual([]);
    expect(md.view.contentDOM.querySelector("[data-ln]")).toBeNull();
  });

  it("tableau : ses rangées jamais numérotées, même collé à un bloc ; un faux tableau dans un bloc l'est", () => {
    const ed = make("```\n| a | b |\n|---|---|\n```\n| x | y |\n|---|---|\n| 1 | 2 |\n");
    expect(numbered(ed)).toEqual([
      ["1", "| a | b |"],
      ["2", "|---|---|"],
    ]);
    expect(ed.view.contentDOM.querySelectorAll(".cm-md-trow").length).toBeGreaterThan(0); // vrai tableau rendu
    expect(ed.view.contentDOM.querySelectorAll(".cm-md-trow[data-ln], .cm-md-trow.cm-md-codeblock")).toHaveLength(0);
  });

  it("bloc dans une citation et dans une liste ; bloc vide", () => {
    expect(numbered(make("> ```js\n> a\n> b\n> ```\n")).map(([n]) => n)).toEqual(["1", "2"]);
    expect(numbered(make("- élément\n\n  ```sh\n  echo 1\n  echo 2\n  ```\n"))).toEqual([
      ["1", "  echo 1"],
      ["2", "  echo 2"],
    ]);
    const empty = make("```\n```\n");
    expect(numbered(empty)).toEqual([]);
    expect(empty.view.contentDOM.querySelectorAll(".cm-md-codeblock")).toHaveLength(2);
  });

  it("annulation : numéros revenus après Ctrl+Z", () => {
    const ed = make("```\nun\ndeux\n```\n");
    ed.view.dispatch({ changes: { from: 4, insert: "zéro\n" }, userEvent: "input" });
    expect(numbered(ed).map(([n]) => n)).toEqual(["1", "2", "3"]);
    undo(ed.view);
    expect(numbered(ed)).toEqual([
      ["1", "un"],
      ["2", "deux"],
    ]);
  });

  it("les numéros ne sont pas du texte : aucun nœud texte de numéro dans le DOM", () => {
    const ed = make("```\nabc\ndef\n```\n");
    const lines = [...ed.view.contentDOM.querySelectorAll<HTMLElement>(".cm-md-code-ln")];
    expect(lines.map((l) => l.dataset.ln)).toEqual(["1", "2"]);
    const texts: string[] = [];
    const walk = document.createTreeWalker(ed.view.contentDOM, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) texts.push(n.nodeValue ?? "");
    expect(texts.some((t) => /\d/.test(t))).toBe(false);
    for (const l of lines) {
      const w = document.createTreeWalker(l, NodeFilter.SHOW_TEXT);
      let joined = "";
      for (let n = w.nextNode(); n; n = w.nextNode()) joined += n.nodeValue;
      expect(joined).toMatch(/^(abc|def)$/);
    }
  });
});

describe("numéros de ligne : décorations bornées aux lignes visibles", () => {
  /** État analysé, nœud du bloc qui contient `needle`. */
  function block(doc: string, needle: string) {
    const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
    const tree = ensureSyntaxTree(state, state.doc.length, 10_000)!;
    let node = tree.resolve(doc.indexOf(needle), 1);
    while (node.name !== "FencedCode" && node.name !== "CodeBlock") node = node.parent!;
    return { state, node };
  }
  const lns = (state: EditorState, decos: CMRange<Decoration>[]) =>
    decos.map((r) => [state.doc.lineAt(r.from).number, (r.value.spec.attributes as Record<string, string> | undefined)?.["data-ln"] ?? "-", r.value.spec.class as string]);
  const body = (n: number) => Array.from({ length: n }, (_, i) => `l${i + 1}`).join("\n");

  it("bloc partiellement visible : seules ses lignes visibles, numéro compté depuis le début", () => {
    const { state, node } = block("Avant\n```\n" + body(300) + "\n```\n", "l1\n");
    // Lignes 100 à 102 du document = contenu 98 à 100 (ouverture en ligne 2).
    const r = { from: state.doc.line(100).from + 1, to: state.doc.line(102).from };
    const out = lns(state, codeLineDecorations(state, node, [r]));
    expect(out).toEqual([
      [100, "98", "cm-md-codeblock cm-md-code-ln cm-md-code-w3"],
      [101, "99", "cm-md-codeblock cm-md-code-ln cm-md-code-w3"],
      [102, "100", "cm-md-codeblock cm-md-code-ln cm-md-code-w3"],
    ]);
  });

  it("deux plages qui partagent une ligne : pas de doublon ; hors plage : rien", () => {
    const { state, node } = block("```\n" + body(10) + "\n```\nfin\n", "l1\n");
    const l = (n: number) => state.doc.line(n);
    const out = lns(state, codeLineDecorations(state, node, [{ from: l(1).from, to: l(3).from + 1 }, { from: l(3).to - 1, to: l(5).to }]));
    expect(out.map(([n, ln]) => `${n}:${ln}`)).toEqual(["1:-", "2:1", "3:2", "4:3", "5:4"]);
    expect(codeLineDecorations(state, node, [{ from: l(13).from, to: l(13).to }])).toEqual([]);
  });

  it("w4 à partir de 1000 lignes ; cache des décorations borné", () => {
    const { state, node } = block("```\n" + body(3000) + "\n```\n", "l1\n");
    const all = codeLineDecorations(state, node, [{ from: 0, to: state.doc.length }]);
    expect(all).toHaveLength(3002);
    expect(all.every((r) => (r.value.spec.class as string).includes("cm-md-code-w4"))).toBe(true);
    expect((all[3000].value.spec.attributes as Record<string, string>)["data-ln"]).toBe("3000");
    expect(codeLineCacheSize()).toBeLessThanOrEqual(4 * 2001);
    const small = block("```\n" + body(999) + "\n```\n", "l1\n");
    const some = codeLineDecorations(small.state, small.node, [{ from: 0, to: 10 }]);
    expect(some.every((r) => (r.value.spec.class as string).includes("cm-md-code-w3"))).toBe(true);
  });
});
