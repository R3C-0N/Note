// Opérations pures sur les blocs clôturés (1.3.0, lot 4, code/fence.ts) :
// lecture du bloc sous une position, contenu sans clôtures ni indentation,
// changement du langage écrit dans la clôture (une transaction, un Ctrl+Z).
import { history, redo, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, type Transaction } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { type CodeFence, fenceAt, fenceCode, setFenceLanguage } from "../markdown/code/fence";

function st(doc: string, withHistory = false) {
  const s = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), withHistory ? history() : []] });
  ensureSyntaxTree(s, s.doc.length, 5000);
  return s;
}
const at = (s: EditorState, needle: string) => fenceAt(s, s.doc.toString().indexOf(needle));
const code = (doc: string, needle: string) => {
  const s = st(doc);
  return fenceCode(s, at(s, needle)!);
};

describe("fenceAt", () => {
  it("``` et ~~~, clôture de 4+, info à plusieurs mots", () => {
    const s = st('Avant\n\n````python title="x" k\nprint(1)\n````\n\n~~~ js\nx\n~~~\n');
    const f = at(s, "print")!;
    expect(f.marker).toBe("````");
    expect(f.info).toBe('python title="x" k');
    expect(f.lang?.id).toBe("python");
    expect(s.doc.sliceString(f.langWord!.from, f.langWord!.to)).toBe("python");
    expect(s.doc.sliceString(f.from, f.to)).toBe('````python title="x" k\nprint(1)\n````');
    const g = at(s, "x\n~~~")!;
    expect(g.marker).toBe("~~~");
    expect(g.lang?.id).toBe("javascript");
  });

  it("sans langage, inconnu, bloc non fermé", () => {
    const s = st("```\na\n```\n\n```foo\nb\n```\n\n```sh\nc\nd");
    const plain = at(s, "a\n")!;
    expect(plain.langWord).toBeNull();
    expect(plain.lang).toBeNull();
    const foo = at(s, "b\n")!;
    expect(foo.lang).toBeNull();
    expect(s.doc.sliceString(foo.langWord!.from, foo.langWord!.to)).toBe("foo");
    const open = at(s, "c\n")!;
    expect(open.closeLine).toBeNull();
    expect(fenceCode(s, open)).toBe("c\nd");
  });

  it("null : hors bloc, bloc indenté, bloc Mermaid", () => {
    const s = st("Texte\n\n    indenté\n\n```mermaid\ngraph TD\n```\n");
    expect(at(s, "Texte")).toBeNull();
    expect(at(s, "indenté")).toBeNull();
    expect(at(s, "graph")).toBeNull();
  });

  it("curseur sur les clôtures : même bloc", () => {
    const s = st("```js\nx\n```\n");
    expect(fenceAt(s, 0)?.lang?.id).toBe("javascript");
    expect(fenceAt(s, s.doc.toString().lastIndexOf("```") + 3)?.lang?.id).toBe("javascript");
  });
});

describe("fenceCode", () => {
  it("contenu sans clôtures ; bloc vide", () => {
    expect(code("```js\nconst a = 1;\n\nreturn a;\n```\n", "const")).toBe("const a = 1;\n\nreturn a;");
    expect(code("```js\n```\n", "```js")).toBe("");
  });

  it("bloc indenté de 2 : au plus 2 espaces retirés par ligne", () => {
    expect(code("  ```py\n  if x:\n      y\n z\n  ```\n", "if x")).toBe("if x:\n    y\nz");
  });

  it("bloc dans une liste : indentation de l'élément retirée", () => {
    expect(code("- élément\n\n  ```sh\n  echo 1\n    echo 2\n  ```\n", "echo 1")).toBe("echo 1\n  echo 2");
  });

  it("bloc dans une citation : préfixe > retiré", () => {
    expect(code("> ```js\n> a\n> > b\n> ```\n", "a\n")).toBe("a\n> b");
  });
});

describe("setFenceLanguage", () => {
  const apply = (doc: string, needle: string, id: string | null) => {
    const s = st(doc);
    const spec = setFenceLanguage(s, at(s, needle)!, id);
    return spec ? s.update(spec).state.doc.toString() : null;
  };

  it("remplace le premier mot seulement ; garde marqueur et reste de l'info", () => {
    expect(apply('````py title="x"\nx\n````\n', "x\n", "powershell")).toBe('````powershell title="x"\nx\n````\n');
    expect(apply("~~~ foo\nx\n~~~\n", "x\n", "csharp")).toBe("~~~ csharp\nx\n~~~\n");
  });

  it("ajoute après le marqueur ; retire avec l'espace qui suit", () => {
    expect(apply("```\nx\n```\n", "x\n", "python")).toBe("```python\nx\n```\n");
    expect(apply('```js title="a"\nx\n```\n', "x\n", null)).toBe('```title="a"\nx\n```\n');
    expect(apply("```sh\nx\n```\n", "x\n", null)).toBe("```\nx\n```\n");
  });

  it("même langage (alias compris) ou déjà sans langage : rien", () => {
    expect(apply("```py\nx\n```\n", "x\n", "python")).toBeNull();
    expect(apply("```\nx\n```\n", "x\n", null)).toBeNull();
  });

  it("une transaction input.codelang, annulée par un seul Ctrl+Z ; curseur en place", () => {
    let s = st("```js\nabc\n```\n", true);
    s = s.update({ changes: { from: 9, insert: "d" }, selection: { anchor: 10 } }).state; // frappe avant
    const pos = s.doc.toString().indexOf("bc");
    s = s.update({ selection: { anchor: pos } }).state;
    const spec = setFenceLanguage(s, fenceAt(s, pos) as CodeFence, "typescript")!;
    const tr: Transaction = s.update(spec);
    expect(tr.isUserEvent("input.codelang")).toBe(true);
    s = tr.state;
    expect(s.doc.toString()).toBe("```typescript\nabcd\n```\n");
    expect(s.sliceDoc(s.selection.main.head, s.selection.main.head + 2)).toBe("bc");
    let after: EditorState = s;
    undo({ state: s, dispatch: (t) => (after = t.state) });
    expect(after.doc.toString()).toBe("```js\nabcd\n```\n");
    redo({ state: after, dispatch: (t) => (after = t.state) });
    expect(after.doc.toString()).toBe("```typescript\nabcd\n```\n");
  });
});
