// @vitest-environment jsdom
// Audit des arbres imbriqués (1.3.0, lot 1, plan §3.4) : avec
// `codeLanguages`, Lezer monte l'arbre du langage dans le `CodeText` des
// blocs (montage « overlay », comme le HTML déjà monté par lang-markdown).
// `iterate`, `getChildren`, `firstChild` et `resolve` ne traversent pas ces
// montages ; seul `resolveInner` y entre, et le code de l'éditeur ne s'en sert
// pas. Vérifié ici de bout en bout : un document dont les blocs ont un
// langage CHARGÉ se comporte exactement comme le même document avec un
// langage inconnu (même longueur d'info, donc mêmes positions) : nœuds vus,
// rendu riche, formats refusés, tableaux et Mermaid.
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import { cursorState, inCodeOrHtml, toggleInline } from "../markdown/format";
import { fencedCodeAt, inlineElements } from "../markdown/inline";
import { codeLanguages } from "../markdown/code/languages";
import { findMermaidBlocks } from "../markdown/mermaid/blocks";
import { findTables, tableSpans } from "../markdown/table/blocks";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const WITH = String.raw`Avant \*x\* &amp; **gras** <u>s</u>

${"```"}js
const s = "a\nb"; // x
let h = "<!-- y -->"; /* &amp; \* **z** */
${"```"}

${"```"}html
<!-- y --> <p class="c">&amp; \* **z**</p>
${"```"}

| a | b |
|---|---|
| 1 | 2 |

${"```"}mermaid
graph TD; A-->B
${"```"}

Après
`;
/** Même document, langages inconnus de même longueur : aucun montage. */
const WITHOUT = WITH.replace("```js", "```zz").replace("```html", "```zzzz");
const swap = (s: string) => s.replace("```js", "```zz").replace("```html", "```zzzz");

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

const state = (ed: MarkdownEditor) => ed.view.state;
const jsLine = (s: EditorState) => s.doc.line(4); // const s = "a\nb"; // x
const htmlLine = (s: EditorState) => s.doc.line(9); // <!-- y --> <p …>

beforeAll(async () => {
  // Langages chargés d'avance : l'analyse les monte aussitôt.
  await Promise.all([codeLanguages("js")!.load(), codeLanguages("html")!.load()]);
});

describe("arbres imbriqués : montage effectif", () => {
  it("resolveInner entre dans le code js / html chargé, pas dans le même bloc sans langage", () => {
    const a = state(make(WITH));
    const b = state(make(WITHOUT));
    const inJs = (s: EditorState) => syntaxTree(s).resolveInner(jsLine(s).from + 11, 1).name;
    expect(inJs(a)).toBe("String");
    expect(inJs(b)).toBe("CodeText");
    const comment = (s: EditorState) => syntaxTree(s).resolveInner(htmlLine(s).from + 2, 1).name;
    expect(comment(a)).toBe("Comment");
    expect(comment(b)).toBe("CodeText");
  });
});

describe("arbres imbriqués : parcours du code de l'éditeur inchangés", () => {
  it("iterate (format, inline, livePreview, tableaux, Mermaid) : mêmes nœuds", () => {
    const names = (s: EditorState) => {
      const out: string[] = [];
      syntaxTree(s).iterate({ enter: (n) => void out.push(`${n.name}@${n.from}-${n.to}`) });
      return out;
    };
    const a = names(state(make(WITH)));
    expect(a).toEqual(names(state(make(WITHOUT))));
    // Aucun nœud js / html dans le parcours : ni `String`, ni `Comment` du HTML imbriqué.
    expect(a.some((n) => /^(String|LineComment|BlockComment|VariableDefinition)@/.test(n))).toBe(false);
  });

  it("resolve et remontée des parents (inCodeOrHtml, blockAt, linkBubble, richEdit) : mêmes chaînes à chaque position", () => {
    const a = state(make(WITH));
    const b = state(make(WITHOUT));
    const chain = (s: EditorState, p: number) => {
      const out: string[] = [];
      for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolve"]> | null = syntaxTree(s).resolve(p, 1); n; n = n.parent) out.push(n.name);
      return out.join("<");
    };
    for (let p = 0; p <= a.doc.length; p++) expect(chain(a, p), `position ${p}`).toBe(chain(b, p));
  });

  it("éléments en ligne, blocs de code, tableaux et Mermaid : identiques", () => {
    const a = state(make(WITH));
    const b = state(make(WITHOUT));
    expect(inlineElements(a, 0, a.doc.length)).toEqual(inlineElements(b, 0, b.doc.length));
    // Bornes seulement : le texte de la ligne d'ouverture diffère (```js / ```zz).
    const fence = (s: EditorState) => {
      const f = fencedCodeAt(s, jsLine(s).from)!;
      return [f.from, f.to, f.openLine.from, f.closeLine?.from];
    };
    expect(fence(a)).toEqual(fence(b));
    expect(findTables(a)).toEqual(findTables(b));
    expect(findTables(a)).toHaveLength(1);
    expect(tableSpans(a)).toEqual(tableSpans(b));
    expect(findMermaidBlocks(a).map((m) => [m.from, m.to])).toEqual(findMermaidBlocks(b).map((m) => [m.from, m.to]));
    expect(findMermaidBlocks(a)).toHaveLength(1);
  });

  it("mise en forme dans le bloc : refusée comme avant (Ctrl+B, état du curseur)", () => {
    const a = state(make(WITH));
    const b = state(make(WITHOUT));
    for (const line of [jsLine, htmlLine, (s: EditorState) => s.doc.line(5)]) {
      const la = line(a);
      const lb = line(b);
      for (const [from, to] of [[2, 7], [0, la.length], [4, 4]]) {
        const sa = a.update({ selection: EditorSelection.range(la.from + from, la.from + to) }).state;
        const sb = b.update({ selection: EditorSelection.range(lb.from + from, lb.from + to) }).state;
        expect(inCodeOrHtml(sa)).toBe(true);
        expect(cursorState(sa)).toEqual(cursorState(sb));
        for (const fmt of ["bold", "italic", "code", "highlight", "underline"] as const) {
          const ra = sa.update(toggleInline(sa, fmt)).state.doc.toString();
          const rb = sb.update(toggleInline(sb, fmt)).state.doc.toString();
          expect(swap(ra), `${fmt} ${from}-${to}`).toBe(rb);
        }
      }
    }
  });
});

describe("arbres imbriqués : rendu riche inchangé", () => {
  it("aucune marque cachée dans le bloc ; même texte affiché, mêmes lignes de bloc de code", () => {
    const a = make(WITH);
    const b = make(WITHOUT);
    const dom = (ed: MarkdownEditor) => ed.view.contentDOM;
    const shown = (ed: MarkdownEditor) => (dom(ed).textContent ?? "").replace("```js", "").replace("```html", "");
    // Curseur hors des blocs (début) : clôtures cachées dans les deux cas.
    expect(shown(a)).toBe((dom(b).textContent ?? "").replace("```zzzz", "").replace("```zz", ""));
    // Contenu des blocs affiché tel quel : barre oblique, entité, commentaire HTML, `**`.
    const text = dom(a).textContent ?? "";
    expect(text).toContain(String.raw`const s = "a\nb"; // x`);
    expect(text).toContain(String.raw`let h = "<!-- y -->"; /* &amp; \* **z** */`);
    expect(text).toContain(String.raw`<!-- y --> <p class="c">&amp; \* **z**</p>`);
    expect(dom(a).querySelectorAll(".cm-md-codeblock").length).toBe(dom(b).querySelectorAll(".cm-md-codeblock").length);
    expect(dom(a).querySelectorAll(".cm-md-codeblock").length).toBeGreaterThanOrEqual(7);
    // Hors des blocs, l'échappement reste caché (`\*x\*` affiché `*x*`).
    expect(text.startsWith("Avant *x*")).toBe(true);
  });

  it("mode Markdown : même texte (rien de caché, coloration seulement)", () => {
    const a = make(WITH, { mode: "markdown" });
    const b = make(WITHOUT, { mode: "markdown" });
    expect(swap(a.view.contentDOM.textContent ?? "")).toBe(b.view.contentDOM.textContent ?? "");
  });
});
