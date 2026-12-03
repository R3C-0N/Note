// @vitest-environment jsdom
// Coloration complète des blocs avec langage (1.3.0, lot 1) : chaque famille
// produit mots-clés / chaînes / commentaires ; dans l'éditeur, le code monté
// est coloré dans les deux modes, le Markdown autour ne l'est pas ; les
// caractères invisibles refusés par Rust sont rendus visibles (D10).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { type Tag, highlightTree, tags as t } from "@lezer/highlight";
import { afterEach, describe, expect, it } from "vitest";
import { BIDI_CONTROLS, type EditorOptions, MarkdownEditor, REFUSED_INVISIBLES } from "../markdown/editor";
import { codeHighlightStyle, codeHighlighter } from "../markdown/code/highlight";
import { codeLanguages, langById } from "../markdown/code/languages";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

/** Classe propre à un tag (sans la classe `all` commune à tout le code). */
const allClass = codeHighlightStyle.style([]) ?? "";
const cls = (tag: Tag) => (codeHighlightStyle.style([tag]) ?? "").split(" ").filter((c) => c && c !== allClass)[0];
const KW = cls(t.keyword);
const STR = cls(t.string);
const COM = cls(t.comment);
const NUM = cls(t.number);
const PROP = cls(t.propertyName);
const TAG = cls(t.tagName);
const KIND: Record<string, string> = { [KW]: "kw", [STR]: "str", [COM]: "com", [NUM]: "num", [PROP]: "prop", [TAG]: "tag" };

/** Sortes de jetons colorés pour `code` dans le langage `id` (chargé). */
async function kinds(id: string, code: string): Promise<Set<string>> {
  const support = await langById(id)!.load();
  const state = EditorState.create({ doc: code, extensions: [support] });
  const tree = ensureSyntaxTree(state, code.length, 5000)!;
  const out = new Set<string>();
  highlightTree(tree, codeHighlighter, (_from, _to, classes) => {
    for (const c of classes.split(" ")) if (KIND[c]) out.add(KIND[c]);
  });
  return out;
}

describe("coloration par famille", () => {
  const samples: [string, string, string[]][] = [
    ["javascript", 'const s = "x"; // c', ["kw", "str", "com"]],
    ["typescript", 'let n: number = 1; /* c */ export const s = "x";', ["kw", "str", "com", "num"]],
    ["python", 'def f():\n    return "x"  # c', ["kw", "str", "com"]],
    ["powershell", 'function F { if ($a) { "x" } } # c', ["kw", "str", "com"]],
    ["bash", 'if true; then echo "x"; fi # c', ["kw", "str", "com"]],
    ["sql", "SELECT 'x' FROM t -- c", ["kw", "str", "com"]],
    ["csharp", 'public class A { string s = "x"; } // c', ["kw", "str", "com"]],
    ["rust", 'fn main() { let s = "x"; } // c', ["kw", "str", "com"]],
    ["c", 'int main() { return 0; } /* "x" */ const char *s = "x";', ["kw", "str", "com"]],
    ["cpp", 'class A {}; // c\nauto s = "x";', ["kw", "str", "com"]],
    ["java", 'public class A { String s = "x"; } // c', ["kw", "str", "com"]],
    ["go", 'func main() { s := "x" } // c', ["kw", "str", "com"]],
    ["yaml", 'a: "x" # c\nb: 1', ["prop", "str", "com"]],
    ["toml", 'a = "x" # c\nb = 1', ["str", "com", "num"]],
    ["json", '{"a": 1, "b": "x"}', ["prop", "str", "num"]],
    ["html", '<p class="x">a</p><!-- c -->', ["tag", "str", "com"]],
    ["xml", '<a b="x"/><!-- c -->', ["tag", "str", "com"]],
    ["css", 'a { color: red; content: "x" } /* c */', ["prop", "str", "com"]],
    ["dockerfile", '# c\nFROM node:22\nRUN echo "x"', ["kw", "str", "com"]],
  ];
  for (const [id, code, expected] of samples) {
    it(id, async () => {
      const got = await kinds(id, code);
      for (const k of expected) expect(got, `${id} : ${k}`).toContain(k);
    });
  }
});

describe("dans l'éditeur", () => {
  const editors: MarkdownEditor[] = [];
  afterEach(() => {
    editors.splice(0).forEach((e) => e.destroy());
    document.body.innerHTML = "";
  });

  function make(doc: string, extra: Partial<EditorOptions> = {}) {
    const parent = document.body.appendChild(document.createElement("div"));
    const ed = new MarkdownEditor(parent, {
      doc,
      mode: "markdown",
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
  const textOf = (root: HTMLElement, c: string) => [...root.querySelectorAll(`.${c}`)].map((e) => e.textContent);

  for (const mode of ["markdown", "rich"] as const) {
    it(`mode ${mode} : le code d'un bloc js chargé est coloré, le Markdown autour ne l'est pas`, async () => {
      await codeLanguages("js")!.load();
      const ed = make('# Titre **gras**\n\n```js\nconst s = "x"; // c\n```\n\n- liste `code`\n', { mode });
      const dom = ed.view.contentDOM;
      expect(textOf(dom, KW)).toEqual(["const"]);
      expect(textOf(dom, STR)).toEqual(['"x"']);
      expect(textOf(dom, COM)).toEqual(["// c"]);
      // Police à chasse fixe sur tout le code monté (classe `all`), rien dehors.
      const mono = textOf(dom, allClass).join("");
      expect(mono).toContain("const");
      expect(mono).not.toContain("Titre");
      expect(mono).not.toContain("liste");
    });
  }

  for (const mode of ["markdown", "rich"] as const) {
    it(`mode ${mode} : HTML en ligne et blocs HTML du document jamais colorés comme du code`, async () => {
      await Promise.all([codeLanguages("html")!.load(), codeLanguages("js")!.load()]);
      const ed = make('Texte <u>souligné</u> et <span class="x" style="color:red">rouge</span>.\n\n<div class="a">\n<!-- note -->\n</div>\n\n```html\n<p class="b">x</p>\n```\n', { mode });
      const dom = ed.view.contentDOM;
      // Seul le bloc ```html est coloré (balise, attribut, valeur, police à chasse fixe).
      expect(textOf(dom, TAG)).toEqual(["<", "p", ">", "</", "p", ">"]);
      expect(textOf(dom, STR)).toEqual(['"b"']);
      expect(textOf(dom, COM)).toEqual([]);
      const mono = textOf(dom, allClass).join("");
      expect(mono).toContain("x");
      expect(mono).not.toMatch(/souligné|rouge|span|div|note/);
    });
  }

  it("langage inconnu ou Mermaid : aucune coloration de code", () => {
    const ed = make('```foo\nconst s = "x";\n```\n\n```mermaid\ngraph TD; A-->B\n```\n');
    expect(ed.view.contentDOM.querySelector(`.${KW}, .${STR}`)).toBeNull();
  });

  /** Caractères refusés par Rust (`is_bidi_control` + `is_refused_invisible`, run.rs), lus dans le source. */
  function rustRefused(): Set<number> {
    const src = readFileSync(resolve(process.cwd(), "../src-tauri/src/run.rs"), "utf8");
    const a = src.indexOf("pub fn is_bidi_control");
    // Fin du corps de `is_refused_invisible` (accolade fermante en début de ligne).
    const b = src.indexOf("\n}", src.indexOf("pub fn is_refused_invisible"));
    expect(a).toBeGreaterThan(-1);
    const out = new Set<number>();
    for (const m of src.slice(a, b).matchAll(/'\\u\{([0-9A-Fa-f]+)\}'(?:\.\.='\\u\{([0-9A-Fa-f]+)\}')?/g)) {
      const lo = parseInt(m[1], 16);
      const hi = m[2] ? parseInt(m[2], 16) : lo;
      for (let c = lo; c <= hi; c++) out.add(c);
    }
    return out;
  }

  it("caractères refusés par Rust : même liste, rendus visibles (D10)", () => {
    const refused = rustRefused();
    expect(refused.size).toBe(15);
    for (let c = 0; c <= 0xffff; c++) expect(REFUSED_INVISIBLES.test(String.fromCharCode(c)), c.toString(16)).toBe(refused.has(c));
    for (const c of refused) {
      const ed = make(`a${String.fromCharCode(c)}b`);
      expect(ed.view.contentDOM.querySelectorAll(".cm-specialChar"), c.toString(16)).toHaveLength(1);
      ed.destroy();
      editors.splice(editors.indexOf(ed), 1);
    }
    for (let c = 0x202a; c <= 0x202e; c++) expect(BIDI_CONTROLS.test(String.fromCharCode(c))).toBe(true);
  });

  it("admis, pas forcés à l'affichage : U+200C, U+200D (emoji), U+00AD", () => {
    for (const c of [0x200c, 0x200d, 0xad]) {
      const ed = make(`a${String.fromCharCode(c)}b`);
      expect(ed.view.contentDOM.querySelectorAll(".cm-specialChar"), c.toString(16)).toHaveLength(0);
      ed.destroy();
      editors.splice(editors.indexOf(ed), 1);
    }
  });
});

