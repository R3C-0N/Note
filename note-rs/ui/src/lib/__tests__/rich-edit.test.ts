// @vitest-environment jsdom
// Édition directe en mode « Richtext » : marques toujours cachées et atomiques,
// Retour arrière / Suppr / Entrée autour des marques, formats en attente.
import { cursorCharLeft, cursorCharRight } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState, StateEffect } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import * as inlineModule from "../markdown/inline";
import { inlineElements } from "../markdown/inline";
import { insertPending, pendingAt } from "../markdown/richEdit";

// jsdom n'a pas la géométrie des Range : CodeMirror mesure le texte dans un
// requestAnimationFrame qui peut tomber pendant (ou juste après) un test chargé
// (« textRange(...).getClientRects is not a function »). Rectangles vides.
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
  const changes: string[] = [];
  const ed = new MarkdownEditor(parent, {
    doc,
    mode: "rich",
    spellcheck: true,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: (t) => void changes.push(t),
    onOpenLink: () => {},
    onSelection: () => {},
    onCommentClick: () => {},
    ...extra,
  });
  editors.push(ed);
  // Sous charge (fichiers en parallèle), l'analyse initiale, bornée dans le
  // temps, peut s'arrêter avant la fin : préfixes de bloc non reconnus, marques
  // visibles, curseur qui ne les saute pas. Analyse complète d'abord (comme
  // `parsed` dans markdown.test.ts) ; transaction vide : décorations à jour.
  if (ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 10_000) !== syntaxTree(ed.view.state)) ed.view.dispatch({});
  return { ed, view: ed.view, changes };
}

const at = (view: EditorView, pos: number, head = pos) => view.dispatch({ selection: { anchor: pos, head } });
const head = (view: EditorView) => view.state.selection.main.head;
const key = (view: EditorView, k: string) => runScopeHandlers(view, new KeyboardEvent("keydown", { key: k }), "editor");
/** Frappe comme l'`inputHandler` de CodeMirror : formats en attente, sinon insertion « input.type ». */
function type(view: EditorView, text: string) {
  const r = view.state.selection.main;
  if (insertPending(view, r.from, r.to, text)) return;
  view.dispatch({ changes: { from: r.from, to: r.to, insert: text }, selection: { anchor: r.from + text.length }, userEvent: "input.type" });
}
const shown = (view: EditorView) => view.contentDOM.textContent ?? "";

describe("marques toujours cachées en mode Richtext", () => {
  const DOC = "Un **gras** et [[Note|alias]] et [lien](a.md)\n# Titre\n> cite\n- puce\n- [ ] tâche\n1. un";

  it("le curseur dans un format, un lien, un titre ne réaffiche aucune syntaxe", () => {
    const { view } = make(DOC);
    view.focus();
    for (const word of ["gras", "alias", "lien", "Titre", "cite", "puce", "tâche"]) {
      at(view, DOC.indexOf(word) + 2);
      const t = shown(view);
      expect(t, word).not.toContain("**");
      expect(t, word).not.toContain("[[");
      expect(t, word).not.toContain("](a.md)");
      expect(t, word).not.toContain("# ");
      expect(t, word).not.toContain("> ");
      expect(t, word).not.toContain("[ ]");
    }
    expect(view.dom.querySelectorAll(".cm-task-box").length).toBe(1);
    expect(view.dom.querySelectorAll(".cm-bullet").length).toBe(1);
  });

  it("les marques sont des plages atomiques : le curseur les saute", () => {
    const { view } = make("a **gras** b");
    const ranges: [number, number][] = [];
    for (const f of view.state.facet(EditorView.atomicRanges)) f(view).between(0, view.state.doc.length, (a, b) => void ranges.push([a, b]));
    expect(ranges).toEqual(expect.arrayContaining([[2, 4], [8, 10]]));
    at(view, 8); // fin de « gras », avant `**`
    cursorCharRight(view);
    expect(head(view)).toBe(10);
    cursorCharLeft(view);
    expect(head(view)).toBe(8);
  });

  it("mode Markdown : syntaxe brute, aucune plage atomique ni comportement spécial", () => {
    const { ed, view } = make("a **gras** b");
    ed.setOptions({ ...{ doc: "", spellcheck: true, lang: "fr-FR", onChange() {}, onOpenLink() {}, onSelection() {}, onCommentClick() {} }, mode: "markdown" });
    expect(shown(view)).toContain("**gras**");
    let n = 0;
    for (const f of view.state.facet(EditorView.atomicRanges)) f(view).between(0, 12, () => void n++);
    expect(n).toBe(0);
    at(view, 10);
    key(view, "Backspace");
    expect(ed.text).toBe("a **gras* b");
  });

  it("clôtures ``` cachées hors du bloc, visibles quand le curseur y entre", () => {
    const doc = "texte\n```js\ncode\n```\nfin";
    const { ed, view } = make(doc);
    view.focus();
    at(view, 0);
    expect(shown(view)).not.toContain("```");
    at(view, doc.indexOf("code") + 1);
    expect(shown(view)).toContain("```js");
    at(view, doc.length);
    expect(shown(view)).not.toContain("```");
    expect(ed.text).toBe(doc);
  });

  it("aucune réécriture sans frappe (curseur promené partout, focus, bascules)", () => {
    const doc = "# T\n\n**a** *b* ~~c~~ ==d== `e` [[f]] [g](h)\n- [x] i\n> j\n\n```\nk\n```\n---\n";
    const { ed, view, changes } = make(doc);
    view.focus();
    for (let p = 0; p <= doc.length; p++) at(view, p);
    expect(ed.text).toBe(doc);
    expect(changes).toEqual([]);
  });
});

describe("curseur jamais avant un préfixe caché", () => {
  it("début de ligne d'un titre ⇒ début du contenu ; flèche gauche ⇒ ligne précédente", () => {
    const doc = "avant\n# Titre";
    const { view } = make(doc);
    at(view, 6);
    expect(head(view)).toBe(8);
    cursorCharLeft(view);
    expect(head(view)).toBe(5);
    cursorCharRight(view);
    expect(head(view)).toBe(8);
  });
  it("tâche et citation imbriquée", () => {
    const { view } = make("- [ ] tâche\n> - x");
    at(view, 0);
    expect(head(view)).toBe(6);
    at(view, 12);
    expect(head(view)).toBe(16);
  });
});

describe("Retour arrière et Suppr sautent les marques", () => {
  it("après `**` : efface la dernière lettre du gras, curseur dans le gras", () => {
    const { ed, view, changes } = make("a **gras** b");
    at(view, 10);
    expect(key(view, "Backspace")).toBe(true);
    expect(ed.text).toBe("a **gra** b");
    expect(head(view)).toBe(7);
    type(view, "X");
    expect(ed.text).toBe("a **graX** b");
    expect(changes).toEqual(["a **gra** b", "a **graX** b"]);
  });

  it("dernier caractère d'un format effacé ⇒ marques retirées", () => {
    const { ed, view } = make("a **x** b");
    at(view, 5);
    key(view, "Backspace");
    expect(ed.text).toBe("a  b");
    expect(head(view)).toBe(2);
  });

  it("Suppr devant `**` : efface le caractère suivant, curseur inchangé", () => {
    const { ed, view } = make("a **gras** b");
    at(view, 8);
    key(view, "Delete");
    expect(ed.text).toBe("a **gras**b");
    expect(head(view)).toBe(8);
  });

  it("lien wiki et lien : la queue cachée `](url)` est sautée", () => {
    const { ed, view } = make("[[Note]] et [lien](a.md)!");
    at(view, "[[Note]] et [lien](a.md)".length);
    key(view, "Backspace");
    expect(ed.text).toBe("[[Note]] et [lie](a.md)!");
    at(view, 8);
    key(view, "Backspace");
    expect(ed.text).toBe("[[Not]] et [lie](a.md)!");
  });

  it("début du contenu : retire le préfixe (titre, tâche, puce de citation)", () => {
    const h = make("# Titre");
    at(h.view, 2);
    key(h.view, "Backspace");
    expect(h.ed.text).toBe("Titre");
    expect(head(h.view)).toBe(0);
    const t = make("- [ ] tâche");
    at(t.view, 6);
    key(t.view, "Backspace");
    expect(t.ed.text).toBe("tâche");
    const q = make("> - x");
    at(q.view, 4);
    key(q.view, "Backspace");
    expect(q.ed.text).toBe("> x");
    const b = make("# **gras**");
    at(b.view, 4);
    key(b.view, "Backspace");
    expect(b.ed.text).toBe("**gras**");
  });

  it("Suppr en fin de ligne : fusionne la ligne suivante sans son préfixe", () => {
    const { ed, view } = make("abc\n# Titre");
    at(view, 3);
    key(view, "Delete");
    expect(ed.text).toBe("abcTitre");
    const l = make("**abc**\n- puce");
    at(l.view, 5);
    key(l.view, "Delete");
    expect(l.ed.text).toBe("**abc**puce");
  });

  it("sélection à cheval sur un format : les marques restent en paire", () => {
    const { ed, view } = make("a **gras** b");
    at(view, 6, 11);
    key(view, "Backspace");
    expect(ed.text).toBe("a **gr**b");
    expect(head(view)).toBe(6);
    const t = make("a **gras** b");
    at(t.view, 1, 6);
    type(t.view, "Z");
    expect(t.ed.text).toBe("aZ**as** b");
  });

  it("sélection de tout le contenu puis frappe : le texte tapé garde le format", () => {
    const { ed, view } = make("a **gras** b");
    at(view, 4, 8);
    type(view, "neuf");
    expect(ed.text).toBe("a **neuf** b");
  });
});

describe("espaces en bord de format", () => {
  it("espace tapée en fin de gras ⇒ hors des marques ; la frappe suivante rejoint le gras", () => {
    const { ed, view } = make("a **gras** b");
    at(view, 8);
    type(view, " ");
    expect(ed.text).toBe("a **gras**  b");
    expect(head(view)).toBe(11);
    type(view, "x");
    expect(ed.text).toBe("a **gras x** b");
    expect(head(view)).toBe(10);
    expect(inlineElements(view.state, 0, ed.text.length).map((e) => e.kind)).toEqual(["bold"]);
  });
  it("espace en début de contenu ⇒ avant les marques ; contenu réduit à des espaces ⇒ marques retirées", () => {
    const { ed, view } = make("**x**");
    at(view, 2);
    type(view, " ");
    expect(ed.text).toBe(" **x**");
    const e = make("a ~~x~~ b");
    at(e.view, 4, 5);
    type(e.view, " ");
    expect(e.ed.text).toBe("a   b");
  });
  it("code et souligné ne sont pas concernés", () => {
    const { ed, view } = make("`a` <u>b</u>");
    at(view, 2);
    type(view, " ");
    expect(ed.text).toBe("`a ` <u>b</u>");
  });
});

describe("formats en attente (sélection vide)", () => {
  it("Ctrl+B puis frappe ⇒ **texte** avec le curseur à l'intérieur", () => {
    const { ed, view, changes } = make("a b");
    at(view, 2);
    ed.format("bold");
    expect(ed.text).toBe("a b");
    expect(changes).toEqual([]);
    expect(pendingAt(view.state).map((f) => f.kind)).toEqual(["bold"]);
    type(view, "x");
    expect(ed.text).toBe("a **x**b");
    expect(head(view)).toBe(5);
    type(view, "y");
    expect(ed.text).toBe("a **xy**b");
    expect(shown(view)).toBe("a xyb");
  });
  it("deux formats en attente, puis rebascule de l'un (retiré de l'attente)", () => {
    const { ed, view } = make("");
    ed.format("bold");
    ed.format("italic");
    ed.format("strike");
    ed.format("strike");
    expect(pendingAt(view.state).map((f) => f.kind)).toEqual(["bold", "italic"]);
    type(view, "x");
    expect(ed.text).toBe("***x***");
    expect(head(view)).toBe(4);
  });
  it("espace tapée d'abord : écrite hors des marques, l'attente continue", () => {
    const { ed, view } = make("a");
    at(view, 1);
    ed.format("italic");
    type(view, " ");
    type(view, "b");
    expect(ed.text).toBe("a *b*");
  });
  it("déplacer le curseur annule l'attente", () => {
    const { ed, view } = make("abc");
    at(view, 1);
    ed.format("bold");
    at(view, 2);
    expect(pendingAt(view.state)).toEqual([]);
    type(view, "x");
    expect(ed.text).toBe("abxc");
  });
  it("dans un gras : bord ⇒ sort du gras ; milieu ⇒ interrompt le gras pour la frappe", () => {
    const { ed, view } = make("**abcd**");
    at(view, 6);
    ed.format("bold");
    expect(head(view)).toBe(8);
    expect(ed.text).toBe("**abcd**");
    ed.format("bold"); // juste après le gras : y rentre
    expect(head(view)).toBe(6);
    at(view, 4);
    ed.format("bold");
    type(view, "x");
    expect(ed.text).toBe("**ab**x**cd**");
    expect(head(view)).toBe(7);
    expect(inlineElements(view.state, 0, ed.text.length).map((e) => e.kind)).toEqual(["bold", "bold"]);
  });
});

describe("Entrée", () => {
  it("début d'un titre ⇒ ligne vide au-dessus, le titre reste un titre", () => {
    const { ed, view } = make("# Titre");
    at(view, 2);
    key(view, "Enter");
    expect(ed.text).toBe("\n# Titre");
    expect(head(view)).toBe(3);
  });
  it("fin de gras en fin de ligne ⇒ coupe après les marques", () => {
    const { ed, view } = make("a **gras**");
    at(view, 8);
    key(view, "Enter");
    expect(ed.text).toBe("a **gras**\n");
  });
  it("liste : la puce suivante est créée (continuation Markdown)", () => {
    const { ed, view } = make("- un");
    at(view, 4);
    key(view, "Enter");
    expect(ed.text).toBe("- un\n- ");
    expect(head(view)).toBe(7);
  });
});

describe("souligné, couleur et état au curseur (lot 2)", () => {
  it("<u> et <span style=\"color:…\"> : balises cachées (atomiques), texte souligné / coloré", () => {
    const doc = 'a <u>sou</u> <span style="color:#c2413b">rouge</span> b';
    const { ed, view } = make(doc);
    view.focus();
    at(view, doc.indexOf("sou") + 1);
    expect(shown(view)).toBe("a sou rouge b");
    expect(view.dom.querySelector(".cm-md-u")?.textContent).toBe("sou");
    const c = view.dom.querySelector<HTMLElement>(".cm-md-color");
    expect(c?.textContent).toBe("rouge");
    expect(c?.style.color).not.toBe("");
    expect(ed.text).toBe(doc);
    at(view, doc.indexOf("</u>"));
    cursorCharRight(view);
    expect(head(view)).toBe(doc.indexOf("</u>") + 4);
  });
  it("mode Markdown : HTML brut visible", () => {
    const { ed, view } = make("<u>x</u>", { mode: "markdown" });
    expect(shown(view)).toBe("<u>x</u>");
    expect(ed.text).toBe("<u>x</u>");
  });
  it("onCursor : publié à la création et à chaque déplacement (sélection vide comprise), sans doublon", () => {
    const seen: string[] = [];
    const { ed, view } = make("# Titre\n- **gras**", { onCursor: (s) => void seen.push(`${s.block}/${s.list}/${s.marks.bold}`) });
    expect(seen).toEqual(["h1/null/false"]);
    at(view, 13);
    expect(seen.at(-1)).toBe("paragraph/bullet/true");
    const n = seen.length;
    at(view, 14);
    expect(seen.length).toBe(n);
    at(view, 2);
    ed.format("italic"); // en attente : publié aussi
    expect(ed.cursorState().marks.italic).toBe(true);
  });
  it("block(), color(), rule(), line(\"ordered\") : commandes de la barre d'outils", () => {
    const { ed, view, changes } = make("texte");
    at(view, 2);
    ed.block("h2");
    expect(ed.text).toBe("## texte");
    ed.line("ordered");
    expect(ed.text).toBe("1. texte");
    at(view, 3, 8);
    ed.color("red");
    expect(ed.text).toBe('1. <span style="color:red">texte</span>');
    ed.rule();
    expect(ed.text).toBe('1. <span style="color:red">texte</span>\n\n---\n');
    expect(changes.length).toBe(4);
  });
});

describe("bulle de lien (lot 3)", () => {
  const bubble = (view: EditorView) => view.dom.querySelector<HTMLElement>(".cm-link-bubble");
  const input = (view: EditorView) => bubble(view)!.querySelector<HTMLInputElement>("input")!;
  const enter = (el: HTMLElement) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  const btn = (view: EditorView, act: string) => bubble(view)!.querySelector<HTMLButtonElement>(`[data-act="${act}"]`)!;

  it("curseur dans un lien ⇒ bulle avec l'adresse ; hors du lien ⇒ pas de bulle", () => {
    const doc = "Voir [la spec](<Docs/Spec v2.md>) et [[Note App|l'app]].";
    const { view } = make(doc);
    view.focus(); // bulle montrée seulement éditeur focalisé
    at(view, 1);
    expect(bubble(view)).toBeNull();
    at(view, doc.indexOf("spec"));
    expect(input(view).value).toBe("Docs/Spec v2.md");
    at(view, doc.indexOf("l'app") + 1);
    expect(input(view).value).toBe("Note App");
    expect(input(view).placeholder).toBe("Page liée");
  });

  it("modifier l'adresse (Entrée) : seule l'URL change ; espace ⇒ <…>", () => {
    const doc = "Voir [la spec](a.md) fin";
    const { ed, view, changes } = make(doc);
    view.focus();
    at(view, doc.indexOf("spec"));
    input(view).value = "Docs/Autre page.md";
    enter(input(view));
    expect(ed.text).toBe("Voir [la spec](<Docs/Autre page.md>) fin");
    expect(changes).toHaveLength(1);
    expect(shown(view)).toBe("Voir la spec fin");
  });

  it("lien wiki : changer la cible garde le texte affiché en alias", () => {
    const { ed, view } = make("[[Note App]] et [[A|alias]]");
    view.focus();
    at(view, 3);
    input(view).value = "Autre";
    enter(input(view));
    expect(ed.text).toBe("[[Autre|Note App]] et [[A|alias]]");
    at(view, ed.text.indexOf("alias") + 1);
    input(view).value = "B";
    enter(input(view));
    expect(ed.text).toBe("[[Autre|Note App]] et [[B|alias]]");
  });

  it("Retirer : le texte reste, la syntaxe du lien part ; Ouvrir : onOpenLink", () => {
    const opened: string[] = [];
    const { ed, view } = make("a [b](c.md) d", { onOpenLink: (raw, kind) => void opened.push(`${kind}:${raw}`) });
    view.focus();
    at(view, 3);
    btn(view, "open").click();
    expect(opened).toEqual(["markdown:c.md"]);
    btn(view, "unlink").click();
    expect(ed.text).toBe("a b d");
    expect(bubble(view)).toBeNull();
  });

  it("link() : crée [sélection]() et la bulle s'ouvre, champ d'adresse focalisé", () => {
    const { ed, view } = make("un mot");
    at(view, 3, 6);
    ed.link();
    expect(ed.text).toBe("un [mot]()");
    expect(bubble(view)).not.toBeNull();
    expect(document.activeElement).toBe(input(view));
    input(view).value = "https://exemple.fr";
    enter(input(view));
    expect(ed.text).toBe("un [mot](https://exemple.fr)");
  });

  it("mode Markdown : pas de bulle", () => {
    const { view } = make("a [b](c.md)", { mode: "markdown" });
    at(view, 3);
    expect(bubble(view)).toBeNull();
  });
});

describe("cases à cocher animées (lot 4)", () => {
  const press = (el: Element) => {
    const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    el.dispatchEvent(ev);
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    return ev;
  };

  it("case de la maquette : conteneur .cm-task, vraie case, coche SVG ; texte de la tâche dans .cm-task-text", () => {
    const { view } = make("- [ ] Export PDF\n- [x] Recherche");
    const tasks = view.dom.querySelectorAll(".cm-task");
    expect(tasks.length).toBe(2);
    expect(tasks[0].querySelector("input.cm-task-box")).not.toBeNull();
    expect(tasks[0].querySelector("svg.cm-task-tick path")?.getAttribute("d")).toBe("M2.5 6.2l2.3 2.3 4.7-5");
    expect([...view.dom.querySelectorAll(".cm-task-text")].map((e) => e.textContent)).toEqual(["Export PDF", "Recherche"]);
    expect(view.dom.querySelectorAll("input.cm-task-box:checked").length).toBe(1);
  });

  it("clic : un seul caractère change ; même case et même texte (les transitions jouent), ligne marquée faite", () => {
    const { ed, view, changes } = make("- [ ] Export PDF\nfin");
    const box = view.dom.querySelector<HTMLInputElement>("input.cm-task-box")!;
    const text = view.dom.querySelector(".cm-task-text")!;
    expect(press(box).defaultPrevented).toBe(true);
    expect(ed.text).toBe("- [x] Export PDF\nfin");
    expect(changes).toEqual(["- [x] Export PDF\nfin"]);
    expect(view.dom.querySelector("input.cm-task-box")).toBe(box);
    expect(box.checked).toBe(true);
    expect(view.dom.querySelector(".cm-task-text")).toBe(text);
    expect(text.closest(".cm-line")!.classList.contains("cm-md-task-done")).toBe(true);
    press(view.dom.querySelector("svg.cm-task-tick path")!); // clic sur la coche : même effet
    expect(ed.text).toBe("- [ ] Export PDF\nfin");
    expect(box.checked).toBe(false);
  });

  it("thème : coche tracée, barré animé, pression ; pas d'animation si html[data-motion=\"off\"]", () => {
    make("- [ ] a");
    const css = [
      ...[...document.querySelectorAll("style")].map((s) => s.textContent ?? ""),
      ...((document as Document & { adoptedStyleSheets?: CSSStyleSheet[] }).adoptedStyleSheets ?? []).flatMap((s) => [...s.cssRules].map((r) => r.cssText)),
    ].join("\n");
    expect(css).toMatch(/stroke-dashoffset/);
    expect(css).toMatch(/\.22s cubic-bezier\(\.2,\s?\.8,\s?\.2,\s?1\) \.06s/);
    expect(css).toMatch(/background-size \.3s cubic-bezier\(\.2,\s?\.8,\s?\.2,\s?1\) \.12s/);
    expect(css).toMatch(/scale\(\.88\)/);
    expect(css).toMatch(/border-radius:\s?5px/);
    expect(css).toMatch(/html\[data-motion="off"\]/);
  });
});

describe("corrections après relecture (A à G)", () => {
  it("A : ligne vide + Liste numérotée / Puces / Titre puis frappe ⇒ le texte suit le préfixe", () => {
    for (const [fmt, want] of [["ordered", "1. A"], ["bullet", "- A"], ["task", "- [ ] A"], ["quote", "> A"], ["h2", "## A"]] as const) {
      const { ed, view } = make("");
      ed.line(fmt);
      type(view, "A");
      expect(ed.text, fmt).toBe(want);
    }
    const b = make("");
    b.ed.block("h1");
    type(b.view, "A");
    expect(b.ed.text).toBe("# A");
  });

  it("B : « - puce », Entrée, Entrée ⇒ sortie de liste ; Gras puis « G » ⇒ pas de marque de liste", () => {
    const { ed, view } = make("- puce");
    at(view, 6);
    key(view, "Enter");
    expect(ed.text).toBe("- puce\n- ");
    key(view, "Enter");
    expect(ed.text).toBe("- puce\n\n");
    ed.format("bold");
    type(view, "G");
    expect(ed.text).toBe("- puce\n\n**G**");
  });

  it("C : mise en forme sur plusieurs blocs ⇒ une paire par ligne, après le préfixe", () => {
    const { ed, view } = make("# Titre\n\ntexte");
    at(view, 0, ed.text.length);
    ed.color("red");
    expect(ed.text).toBe('# <span style="color:red">Titre</span>\n\n<span style="color:red">texte</span>');
    const u = make("- a\n- b");
    at(u.view, 0, u.ed.text.length);
    u.ed.format("underline");
    expect(u.ed.text).toBe("- <u>a</u>\n- <u>b</u>");
    u.ed.format("underline");
    expect(u.ed.text).toBe("- a\n- b");
    const g = make("> un\n> deux\n```\ncode\n```");
    at(g.view, 0, g.ed.text.length);
    g.ed.format("bold");
    expect(g.ed.text).toBe("> **un**\n> **deux**\n```\ncode\n```");
  });

  it("D : formats en attente puis caractère de marque ⇒ échappé, jamais de marques cassées (voir point 8)", () => {
    for (const [fmt, ch, want] of [["bold", "*", "a **\\***"], ["bold", "\\", "a **\\\\**"], ["italic", "_", "a *\\_*"], ["code", "`", "a `"]] as const) {
      const { ed, view } = make("a ");
      at(view, 2);
      ed.format(fmt);
      type(view, ch);
      expect(ed.text, `${fmt} ${ch}`).toBe(want);
    }
  });

  it("E : taper dans le texte d'un lien ne recrée pas la bulle ni ne lui donne le focus ; perte de focus ⇒ bulle masquée", async () => {
    const { ed, view } = make("Voir [la spec](a.md) fin");
    view.focus();
    at(view, ed.text.indexOf("spec"));
    const b1 = view.dom.querySelector(".cm-link-bubble");
    expect(b1).not.toBeNull();
    type(view, "X");
    type(view, "Y");
    expect(view.dom.querySelector(".cm-link-bubble")).toBe(b1);
    expect(document.activeElement).toBe(view.contentDOM);
    expect(ed.text).toBe("Voir [la XYspec](a.md) fin");
    const out = document.body.appendChild(document.createElement("button"));
    out.focus();
    await new Promise((r) => setTimeout(r, 5));
    expect(view.dom.querySelector(".cm-link-bubble")).toBeNull();
    expect(view.state.selection.main.head).toBe(ed.text.indexOf("spec")); // curseur toujours dans le lien
    view.focus();
    await new Promise((r) => setTimeout(r, 5));
    at(view, ed.text.indexOf("spec")); // jsdom remet la sélection DOM au début au retour du focus
    expect(view.dom.querySelector(".cm-link-bubble")).not.toBeNull();
  });

  it("E : l'adresse saisie est appliquée à la perte de focus du champ ; Échap annule", async () => {
    const { ed, view } = make("un mot");
    at(view, 3, 6);
    ed.link();
    const input = view.dom.querySelector<HTMLInputElement>(".cm-link-input")!;
    expect(document.activeElement).toBe(input);
    input.value = "b.md";
    view.focus(); // le champ perd le focus
    expect(ed.text).toBe("un [mot](b.md)");
    await new Promise((r) => setTimeout(r, 5));
    const again = view.dom.querySelector<HTMLInputElement>(".cm-link-input")!;
    again.focus();
    again.value = "zzz";
    again.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(ed.text).toBe("un [mot](b.md)");
  });

  it("F : Retour arrière / Entrée au début d'une puce imbriquée vide ⇒ désindente d'abord", () => {
    const { ed, view } = make("- a\n  - c");
    at(view, ed.text.length - 1);
    key(view, "Backspace");
    expect(ed.text).toBe("- a\n- c");
    key(view, "Backspace");
    expect(ed.text).toBe("- a\nc");
    const e = make("- a\n  - ");
    at(e.view, e.ed.text.length);
    key(e.view, "Enter");
    expect(e.ed.text).toBe("- a\n- ");
  });

  it("G : éléments en ligne mis en cache par état et bornés dans un très long paragraphe", () => {
    const doc = Array.from({ length: 5000 }, (_, i) => `> ligne **${i}**`).join("\n");
    const { view } = make(doc);
    const pos = doc.indexOf("ligne **2500**");
    const els = inlineElements(view.state, pos, pos);
    expect(inlineElements(view.state, pos, pos)).toBe(els);
    expect(els.length).toBeLessThan(200);
    expect(els.some((e) => doc.slice(e.from, e.to) === "**2500**")).toBe(true);
  });

  it("undo après une correction du filtre (espace sortie des marques) : un seul Ctrl+Z rétablit", async () => {
    const { undo } = await import("@codemirror/commands");
    const { ed, view } = make("a **gras** b");
    at(view, 8);
    type(view, " ");
    expect(ed.text).toBe("a **gras**  b");
    undo(view);
    expect(ed.text).toBe("a **gras** b");
    at(view, 5, 7);
    key(view, "Backspace");
    expect(ed.text).toBe("a **gs** b");
    undo(view);
    expect(ed.text).toBe("a **gras** b");
  });

  it("suggestions : jonction **a** / **b** ; séparateur hors d'un bloc de code ; citation imbriquée ; titre Setext", async () => {
    const j = make("**a**\n**b**");
    at(j.view, 8);
    key(j.view, "Backspace");
    expect(j.ed.text).toBe("**a** **b**");
    const r = make("```\ncode\n```\nfin");
    at(r.view, 5);
    r.ed.rule();
    expect(r.ed.text).toBe("```\ncode\n```\n\n---\n\nfin");
    const { blockAt, setBlock } = await import("../markdown/format");
    const q = make("> > x");
    at(q.view, 5);
    q.ed.block("quote");
    expect(q.ed.text).toBe("> > x");
    const s = make("Titre\n===\n\nfin");
    at(s.view, 2);
    expect(blockAt(s.view.state)).toBe("h1");
    s.view.dispatch(setBlock(s.view.state, "h2"));
    expect(s.ed.text).toBe("## Titre\n\nfin");
  });
});

describe("finition après relecture de 11ad619 (points 1 à 12)", () => {
  const all = (view: EditorView) => at(view, 0, view.state.doc.length);

  it("1 : format / couleur sur plusieurs blocs ⇒ lignes de structure exclues (Setext, séparateur, tableau)", () => {
    const s = make("Titre\n===\ntexte");
    all(s.view);
    s.ed.format("bold");
    expect(s.ed.text).toBe("**Titre**\n===\n**texte**");
    const h = make("a\n\n---\n\nb");
    all(h.view);
    h.ed.format("bold");
    expect(h.ed.text).toBe("**a**\n\n---\n\n**b**");
    const t = make("| a | b |\n|---|---|\n| 1 | 2 |\n\nfin");
    all(t.view);
    t.ed.format("bold");
    expect(t.ed.text).toBe("| a | b |\n|---|---|\n| 1 | 2 |\n\n**fin**");
    const c = make("Titre\r\n---\r\ntexte"); // CRLF conservé
    all(c.view);
    c.ed.color("red");
    expect(c.ed.text).toBe('<span style="color:red">Titre</span>\r\n---\r\n<span style="color:red">texte</span>');
  });

  it("2 : couleur appliquée deux fois puis retirée, segment par segment (paragraphes, liste) ; idem souligné", () => {
    for (const [doc, red, blue] of [
      ["a\n\nb", '<span style="color:red">a</span>\n\n<span style="color:red">b</span>', '<span style="color:blue">a</span>\n\n<span style="color:blue">b</span>'],
      ["- a\n- b", '- <span style="color:red">a</span>\n- <span style="color:red">b</span>', '- <span style="color:blue">a</span>\n- <span style="color:blue">b</span>'],
    ] as const) {
      const { ed, view } = make(doc);
      all(view);
      ed.color("red");
      expect(ed.text, doc).toBe(red);
      ed.color("blue");
      expect(ed.text, doc).toBe(blue);
      ed.color(null);
      expect(ed.text, doc).toBe(doc);
      // Sélection de tout le document (bornes hors des balises) : même résultat.
      all(view);
      ed.color("red");
      all(view);
      ed.color(null);
      expect(ed.text, doc).toBe(doc);
    }
    const u = make("a\n\nb");
    all(u.view);
    u.ed.format("underline");
    expect(u.ed.text).toBe("<u>a</u>\n\n<u>b</u>");
    at(u.view, 3, u.ed.text.length - 4); // de « a » (après <u>) à « b » (avant </u>)
    u.ed.format("underline");
    expect(u.ed.text).toBe("a\n\nb");
  });

  it("3 : balises HTML appariées au-delà de 40 lignes dans un même paragraphe", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `ligne ${i}`);
    const doc = ["<u>debut", ...lines, "fin</u>"].join("\n");
    const { ed, view } = make(doc);
    const pos = doc.indexOf("ligne 50") + 3;
    at(view, pos);
    expect(ed.cursorState().marks.underline).toBe(true);
    ed.format("underline");
    type(view, "x");
    expect(ed.text).toBe(doc.slice(0, pos) + "</u>x<u>" + doc.slice(pos));
    expect(ed.text.split("<u>").length - 1).toBe(2);
  });

  it("4 : titre Setext ⇒ citation / paragraphe : la ligne suivante n'est pas absorbée", () => {
    const q = make("Titre\n---\nx");
    at(q.view, 2);
    q.ed.block("quote");
    expect(q.ed.text).toBe("> Titre\n\nx");
    const p = make("Titre\r\n===\r\nx");
    at(p.view, 2);
    p.ed.block("paragraph");
    expect(p.ed.text).toBe("Titre\r\n\r\nx");
  });

  it("5 : curseur sur le soulignement Setext ⇒ le titre est converti", () => {
    const { ed, view } = make("Titre\n===\n\nfin");
    at(view, 7);
    ed.block("h2");
    expect(ed.text).toBe("## Titre\n\nfin");
  });

  it("6 : Entrée sur une puce vide au milieu ⇒ paragraphe entre deux listes", () => {
    const { ed, view } = make("- a\n- \n- c");
    at(view, 6);
    key(view, "Enter");
    expect(ed.text).toBe("- a\n\n\n- c");
    type(view, "X");
    expect(ed.text).toBe("- a\n\nX\n- c");
    expect(inlineModule.linePrefix(view.state, view.state.doc.line(3)).segs).toEqual([]);
  });

  it("7 : Entrée sur une puce vide dans une citation ⇒ sortie de liste, on reste dans la citation", () => {
    const { ed, view } = make("> - a\n> - ");
    at(view, ed.text.length);
    key(view, "Enter");
    expect(ed.text).toBe("> - a\n>\n> ");
    expect(head(view)).toBe(ed.text.length);
    type(view, "X");
    expect(ed.text).toBe("> - a\n>\n> X");
    expect(inlineModule.linePrefix(view.state, view.state.doc.line(3)).segs.map((s) => s.kind)).toEqual(["quote"]);
  });

  it("8 : format en attente puis caractère de marque ⇒ caractère échappé, le format est gardé", () => {
    for (const ch of ["*", "_", "#", "!", "<", "|", "~", "=", "[", "\\", "`", ">", "]"]) {
      const { ed, view } = make("a ");
      at(view, 2);
      ed.format("bold");
      type(view, ch);
      expect(ed.text, ch).toBe(`a **\\${ch}**`);
      expect(shown(view), ch).toBe(`a ${ch}`);
      expect(inlineElements(view.state, 0, ed.text.length).map((e) => e.kind), ch).toEqual(["bold"]);
      type(view, "c");
      expect(ed.text, ch).toBe(`a **\\${ch}c**`);
    }
    for (const ch of ["-", "(", "$"]) {
      const { ed, view } = make("a ");
      at(view, 2);
      ed.format("bold");
      type(view, ch);
      expect(ed.text, ch).toBe(`a **${ch}**`);
      expect(inlineElements(view.state, 0, ed.text.length).map((e) => e.kind), ch).toEqual(["bold"]);
    }
    // Collé à une lettre : `ab**-**` ne serait pas du gras (CommonMark) ⇒ ponctuation
    // écrite avant les marques (échappée si besoin), le gras commence à la lettre suivante.
    for (const [ch, want] of [["*", "ab\\***c**"], ["-", "ab-**c**"], ["#", "ab\\#**c**"]] as const) {
      const { ed, view } = make("ab");
      at(view, 2);
      ed.format("bold");
      type(view, ch);
      expect(pendingAt(view.state).map((f) => f.kind), ch).toEqual(["bold"]);
      type(view, "c");
      expect(ed.text, ch).toBe(want);
      expect(shown(view), ch).toBe(`ab${ch}c`);
      expect(inlineElements(view.state, 0, ed.text.length).map((e) => e.kind), ch).toEqual(["bold"]);
    }
    // Code : contenu littéral (pas d'échappement) ; « ` » ne peut pas y entrer ⇒ attente abandonnée.
    const c = make("ab");
    at(c.view, 2);
    c.ed.format("code");
    type(c.view, "*");
    expect(c.ed.text).toBe("ab`*`");
    const d = make("ab");
    at(d.view, 2);
    d.ed.format("code");
    type(d.view, "`");
    expect(d.ed.text).toBe("ab`");
  });

  it("8 : caractère échappé : Retour arrière l'efface avec sa barre oblique", () => {
    const { ed, view } = make("a ");
    at(view, 2);
    ed.format("bold");
    type(view, "*");
    type(view, "c");
    expect(ed.text).toBe("a **\\*c**");
    key(view, "Backspace");
    expect(ed.text).toBe("a **\\***");
    key(view, "Backspace");
    expect(ed.text).toBe("a ");
  });

  it("9 : jonction par Retour arrière : espace seulement si les marques se colleraient", () => {
    const u = make("<u>a</u>\n<u>b</u>");
    at(u.view, 12);
    key(u.view, "Backspace");
    expect(u.ed.text).toBe("<u>a</u><u>b</u>");
    const l = make("**a**\n[b](x)");
    at(l.view, 7);
    key(l.view, "Backspace");
    expect(l.ed.text).toBe("**a**[b](x)");
    const s = make("~~a~~\r\n~~b~~");
    at(s.view, 8);
    key(s.view, "Backspace");
    expect(s.ed.text).toBe("~~a~~ ~~b~~");
  });

  it("10 : séparateur : bloc de code jamais fermé ⇒ fermé avant ; lignes vides existantes réutilisées", () => {
    const f = make("```\nx");
    at(f.view, 5);
    f.ed.rule();
    expect(f.ed.text).toBe("```\nx\n```\n\n---\n");
    const p = make("p\n\nfin");
    at(p.view, 1);
    p.ed.rule();
    expect(p.ed.text).toBe("p\n\n---\n\nfin");
    expect(head(p.view)).toBe(7);
    const e = make("p\nfin");
    at(e.view, 1);
    e.ed.rule();
    expect(e.ed.text).toBe("p\n\n---\n\nfin");
  });

  it("11 : multi-curseurs : Retour arrière désindente chaque puce imbriquée", () => {
    const doc = "- a\n  - b\n- c\n  - d";
    const { ed, view } = make(doc);
    const two = EditorSelection.create([EditorSelection.cursor(doc.indexOf("b")), EditorSelection.cursor(doc.indexOf("d"))], 1);
    // L'éditeur n'active pas les sélections multiples : la sélection est ramenée au curseur principal.
    view.dispatch({ selection: two });
    expect(view.state.selection.ranges.length).toBe(1);
    // Si on les active, chaque curseur est traité.
    view.dispatch({ effects: StateEffect.appendConfig.of(EditorState.allowMultipleSelections.of(true)) });
    view.dispatch({ selection: two });
    expect(view.state.selection.ranges.length).toBe(2);
    key(view, "Backspace");
    expect(ed.text).toBe("- a\n- b\n- c\n- d");
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([ed.text.indexOf("b"), ed.text.indexOf("d")]);
  });

  it("12 : clic ou curseur dans un lien : la bulle s'affiche sans prendre le focus", () => {
    const doc = "Voir [la spec](https://exemple.fr) et [b](c.md) fin";
    const { ed, view } = make(doc);
    view.focus();
    at(view, doc.indexOf("spec"));
    expect(view.dom.querySelector(".cm-link-bubble")).not.toBeNull();
    expect(document.activeElement).toBe(view.contentDOM);
    view.dispatch({ selection: { anchor: doc.indexOf("[b]") + 1 }, userEvent: "select.pointer" });
    expect(document.activeElement).toBe(view.contentDOM);
    // Après une ouverture explicite (link()), revenir dans le lien ne redonne pas le focus au champ.
    at(view, doc.indexOf("spec"));
    ed.link();
    expect(document.activeElement).not.toBe(view.contentDOM);
    view.focus();
    at(view, 1);
    at(view, doc.indexOf("spec") + 1);
    expect(document.activeElement).toBe(view.contentDOM);
  });
});

describe("dernière passe après relecture de e99ac72", () => {
  const RED = '<span style="color:red">';
  const BLUE = '<span style="color:blue">';
  const sel = (view: EditorView, text: string, a: string, b: string) => at(view, text.indexOf(a), text.indexOf(b) + b.length);

  it("1 : couleur retirée en entier (couches imbriquées) ; partie d'un span : fermé / rouvert ; span sur deux lignes", () => {
    const n = make(`${RED}${BLUE}a</span></span>\nb`);
    at(n.view, 0, n.view.state.doc.length);
    n.ed.color(null);
    expect(n.ed.text).toBe("a\nb");

    const p = make(`${RED}abcdef</span>`);
    sel(p.view, p.ed.text, "cd", "cd");
    p.ed.color("blue");
    expect(p.ed.text).toBe(`${RED}ab</span>${BLUE}cd</span>${RED}ef</span>`);
    const q = make(`${RED}abcdef</span>`);
    sel(q.view, q.ed.text, "cd", "cd");
    q.ed.color(null);
    expect(q.ed.text).toBe(`${RED}ab</span>cd${RED}ef</span>`);
    expect(q.ed.cursorState().color).toBeNull();

    const l = make(`${RED}ab\ncd</span>`);
    sel(l.view, l.ed.text, "b\nc", "b\nc");
    l.ed.color(null);
    expect(l.ed.text).toBe(`${RED}a</span>b\nc${RED}d</span>`);
    const m = make(`${RED}ab\r\ncd</span>`);
    sel(m.view, m.ed.lfText, "b\nc", "b\nc");
    m.ed.color("blue");
    expect(m.ed.text).toBe(`${RED}a</span>${BLUE}b</span>\r\n${BLUE}c</span>${RED}d</span>`);
  });

  it("2 : souligné retiré sur une partie (fermé / rouvert), sur une ligne ou plusieurs", () => {
    const a = make("<u>abcd</u>");
    sel(a.view, a.ed.text, "b", "c");
    a.ed.format("underline");
    expect(a.ed.text).toBe("<u>a</u>bc<u>d</u>");
    const b = make("<u>ab\ncd</u>");
    sel(b.view, b.ed.text, "b", "c");
    b.ed.format("underline");
    expect(b.ed.text).toBe("<u>a</u>b\nc<u>d</u>");
    const c = make("<u>abc</u>\n<u>def</u>");
    sel(c.view, c.ed.text, "b", "e");
    c.ed.format("underline");
    expect(c.ed.text).toBe("<u>a</u>bc\nde<u>f</u>");
  });

  it("5 : Setext dans une citation, en-tête ---, saut de ligne dur, _ entre deux lettres, clôture de code préfixée", () => {
    const s = make("> Titre\n> ===\n\nfin");
    at(s.view, 3);
    s.ed.block("h2");
    expect(s.ed.text).toBe("## Titre\n\nfin");
    // Le frontmatter n'atteint jamais l'éditeur (retiré par note-core) : `---`
    // en ligne 1 est une règle, le texte qui suit est mis en forme.
    const f = make("---\n\nA\n\nB\n\n---\n\nC");
    at(f.view, 0, f.view.state.doc.length);
    f.ed.format("bold");
    expect(f.ed.text).toBe("---\n\n**A**\n\n**B**\n\n---\n\n**C**");
    const BS = "\\";
    const h = make(`ab${BS}\ncd`); // saut de ligne dur
    at(h.view, 0, h.view.state.doc.length);
    h.ed.format("bold");
    expect(h.ed.text).toBe(`**ab**${BS}\n**cd**`);
    const u = make("a ");
    at(u.view, 2);
    u.ed.format("bold");
    type(u.view, "x_y");
    expect(u.ed.text).toBe("a **x_y**");
    const r = make("> ```\n> x");
    at(r.view, r.ed.text.length);
    r.ed.rule();
    expect(r.ed.text).toBe("> ```\n> x\n> ```\n\n---\n");
    const li = make("- ```\n  x");
    at(li.view, li.ed.text.length);
    li.ed.rule();
    expect(li.ed.text).toBe("- ```\n  x\n  ```\n\n---\n");
  });

  it("5 : échappements déjà dans le fichier : barre oblique cachée, rien réécrit ; Suppr l'efface avec le caractère ; \\ littéral", () => {
    const doc = String.raw`a \* b \\ c`;
    const { ed, view, changes } = make(doc);
    view.focus();
    for (let p = 0; p <= ed.text.length; p++) at(view, p);
    expect(shown(view)).toBe(String.raw`a * b \ c`);
    expect(ed.text).toBe(doc);
    expect(changes).toEqual([]);
    const d = make(String.raw`a\*b`);
    at(d.view, 1);
    key(d.view, "Delete");
    expect(d.ed.text).toBe("ab");
  });
});

describe("souligné et couleur : arbre seulement, sans empilement ni balises croisées", () => {
  const RED = '<span style="color:red">';
  const BLUE = '<span style="color:blue">';
  const sel = (view: EditorView, text: string, a: string, b: string) => at(view, text.indexOf(a), text.indexOf(b) + b.length);
  const all = (view: EditorView) => at(view, 0, view.state.doc.length);
  /** Balises `<u>` / `<span>` bien imbriquées (pile par nom). */
  function nested(text: string): boolean {
    const stack: string[] = [];
    for (const m of text.matchAll(/<(\/?)(u|span)\b[^<>]*>/g)) {
      if (!m[1]) stack.push(m[2]);
      else if (stack.pop() !== m[2]) return false;
    }
    return stack.length === 0;
  }

  it("deux <u> sur une ligne, tout sélectionné : un seul <u>, puis retiré (plus de `A</u> and <u>C`) ; un Ctrl+Z par appui", async () => {
    const { undo } = await import("@codemirror/commands");
    const { ed, view } = make("<u>A</u> and <u>C</u>");
    all(view);
    ed.format("underline");
    expect(ed.text).toBe("<u>A and C</u>");
    ed.format("underline");
    expect(ed.text).toBe("A and C");
    undo(view);
    expect(ed.text).toBe("<u>A and C</u>");
    undo(view);
    expect(ed.text).toBe("<u>A</u> and <u>C</u>");
  });

  it("<u> dans du code ou échappé : jamais pris pour une balise", () => {
    const c = make("`<u>AB</u>`");
    sel(c.view, c.ed.text, "AB", "AB");
    c.ed.format("underline");
    expect(c.ed.text).toBe("`<u>AB</u>`");
    expect(c.changes).toEqual([]);
    const c2 = make("x `<u>AB</u>` y");
    all(c2.view);
    c2.ed.format("underline");
    expect(c2.ed.text).toBe("<u>x `<u>AB</u>` y</u>");
    const e = make(String.raw`\<u>AB</u> CD`);
    sel(e.view, e.ed.text, "AB", "AB");
    e.ed.format("underline");
    // Le `</u>` orphelin du fichier reste tel quel (aucune perte de texte) et
    // n'est apparié à rien : le `<u>` posé se ferme sur le `</u>` posé.
    expect(e.ed.text).toBe(String.raw`\<u><u>AB</u></u> CD`);
    const ue = inlineElements(e.view.state, 0, e.ed.text.length).filter((x) => x.kind === "underline");
    expect(ue.map((x) => e.ed.text.slice(x.open[1], x.close[0]))).toEqual(["AB"]);
    e.ed.format("underline");
    expect(e.ed.text).toBe(String.raw`\<u>AB</u> CD`);
  });

  it("ajout sur un texte qui contient déjà <u>, ou à cheval : un seul <u> sur l'union", () => {
    const a = make("a<u>b</u>c");
    all(a.view);
    a.ed.format("underline");
    expect(a.ed.text).toBe("<u>abc</u>");
    a.ed.format("underline");
    expect(a.ed.text).toBe("abc");
    const p = make("<u>AB</u>CD");
    sel(p.view, p.ed.text, "B", "C");
    p.ed.format("underline");
    expect(p.ed.text).toBe("<u>ABC</u>D");
    const q = make("AB<u>CD</u>");
    sel(q.view, q.ed.text, "B", "C");
    q.ed.format("underline");
    expect(q.ed.text).toBe("A<u>BCD</u>");
    const m = make("a <u>b</u>\nc");
    all(m.view);
    m.ed.format("underline");
    expect(m.ed.text).toBe("<u>a b</u>\n<u>c</u>");
  });

  it("<u> et <span> imbriqués : retrait partiel de l'un ou de l'autre, HTML bien imbriqué", () => {
    const doc = `<u>${RED}ABCD</span></u>`;
    const u = make(doc);
    sel(u.view, u.ed.text, "BC", "BC");
    u.ed.format("underline");
    expect(u.ed.text).toBe(`${RED}<u>A</u>BC<u>D</u></span>`);
    expect(nested(u.ed.text)).toBe(true);
    const c = make(doc);
    sel(c.view, c.ed.text, "BC", "BC");
    c.ed.color(null);
    expect(c.ed.text).toBe(`<u>${RED}A</span>BC${RED}D</span></u>`);
    const b = make(doc);
    sel(b.view, b.ed.text, "BC", "BC");
    b.ed.color("blue");
    expect(b.ed.text).toBe(`<u>${RED}A</span>${BLUE}BC</span>${RED}D</span></u>`);
    const i = make(`${RED}<u>ABCD</u></span>`);
    sel(i.view, i.ed.text, "BC", "BC");
    i.ed.color(null);
    expect(i.ed.text).toBe(`<u>${RED}A</span>BC${RED}D</span></u>`);
    expect(nested(i.ed.text)).toBe(true);
    // Ajout à cheval sur un élément de l'autre type : coupé à sa balise.
    const x = make(`${RED}AB</span>CD`);
    sel(x.view, x.ed.text, "B", "C");
    x.ed.format("underline");
    expect(x.ed.text).toBe(`${RED}A<u>B</u></span><u>C</u>D`);
    const y = make(`A<u>BC</u>D`);
    sel(y.view, y.ed.text, "A", "B");
    y.ed.color("red");
    expect(y.ed.text).toBe(`${RED}A</span><u>${RED}B</span>C</u>D`);
    for (const t of [x.ed.text, y.ed.text]) expect(nested(t), t).toBe(true);
    // Élément de l'autre type entièrement dans la sélection : englobé.
    const z = make(`${RED}a</span><u>b</u>`);
    all(z.view);
    z.ed.format("underline");
    expect(z.ed.text).toBe(`<u>${RED}a</span>b</u>`);
  });

  it("même couleur sur une partie d'un span de même couleur : rien ; spans adjacents de même couleur fusionnés", () => {
    const s = make(`${RED}abcdef</span>`);
    sel(s.view, s.ed.text, "cd", "cd");
    s.ed.color("red");
    expect(s.ed.text).toBe(`${RED}abcdef</span>`);
    expect(s.changes).toEqual([]);
    const m = make(`${RED}ab</span>cd`);
    sel(m.view, m.ed.text, "cd", "cd");
    m.ed.color("red");
    expect(m.ed.text).toBe(`${RED}abcd</span>`);
    const n = make(`${RED}ab</span>${BLUE}cd</span>`);
    sel(n.view, n.ed.text, "cd", "cd");
    n.ed.color("red");
    expect(n.ed.text).toBe(`${RED}abcd</span>`);
  });
});

describe("focus reçu pendant une mise à jour de la vue", () => {
  it("focusin pendant EditorView.update : aucune exception, bulle de lien mise à jour ensuite", async () => {
    const { ViewPlugin } = await import("@codemirror/view");
    const { linkBubble } = await import("../markdown/linkBubble");
    const doc = "a [lien](x.md) b";
    const { view } = make(doc);
    const errors: unknown[] = [];
    const outside = document.body.appendChild(document.createElement("input"));
    let refocus = false;
    // Comme `updateSelection` de CodeMirror : le focus revient pendant la mise à jour.
    const plugin = ViewPlugin.define((v) => ({
      update() {
        if (refocus) {
          refocus = false;
          v.contentDOM.focus();
        }
      },
    }));
    view.dispatch({ effects: StateEffect.appendConfig.of([plugin, EditorView.exceptionSink.of((e) => void errors.push(e))]) });
    view.focus();
    at(view, doc.indexOf("lien") + 2);
    await new Promise((r) => setTimeout(r, 0));
    outside.focus();
    await new Promise((r) => setTimeout(r, 0));
    expect(view.state.field(linkBubble).shown).toBe(false);
    refocus = true;
    at(view, doc.indexOf("lien") + 1);
    await new Promise((r) => setTimeout(r, 0));
    expect(errors.map(String)).toEqual([]);
    expect(view.state.field(linkBubble).shown).toBe(true);
  });
});

describe("souligné et couleur : liens, gras, balises orphelines, barre d'outils", () => {
  const RED = '<span style="color:red">';
  const BLUE = '<span style="color:blue">';
  const all = (view: EditorView) => at(view, 0, view.state.doc.length);
  /** Contenu de chaque élément `kind` reconnu (balises posées bien appariées). */
  const contents = (view: EditorView, kind: "underline" | "color") =>
    inlineElements(view.state, 0, view.state.doc.length)
      .filter((x) => x.kind === kind)
      .map((x) => view.state.doc.sliceString(x.open[1], x.close[0]));
  const count = (text: string, re: RegExp) => text.match(re)?.length ?? 0;

  it("sélection qui coupe un lien, un gras, un lien wiki : balises dedans et dehors, jamais à cheval", () => {
    const l = make("a [lnk](http://x) z");
    at(l.view, 0, 5);
    l.ed.format("underline");
    expect(l.ed.text).toBe("<u>a </u>[<u>ln</u>k](http://x) z");
    expect(contents(l.view, "underline")).toEqual(["a ", "ln"]);
    expect(shown(l.view)).toBe("a lnk z");
    const b = make("ab **cd** ef");
    at(b.view, 1, 7);
    b.ed.color("red");
    expect(b.ed.text).toBe(`a${RED}b </span>**${RED}cd</span>** ef`);
    expect(contents(b.view, "color")).toEqual(["b ", "cd"]);
    // Lien wiki : jamais coupé ; une partie sélectionnée le laisse tel quel.
    const w = make("a [[Note|alias]] b");
    at(w.view, 0, 6);
    w.ed.format("underline");
    expect(w.ed.text).toBe("<u>a </u>[[Note|alias]] b");
    all(w.view);
    w.ed.format("underline");
    expect(w.ed.text).toBe("<u>a [[Note|alias]] b</u>");
    // Lien entièrement sélectionné : englobé.
    const e = make("a [lnk](http://x) z");
    all(e.view);
    e.ed.format("underline");
    expect(e.ed.text).toBe("<u>a [lnk](http://x) z</u>");
  });

  it("balises orphelines dans la zone : jamais appariées aux balises posées", () => {
    const u = make("abc</u> d");
    all(u.view);
    u.ed.format("underline");
    expect(u.ed.text).toBe("<u>abc</u></u><u> d</u>");
    expect(contents(u.view, "underline")).toEqual(["abc", " d"]);
    const o = make(`${RED}abc def`);
    all(o.view);
    o.ed.color("blue");
    expect(o.ed.text).toBe(`${RED}${BLUE}abc def</span>`);
    expect(contents(o.view, "color")).toEqual(["abc def"]);
    const c = make("abc</span> def");
    all(c.view);
    c.ed.color("blue");
    expect(c.ed.text).toBe(`${BLUE}abc</span></span>${BLUE} def</span>`);
    expect(contents(c.view, "color")).toEqual(["abc", " def"]);
    // Span non reconnu (autres attributs) : ses balises bornent la plage.
    const s = make('<span class="x" style="color:red">ab</span>cd');
    all(s.view);
    s.ed.color("blue");
    expect(s.ed.text).toBe(`<span class="x" style="color:red">${BLUE}ab</span></span>${BLUE}cd</span>`);
    expect(contents(s.view, "color")).toEqual(["ab", "cd"]);
    expect(count(s.ed.text, /<span\b/g)).toBe(count(s.ed.text, /<\/span>/g));
  });

  it("barre d'outils : souligné / couleur actifs ssi tout le texte sélectionné l'est (même prédicat que l'appui)", () => {
    const a = make("<u>AB</u>");
    at(a.view, 0, 9);
    expect(a.ed.cursorState().marks.underline).toBe(true);
    a.ed.format("underline");
    expect(a.ed.text).toBe("AB");
    expect(a.ed.cursorState().marks.underline).toBe(false);
    const b = make("<u>a</u><u>b</u>");
    all(b.view);
    expect(b.ed.cursorState().marks.underline).toBe(true);
    const c = make("<U>AB</U> c");
    all(c.view);
    expect(c.ed.cursorState().marks.underline).toBe(false);
    c.ed.format("underline");
    expect(c.ed.text).toBe("<u>AB c</u>");
    expect(c.ed.cursorState().marks.underline).toBe(true);
    const e = make(String.raw`\<u>AB</u> CD`);
    at(e.view, 0, e.ed.text.length);
    expect(e.ed.cursorState().marks.underline).toBe(false);
    const r = make(`${RED}a</span>${RED}b</span>`);
    all(r.view);
    expect(r.ed.cursorState().color).toBe("red");
    const m = make(`${RED}a</span>b`);
    all(m.view);
    expect(m.ed.cursorState().color).toBeNull();
  });

  it("même couleur à la casse, aux espaces ou à la forme #rgb près : rien ; paire de substitution jamais coupée", () => {
    for (const open of ['<span style="COLOR:Red">', '<span style="color: red;">', '<span style="color:#F00">']) {
      const doc = `${open}abcdef</span>`;
      const { ed, view, changes } = make(doc);
      at(view, doc.indexOf("cd"), doc.indexOf("cd") + 2);
      ed.color(open.includes("#") ? "#ff0000" : "red");
      expect(ed.text, open).toBe(doc);
      expect(changes, open).toEqual([]);
    }
    const s = make("a\u{1F600}b");
    at(s.view, 2, 4); // milieu de la paire de substitution ⇒ caractère entier
    s.ed.format("underline");
    expect(s.ed.text).toBe("a<u>\u{1F600}b</u>");
  });
});

describe("barré des tâches sur plusieurs lignes visuelles", () => {
  it("le barré est porté par un span en ligne dans .cm-task-text (un fragment par ligne visuelle), texte entier, même élément après la bascule", () => {
    const { ed, view } = make("- [ ] Un texte **long** de tâche\nfin");
    const strike = view.dom.querySelector(".cm-task-text > .cm-task-strike");
    expect(strike).not.toBeNull();
    expect(strike!.textContent).toBe(view.dom.querySelector(".cm-task-text")!.textContent);
    expect(strike!.textContent).toBe("Un texte long de tâche");
    const box = view.dom.querySelector<HTMLInputElement>("input.cm-task-box")!;
    box.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    expect(ed.text.startsWith("- [x]")).toBe(true);
    expect(view.dom.querySelector(".cm-task-text > .cm-task-strike")).toBe(strike);
    const css = [
      ...[...document.querySelectorAll("style")].map((s) => s.textContent ?? ""),
      ...((document as Document & { adoptedStyleSheets?: CSSStyleSheet[] }).adoptedStyleSheets ?? []).flatMap((s) => [...s.cssRules].map((r) => r.cssText)),
    ].join("\n");
    // Fond (trait) sur le span en ligne, découpé par ligne visuelle ; rien sur le bloc.
    expect(css).toMatch(/\.cm-task-strike\s*\{[^}]*box-decoration-break:\s?clone/);
    expect(css).toMatch(/\.cm-md-task-done \.cm-task-strike\s*\{[^}]*background-size:\s?100% 1\.5px/);
    expect(css).not.toMatch(/\.cm-task-text\s*\{[^}]*background/);
    expect(css).toMatch(/html\[data-motion="off"\][^{]*\.cm-task-strike[^{]*\{[^}]*transition:\s?none/);
  });

  it("plusieurs tâches, longues ou non : sur chaque ligne, .cm-task-text est l'élément de la ligne et .cm-task-strike son seul enfant", () => {
    // Avant : les deux marques, de même étendue dans le même ensemble, s'imbriquaient
    // dans un ordre non garanti ; dès la 2e tâche, .cm-task-strike était dehors
    // (bloc flex : un seul trait au milieu du paragraphe, entre les lignes).
    const long = "Quand on ouvre la page d'accueil, le tableau n'affiche pas un chargement. Aussi, on se retrouve avec les données précédemment chargé mais quand on change de base";
    const { view } = make(`- [x] Tu peux retirer le Hardware version\n- [x] ${long}\n- [ ] Sur la page d'accueil, **trier** les appareils\n- [x] [lien](u) fin\n`);
    const lines = [...view.contentDOM.querySelectorAll(".cm-line.cm-md-task")];
    expect(lines.length).toBe(4);
    for (const line of lines) {
      const text = [...line.children].find((c) => c.classList.contains("cm-task-text"));
      expect(text, line.textContent!).toBeDefined();
      expect(line.querySelector(":scope > .cm-task-strike"), line.textContent!).toBeNull();
      expect(text!.children.length, line.textContent!).toBe(1);
      expect(text!.firstElementChild!.classList.contains("cm-task-strike"), line.textContent!).toBe(true);
      expect(text!.firstElementChild!.textContent).toBe(text!.textContent);
    }
    expect(lines[1].querySelector(".cm-task-strike")!.textContent).toBe(long);
  });
});

describe("tâche dont le texte commence par un gras ou un lien", () => {
  it("un seul .cm-task-text > .cm-task-strike sur tout le texte, gras / lien dedans ; marque cachée hors du texte", () => {
    for (const [doc, text, inner] of [
      ["- [x] **gras** suite\nfin", "gras suite", ".cm-md-strong"],
      ["- [x] [lien](u) suite\nfin", "lien suite", ".cm-link"],
      ["- [ ] *it* **b** [l](u)\nfin", "it b l", ".cm-md-em"],
    ] as const) {
      const { view } = make(doc);
      const line = view.contentDOM.querySelector(".cm-line")!;
      const texts = line.querySelectorAll(".cm-task-text");
      expect(texts.length, doc).toBe(1);
      const strikes = line.querySelectorAll(".cm-task-strike");
      expect(strikes.length, doc).toBe(1);
      expect(strikes[0].parentElement, doc).toBe(texts[0]);
      expect(strikes[0].textContent, doc).toBe(text);
      expect(strikes[0].querySelector(inner), doc).not.toBeNull();
      expect(line.textContent, doc).toBe(text); // marques cachées
    }
  });

  it("ligne de tâche en flex sans `gap` (tampons de widget et marques cachées : autant d'éléments flex) ; écart porté par la case", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(process.cwd(), "src/app.css"), "utf8"); // vitest lancé depuis ui/
    const rule = (sel: string) => {
      const at = css.indexOf(`\n${sel} {`);
      return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
    };
    expect(rule(".cm-mode-rich .cm-md-task")).toMatch(/display:\s*flex/);
    expect(rule(".cm-mode-rich .cm-md-task")).not.toMatch(/\bgap\s*:/);
    expect(rule(".cm-mode-rich .cm-md-task > .cm-task")).toMatch(/margin-right:\s*12px/);
  });
});

describe("AltGr (Ctrl+Alt sous Windows)", () => {
  it("AltGr+8 (AZERTY, « \ ») n'est capté par aucun raccourci de l'éditeur : le caractère reste à taper", () => {
    const { view } = make("abc");
    const altGr8 = new KeyboardEvent("keydown", { key: "\\", code: "Digit8", keyCode: 56, ctrlKey: true, altKey: true, cancelable: true });
    expect(runScopeHandlers(view, altGr8, "editor")).toBe(false);
    expect(altGr8.defaultPrevented).toBe(false);
  });

  it("Ctrl+Alt+↓ reste capté par l'éditeur (addCursorBelow) : seuls les Ctrl+Alt+caractère sont retirés", () => {
    const { view } = make("abc\ndef");
    at(view, 0);
    const down = new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", keyCode: 40, ctrlKey: true, altKey: true, cancelable: true });
    // Capté = un raccourci a répondu (jsdom n'a pas la géométrie pour poser le 2e curseur).
    expect(runScopeHandlers(view, down, "editor")).toBe(true);
  });
});
