// @vitest-environment jsdom
// Insertion « Tableau… » (lot 8) dans un vrai EditorView : texte et lignes
// vides autour, curseur dans la première cellule de l'en-tête, un seul Ctrl+Z,
// refus en lecture seule et dans un tableau ; ouverture de la grille.
import { undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});
const picker = vi.hoisted(() => ({ opened: [] as ((r: number, c: number) => void)[] }));
vi.mock("../markdown/table/picker", () => ({
  openTablePicker: (_view: unknown, onPick: (r: number, c: number) => void) => {
    picker.opened.push(onPick);
    return () => {};
  },
}));

import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import { tableSpans } from "../markdown/table/blocks";
import { buildTable } from "../markdown/table/edit";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
  picker.opened = [];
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
const head = (ed: MarkdownEditor) => ed.view.state.selection.main.head;
const p = (ed: MarkdownEditor, s: string, from = 0) => ed.lfText.indexOf(s, from);
/** Tableau vide 3 × 2 (en-tête + 2 rangées, 2 colonnes). */
const T32 = "|     |     |\n| --- | --- |\n|     |     |\n|     |     |";

describe("buildTable : lignes EN-TÊTE COMPRIS", () => {
  it("3 × 2 : un en-tête et deux rangées ; 1 × 1 : l'en-tête seul ; bornes", () => {
    expect(buildTable(3, 2).text).toBe(T32);
    expect(buildTable(1, 1).text).toBe("|     |\n| --- |");
    expect(buildTable(0, 0).text).toBe("|     |\n| --- |");
    expect(buildTable(3, 2).cursor).toBe(2);
  });
});

describe("MarkdownEditor.insertTable", () => {
  it("ligne vide entre deux paragraphes (séparés par des lignes vides) : le tableau la remplace, lignes vides gardées", () => {
    const ed = make("Avant\n\n\n\nAprès\n");
    at(ed, 7); // deuxième ligne vide
    expect(ed.insertTable(3, 2)).toBe(true);
    expect(ed.lfText).toBe(`Avant\n\n${T32}\n\nAprès\n`);
    expect(head(ed)).toBe(p(ed, "|") + 2);
  });

  it("ligne de texte : dessous, après une ligne vide ; ligne suivante collée : ligne vide ajoutée", () => {
    const ed = make("Avant\nAprès");
    at(ed, 2);
    ed.insertTable(3, 2);
    expect(ed.lfText).toBe(`Avant\n\n${T32}\n\nAprès`);
    expect(head(ed)).toBe(7 + 2);
  });

  it("ligne vide juste sous du texte : ligne vide gardée au-dessus", () => {
    const ed = make("Avant\n\nAprès");
    at(ed, 6);
    ed.insertTable(2, 3);
    expect(ed.lfText).toBe(`Avant\n\n${buildTable(2, 3).text}\n\nAprès`);
  });

  it("fin du document : une ligne vide ajoutée sous le tableau ; document vide", () => {
    const ed = make("Texte");
    at(ed, 5);
    ed.insertTable(2, 2);
    expect(ed.lfText).toBe(`Texte\n\n${buildTable(2, 2).text}\n`);
    const empty = make("");
    empty.insertTable(1, 1);
    expect(empty.lfText).toBe("|     |\n| --- |\n");
    expect(head(empty)).toBe(2);
  });

  it("sélection non vide (bulle) : rien n'est remplacé, insertion sous la ligne du curseur", () => {
    const ed = make("Un mot ici\n");
    at(ed, 3, 6);
    ed.insertTable(2, 2);
    expect(ed.lfText).toBe(`Un mot ici\n\n${buildTable(2, 2).text}\n`);
  });

  it("tableau modifiable reconnu, curseur dans la première cellule : la frappe y va, Tab passe à la suivante", () => {
    const ed = make("Avant\n");
    at(ed, 5);
    ed.insertTable(3, 3);
    tree(ed);
    const spans = tableSpans(ed.view.state);
    expect(spans).toHaveLength(1);
    expect(spans[0].kind).toBe("editable");
    expect(head(ed)).toBe(spans[0].from + 2);
    ed.view.dispatch({ changes: { from: head(ed), insert: "x" }, selection: { anchor: head(ed) + 1 }, userEvent: "input.type" });
    tree(ed);
    expect(runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Tab" }), "editor")).toBe(true);
    expect(ed.lfText.split("\n")[2]).toBe("| x    |     |     |");
  });

  it("un seul Ctrl+Z retire le tableau (et pas la frappe d'avant)", () => {
    const ed = make("Avant\n");
    at(ed, 5);
    ed.view.dispatch({ changes: { from: 5, insert: "!" }, selection: { anchor: 6 }, userEvent: "input.type" });
    ed.insertTable(3, 2);
    expect(ed.lfText).toContain(T32);
    expect(undo(ed.view)).toBe(true);
    expect(ed.lfText).toBe("Avant!\n");
  });

  it("mode Markdown : même insertion (texte)", () => {
    const ed = make("Avant\n", { mode: "markdown" });
    at(ed, 5);
    expect(ed.insertTable(3, 2)).toBe(true);
    expect(ed.lfText).toBe(`Avant\n\n${T32}\n`);
  });

  it("refusée en lecture seule", () => {
    const ed = make("Avant\n", { readOnly: true });
    at(ed, 5);
    expect(ed.insertTable(3, 2)).toBe(false);
    expect(ed.tablePicker()).toBe(false);
    expect(ed.lfText).toBe("Avant\n");
    expect(picker.opened).toHaveLength(0);
  });

  it("refusée quand le curseur ou la sélection est dans un tableau (riche et Markdown)", () => {
    const doc = "Avant\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAprès\n";
    for (const mode of ["rich", "markdown"] as const) {
      const ed = make(doc, { mode });
      at(ed, p(ed, "1"));
      expect(ed.insertTable(2, 2), mode).toBe(false);
      expect(ed.tablePicker(), mode).toBe(false);
      at(ed, p(ed, "a"), p(ed, "2") + 1);
      expect(ed.insertTable(2, 2), mode).toBe(false);
      // Curseur (head) dans le tableau, ancre au-dessus.
      at(ed, 0, p(ed, "1"));
      expect(ed.insertTable(2, 2), mode).toBe(false);
      expect(ed.lfText).toBe(doc);
    }
    expect(picker.opened).toHaveLength(0);
  });
});

describe("MarkdownEditor.tablePicker", () => {
  it("ouvre la grille ; la taille choisie est insérée au curseur", async () => {
    const ed = make("Avant\n");
    at(ed, 5);
    expect(ed.tablePicker()).toBe(true);
    await vi.waitFor(() => expect(picker.opened).toHaveLength(1));
    picker.opened[0](3, 2);
    expect(ed.lfText).toBe(`Avant\n\n${T32}\n`);
    expect(head(ed)).toBe(p(ed, "|") + 2);
  });
});

describe("relecture : bloc de code ou HTML, liste, citation, gros tableau", () => {
  const CODE_DOCS: [string, string, string][] = [
    ["bloc délimité", "Avant\n\n```js\nlet a = 1;\n```\n\nAprès\n", "let a"],
    ["bloc indenté", "Avant\n\n    code indenté\n\nAprès\n", "code indenté"],
    ["bloc HTML", "Avant\n\n<div>\nhtml\n</div>\n\nAprès\n", "html"],
  ];

  it("tableau et diagramme refusés dans un bloc de code ou HTML (deux modes) ; `insertBlocked` publié", () => {
    for (const [name, doc, needle] of CODE_DOCS) {
      for (const mode of ["rich", "markdown"] as const) {
        const ed = make(doc, { mode });
        at(ed, p(ed, needle) + 2);
        expect(ed.cursorState().insertBlocked, `${name} ${mode}`).toBe(true);
        expect(ed.insertTable(2, 2), `${name} ${mode}`).toBe(false);
        expect(ed.tablePicker(), `${name} ${mode}`).toBe(false);
        expect(ed.insertDiagram(), `${name} ${mode}`).toBe(false);
        expect(ed.diagramGallery(), `${name} ${mode}`).toBe(false);
        expect(ed.lfText).toBe(doc);
        // Hors du bloc : permis.
        at(ed, p(ed, "Après") + 2);
        expect(ed.cursorState().insertBlocked, `${name} ${mode}`).toBeUndefined();
      }
    }
    expect(picker.opened).toHaveLength(0);
  });

  it("ligne de liste : tableau au premier niveau, après une ligne vide (la liste se termine)", () => {
    const ed = make("- un\n- deux\n");
    at(ed, p(ed, "deux") + 2);
    ed.insertTable(2, 2);
    tree(ed);
    expect(ed.lfText).toBe(`- un\n- deux\n\n${buildTable(2, 2).text}\n`);
    const spans = tableSpans(ed.view.state);
    expect(spans).toHaveLength(1);
    expect(spans[0].kind).toBe("editable");
  });

  it("ligne de citation : tableau sous la citation, séparé par une ligne vide, reconnu", () => {
    const ed = make("> cité\nsuite\n");
    at(ed, 3);
    ed.insertTable(2, 2);
    tree(ed);
    expect(ed.lfText).toBe(`> cité\n\n${buildTable(2, 2).text}\n\nsuite\n`);
    expect(tableSpans(ed.view.state)[0]?.kind).toBe("editable");
  });

  it("gros tableau : 10 × 10 de la grille ; demande hors plafonds bornée (toujours modifiable)", () => {
    const ed = make("");
    ed.insertTable(10, 10);
    tree(ed);
    expect(ed.lfText.split("\n").length).toBe(10 + 1 + 1); // 10 lignes + délimitation + ligne vide finale
    const big = make("");
    big.insertTable(5000, 500);
    tree(big);
    const s = tableSpans(big.view.state);
    expect(s[0].kind).toBe("editable");
    expect(s[0].cols).toBe(100);
    expect(s[0].cells).toBeLessThanOrEqual(2000);
  });
});
