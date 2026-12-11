// @vitest-environment jsdom
// Mise en forme dans les cellules des tableaux modifiables (lot 6) : gras,
// italique, barré, code, surlignage, souligné, couleur, lien, quand la
// sélection reste DANS une cellule ; débordement refusé ; type de bloc sans
// effet dans un tableau. Vrai EditorView, mode riche.
import { undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});

import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import { blockAt } from "../markdown/format";
import { inlineElements } from "../markdown/inline";
import { linkStartingAt, setLinkTarget } from "../markdown/linkBubble";
import { insertPending } from "../markdown/richEdit";
import { decodeHrefPipes, encodeHrefPipes, parseWiki } from "../markdown/syntax";
import { parseTable } from "../markdown/table/edit";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const TABLE = "| a | b |\n|---|---|\n| un | deux |";
const DOC = `Avant\n\n${TABLE}\n\nAprès\n`;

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

const tree = (ed: MarkdownEditor) => ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);

function make(doc: string, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const ed = new MarkdownEditor(parent, options(doc, extra));
  tree(ed);
  ed.view.dispatch({});
  editors.push(ed);
  return ed;
}

const at = (ed: MarkdownEditor, anchor: number, head = anchor) => {
  ed.view.dispatch({ selection: { anchor, head } });
  tree(ed);
};
/** Sélectionne la première occurrence de `s` (à partir de `from`). */
const pick = (ed: MarkdownEditor, s: string, from = 0) => {
  const i = ed.lfText.indexOf(s, from);
  at(ed, i, i + s.length);
};
const key = (ed: MarkdownEditor, k: string, init: KeyboardEventInit = {}) => runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: k, ...init }), "editor");
/** Le tableau garde sa structure (mêmes rangées, mêmes colonnes). */
const shape = (text: string) => {
  const from = text.indexOf("| a");
  const end = text.indexOf("\n\n", from);
  const t = parseTable(text.slice(from, end < 0 ? undefined : end));
  return t && [t.cols, t.rows.length, ...[t.header, ...t.rows].map((l) => l.cells.length)];
};

describe("mise en forme dans une cellule", () => {
  it("gras, italique, barré, code, surlignage, souligné : dans la cellule, un Ctrl+Z chacun", () => {
    const cases: [string, string][] = [
      ["bold", "**un**"],
      ["italic", "*un*"],
      ["strike", "~~un~~"],
      ["code", "`un`"],
      ["highlight", "==un=="],
      ["underline", "<u>un</u>"],
    ];
    for (const [fmt, out] of cases) {
      const ed = make(DOC);
      pick(ed, "un");
      ed.format(fmt as Parameters<MarkdownEditor["format"]>[0]);
      expect(ed.lfText, fmt).toBe(DOC.replace("| un |", `| ${out} |`));
      expect(shape(ed.lfText), fmt).toEqual(shape(DOC));
      undo(ed.view);
      expect(ed.lfText, fmt).toBe(DOC);
    }
  });

  it("second appui : le format est retiré", () => {
    const ed = make(DOC);
    pick(ed, "deux");
    ed.format("bold");
    expect(ed.lfText).toBe(DOC.replace("deux", "**deux**"));
    ed.format("bold");
    expect(ed.lfText).toBe(DOC);
  });

  it("raccourcis (Ctrl+B, Ctrl+I, Ctrl+E…) dans une cellule", () => {
    const ed = make(DOC);
    pick(ed, "un");
    expect(key(ed, "b", { ctrlKey: true })).toBe(true);
    expect(ed.lfText).toBe(DOC.replace("| un |", "| **un** |"));
    pick(ed, "deux");
    key(ed, "i", { ctrlKey: true });
    key(ed, "e", { ctrlKey: true });
    expect(ed.lfText).toBe(DOC.replace("| un |", "| **un** |").replace("deux", "*`deux`*"));
    expect(shape(ed.lfText)).toEqual(shape(DOC));
  });

  it("sélection avec les espaces de bord de la cellule : marques autour du contenu seul", () => {
    const ed = make(DOC);
    const i = ed.lfText.indexOf("| un |");
    at(ed, i + 1, i + 5); // ` un `
    ed.format("bold");
    expect(ed.lfText).toBe(DOC.replace("| un |", "| **un** |"));
  });

  it("couleur : dans la cellule ; retirée ensuite", () => {
    const ed = make(DOC);
    pick(ed, "un");
    ed.color("red");
    expect(ed.lfText).toBe(DOC.replace("| un |", '| <span style="color:red">un</span> |'));
    expect(shape(ed.lfText)).toEqual(shape(DOC));
    expect(ed.cursorState().color).toBe("red");
    ed.color(null);
    expect(ed.lfText).toBe(DOC);
  });

  it("format en attente (sélection vide) puis frappe : dans la cellule", () => {
    const ed = make(DOC);
    at(ed, ed.lfText.indexOf("un") + 2);
    ed.format("bold");
    const r = ed.view.state.selection.main;
    expect(insertPending(ed.view, r.from, r.to, "x")).toBe(true);
    expect(ed.lfText).toBe(DOC.replace("| un |", "| un**x** |"));
  });

  it("lien : `[texte]()` dans la cellule ; une adresse avec `|` est échappée par la garde", () => {
    const ed = make(DOC);
    pick(ed, "un");
    ed.link();
    expect(ed.lfText).toBe(DOC.replace("| un |", "| [un]() |"));
    const spec = setLinkTarget(ed.view.state, "https://x.org/a|b", ed.lfText.indexOf("[un]"));
    ed.view.dispatch(spec!);
    expect(ed.lfText).toBe(DOC.replace("| un |", "| [un](https://x.org/a\\|b) |"));
    expect(shape(ed.lfText)).toEqual(shape(DOC));
  });

  it("contenu avec `\\|` échappé : mis en forme sans casser la cellule", () => {
    const doc = "| a\\|b | c |\n|---|---|\n\nfin";
    const ed = make(doc);
    pick(ed, "a\\|b");
    ed.format("bold");
    expect(ed.lfText).toBe("| **a\\|b** | c |\n|---|---|\n\nfin");
    ed.format("code");
    expect(ed.lfText).toBe("| **`a\\|b`** | c |\n|---|---|\n\nfin");
  });
});

describe("sélection qui déborde de la cellule : le tableau n'est pas mis en forme", () => {
  it("deux cellules de la même rangée : rien (gras, couleur, souligné, lien)", () => {
    const ed = make(DOC);
    const i = ed.lfText.indexOf("un");
    at(ed, i, ed.lfText.indexOf("deux") + 2);
    ed.format("bold");
    ed.format("underline");
    ed.color("red");
    ed.link();
    expect(ed.lfText).toBe(DOC);
  });

  it("deux rangées du tableau : rien", () => {
    const ed = make(DOC);
    at(ed, ed.lfText.indexOf("| a") + 2, ed.lfText.indexOf("un") + 1);
    ed.format("italic");
    ed.color("blue");
    expect(ed.lfText).toBe(DOC);
  });

  it("texte et tableau : seul le texte est mis en forme", () => {
    const ed = make(DOC);
    at(ed, 0, ed.lfText.indexOf("un") + 1);
    ed.format("bold");
    expect(ed.lfText).toBe(DOC.replace("Avant", "**Avant**"));
    const c = make(DOC);
    at(c, c.lfText.indexOf("deux"), c.lfText.length);
    c.color("red");
    expect(c.lfText).toBe(DOC.replace("Après", '<span style="color:red">Après</span>'));
  });
});

describe("type de bloc dans un tableau", () => {
  it("blockAt / cursorState : `table` ; sélecteurs : rien ne change (titre, citation, code, liste, séparateur, diagramme)", () => {
    const ed = make(DOC);
    at(ed, ed.lfText.indexOf("un") + 1);
    expect(blockAt(ed.view.state)).toBe("table");
    expect(ed.cursorState().block).toBe("table");
    for (const k of ["h1", "h2", "h3", "quote", "code", "paragraph"] as const) ed.block(k);
    for (const l of ["bullet", "task", "ordered", "quote", "h1"] as const) ed.line(l);
    ed.rule();
    expect(ed.insertDiagram("graph TD")).toBe(false);
    expect(ed.diagramGallery()).toBe(false);
    expect(ed.lfText).toBe(DOC);
    pick(ed, "un");
    expect(ed.cursorState().block).toBe("table");
    ed.block("h1");
    expect(ed.lfText).toBe(DOC);
  });

  it("sélection sur du texte et un tableau : le type de bloc s'applique au texte seul", () => {
    const ed = make(DOC);
    at(ed, 0, ed.lfText.indexOf("un"));
    expect(ed.cursorState().block).toBe("paragraph");
    ed.block("h2");
    expect(ed.lfText).toBe(DOC.replace("Avant", "## Avant"));
    const l = make(DOC);
    at(l, l.lfText.indexOf("deux"), l.lfText.length);
    l.line("bullet");
    // Ligne vide sous le tableau gardée vide (elle le sépare de la liste).
    expect(l.lfText).toBe(DOC.replace("Après\n", "- Après\n- "));
    const c = make(DOC);
    at(c, 0, c.lfText.indexOf("un"));
    c.block("code");
    expect(c.lfText).toBe(DOC); // un bloc de code engloberait le tableau
  });

  it("hors tableau (ligne vide dessous, texte) : type de bloc habituel", () => {
    const ed = make(DOC);
    at(ed, ed.lfText.indexOf("Après"));
    expect(ed.cursorState().block).toBe("paragraph");
    at(ed, ed.lfText.indexOf("\n\nAprès") + 1);
    expect(blockAt(ed.view.state)).toBe("paragraph");
  });

  it("mode Markdown : le tableau est du texte, rien de particulier", () => {
    const ed = make(DOC, { mode: "markdown" });
    at(ed, ed.lfText.indexOf("un") + 1);
    expect(blockAt(ed.view.state)).toBe("paragraph");
  });
});

describe("relecture : liens wiki dans une cellule (B1, C1)", () => {
  const WT = (link: string) => `| ${link} | b |\n|---|---|\n| 1 | 2 |\n\nfin`;
  const BS = String.fromCharCode(92); // barre oblique inverse
  const esc = `${BS}|`;
  const linkFrom = (ed: MarkdownEditor) => ed.lfText.indexOf("[[");
  const retarget = (ed: MarkdownEditor, value: string) => {
    const spec = setLinkTarget(ed.view.state, value, linkFrom(ed));
    expect(spec).not.toBeNull();
    ed.view.dispatch(spec!);
    tree(ed);
  };

  it("cible lue sans la barre oblique de `\|` ; texte affiché = alias", () => {
    const ed = make(WT(`[[Cible${esc}alias]]`));
    const l = linkStartingAt(ed.view.state, linkFrom(ed))!;
    expect(l.target).toBe("Cible");
    expect(l.alias).toBe(true);
    const el = inlineElements(ed.view.state, 0, ed.lfText.length).find((e) => e.kind === "wikilink")!;
    expect(el.href).toBe("Cible");
    expect(ed.lfText.slice(el.open[1], el.close[0])).toBe("alias");
  });

  it("cible modifiée avec alias, deux fois de suite : `\|` gardé, structure intacte", () => {
    const ed = make(WT(`[[Cible${esc}alias]]`));
    retarget(ed, "Autre");
    expect(ed.lfText).toBe(WT(`[[Autre${esc}alias]]`));
    retarget(ed, "Troisième page");
    expect(ed.lfText).toBe(WT(`[[Troisième page${esc}alias]]`));
    expect(parseTable(ed.lfText.slice(0, ed.lfText.indexOf("\n\nfin")))?.header.cells.length).toBe(2);
  });

  it("cible modifiée sans alias : l'ancien texte devient l'alias, `|` échappé dans la cellule ; deux fois", () => {
    const ed = make(WT("[[Cible]]"));
    retarget(ed, "Autre");
    expect(ed.lfText).toBe(WT(`[[Autre${esc}Cible]]`));
    retarget(ed, "Encore");
    expect(ed.lfText).toBe(WT(`[[Encore${esc}Cible]]`));
    // Barre oblique finale tapée dans la cible : retirée (elle échapperait le `|`).
    retarget(ed, `Fin${BS}`);
    expect(ed.lfText).toBe(WT(`[[Fin${esc}Cible]]`));
    // Hors tableau : `|` brut, comme avant.
    const p = make("Voir [[Cible]] ici");
    const s = setLinkTarget(p.view.state, "Autre", 5)!;
    p.view.dispatch(s);
    expect(p.lfText).toBe("Voir [[Autre|Cible]] ici");
  });

  it("garde : un changement « dans une cellule » qui retire la barre oblique d'un `\|` est refusé", () => {
    const doc = WT(`[[Cible${esc}alias]]`);
    const ed = make(doc);
    const bs = ed.lfText.indexOf(esc);
    ed.view.dispatch({ changes: { from: bs, to: bs + 1, insert: "x" }, userEvent: "input.type" });
    expect(ed.lfText).toBe(doc);
  });

  it("ouverture : cible sans l'échappement (data-wiki, title, parseWiki)", () => {
    const ed = make(WT(`[[Cible${esc}alias]]`));
    const wl = ed.view.dom.querySelector<HTMLElement>(".cm-wl")!;
    expect(wl.dataset.wiki).toBe("[[Cible|alias]]");
    expect(wl.title).toBe("Cible|alias");
    expect(parseWiki(`[[Cible${esc}alias]]`)).toEqual({ target: "Cible", label: "alias" });
    expect(parseWiki("[[Cible|alias]]")).toEqual({ target: "Cible", label: "alias" });
  });
});

describe("relecture : bords de sélection et échappements (C2)", () => {
  const BS = String.fromCharCode(92);
  const doc = `| a${BS}|b | c |\n|---|---|\n\nfin`;

  it("sélection qui s'arrête entre `\` et `|` : la marque englobe le caractère échappé", () => {
    const ed = make(doc);
    const i = ed.lfText.indexOf("a");
    at(ed, i, i + 2); // `a\`
    ed.format("bold");
    expect(ed.lfText).toBe(`| **a${BS}|**b | c |\n|---|---|\n\nfin`);
  });

  it("sélection qui commence entre `\` et `|` : la marque englobe la barre oblique", () => {
    const ed = make(doc);
    const i = ed.lfText.indexOf("|b");
    at(ed, i, i + 2); // `|b`
    ed.format("italic");
    expect(ed.lfText).toBe(`| a*${BS}|b* | c |\n|---|---|\n\nfin`);
    const l = make(doc);
    at(l, i, i + 2);
    l.link();
    expect(l.lfText).toBe(`| a[${BS}|b]() | c |\n|---|---|\n\nfin`);
  });

  it("arbre pas encore analysé jusqu'au tableau : une sélection sur deux cellules n'est jamais mise en forme", () => {
    const filler = "Paragraphe de remplissage pour un long document.\n\n".repeat(60_000);
    const big = `${filler}| un | deux |\n|---|---|\n| 1 | 2 |\n\nfin`;
    const parent = document.body.appendChild(document.createElement("div"));
    const ed = new MarkdownEditor(parent, options(big));
    editors.push(ed);
    const i = big.lastIndexOf("un");
    ed.view.dispatch({ selection: { anchor: i, head: big.indexOf("deux", i) + 2 } });
    ed.format("bold");
    ed.color("red");
    ed.link();
    expect(ed.lfText).toBe(big);
  }, 60_000);
});

describe("lien Markdown dont l'adresse contient `\|`, dans une cellule", () => {
  const BS = String.fromCharCode(92); // barre oblique inverse
  const esc = `${BS}|`;
  const LT = (href: string) => `| [x](${href}) | b |\n|---|---|\n| 1 | 2 |\n\nfin`;
  const linkFrom = (ed: MarkdownEditor) => ed.lfText.indexOf("[x]");

  it("adresse lue, affichée et ouverte sans la barre oblique ; structure intacte", () => {
    const opened: string[] = [];
    const ed = make(LT(`a${esc}b`), { onOpenLink: (raw) => opened.push(raw) });
    expect(parseTable(ed.lfText.slice(0, ed.lfText.indexOf("\n\nfin")))?.header.cells.length).toBe(2);
    // Bulle : champ d'adresse.
    expect(linkStartingAt(ed.view.state, linkFrom(ed))!.target).toBe("a|b");
    // Élément en ligne et décoration (clic : `onMouseDown` lit `data-href`).
    const el = inlineElements(ed.view.state, 0, ed.lfText.length).find((e) => e.kind === "link")!;
    expect(el.href).toBe("a|b");
    const ln = ed.view.dom.querySelector<HTMLElement>(".cm-link")!;
    expect(ln.dataset.href).toBe("a|b");
    ln.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
    expect(opened).toEqual(["a|b"]);
    // Bouton « Ouvrir » de la bulle (curseur dans le texte du lien, éditeur focalisé).
    ed.view.focus();
    at(ed, linkFrom(ed) + 1);
    const open = document.querySelector<HTMLButtonElement>('[data-testid="link-bubble"] button');
    expect(open).not.toBeNull();
    open!.click();
    expect(opened[opened.length - 1]).toBe("a|b");
  });

  it("adresse inchangée dans la bulle : rien n'est réécrit ; nouvelle adresse avec `|` : échappée dans la cellule, brute hors tableau", () => {
    const ed = make(LT(`a${esc}b`));
    const same = setLinkTarget(ed.view.state, "a|b", linkFrom(ed))!;
    ed.view.dispatch(same);
    expect(ed.lfText).toBe(LT(`a${esc}b`));
    const spec = setLinkTarget(ed.view.state, "c|d", linkFrom(ed))!;
    ed.view.dispatch(spec);
    tree(ed);
    expect(ed.lfText).toBe(LT(`c${esc}d`));
    expect(parseTable(ed.lfText.slice(0, ed.lfText.indexOf("\n\nfin")))?.header.cells.length).toBe(2);
    const p = make("Voir [x](a) ici");
    p.view.dispatch(setLinkTarget(p.view.state, "c|d", 5)!);
    expect(p.lfText).toBe("Voir [x](c|d) ici");
  });

  it("barres obliques devant `|` décodées par parité (GFM puis CommonMark) ; aller-retour par la bulle", () => {
    const B2 = BS + BS;
    const B3 = B2 + BS;
    // Dans une cellule (deux barres obliques devant `|` n'y existent pas : ce `|` couperait la cellule).
    expect(decodeHrefPipes(`a${BS}|b`, true)).toBe("a|b");
    expect(decodeHrefPipes(`a${B3}|b`, true)).toBe(`a${BS}|b`);
    // Hors cellule : CommonMark seul.
    expect(decodeHrefPipes(`a${BS}|b`, false)).toBe("a|b");
    expect(decodeHrefPipes(`a${B2}|b`, false)).toBe(`a${BS}|b`);
    expect(decodeHrefPipes(`a${B3}|b`, false)).toBe(`a${BS}|b`);
    // Autres barres obliques intactes (chemins).
    expect(decodeHrefPipes(`C:${BS}dossier${BS}f.md`, false)).toBe(`C:${BS}dossier${BS}f.md`);
    for (const inCell of [true, false]) {
      for (const real of ["a|b", `a${BS}|b`, `a${B2}|b`, "x"]) expect(decodeHrefPipes(encodeHrefPipes(real, inCell), inCell), `${inCell} ${real}`).toBe(real);
    }
    expect(encodeHrefPipes(`c${BS}|d`, true)).toBe(`c${B3}|d`);
    // Lien de cellule écrit par `setLinkTarget` puis relu : même adresse, tableau intact.
    for (const real of ["c|d", `c${BS}|d`, `c${B2}|d`]) {
      const ed = make(LT("a"));
      ed.view.dispatch(setLinkTarget(ed.view.state, real, linkFrom(ed))!);
      tree(ed);
      expect(linkStartingAt(ed.view.state, linkFrom(ed))!.target, real).toBe(real);
      expect(inlineElements(ed.view.state, 0, ed.lfText.length).find((e) => e.kind === "link")!.href, real).toBe(real);
      expect(parseTable(ed.lfText.slice(0, ed.lfText.indexOf("\n\nfin")))?.header.cells.length, real).toBe(2);
    }
    // Hors tableau, même aller-retour.
    const p = make("Voir [x](a) ici");
    p.view.dispatch(setLinkTarget(p.view.state, `c${BS}|d`, 5)!);
    expect(p.lfText).toBe(`Voir [x](c${B2}|d) ici`);
    expect(linkStartingAt(p.view.state, 5)!.target).toBe(`c${BS}|d`);
  });
});
