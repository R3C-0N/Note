// @vitest-environment jsdom
// Tableaux MODIFIABLES en mode riche (lots 3 et 4) : texte habillé en grille
// (grid.ts) et garde des cellules (guard.ts), dans un vrai EditorView.
import { cursorCharLeft, cursorCharRight, moveLineDown, moveLineUp, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});

import { type EditorOptions, MarkdownEditor, insertLinks } from "../markdown/editor";
import { pasteLinksRange, pasteTokens } from "../markdown/pasteUndo";
import { gridColumns } from "../markdown/table/grid";
import { parseTable } from "../markdown/table/edit";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const TABLE = "| a | b |\n|---|---|\n| 1 | 2 |";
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
  ed.view.dispatch({}); // arbre complet ⇒ décorations recalculées
  editors.push(ed);
  return ed;
}

const sel = (ed: MarkdownEditor) => ed.view.state.selection.main;
const at = (ed: MarkdownEditor, anchor: number, head = anchor) => ed.view.dispatch({ selection: { anchor, head } });
const refresh = (ed: MarkdownEditor) => {
  tree(ed);
  ed.view.dispatch({});
};
/** Espace sans chasse du widget de cellule vide. */
const ZWSP = String.fromCharCode(0x200b);
/** Lignes de rangée rendues : textes des cellules. */
const rows = (ed: MarkdownEditor) =>
  [...ed.view.dom.querySelectorAll<HTMLElement>(".cm-line.cm-md-trow")].map((l) =>
    [...l.children].filter((c) => c.classList.contains("cm-md-tcell")).map((c) => (c.textContent ?? "").split(ZWSP).join("")),
  );
const key = (ed: MarkdownEditor, k: string, init: KeyboardEventInit = {}) => runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: k, ...init }), "editor");

/** Frappe au clavier, caractère par caractère (comme l'entrée de CodeMirror). */
function type(ed: MarkdownEditor, text: string) {
  for (const ch of text) {
    const r = sel(ed);
    ed.view.dispatch({ changes: { from: r.from, to: r.to, insert: ch }, selection: { anchor: r.from + 1 }, userEvent: ch === "\n" ? "input" : "input.type" });
    tree(ed);
  }
}

describe("rendu en grille (lot 3)", () => {
  it("le tableau reste du texte : rangées en grille, cellules, trait d'en-tête ; aucun widget", () => {
    const ed = make(DOC);
    expect(ed.view.dom.querySelector(".cm-md-table")).toBeNull();
    const lines = [...ed.view.dom.querySelectorAll<HTMLElement>(".cm-line.cm-md-trow")];
    expect(lines).toHaveLength(2);
    expect(lines[0].classList.contains("cm-md-thead")).toBe(true);
    expect(lines[1].classList.contains("cm-md-tbody")).toBe(true);
    expect(lines[1].classList.contains("cm-md-tfirst")).toBe(true);
    expect(rows(ed)).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    // Mêmes colonnes pour toutes les rangées, en poids `fr`.
    expect(lines[0].style.gridTemplateColumns).toMatch(/fr/);
    expect(lines[1].style.gridTemplateColumns).toBe(lines[0].style.gridTemplateColumns);
    // Ligne de délimitation : cachée, rendue comme le trait sous l'en-tête.
    const delim = ed.view.dom.querySelector<HTMLElement>(".cm-line.cm-md-tdelim")!;
    expect(delim.textContent).toBe("");
    // Aucun `|` visible ; le texte du document est intact.
    expect(lines.map((l) => l.textContent).join("")).toBe("ab12");
    expect(ed.lfText).toBe(DOC);
  });

  it("les seuls éléments de grille sont les cellules (pas de `|` caché ni de texte nu en plus)", () => {
    const ed = make("| **gras** |  | x \\| y |\n|:-:|--:|---|\n| [[Wiki]] | 2 |\n| a<br>b | | c | trop |\n");
    for (const line of ed.view.dom.querySelectorAll<HTMLElement>(".cm-line.cm-md-trow")) {
      for (const node of line.childNodes) {
        const el = node as HTMLElement;
        const isCell = el.nodeType === 1 && el.classList.contains("cm-md-tcell");
        const isBuffer = el.nodeType === 1 && el.classList.contains("cm-widgetBuffer");
        expect(isCell || isBuffer, `${line.textContent} : ${el.nodeName} ${el.className ?? ""}`).toBe(true);
      }
    }
    expect(rows(ed)).toEqual([
      ["gras", "", "x | y"],
      ["Wiki", "2"], // rangée courte : complétée à l'affichage seulement
      ["ab", "", "c"], // cellule en trop : cachée
    ]);
  });

  it("alignements, cellule vide (widget), `<br>` affiché comme un saut de ligne, mise en forme en ligne", () => {
    const ed = make("| G | C | D |\n|:--|:-:|--:|\n| **g** |  | l1<br>l2 |\n| `a<br>b` | x | y |\n");
    const head = ed.view.dom.querySelector(".cm-md-thead")!;
    const cls = [...head.querySelectorAll(".cm-md-tcell")].map((c) => c.className);
    expect(cls).toEqual(["cm-md-tcell cm-md-tcell-left", "cm-md-tcell cm-md-tcell-center", "cm-md-tcell cm-md-tcell-right"]);
    const body = ed.view.dom.querySelectorAll(".cm-md-tbody")[0];
    expect(body.querySelector(".cm-md-tcell .cm-md-strong")?.textContent).toBe("g");
    expect(body.querySelectorAll(".cm-md-tcell")[1].querySelector(".cm-md-tempty")).not.toBeNull();
    expect(body.querySelectorAll(".cm-md-tcell")[2].querySelector(".cm-md-br br")).not.toBeNull();
    // Dans du code en ligne, `<br>` reste du texte.
    const code = ed.view.dom.querySelectorAll(".cm-md-tbody")[1];
    expect(code.querySelector(".cm-md-br")).toBeNull();
    expect(code.querySelector(".cm-md-code")?.textContent).toBe("a<br>b");
  });

  it("styles (app.css) : rangée en grille, enfants autres que les cellules hors du flux, traits horizontaux seuls", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(process.cwd(), "src/app.css"), "utf8").replace(/\r\n/g, "\n");
    const rule = (sel: string) => {
      const at = css.indexOf(`\n${sel} {`);
      return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
    };
    expect(rule(".cm-mode-rich .cm-line.cm-md-trow")).toMatch(/display:\s*grid/);
    expect(rule(".cm-mode-rich .cm-md-trow > :not(.cm-md-tcell)")).toMatch(/position:\s*absolute/);
    expect(rule(".cm-mode-rich .cm-line.cm-md-tdelim")).toMatch(/border-top:\s*2px solid var\(--muted\)/);
    expect(rule(".cm-mode-rich .cm-md-tbody:not(.cm-md-tfirst)")).toMatch(/border-top:\s*1px solid var\(--tile-hover\)/);
    const grid = css.slice(css.indexOf("/* Tableaux MODIFIABLES"), css.indexOf(".cm-mode-rich .cm-md-br"));
    expect(grid.length).toBeGreaterThan(0);
    expect(grid).not.toMatch(/border-(left|right)\s*:/);
  });

  it("poids des colonnes d'après la largeur d'affichage du texte (bornés)", () => {
    const t = parseTable(`| a | une cellule bien plus longue |\n|---|---|\n| 日本 | ${"x".repeat(80)} |`)!;
    expect(gridColumns(t)).toBe("minmax(0, 4fr) minmax(0, 30fr)");
  });

  it("tableau dans une citation ou une liste : texte brut ; mode Markdown : texte brut", () => {
    const q = make(`> ${TABLE.replace(/\n/g, "\n> ")}\n`);
    expect(q.view.dom.querySelector(".cm-md-trow")).toBeNull();
    const md = make(DOC, { mode: "markdown" });
    expect(md.view.dom.querySelector(".cm-md-trow")).toBeNull();
    expect(md.view.dom.textContent).toContain("| a | b |");
  });

  it("flèches gauche / droite : d'une cellule à l'autre (le curseur ne se pose jamais sur un `|`)", () => {
    const ed = make(DOC);
    const p = (s: string) => ed.lfText.indexOf(s, 7);
    at(ed, p("a") + 1);
    cursorCharRight(ed.view);
    expect(sel(ed).head).toBe(p("b"));
    cursorCharRight(ed.view);
    cursorCharRight(ed.view);
    expect(sel(ed).head).toBe(p("1")); // passe la ligne de délimitation
    cursorCharLeft(ed.view);
    expect(sel(ed).head).toBe(p("b") + 1);
    at(ed, p("2") + 1);
    cursorCharRight(ed.view);
    expect(sel(ed).head).toBe(p("| 2 |") + 6); // ligne vide sous le tableau
    at(ed, p("a"));
    cursorCharLeft(ed.view);
    expect(sel(ed).head).toBe(6); // ligne vide au-dessus
  });

  it("curseur sur la ligne de délimitation : montrée en texte", () => {
    const ed = make(DOC);
    at(ed, ed.lfText.indexOf("|---|") + 2);
    expect(ed.view.dom.querySelector(".cm-md-tdelim")).toBeNull();
    at(ed, 0);
    expect(ed.view.dom.querySelector(".cm-md-tdelim")).not.toBeNull();
  });

  it("setText, deux éditeurs, onglet restauré : la grille suit", () => {
    const a = make(DOC);
    const b = make("| x | y | z |\n|---|---|---|\n");
    expect(rows(a)).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(rows(b)).toEqual([["x", "y", "z"]]);
    a.setText(DOC.replace("| 1 | 2 |", "| 1 | 2 |\n| **3** | 4 |"));
    refresh(a);
    expect(rows(a)[2]).toEqual(["3", "4"]);
    const cell = a.lfText.indexOf("4");
    at(a, cell);
    const snap = a.snapshot();
    const text = a.lfText;
    a.destroy();
    editors.splice(editors.indexOf(a), 1);
    const c = make(text, { restore: snap });
    expect(rows(c)[2]).toEqual(["3", "4"]);
    expect(sel(c).head).toBe(cell);
  });
});

describe("garde des cellules (lot 4)", () => {
  const cellPos = (ed: MarkdownEditor, s: string) => ed.lfText.indexOf(s, 7);

  it("frappe dans une cellule ; `|` tapé ⇒ `\\|` ; une seule annulation", () => {
    const ed = make(DOC);
    at(ed, cellPos(ed, "a") + 1);
    type(ed, "x|y");
    expect(ed.lfText).toBe(DOC.replace("| a |", "| ax\\|y |"));
    expect(sel(ed).head).toBe(cellPos(ed, "ax") + 5);
    refresh(ed);
    expect(rows(ed)[0]).toEqual(["ax|y", "b"]);
    undo(ed.view);
    undo(ed.view);
    undo(ed.view);
    expect(ed.lfText).toBe(DOC);
  });

  it("frappe dans une cellule vide (widget) : le texte y va", () => {
    const ed = make("| a | b |\n|---|---|\n|  | 2 |\n");
    const t = parseTable(ed.lfText)!;
    at(ed, t.rows[0].cells[0].from);
    type(ed, "z");
    expect(ed.lfText).toBe("| a | b |\n|---|---|\n| z | 2 |\n");
  });

  it("Retour arrière en début de cellule, Suppr en fin de cellule : rien", () => {
    const ed = make(DOC);
    at(ed, cellPos(ed, "b"));
    expect(key(ed, "Backspace")).toBe(true);
    expect(ed.lfText).toBe(DOC);
    at(ed, cellPos(ed, "1"));
    key(ed, "Backspace"); // début de la première cellule d'une rangée
    expect(ed.lfText).toBe(DOC);
    at(ed, cellPos(ed, "a"));
    key(ed, "Backspace"); // début du tableau
    expect(ed.lfText).toBe(DOC);
    at(ed, cellPos(ed, "a") + 1);
    key(ed, "Delete");
    expect(ed.lfText).toBe(DOC);
    at(ed, cellPos(ed, "2") + 1);
    key(ed, "Delete"); // fin de la dernière cellule
    expect(ed.lfText).toBe(DOC);
    // Dans la cellule : normal.
    at(ed, cellPos(ed, "a") + 1);
    key(ed, "Backspace");
    expect(ed.lfText).toBe(DOC.replace("| a |", "|  |"));
  });

  it("suppression sur plusieurs cellules : contenus vidés, structure gardée ; frappe dessus : dans la première", () => {
    const ed = make(DOC);
    const del = (from: number, to: number, insert = "", userEvent = "delete.selection") =>
      ed.view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent });
    del(cellPos(ed, "a"), cellPos(ed, "2") + 1);
    expect(ed.lfText).toBe("Avant\n\n|  |  |\n|---|---|\n|  |  |\n\nAprès\n");
    undo(ed.view);
    expect(ed.lfText).toBe(DOC);
    del(cellPos(ed, "b"), cellPos(ed, "1") + 1, "z", "input.type");
    expect(ed.lfText).toBe("Avant\n\n| a | z |\n|---|---|\n|  | 2 |\n\nAprès\n");
    expect(sel(ed).head).toBe(ed.lfText.indexOf("z") + 1);
    undo(ed.view);
    // Depuis le texte au-dessus : le texte est supprimé, le saut de ligne qui précède le tableau gardé.
    del(2, cellPos(ed, "1") + 1);
    expect(ed.lfText).toBe("Av\n|  |  |\n|---|---|\n|  | 2 |\n\nAprès\n");
    undo(ed.view);
    // Jusque dans le texte dessous : ligne vide de séparation gardée.
    del(cellPos(ed, "2"), ed.lfText.indexOf("près"));
    expect(ed.lfText).toBe("Avant\n\n| a | b |\n|---|---|\n| 1 |  |\n\nprès\n");
    undo(ed.view);
    // Tout le tableau : supprimé.
    del(7, 7 + TABLE.length);
    expect(ed.lfText).toBe("Avant\n\n\n\nAprès\n");
  });

  it("collage de plusieurs lignes dans une cellule : jointes par `<br>` ; `|` échappé", () => {
    const ed = make(DOC);
    const p = cellPos(ed, "1") + 1;
    ed.view.dispatch({ changes: { from: p, insert: "\nl1|x\nl2" }, userEvent: "input.paste" });
    expect(ed.lfText).toBe(DOC.replace("| 1 |", "| 1<br>l1\\|x<br>l2 |"));
    expect(sel(ed).head).toBe(p + "<br>l1\\|x<br>l2".length);
    expect(undo(ed.view)).toBe(true); // une seule annulation
    expect(ed.lfText).toBe(DOC);
  });

  it("insertLinks dans une cellule : liens séparés par une espace, suivis par l'annulation du collage", () => {
    const ed = make(DOC);
    const p = cellPos(ed, "1") + 1;
    expect(insertLinks(ed.view, p, ["![](a.png)", "[b](b.pdf)"], ["tok1"])).toBe(true);
    expect(ed.lfText).toBe(DOC.replace("| 1 |", "| 1![](a.png) [b](b.pdf) |"));
    expect(pasteTokens(ed.view.state)).toEqual(["tok1"]);
    expect(undo(ed.view)).toBe(true);
    expect(ed.lfText).toBe(DOC);
  });

  it("position hors cellule (programme) : texte ramené dans la cellule voisine ; en tête du tableau : au-dessus", () => {
    const ed = make(DOC);
    const delim = ed.lfText.indexOf("|---|");
    ed.view.dispatch({ changes: { from: delim + 2, insert: "x" }, userEvent: "input.type" });
    expect(ed.lfText).toBe(DOC.replace("| a | b |", "| a | bx |"));
    undo(ed.view);
    const rowEnd = ed.lfText.indexOf("| 1 | 2 |") + 9;
    ed.view.dispatch({ changes: { from: rowEnd - 9, insert: "y" }, userEvent: "input.type" });
    expect(ed.lfText).toBe(DOC.replace("| 1 |", "| 1y |"));
    undo(ed.view);
    ed.view.dispatch({ changes: { from: 7, insert: "z" }, userEvent: "input.type" });
    expect(ed.lfText).toBe(DOC.replace(TABLE, `z\n\n${TABLE}`));
  });

  it("composition IME dans une cellule : jamais réécrite", () => {
    const ed = make(DOC);
    const p = cellPos(ed, "a") + 1;
    ed.view.dispatch({ changes: { from: p, insert: "é" }, selection: { anchor: p + 1 }, userEvent: "input.type.compose" });
    expect(ed.lfText).toBe(DOC.replace("| a |", "| aé |"));
  });

  it("ligne vide sous le tableau : règle commune conservée ; Retour arrière l'efface si rien ne s'y colle", () => {
    const ed = make(`${TABLE}\n`);
    at(ed, ed.lfText.length);
    type(ed, "ok");
    expect(ed.lfText).toBe(`${TABLE}\n\nok`);
    const end = make(`${TABLE}\n`);
    at(end, end.lfText.length);
    expect(key(end, "Backspace")).toBe(true);
    expect(end.lfText).toBe(TABLE);
    const glue = make(`${TABLE}\n\nAprès`);
    at(glue, TABLE.length + 1);
    key(glue, "Backspace");
    expect(glue.lfText).toBe(`${TABLE}\n\nAprès`); // « Après » se collerait au tableau : rien
  });

  it("tableau tapé à la main : en-tête, délimitation, rangées en Markdown brut", () => {
    const ed = make("");
    type(ed, "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |");
    expect(ed.lfText).toBe("| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |");
    refresh(ed);
    at(ed, 0);
    expect(rows(ed)).toEqual([
      ["a", "b"],
      ["1", "2"],
      ["3", "4"],
    ]);
    // Rangée complète : la frappe à son bout part sous le tableau.
    at(ed, ed.lfText.length);
    type(ed, "x");
    expect(ed.lfText).toBe("| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\nx");
  });

  it("déplacement de ligne (`move.line`) qui touche le tableau : refusé (Alt+↑/↓ : commande du tableau, voir table-keys)", () => {
    const doc = `Avant\n\n${TABLE}\n\nAprès\nFin`;
    const ed = make(doc);
    at(ed, ed.lfText.indexOf("1"));
    moveLineUp(ed.view);
    moveLineDown(ed.view);
    expect(ed.lfText).toBe(doc);
    at(ed, ed.lfText.indexOf("Après"));
    moveLineUp(ed.view);
    expect(ed.lfText).toBe(doc); // la ligne de séparation ne bouge pas
    at(ed, ed.lfText.indexOf("Fin"));
    moveLineUp(ed.view);
    expect(ed.lfText).toBe(`Avant\n\n${TABLE}\n\nFin\nAprès`);
  });

  it("commandes du tableau (`input.table`) : jamais corrigées", () => {
    const ed = make(DOC);
    const t = parseTable(TABLE, 7)!;
    ed.view.dispatch({ changes: { from: t.to, insert: "\n|  |  |" }, userEvent: "input.table" });
    expect(ed.lfText).toBe(DOC.replace(TABLE, `${TABLE}\n|  |  |`));
  });
});

describe("relecture des lots 3-4", () => {
  const cellPos = (ed: MarkdownEditor, s: string, from = 0) => ed.lfText.indexOf(s, from);
  /** Glisser-déposer interne : suppression à la source, insertion à la cible (comme `dropText`). */
  const moveDrop = (ed: MarkdownEditor, from: number, to: number, at: number) => {
    const text = ed.lfText.slice(from, to);
    const changes = ed.view.state.changes([{ from, to }, { from: at, insert: text }]);
    ed.view.dispatch({ changes, selection: { anchor: changes.mapPos(at, -1), head: changes.mapPos(at, 1) }, userEvent: "move.drop" });
  };

  it("B1 : texte déplacé à la souris dans une cellule : `|` échappé, une seule cellule", () => {
    const doc = `${TABLE}\n\nmot a|b fin\n`;
    const ed = make(doc);
    const src = doc.indexOf("a|b");
    moveDrop(ed, src, src + 3, cellPos(ed, "1") + 1);
    expect(ed.lfText).toBe(`| a | b |\n|---|---|\n| 1a\\|b | 2 |\n\nmot  fin\n`);
    refresh(ed);
    expect(rows(ed)[1]).toEqual(["1a|b", "2"]);
  });

  it("B1 : sélection sur plusieurs cellules déplacée à la souris : cellules vidées, structure gardée", () => {
    const ed = make(DOC);
    const from = cellPos(ed, "b", 7);
    const to = cellPos(ed, "1", 7) + 1;
    moveDrop(ed, from, to, ed.lfText.indexOf("Après") + 5);
    const t = parseTable(ed.lfText.slice(7, 7 + "| a |  |\n|---|---|\n|  | 2 |".length), 7);
    expect(ed.lfText.startsWith("Avant\n\n| a |  |\n|---|---|\n|  | 2 |\n\nAprès")).toBe(true);
    expect([t?.cols, t?.rows.length]).toEqual([2, 1]);
  });

  it("B1 : déplacement à la souris dans un diagramme Mermaid ou un tableau de repli : refusé", () => {
    const mm = "```mermaid\npie\n```\n\nmot\n";
    const ed = make(mm);
    const w = mm.indexOf("mot");
    moveDrop(ed, w, w + 3, mm.indexOf("pie") + 1);
    expect(ed.lfText).toBe(mm);
    const wide = `|${" h |".repeat(120)}\n|${"---|".repeat(120)}\n|${" x |".repeat(120)}\n\nmot\n`;
    const fb = make(wide);
    expect(fb.view.dom.querySelector(".cm-md-table")).not.toBeNull();
    const m = wide.indexOf("mot");
    moveDrop(fb, m, m + 3, 5);
    expect(fb.lfText).toBe(wide);
  });

  it("C1 : `|` tapé sur la ligne vide sous le tableau, paragraphe juste après : il n'est pas avalé", () => {
    const ed = make(`${TABLE}\n\nAprès`);
    at(ed, TABLE.length + 1);
    type(ed, "|");
    expect(ed.lfText).toBe(`${TABLE}\n|\n\nAprès`);
    expect(sel(ed).head).toBe(TABLE.length + 2);
    // Ligne suivante absente : la rangée se tape normalement.
    const end = make(`${TABLE}\n`);
    at(end, TABLE.length + 1);
    type(end, "| 3 | 4 |");
    expect(end.lfText).toBe(`${TABLE}\n| 3 | 4 |`);
  });

  it("C2 : passage de 2 000 à 2 001+ cellules en tapant une rangée : aucune frappe perdue, curseur cohérent", () => {
    const body = Array.from({ length: 999 }, () => "| x | y |").join("\n");
    const doc = `Intro\n\n| a | b |\n|---|---|\n${body}\n`; // 2 × 1 000 = 2 000 cellules : modifiable
    const ed = make(doc);
    expect(ed.view.dom.querySelector(".cm-md-trow")).not.toBeNull();
    at(ed, doc.length);
    type(ed, "| 3 | 4 |");
    expect(ed.lfText).toBe(`${doc}| 3 | 4 |`);
    expect(sel(ed).head).toBe(ed.lfText.length);
    at(ed, 0); // curseur sorti : rendu de repli (2 002 cellules)
    refresh(ed);
    expect(ed.view.dom.querySelector(".cm-md-table")).not.toBeNull();
    expect(ed.lfText).toBe(`${doc}| 3 | 4 |`);
  });

  it("C3 : composition dans une cellule vide : le widget n'est pas reconstruit pendant la composition", async () => {
    const doc = "| a | b |\n|---|---|\n|  | 2 |\n";
    const ed = make(doc);
    const pos = parseTable(doc)!.rows[0].cells[0].from;
    at(ed, pos);
    const empty = ed.view.dom.querySelector(".cm-md-tempty")!;
    expect(empty).not.toBeNull();
    ed.view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    // jsdom : l'observateur de composition de CodeMirror ne voit pas l'événement synthétique ;
    // état « composition commencée » posé comme il le ferait.
    (ed.view as unknown as { inputState: { composing: number } }).inputState.composing = 0;
    expect(ed.view.compositionStarted).toBe(true);
    ed.view.dispatch({ changes: { from: pos, insert: "é" }, selection: { anchor: pos + 1 }, userEvent: "input.type.compose" });
    tree(ed);
    // Décorations déplacées, pas reconstruites : le widget de cellule vide est toujours là (le
    // texte composé passe devant lui) ; reconstruites, elles l'auraient retiré sous la composition.
    expect(ed.view.dom.querySelector(".cm-md-tempty")).not.toBeNull();
    expect(ed.lfText).toBe("| a | b |\n|---|---|\n| é | 2 |\n");
    (ed.view as unknown as { inputState: { composing: number } }).inputState.composing = -1;
    ed.view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 30));
    expect(ed.view.dom.querySelector(".cm-md-tempty")).toBeNull(); // recalculé à la fin
    expect(rows(ed)[1]).toEqual(["é", "2"]);
  });

  it("C4 : suppression à cheval sur deux tableaux : cellules vidées dans chacun, texte entre eux supprimé", () => {
    const T2 = "| c | d |\n|---|---|\n| 3 | 4 |";
    const doc = `${TABLE}\n\nentre\n\n${T2}\n`;
    const ed = make(doc);
    ed.view.dispatch({ changes: { from: doc.indexOf("2"), to: doc.indexOf("c") + 1 }, userEvent: "delete.selection" });
    expect(ed.lfText).toBe("| a | b |\n|---|---|\n| 1 |  |\n\n|  | d |\n|---|---|\n| 3 | 4 |\n");
    undo(ed.view);
    expect(ed.lfText).toBe(doc);
    // Premier tableau entièrement couvert : supprimé ; le second, vidé là où la sélection le touche.
    ed.view.dispatch({ changes: { from: 0, to: doc.indexOf("c") + 1 }, userEvent: "delete.selection" });
    expect(ed.lfText).toBe("\n|  | d |\n|---|---|\n| 3 | 4 |\n");
  });

  it("S3 : texte multiligne déposé depuis l'extérieur dans une cellule : sauts de ligne ⇒ `<br>`", () => {
    const ed = make(DOC);
    const p = cellPos(ed, "1", 7) + 1;
    ed.view.dispatch({ changes: { from: p, insert: "l1\nl2" }, userEvent: "input.drop" });
    expect(ed.lfText).toBe(DOC.replace("| 1 |", "| 1l1<br>l2 |"));
  });

  it("S5 : liens insérés dans une cellule (corrigés) : plage suivie par pasteUndo = texte réellement inséré", () => {
    const ed = make(DOC);
    const p = cellPos(ed, "1", 7) + 1;
    insertLinks(ed.view, p, ["![](a.png)", "[b](b.pdf)"], ["tok1"]);
    const inserted = "![](a.png) [b](b.pdf)";
    expect(pasteLinksRange(ed.view.state, ["tok1"])).toEqual({ tokens: ["tok1"], from: p, to: p + inserted.length });
    expect(ed.lfText.slice(p, p + inserted.length)).toBe(inserted);
  });

  it("S1 : frappe loin du tableau : la grille suit (décorations déplacées)", () => {
    const ed = make(DOC);
    at(ed, 2);
    type(ed, "xyz");
    expect(ed.lfText).toBe(`Avxyzant\n\n${TABLE}\n\nAprès\n`);
    expect(rows(ed)).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    at(ed, ed.lfText.indexOf("a |") + 1);
    type(ed, "!");
    expect(ed.lfText).toContain("| a! | b |");
  });

  it("tableau de repli et tableau modifiable dans le même document", () => {
    const wide = `|${" h |".repeat(120)}\n|${"---|".repeat(120)}\n|${" x |".repeat(120)}`;
    const doc = `${wide}\n\n${TABLE}\n`;
    const ed = make(doc);
    expect(ed.view.dom.querySelectorAll(".cm-md-table")).toHaveLength(1);
    expect(rows(ed)).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    at(ed, doc.indexOf("| 1 |") + 3);
    type(ed, "|");
    expect(ed.lfText).toBe(doc.replace("| 1 |", "| 1\\| |"));
  });
});
