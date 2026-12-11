// @vitest-environment jsdom
// Tableaux Markdown (GFM) en mode riche, rendu de REPLI : un tableau hors
// plafonds (plus de MAX_TABLE_COLUMNS colonnes ou de MAX_TABLE_CELLS cellules)
// reste un vrai <table> non modifiable (bloc atomique, comme un diagramme
// Mermaid) ; mode Markdown inchangé. Les tableaux dans les plafonds sont
// modifiables (texte habillé en grille) : voir table-grid.test.ts.
import { cursorCharLeft, cursorCharRight, moveLineDown, moveLineUp, redo, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
// Diagrammes Mermaid de ces tests : rendu factice (la vraie bibliothèque est lourde à charger).
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});

import { guardEdit } from "../markdown/atomicBlocks";
import { type EditorOptions, MarkdownEditor, insertLinks } from "../markdown/editor";
import { pasteTokens } from "../markdown/pasteUndo";
import { MAX_TABLE_COLUMNS, MAX_WIDGET_COLUMNS, cellSpans, findTables, parseAlign, tableKind } from "../markdown/table/blocks";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

/** Colonnes vides ajoutées à l'en-tête : le tableau dépasse les plafonds (rendu de repli). */
const FILL = MAX_TABLE_COLUMNS;
/** Tableau hors plafonds : `FILL` colonnes vides à droite de l'en-tête et de la délimitation (rangées inchangées). */
const wide = (md: string) =>
  md
    .split("\n")
    .map((l, i) => (i === 0 ? l + "  |".repeat(FILL) : i === 1 ? l + "---|".repeat(FILL) : l))
    .join("\n");
const SMALL = "| a | b |\n|---|---|\n| 1 | 2 |";
const TABLE = wide(SMALL);
const DOC = `Avant\n\n${TABLE}\n\nAprès\n`;

function st(doc: string) {
  const s = EditorState.create({ doc, selection: EditorSelection.cursor(0), extensions: [markdown({ base: markdownLanguage })] });
  ensureSyntaxTree(s, s.doc.length, 5000);
  return s.update({}).state; // arbre complet repris par `syntaxTree(state)`
}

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

function make(doc: string, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const ed = new MarkdownEditor(parent, options(doc, extra));
  ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);
  ed.view.dispatch({}); // arbre complet ⇒ décorations recalculées
  editors.push(ed);
  return ed;
}

const tables = (ed: MarkdownEditor) => [...ed.view.dom.querySelectorAll<HTMLElement>(".cm-md-table")];
/**
 * Textes des cellules du widget (`th`, `td`, `thead th`, `tbody td`), sans les
 * colonnes vides ajoutées : les `FILL` dernières de chaque rangée rendue.
 */
const cells = (ed: MarkdownEditor, sel: string) => {
  const [part, tag] = sel.includes(" ") ? sel.split(" ") : ["", sel];
  return [...ed.view.dom.querySelectorAll<HTMLElement>(`.cm-md-table ${part} tr`)].flatMap((tr) =>
    [...tr.querySelectorAll<HTMLElement>(tag)].slice(0, -FILL).map((c) => c.textContent),
  );
};
const block = (ed: MarkdownEditor) => findTables(ed.view.state, [], "fallback")[0];
const tree = (ed: MarkdownEditor) => ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);
const sel = (ed: MarkdownEditor) => ed.view.state.selection.main;

/** Frappe au clavier, caractère par caractère (comme l'entrée de CodeMirror). */
function type(ed: MarkdownEditor, text: string) {
  for (const ch of text) {
    const r = sel(ed);
    ed.view.dispatch({ changes: { from: r.from, to: r.to, insert: ch }, selection: { anchor: r.from + 1 }, userEvent: ch === "\n" ? "input" : "input.type" });
    tree(ed);
  }
}

describe("analyse (fonctions pures)", () => {
  it("cellules comme le parseur GFM : bords facultatifs, cellules vides, `\\|`", () => {
    const spans = (t: string) => cellSpans(t).map(([a, b]) => t.slice(a, b));
    expect(spans("| a | b |")).toEqual(["a", "b"]);
    expect(spans("a | b")).toEqual(["a", "b"]);
    expect(spans("| a |  | c |")).toEqual(["a", "", "c"]);
    expect(spans("| a \\| b | c |")).toEqual(["a \\| b", "c"]);
    expect(spans("|")).toEqual([]);
  });

  it("alignements de la ligne de délimitation", () => {
    expect(parseAlign("|:---|:---:|---:|---|")).toEqual(["left", "center", "right", null]);
    expect(parseAlign(":-: | -")).toEqual(["center", null]);
  });

  it("tableaux de premier niveau seulement, bornés aux lignes ; sorte selon la taille", () => {
    const [t, ...rest] = findTables(st(DOC), [], "fallback");
    expect(rest).toEqual([]);
    expect(DOC.slice(t.from, t.to)).toBe(TABLE);
    expect(findTables(st(DOC))).toEqual([]); // hors plafonds : pas modifiable
    expect(findTables(st(SMALL)).map((x) => x.text)).toEqual([SMALL]);
    expect(findTables(st(SMALL), [], "fallback")).toEqual([]);
    expect([tableKind(2, 4), tableKind(101, 202), tableKind(MAX_WIDGET_COLUMNS + 1, 600)]).toEqual(["editable", "fallback", "text"]);
    expect(findTables(st(`> ${TABLE.replace(/\n/g, "\n> ")}\n`), [], "fallback")).toEqual([]);
    expect(findTables(st(`- item\n\n  ${TABLE.replace(/\n/g, "\n  ")}\n`), [], "fallback")).toEqual([]);
    expect(findTables(st("| a | b |\n|---|\n"))).toEqual([]); // délimitation au mauvais nombre de colonnes
  });
});

describe("rendu", () => {
  it("mode riche : un <table> remplace le texte ; mode Markdown : texte brut ; tableau dans les plafonds : pas de widget", () => {
    expect(tables(make(SMALL))).toHaveLength(0);
    const ed = make(DOC);
    expect(tables(ed)).toHaveLength(1);
    expect(cells(ed, "thead th")).toEqual(["a", "b"]);
    expect(cells(ed, "tbody td")).toEqual(["1", "2"]);
    expect(ed.view.dom.querySelector(".cm-content")!.textContent).not.toContain("|---|");
    const md = make(DOC, { mode: "markdown" });
    expect(tables(md)).toHaveLength(0);
    expect(md.view.dom.textContent).toContain("| a | b |");
  });

  it("bascule de mode : rendu puis texte, document inchangé à l'octet", () => {
    const opts = options(DOC);
    const ed = make(DOC);
    ed.setOptions({ ...opts, mode: "markdown" });
    expect(tables(ed)).toHaveLength(0);
    ed.setOptions({ ...opts, mode: "rich" });
    tree(ed);
    ed.view.dispatch({});
    expect(tables(ed)).toHaveLength(1);
    expect(ed.lfText).toBe(DOC);
  });

  it("en-tête, alignements, cellules vides, rangées irrégulières, `\\|`", () => {
    const ed = make(wide("| G | C | D | N |\n|:--|:-:|--:|---|\n| 1 |  | 3 | 4 |\n| court |\n| a | b | c | d |\n| x \\| y | `p\\|q` | | |\n"));
    expect(cells(ed, "th")).toEqual(["G", "C", "D", "N"]);
    const th = [...ed.view.dom.querySelectorAll<HTMLElement>(".cm-md-table th")].slice(0, 4).map((c) => c.style.textAlign);
    expect(th).toEqual(["left", "center", "right", ""]);
    const rows = [...ed.view.dom.querySelectorAll(".cm-md-table tbody tr")].map((r) => [...r.querySelectorAll("td")].slice(0, 4).map((c) => c.textContent));
    expect(rows).toEqual([
      ["1", "", "3", "4"],
      ["court", "", "", ""], // cellules manquantes ajoutées
      ["a", "b", "c", "d"],
      ["x | y", "p|q", "", ""],
    ]);
    // Excédent au-delà de l'en-tête : ignoré (GFM).
    const over = make(wide("| a |\n|---|") + `\n| x |${" y |".repeat(FILL)} en trop |\n`);
    expect([...over.view.dom.querySelectorAll(".cm-md-table tbody td")]).toHaveLength(1 + FILL);
    const td = ed.view.dom.querySelector<HTMLElement>(".cm-md-table tbody td:nth-child(3)")!;
    expect(td.style.textAlign).toBe("right");
  });

  it("mise en forme en ligne dans les cellules", () => {
    const ed = make(wide("| f |\n|---|\n| **g** *i* ~~b~~ `c` ==h== <u>s</u> |\n| [lien](Page.md) et [[Wiki]] |\n| **gras [[Lié]] dedans** \\*pas\\* |\n"));
    const t = tables(ed)[0];
    expect(t.querySelector("strong.cm-md-strong")?.textContent).toBe("g");
    expect(t.querySelector("em.cm-md-em")?.textContent).toBe("i");
    expect(t.querySelector("s.cm-md-strike")?.textContent).toBe("b");
    expect(t.querySelector("code.cm-md-code")?.textContent).toBe("c");
    expect(t.querySelector("mark.cm-md-hl")?.textContent).toBe("h");
    expect(t.querySelector("u.cm-md-u")?.textContent).toBe("s");
    const link = t.querySelector<HTMLElement>(".cm-link")!;
    expect([link.textContent, link.dataset.href]).toEqual(["lien", "Page.md"]);
    expect(t.querySelector<HTMLElement>(".cm-wl")?.textContent).toBe("Wiki");
    const nested = t.querySelector("tbody tr:nth-child(3) strong")!;
    expect(nested.querySelector<HTMLElement>(".cm-wl")?.dataset.wiki).toBe("[[Lié]]");
    expect(nested.textContent).toBe("gras Lié dedans");
    expect(t.querySelector("tbody tr:nth-child(3) td")!.textContent).toBe("gras Lié dedans *pas*");
    expect(t.querySelector("a")).toBeNull(); // jamais de <a href> (la WebView suivrait le lien)
  });

  it("aucune injection HTML : balises tapées dans une cellule = texte", () => {
    const evil = '<img src=x onerror="window.__pwn=1"> <b>gras?</b> <script>x()</script>';
    const ed = make(wide(`| h |\n|---|\n| ${evil} |\n| [x](javascript:alert(1)) |\n`));
    const t = tables(ed)[0];
    expect(t.querySelector("img, b, script")).toBeNull();
    expect(t.querySelector("tbody td")!.textContent).toBe(evil);
    expect((window as unknown as { __pwn?: number }).__pwn).toBeUndefined();
  });

  it("un tableau dans une citation ou une liste reste du texte", () => {
    const ed = make(`> ${TABLE.replace(/\n/g, "\n> ")}\n`);
    expect(tables(ed)).toHaveLength(0);
    expect(ed.view.dom.textContent).toContain("| a | b |");
  });

  it("diagramme Mermaid et tableau dans la même note : rendus tous les deux", () => {
    const ed = make(`${TABLE}\n\n\`\`\`mermaid\npie\n\`\`\`\n`);
    expect(tables(ed)).toHaveLength(1);
    expect(ed.view.dom.querySelector(".cm-mermaid")).not.toBeNull();
  });

  it("style « lignes horizontales seules » (app.css) : trait marqué sous l'en-tête, fins entre rangées, aucun trait de colonne", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    // vitest lancé depuis ui/ ; fins de ligne normalisées (copie de travail en CRLF possible).
    const css = readFileSync(resolve(process.cwd(), "src/app.css"), "utf8").replace(/\r\n/g, "\n");
    const rule = (sel: string) => {
      const at = css.indexOf(`\n${sel} {`);
      return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
    };
    const cellsRule = rule(".cm-mode-rich .cm-md-table th,\n.cm-mode-rich .cm-md-table td");
    expect(cellsRule).toMatch(/border:\s*0;/);
    expect(rule(".cm-mode-rich .cm-md-table th")).toMatch(/border-bottom:\s*2px solid var\(--[\w-]+\)/);
    expect(rule(".cm-mode-rich .cm-md-table tbody tr + tr td")).toMatch(/border-top:\s*1px solid var\(--[\w-]+\)/);
    // Aucune bordure gauche / droite (traits de colonnes) dans les règles des tableaux.
    const tableCss = css.slice(css.indexOf("/* Tableaux Markdown"), css.indexOf(".cm-md-table-selected"));
    expect(tableCss.length).toBeGreaterThan(0);
    expect(tableCss).not.toMatch(/border-(left|right)\s*:/);
    expect(tableCss).not.toMatch(/border:\s*1px/);
  });

  it("tableau trop large (app.css) : il défile dans son cadre, dont la largeur ne dépend pas du tableau (l'éditeur ne s'élargit pas)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(process.cwd(), "src/app.css"), "utf8").replace(/\r\n/g, "\n");
    const at = css.indexOf("\n.cm-mode-rich .cm-md-table-scroll {");
    const scroll = at < 0 ? "" : css.slice(at, css.indexOf("}", at));
    expect(scroll).toMatch(/overflow-x:\s*auto;/);
    // Mesuré dans WebView2 (E2E) sans cette règle : `.cm-content` large de 7157 px pour une vue de 902 px.
    expect(scroll).toMatch(/contain:\s*inline-size;/);
  });
});

describe("bloc atomique", () => {
  it("flèches : le curseur saute le tableau", () => {
    const ed = make(DOC);
    const b = block(ed);
    ed.view.dispatch({ selection: { anchor: b.from } });
    cursorCharRight(ed.view);
    expect(sel(ed).head).toBe(b.to);
    cursorCharLeft(ed.view);
    expect(sel(ed).head).toBe(b.from);
  });

  it("clic : le bloc entier est sélectionné ; puis Suppr le retire", () => {
    const ed = make(DOC);
    const b = block(ed);
    const td = ed.view.dom.querySelector(".cm-md-table td")!;
    const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    td.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect([sel(ed).from, sel(ed).to]).toEqual([b.from, b.to]);
    expect(tables(ed)[0].classList.contains("cm-md-table-selected")).toBe(true);
    expect(runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Delete" }), "editor")).toBe(true);
    expect(ed.lfText).toBe("Avant\n\n\n\nAprès\n");
  });

  it("Retour arrière sous le tableau : le sélectionne, un second appui le supprime", () => {
    const ed = make(DOC);
    const b = block(ed);
    ed.view.dispatch({ selection: { anchor: b.to + 1 } }); // ligne vide sous le tableau
    ed.view.focus();
    expect(runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Backspace" }), "editor")).toBe(true);
    expect(ed.lfText).toBe(DOC);
    expect([sel(ed).from, sel(ed).to]).toEqual([b.from, b.to]);
    expect(runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Backspace" }), "editor")).toBe(true);
    expect(ed.lfText).toBe("Avant\n\n\n\nAprès\n");
  });

  it("Suppr au bout de la ligne au-dessus : le sélectionne, un second appui le supprime", () => {
    const doc = `Avant\n${TABLE}\n\nAprès`;
    const ed = make(doc);
    const b = block(ed);
    expect(b.from).toBe(6);
    ed.view.dispatch({ selection: { anchor: 5 } });
    ed.view.focus();
    expect(runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Delete" }), "editor")).toBe(true);
    expect(ed.lfText).toBe(doc);
    expect([sel(ed).from, sel(ed).to]).toEqual([b.from, b.to]);
    expect(runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Delete" }), "editor")).toBe(true);
    expect(ed.lfText).toBe("Avant\n\n\nAprès");
  });

  it("frappe contre le tableau : sur une nouvelle ligne, séparée par une ligne vide (sinon elle deviendrait une rangée)", () => {
    const ed = make(`${TABLE}`);
    const b = block(ed);
    ed.view.dispatch({ selection: { anchor: b.to } });
    type(ed, "xy");
    expect(ed.lfText).toBe(`${TABLE}\n\nxy`);
    expect(block(ed).to).toBe(b.to); // aucune rangée ajoutée
    const top = make(`Avant\n\n${TABLE}`);
    const t = block(top);
    top.view.dispatch({ selection: { anchor: t.from } });
    type(top, "z");
    expect(top.lfText).toBe(`Avant\n\nz\n${TABLE}`);
    expect(tables(top)).toHaveLength(1);
  });

  it("frappe sur la ligne vide collée sous le tableau : une ligne vide est ajoutée avant", () => {
    const ed = make(`${TABLE}\n`);
    ed.view.dispatch({ selection: { anchor: ed.lfText.length } });
    type(ed, "ok");
    expect(ed.lfText).toBe(`${TABLE}\n\nok`);
    expect(block(ed).text).toBe(TABLE);
  });

  it("tableau sélectionné : une lettre tapée est ignorée ; Entrée sous lui reste possible", () => {
    const ed = make(DOC);
    const b = block(ed);
    ed.view.dispatch({ selection: { anchor: b.from, head: b.to } });
    ed.view.dispatch({ changes: { from: b.from, to: b.to, insert: "a" }, userEvent: "input.type" });
    expect(ed.lfText).toBe(DOC);
    ed.view.dispatch({ selection: { anchor: b.to } });
    ed.view.dispatch({ changes: { from: b.to, insert: "\n" }, selection: { anchor: b.to + 1 }, userEvent: "input" });
    expect(ed.lfText).toBe(`Avant\n\n${TABLE}\n\n\nAprès\n`);
  });

  it("frappe à l'intérieur (curseur placé par programme) : refusée, le tableau est sélectionné", () => {
    const ed = make(DOC);
    const b = block(ed);
    ed.view.dispatch({ changes: { from: b.from + 3, insert: "x" }, userEvent: "input.type" });
    expect(ed.lfText).toBe(DOC);
    expect([sel(ed).from, sel(ed).to]).toEqual([b.from, b.to]);
  });

  it("copier le tableau sélectionné : le Markdown d'origine", () => {
    const ed = make(DOC);
    const b = block(ed);
    ed.view.focus();
    ed.view.dispatch({ selection: { anchor: b.from, head: b.to } });
    // Sélection du DOM dans l'éditeur (CodeMirror ne gère la copie que dans ce cas).
    document.getSelection()!.selectAllChildren(ed.view.contentDOM);
    (ed.view as unknown as { observer: { readSelectionRange(): void } }).observer.readSelectionRange();
    const data = new Map<string, string>();
    const ev = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { clearData: () => data.clear(), setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "" } });
    ed.view.contentDOM.dispatchEvent(ev);
    expect(data.get("text/plain")).toBe(TABLE);
  });

  it("annuler / refaire : intacts", () => {
    const ed = make(DOC);
    const b = block(ed);
    ed.view.dispatch({ selection: { anchor: b.from, head: b.to } });
    ed.view.dispatch({ changes: { from: b.from, to: b.to }, userEvent: "delete.selection" });
    expect(tables(ed)).toHaveLength(0);
    expect(undo(ed.view)).toBe(true);
    tree(ed);
    ed.view.dispatch({});
    expect(ed.lfText).toBe(DOC);
    expect(tables(ed)).toHaveLength(1);
    expect(redo(ed.view)).toBe(true);
    expect(ed.lfText).toBe("Avant\n\n\n\nAprès\n");
  });
});

describe("liens dans les cellules", () => {
  const LINKS = wide("| l |\n|---|\n| [[Wiki]] [doc](Page.md) [web](https://exemple.org) |\n");
  const down = (el: Element, init: MouseEventInit = {}) => {
    const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ...init });
    el.dispatchEvent(ev);
    return ev;
  };

  it("wikilink et lien interne : suivis comme ailleurs (onOpenLink), le tableau n'est pas sélectionné", () => {
    const onOpenLink = vi.fn();
    const ed = make(LINKS, { onOpenLink });
    const t = tables(ed)[0];
    down(t.querySelector(".cm-wl")!);
    down(t.querySelector(".cm-link[data-href='Page.md']")!, { ctrlKey: true });
    expect(onOpenLink.mock.calls).toEqual([
      ["[[Wiki]]", "wiki", false],
      ["Page.md", "markdown", true],
    ]);
    expect(sel(ed).empty).toBe(true);
  });

  it("lien externe : pas suivi au clic (comme dans le texte), le tableau est sélectionné", () => {
    const onOpenLink = vi.fn();
    const ed = make(LINKS, { onOpenLink });
    const b = block(ed);
    down(tables(ed)[0].querySelector(".cm-link[data-href^='https']")!);
    expect(onOpenLink).not.toHaveBeenCalled();
    expect([sel(ed).from, sel(ed).to]).toEqual([b.from, b.to]);
  });
});

describe("suivi du document", () => {
  it("setText qui modifie le tableau : le rendu suit", () => {
    const ed = make(DOC);
    ed.setText(DOC.replace("| 1 | 2 |", "| 1 | 2 |\n| **3** | 4 |"));
    tree(ed);
    ed.view.dispatch({});
    expect(cells(ed, "tbody td")).toEqual(["1", "2", "3", "4"]);
    expect(tables(ed)[0].querySelector("strong")?.textContent).toBe("3");
    ed.setText(DOC.replace("|---|---|", "|---|---:|"));
    tree(ed);
    ed.view.dispatch({});
    expect(tables(ed)[0].querySelector<HTMLElement>("th:nth-child(2)")!.style.textAlign).toBe("right");
  });

  it("deux éditeurs montés en même temps : chacun son tableau, sélections indépendantes", () => {
    const a = make(DOC);
    const b = make(`Autre\n\n${wide("| x | y | z |\n|---|---|---|")}\n`);
    expect(cells(a, "th")).toEqual(["a", "b"]);
    expect(cells(b, "th")).toEqual(["x", "y", "z"]);
    const ta = block(a);
    a.view.dispatch({ selection: { anchor: ta.from, head: ta.to } });
    expect(tables(a)[0].classList.contains("cm-md-table-selected")).toBe(true);
    expect(tables(b)[0].classList.contains("cm-md-table-selected")).toBe(false);
  });

  it("onglet restauré (snapshot / restore) : tableau rendu, sélection reprise", () => {
    const a = make(DOC);
    const t = block(a);
    a.view.dispatch({ selection: { anchor: t.from, head: t.to } });
    const snap = a.snapshot();
    a.destroy();
    editors.splice(editors.indexOf(a), 1);
    const b = make(DOC, { restore: snap });
    expect(tables(b)).toHaveLength(1);
    expect([sel(b).from, sel(b).to]).toEqual([t.from, t.to]);
    expect(tables(b)[0].classList.contains("cm-md-table-selected")).toBe(true);
  });
});

describe("tableau tapé en mode riche", () => {
  /** Frappe d'un bloc de texte en une transaction (un tableau large tapé caractère par caractère serait long). */
  const typeAll = (ed: MarkdownEditor, text: string) => {
    const r = sel(ed);
    ed.view.dispatch({ changes: { from: r.from, to: r.to, insert: text }, selection: { anchor: r.from + text.length }, userEvent: "input.type" });
    tree(ed);
  };

  it("reste du texte tant que le curseur y est (rangées comprises), rendu dès qu'il en sort", () => {
    const ed = make("");
    typeAll(ed, TABLE);
    expect(ed.lfText).toBe(TABLE);
    expect(tables(ed)).toHaveLength(0); // en cours de frappe
    type(ed, "\n");
    expect(tables(ed)).toHaveLength(0); // ligne vide juste dessous : toujours en cours
    type(ed, "| 3 | 4 |\n\nFin");
    expect(ed.lfText).toBe(`${TABLE}\n| 3 | 4 |\n\nFin`);
    expect(tables(ed)).toHaveLength(1);
    expect(cells(ed, "tbody td")).toEqual(["1", "2", "3", "4"]);
  });

  it("curseur déplacé hors du tableau tapé : rendu", () => {
    const ed = make("Intro\n\n");
    ed.view.dispatch({ selection: { anchor: 7 } });
    typeAll(ed, wide("| a |\n|---|"));
    expect(tables(ed)).toHaveLength(0);
    ed.view.dispatch({ selection: { anchor: 0 } });
    expect(tables(ed)).toHaveLength(1);
  });
});

describe("garde (fonction pure)", () => {
  const doc = st(DOC).doc;
  const t = findTables(st(DOC), [], "fallback")[0];

  it("ligne vide sous le tableau : texte tapé ⇒ ligne vide ajoutée ; suppression qui y remonterait du texte ⇒ sélection", () => {
    expect(guardEdit([t], t.to + 1, t.to + 1, "x", doc)).toMatchObject({ kind: "insert", newline: "before", insert: "\nx" });
    expect(guardEdit([t], t.to, t.to, "x", doc)).toMatchObject({ kind: "insert", newline: "before", pad: "\n\n" });
    expect(guardEdit([t], t.to + 1, t.to + 2, "", doc)).toEqual({ kind: "select", block: t }); // Suppr sur la ligne vide
    expect(guardEdit([t], t.to, t.to + 1, "", doc)).toEqual({ kind: "select", block: t }); // Retour arrière
    expect(guardEdit([t], t.to + 1, t.to + 1, "\n", doc)).toEqual({ kind: "ok" }); // Entrée
    expect(guardEdit([t], 0, 5, "Début", doc)).toEqual({ kind: "ok" });
  });
});

describe("relecture : déplacement de ligne, composition, coût, curseur, collage", () => {
  const lineStart = (ed: MarkdownEditor, text: string) => ed.lfText.indexOf(text);
  const at = (ed: MarkdownEditor, pos: number) => ed.view.dispatch({ selection: { anchor: pos } });

  it("Alt+↑/↓ : une ligne ne passe ni sous le tableau ni à travers ; ailleurs, inchangé", () => {
    const doc = `Avant\n\n${TABLE}\n\nAprès\nFin`;
    const ed = make(doc);
    at(ed, lineStart(ed, "Après"));
    moveLineUp(ed.view);
    expect(ed.lfText).toBe(doc); // échange avec la ligne vide de séparation refusé
    at(ed, block(ed).to + 1);
    moveLineDown(ed.view);
    moveLineUp(ed.view);
    expect(ed.lfText).toBe(doc); // la ligne de séparation ne bouge pas
    at(ed, lineStart(ed, "Fin"));
    moveLineUp(ed.view);
    expect(ed.lfText).toBe(`Avant\n\n${TABLE}\n\nFin\nAprès`); // loin du tableau : déplacée
    const top = make(`Avant\n${TABLE}\n`);
    at(top, 0);
    moveLineDown(top.view);
    expect(top.lfText).toBe(`Avant\n${TABLE}\n`); // échange avec l'en-tête refusé
    expect(tables(top)).toHaveLength(1);
  });

  it("Alt+↑/↓ contre un diagramme Mermaid : refusé aussi", () => {
    const doc = "Avant\n```mermaid\npie\n```\nAprès\n";
    const ed = make(doc);
    at(ed, lineStart(ed, "Après"));
    moveLineUp(ed.view);
    expect(ed.lfText).toBe(doc);
    at(ed, 0);
    moveLineDown(ed.view);
    expect(ed.lfText).toBe(doc);
  });

  const compose = async (ed: MarkdownEditor, text: string) => {
    ed.view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    const r = sel(ed);
    ed.view.dispatch({ changes: { from: r.from, insert: text }, selection: { anchor: r.from + text.length }, userEvent: "input.type.compose" });
    tree(ed);
    ed.view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
    await new Promise((res) => setTimeout(res, 10));
    tree(ed);
    ed.view.dispatch({});
  };

  it("composition (IME, touche morte) sur la ligne vide sous le tableau : ligne vide de séparation ajoutée à la fin", async () => {
    const ed = make(`${TABLE}\n`);
    at(ed, ed.lfText.length);
    await compose(ed, "à");
    expect(ed.lfText).toBe(`${TABLE}\n\nà`);
    expect(cells(ed, "tbody td")).toEqual(["1", "2"]);
    expect(sel(ed).head).toBe(ed.lfText.length);
  });

  it("composition au bout ou en tête du tableau, et au bout d'un diagramme : séparée à la fin", async () => {
    const end = make(TABLE);
    at(end, end.lfText.length);
    await compose(end, "ü");
    expect(end.lfText).toBe(`${TABLE}\n\nü`);
    const start = make(`${TABLE}\n`);
    at(start, 0);
    await compose(start, "é");
    expect(start.lfText).toBe(`é\n${TABLE}\n`);
    expect(tables(start)).toHaveLength(1);
    const mm = make("```mermaid\npie\n```");
    at(mm, mm.lfText.length);
    await compose(mm, "ô");
    expect(mm.lfText).toBe("```mermaid\npie\n```\nô");
  });

  it("coût borné : au-delà des plafonds du widget ⇒ texte ; rangées coupées à la largeur de l'en-tête avant l'analyse", () => {
    const n = MAX_WIDGET_COLUMNS + 100;
    const t0 = performance.now();
    const huge = make(`|${" c |".repeat(n)}\n|${"---|".repeat(n)}\n|${" **x** |".repeat(n)}\n`);
    expect(tables(huge)).toHaveLength(0); // reste du texte
    expect(huge.view.dom.querySelector(".cm-md-trow")).toBeNull(); // ni grille
    const long = make(`${wide("| a | b |\n|---|---|")}\n${`|${" **x** |".repeat(5000)}\n`.repeat(3)}`);
    const tds = [...long.view.dom.querySelectorAll(".cm-md-table tbody td")];
    expect(tds).toHaveLength(3 * (2 + FILL)); // coupées à la largeur de l'en-tête
    expect(tds[0].querySelector("strong")?.textContent).toBe("x");
    expect(performance.now() - t0).toBeLessThan(6000);
  });

  it("passage du mode Markdown au mode riche, curseur dans le tableau : ramené au bord ; la frappe n'est pas refusée", () => {
    const opts = options(DOC, { mode: "markdown" });
    const ed = make(DOC, { mode: "markdown" });
    const b = block(ed);
    at(ed, b.to - 3);
    ed.setOptions({ ...opts, mode: "rich" });
    expect(sel(ed).head).toBe(b.to);
    type(ed, "x");
    expect(ed.lfText).toBe(`Avant\n\n${TABLE}\n\nx\n\nAprès\n`);
    // Instantané pris en mode Markdown, repris en mode riche : bord le plus proche.
    const md = make(DOC, { mode: "markdown" });
    at(md, b.from + 2);
    const rich = make(DOC, { restore: md.snapshot() });
    expect(sel(rich).head).toBe(b.from);
  });

  it("setText qui place le curseur dans un tableau rendu : ramené au bord", () => {
    const ed = make("Avant\n\nx");
    at(ed, 8);
    ed.setText(`Avant\n\n${TABLE}`);
    tree(ed);
    ed.view.dispatch({});
    const b = block(ed);
    expect([b.from, b.to]).toEqual([7, 7 + TABLE.length]);
    expect([b.from, b.to]).toContain(sel(ed).head);
  });

  it("liens d'un collage / dépôt dont la position tombe dans un tableau rendu : insérés sous lui, suivis par l'annulation", () => {
    const ed = make(DOC);
    const b = block(ed);
    expect(insertLinks(ed.view, b.from + 3, ["![](a.png)"], ["tok1"])).toBe(true);
    expect(ed.lfText).toBe(`Avant\n\n${TABLE}\n\n![](a.png)\n\nAprès\n`);
    expect(cells(ed, "tbody td")).toEqual(["1", "2"]);
    expect(pasteTokens(ed.view.state)).toEqual(["tok1"]);
    expect(undo(ed.view)).toBe(true);
    expect(ed.lfText).toBe(DOC);
  });
});
