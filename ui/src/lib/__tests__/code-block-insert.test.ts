// @vitest-environment jsdom
// Bouton « Bloc de code » de la barre (et entrée du menu de style) : `block("code")`
// dans un vrai EditorView. Sur une ligne vide, le curseur finit DANS le bloc (ligne
// vide entre les clôtures : barre de langage du bloc, frappe dans le code) ; ligne
// avec du texte : la ligne est entourée, curseur gardé ; un seul Ctrl+Z ; rien en
// lecture seule ; modes Riche et Markdown.
import { undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});

import { type EditorOptions, MarkdownEditor, codeBlockCaret } from "../markdown/editor";
import { codeTarget } from "../markdown/code/toolbar";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
});

const options = (doc: string, extra: Partial<EditorOptions> = {}): EditorOptions => ({
  doc,
  mode: "rich",
  spellcheck: true,
  lang: "fr-FR",
  defaultEol: "\n",
  onChange: () => {},
  onOpenLink: () => {},
  onSelection: () => {},
  onCommentClick: () => {},
  ...extra,
});

function make(doc: string, anchor: number, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const ed = new MarkdownEditor(parent, options(doc, extra));
  editors.push(ed);
  ed.view.dispatch({ selection: { anchor } });
  ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);
  return ed;
}
const text = (ed: MarkdownEditor) => ed.view.state.doc.toString();
const head = (ed: MarkdownEditor) => ed.view.state.selection.main.head;
/** Bloc ``` qui contient le curseur (celui de la barre de langage). */
const inFence = (ed: MarkdownEditor) => {
  ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);
  return codeTarget(ed.view.state) !== null;
};

describe("block(\"code\") : bouton « Bloc de code »", () => {
  for (const mode of ["rich", "markdown"] as const) {
    it(`${mode} : ligne vide ⇒ clôtures, curseur sur la ligne vide du bloc`, () => {
      for (const [doc, at, want, pos] of [
        ["", 0, "```\n\n```", 4],
        ["a\n\nb", 2, "a\n```\n\n```\nb", 6],
        ["a\n", 2, "a\n```\n\n```", 6],
      ] as const) {
        const ed = make(doc, at, { mode });
        expect(ed.block("code")).toBe(true);
        expect(text(ed), JSON.stringify(doc)).toBe(want);
        expect(head(ed), JSON.stringify(doc)).toBe(pos);
        expect(inFence(ed), JSON.stringify(doc)).toBe(true);
        expect(ed.view.hasFocus || document.activeElement === ed.view.contentDOM).toBe(true);
        undo(ed.view);
        expect(text(ed)).toBe(doc); // un seul Ctrl+Z
      }
    });
  }

  it("ligne avec du texte : entourée, curseur gardé dans le texte (dans le bloc)", () => {
    const ed = make("hello", 3);
    ed.block("code");
    expect(text(ed)).toBe("```\nhello\n```");
    expect(head(ed)).toBe(7);
    expect(inFence(ed)).toBe(true);
  });

  it("lecture seule : rien", () => {
    const ed = make("", 0, { readOnly: true });
    expect(ed.block("code")).toBe(false);
    expect(text(ed)).toBe("");
  });

  it("codeBlockCaret : autres types et sélections inchangés", () => {
    const st = EditorState.create({ doc: "x\n\ny", selection: { anchor: 2 } });
    const spec = { changes: { from: 2, insert: "# " } };
    expect(codeBlockCaret(st, "h1", spec)).toBe(spec);
    const sel = EditorState.create({ doc: "ab", selection: { anchor: 0, head: 2 } });
    const s2 = { changes: { from: 0, insert: "```\n" } };
    expect(codeBlockCaret(sel, "code", s2)).toBe(s2);
    expect(codeBlockCaret(st, "code", {})).toEqual({});
  });
});
