// @vitest-environment jsdom
// Barre d'outils et poignées « + » des tableaux modifiables (lot 9), dans un
// vrai EditorView : apparition selon la sélection, le mode, la lecture seule
// et le focus ; chaque action en une transaction (un Ctrl+Z) avec le curseur
// au bon endroit ; états désactivés ; poignées (survol, clic, jamais sur un
// tableau de repli) ; deux éditeurs ; snapshot / restore.
import { redo, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});

import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import { type TableGeometry, handleAt, setHandleGeometry } from "../markdown/table/handles";
import type { ParsedTable } from "../markdown/table/edit";
import { pageSpace, toolbarAnchor } from "../markdown/table/toolbar";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const TABLE = "| a | b |\n|---|---|\n| 1 | 2 |";
const DOC = `Avant\n\n${TABLE}\n\nAprès\n`;

const editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
  setHandleGeometry(null);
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

/** Micro-tâches et minuteries à zéro (focus, alignement). */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
/** Une image (mesures de CodeMirror). */
const frame = () => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));

const sel = (ed: MarkdownEditor) => ed.view.state.selection.main;
const at = (ed: MarkdownEditor, anchor: number, head = anchor) => {
  ed.view.dispatch({ selection: { anchor, head }, userEvent: "select" });
  tree(ed);
};
const p = (ed: MarkdownEditor, s: string, from = 0) => ed.lfText.indexOf(s, from);

const bar = (ed: MarkdownEditor) => ed.view.dom.querySelector<HTMLElement>(".cm-table-toolbar");
const btn = (ed: MarkdownEditor, act: string) => bar(ed)!.querySelector<HTMLButtonElement>(`[data-act="${act}"]`)!;
/** Clic comme à la souris : `mousedown` (bloqué), puis `click`. */
function press(el: HTMLElement) {
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  el.dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
  el.click();
}
/** Clique `act` dans la barre. */
function act(ed: MarkdownEditor, a: string) {
  press(btn(ed, a));
  tree(ed);
}

/** Éditeur focalisé, curseur posé. */
async function focusAt(ed: MarkdownEditor, pos: number) {
  ed.view.focus();
  await flush();
  at(ed, pos);
}

/** Texte de l'éditeur, curseur marqué `‸`. */
const withCursor = (ed: MarkdownEditor) => {
  const h = sel(ed).head;
  return ed.lfText.slice(0, h) + "‸" + ed.lfText.slice(h);
};

describe("barre : apparition", () => {
  it("curseur dans le tableau ⇒ barre ; hors du tableau ⇒ pas de barre", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    expect(bar(ed)).not.toBeNull();
    expect(bar(ed)!.getAttribute("role")).toBe("toolbar");
    at(ed, p(ed, "Avant"));
    expect(bar(ed)).toBeNull();
    at(ed, p(ed, "Après"));
    expect(bar(ed)).toBeNull();
    at(ed, p(ed, "b |"));
    expect(bar(ed)).not.toBeNull();
  });

  it("même DOM tant que le curseur reste dans le tableau (frappe, autre cellule)", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    const b1 = bar(ed);
    at(ed, p(ed, "2 |"));
    ed.view.dispatch({ changes: { from: 0, insert: "X" }, userEvent: "input.type" });
    tree(ed);
    expect(bar(ed)).toBe(b1);
  });

  it("éditeur sans focus ⇒ pas de barre", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    expect(bar(ed)).not.toBeNull();
    const out = document.body.appendChild(document.createElement("button"));
    out.focus();
    await flush();
    expect(bar(ed)).toBeNull();
    ed.view.focus();
    await flush();
    at(ed, p(ed, "1 |")); // jsdom remet la sélection au début au retour du focus
    expect(bar(ed)).not.toBeNull();
  });

  it("lecture seule ⇒ pas de barre ; retour en écriture ⇒ barre", async () => {
    const opts = options(DOC);
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    ed.setOptions({ ...opts, readOnly: true });
    expect(bar(ed)).toBeNull();
    ed.setOptions(opts);
    expect(bar(ed)).not.toBeNull();
  });

  it("mode Markdown ⇒ pas de barre (lecture seule au départ comprise)", async () => {
    const md = make(DOC, { mode: "markdown" });
    await focusAt(md, p(md, "1 |"));
    expect(bar(md)).toBeNull();
    const ro = make(DOC, { readOnly: true });
    await focusAt(ro, p(ro, "1 |"));
    expect(bar(ro)).toBeNull();
    const opts = options(DOC);
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    ed.setOptions({ ...opts, mode: "markdown" });
    expect(bar(ed)).toBeNull();
    ed.setOptions(opts);
    await flush();
    at(ed, p(ed, "1 |"));
    expect(bar(ed)).not.toBeNull();
  });

  it("sélection qui déborde du tableau ⇒ pas de barre ; tableau de repli ⇒ pas de barre", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    at(ed, p(ed, "Avant"), p(ed, "1 |"));
    expect(bar(ed)).toBeNull();
    const cols = 101; // au-delà de MAX_TABLE_COLUMNS : widget de repli
    const big = `${"| h ".repeat(cols)}|\n${"|---".repeat(cols)}|\n${"| x ".repeat(cols)}|`;
    const fb = make(`Avant\n\n${big}\n\nAprès\n`);
    expect(fb.view.dom.querySelector(".cm-md-table")).not.toBeNull();
    await focusAt(fb, p(fb, "Avant"));
    at(fb, p(fb, "| h"), p(fb, "| x") + 3);
    expect(bar(fb)).toBeNull();
  });

  it("libellés, infobulles et aria-label en français ; mousedown bloqué sur la barre", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    const b = btn(ed, "col-right");
    expect(b.getAttribute("aria-label")).toBe("Insérer une colonne à droite");
    expect(b.title).toBe("Insérer une colonne à droite");
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    bar(ed)!.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(ed.view.contentDOM);
  });
});

describe("barre : actions (une transaction, un Ctrl+Z, curseur)", () => {
  async function run(a: string, cursorAt: string, expected: string) {
    const ed = make(DOC);
    await focusAt(ed, p(ed, cursorAt));
    act(ed, a);
    expect(withCursor(ed)).toBe(expected);
    expect(document.activeElement).toBe(ed.view.contentDOM);
    expect(undo(ed.view)).toBe(true);
    expect(ed.lfText).toBe(DOC);
    expect(redo(ed.view)).toBe(true);
    expect(withCursor(ed).replace("‸", "")).toBe(expected.replace("‸", ""));
    return ed;
  }

  it("rangée au-dessus", () => run("row-above", "2 |", "Avant\n\n| a | b |\n|---|---|\n|  | ‸ |\n| 1 | 2 |\n\nAprès\n"));
  it("rangée en dessous", () => run("row-below", "1 |", "Avant\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| ‸ |  |\n\nAprès\n"));
  it("rangée en dessous de l'en-tête", () => run("row-below", "b |", "Avant\n\n| a | b |\n|---|---|\n|  | ‸ |\n| 1 | 2 |\n\nAprès\n"));
  it("colonne à gauche (curseur dans la nouvelle cellule de la rangée)", () =>
    run("col-left", "2 |", "Avant\n\n| a |  | b |\n|---| --- |---|\n| 1 | ‸ | 2 |\n\nAprès\n"));
  it("colonne à droite", () => run("col-right", "1 |", "Avant\n\n| a |  | b |\n|---| --- |---|\n| 1 | ‸ | 2 |\n\nAprès\n"));
  it("alignements de la colonne courante", async () => {
    const ed = await run("align-center", "b |", "Avant\n\n| a | ‸b |\n|---|:-:|\n| 1 | 2 |\n\nAprès\n");
    expect(btn(ed, "align-center").getAttribute("aria-pressed")).toBe("true");
    act(ed, "align-right");
    expect(ed.lfText).toContain("|---|--:|");
    expect(btn(ed, "align-right").getAttribute("aria-pressed")).toBe("true");
    act(ed, "align-left");
    expect(ed.lfText).toContain("|---|:--|");
    act(ed, "align-none");
    expect(ed.lfText).toContain("|---|---|");
    expect(btn(ed, "align-none").getAttribute("aria-pressed")).toBe("true");
    expect(sel(ed).head).toBe(p(ed, "b |"));
  });
  it("supprimer la rangée", () => run("delete-row", "2 |", "Avant\n\n| a | ‸b |\n|---|---|\n\nAprès\n"));
  it("supprimer la colonne", () => run("delete-col", "b |", "Avant\n\n| ‸a |\n|---|\n| 1 |\n\nAprès\n"));
  it("supprimer le tableau (une seule ligne vide reste, curseur dessus)", async () => {
    const ed = await run("delete-table", "1 |", "Avant\n‸\nAprès\n");
    expect(bar(ed)).toBeNull(); // rétabli : tableau de nouveau supprimé
  });
  // Règle : le texte d'avant et celui d'après restent séparés par UNE ligne vide ;
  // en tête ou en fin de document, aucune ligne vide ne reste (la fin de ligne finale du fichier est gardée).
  it.each([
    ["en fin de document (sans fin de ligne)", `Avant\n\n${TABLE}`, "Avant‸"],
    ["en fin de document après une ligne vide", `Avant\n\n${TABLE}\n`, "Avant‸\n"],
    ["en fin de document, lignes vides dessous", `Avant\n\n${TABLE}\n\n\n`, "Avant‸\n"],
    ["en tête de document suivi d'une ligne vide", `${TABLE}\n\nAprès\n`, "‸Après\n"],
    ["suivi de deux lignes vides", `Avant\n\n${TABLE}\n\n\nAprès\n`, "Avant\n‸\nAprès\n"],
    ["précédé de deux lignes vides", `Avant\n\n\n${TABLE}\n\nAprès\n`, "Avant\n‸\nAprès\n"],
    ["seul dans le document", `${TABLE}\n`, "‸"],
  ])("supprimer le tableau %s", async (_name, doc, expected) => {
    const ed = make(doc);
    await focusAt(ed, p(ed, "1 |"));
    act(ed, "delete-table");
    expect(withCursor(ed)).toBe(expected);
    expect(bar(ed)).toBeNull();
    undo(ed.view);
    expect(ed.lfText).toBe(doc);
  });

  it("l'alignement automatique n'a pas lieu pendant les actions (curseur gardé dans le tableau), mais en sortant", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    act(ed, "col-right");
    act(ed, "row-below");
    act(ed, "align-center");
    await flush();
    const raw = "Avant\n\n| a |  | b |\n|---| :-: |---|\n| 1 |  | 2 |\n|  |  |  |\n\nAprès\n";
    expect(ed.lfText).toBe(raw);
    at(ed, p(ed, "Après"));
    await flush();
    expect(ed.lfText).not.toBe(raw);
    expect(ed.lfText).toContain("| a   |     | b   |");
  });
});

describe("barre : états désactivés", () => {
  it("en-tête : pas de rangée au-dessus, pas de suppression de rangée", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "a |"));
    expect(btn(ed, "row-above").disabled).toBe(true);
    expect(btn(ed, "delete-row").disabled).toBe(true);
    expect(btn(ed, "delete-row").title).toContain("Supprimer le tableau");
    expect(btn(ed, "row-below").disabled).toBe(false);
    expect(btn(ed, "delete-table").disabled).toBe(false);
    // Clic sur un bouton inactif : rien.
    btn(ed, "delete-row").click();
    expect(ed.lfText).toBe(DOC);
    at(ed, p(ed, "1 |"));
    expect(btn(ed, "row-above").disabled).toBe(false);
    expect(btn(ed, "delete-row").disabled).toBe(false);
  });

  it("dernière colonne : suppression de colonne inactive, « Supprimer le tableau » désigné", async () => {
    const doc = "Avant\n\n| a |\n|---|\n| 1 |\n\nAprès\n";
    const ed = make(doc);
    await focusAt(ed, p(ed, "1 |"));
    expect(btn(ed, "delete-col").disabled).toBe(true);
    expect(btn(ed, "delete-col").title).toContain("Supprimer le tableau");
    expect(btn(ed, "delete-table").classList.contains("cm-table-toolbar-suggest")).toBe(true);
    act(ed, "delete-table");
    expect(ed.lfText).toBe("Avant\n\nAprès\n");
  });

  it("deux colonnes : rien de désigné ; après suppression d'une colonne, la suivante est la dernière", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    expect(btn(ed, "delete-table").classList.contains("cm-table-toolbar-suggest")).toBe(false);
    act(ed, "delete-col");
    expect(btn(ed, "delete-col").disabled).toBe(true);
    expect(btn(ed, "delete-table").classList.contains("cm-table-toolbar-suggest")).toBe(true);
  });
});

describe("barre : clavier", () => {
  it("←/→ parcourent les boutons actifs (un seul tabulable), Échap rend le focus au texte", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "a |"));
    const tabbable = () => Array.from(bar(ed)!.querySelectorAll<HTMLButtonElement>("button")).filter((b) => b.tabIndex === 0);
    expect(tabbable().length).toBe(1);
    const first = tabbable()[0];
    expect(first.disabled).toBe(false);
    expect(first.dataset.act).toBe("row-below"); // « au-dessus » inactif sur l'en-tête
    first.focus();
    await flush();
    expect(bar(ed)).not.toBeNull(); // focus dans la barre : toujours montrée
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect((document.activeElement as HTMLElement).dataset.act).toBe("col-left");
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect((document.activeElement as HTMLElement).dataset.act).toBe("delete-table");
    (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect((document.activeElement as HTMLElement).dataset.act).toBe("row-below");
    (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.activeElement).toBe(ed.view.contentDOM);
  });

  it("action au clavier : le focus reste dans la barre", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    const b = btn(ed, "row-below");
    b.focus();
    await flush();
    b.click();
    expect(ed.lfText).toBe("Avant\n\n| a | b |\n|---|---|\n| 1 | 2 |\n|  |  |\n\nAprès\n");
    expect(document.activeElement).toBe(b);
  });
});

/** Géométrie factice : rangées de 30 px à partir de y = 100, colonnes de 100 px à partir de x = 0. */
const fakeGeometry = (_v: unknown, t: ParsedTable): TableGeometry => {
  const rows = t.rows.length + 1;
  return {
    left: 0,
    right: 100 * t.cols,
    top: 100,
    bottom: 100 + 30 * rows,
    rows: Array.from({ length: rows }, (_, i) => ({ index: i + 1, y: 100 + 30 * (i + 1) })),
    cols: Array.from({ length: t.cols }, (_, i) => ({ index: i + 1, x: 100 * (i + 1) })),
  };
};

describe("poignées « + »", () => {
  it("handleAt : bord le plus proche, rien loin des bords ni avant l'en-tête", () => {
    const g: TableGeometry = { left: 0, right: 200, top: 100, bottom: 190, rows: [1, 2, 3].map((i) => ({ index: i, y: 100 + 30 * i })), cols: [1, 2].map((i) => ({ index: i, x: 100 * i })) };
    expect(handleAt(g, 50, 131)).toEqual({ kind: "row", index: 1, at: 130 });
    expect(handleAt(g, 50, 194)).toEqual({ kind: "row", index: 3, at: 190 });
    expect(handleAt(g, 98, 115)).toEqual({ kind: "col", index: 1, at: 100 });
    expect(handleAt(g, 204, 115)).toEqual({ kind: "col", index: 2, at: 200 });
    expect(handleAt(g, 50, 115)).toBeNull(); // milieu d'une cellule
    expect(handleAt(g, 50, 100)).toBeNull(); // haut de l'en-tête : pas de rangée au-dessus
    expect(handleAt(g, 300, 115)).toBeNull();
  });

  const layer = (ed: MarkdownEditor) => ed.view.scrollDOM.querySelector<HTMLElement>(".cm-table-handles")!;
  const handle = (ed: MarkdownEditor) => layer(ed).querySelector<HTMLButtonElement>(".cm-table-handle")!;
  /**
   * Survol en (`x`, `y`). jsdom n'a pas de mise en page : la position sous la
   * souris (`posAtCoords`) est fixée à `pos` (par défaut : dans le premier tableau).
   */
  async function hover(ed: MarkdownEditor, x: number, y: number, buttons = 0, pos = p(ed, "| 1")) {
    vi.spyOn(ed.view, "posAtCoords").mockReturnValue(pos);
    ed.view.scrollDOM.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y, buttons, bubbles: true }));
    await frame();
  }

  it("survol d'un bord de rangée ⇒ « + » ; clic ⇒ rangée insérée, un Ctrl+Z", async () => {
    setHandleGeometry(fakeGeometry);
    const ed = make(DOC);
    expect(layer(ed).classList.contains("cm-table-handles-on")).toBe(false);
    await hover(ed, 50, 131); // entre l'en-tête et la rangée 1
    expect(layer(ed).classList.contains("cm-table-handles-on")).toBe(true);
    expect(handle(ed).dataset.kind).toBe("row");
    expect(handle(ed).getAttribute("aria-label")).toBe("Insérer une rangée ici");
    press(handle(ed));
    tree(ed);
    expect(withCursor(ed)).toBe("Avant\n\n| a | b |\n|---|---|\n| ‸ |  |\n| 1 | 2 |\n\nAprès\n");
    expect(layer(ed).classList.contains("cm-table-handles-on")).toBe(false);
    undo(ed.view);
    expect(ed.lfText).toBe(DOC);
  });

  it("après la dernière rangée et la dernière colonne", async () => {
    setHandleGeometry(fakeGeometry);
    const ed = make(DOC);
    // Éditeur focalisé d'abord (jsdom ramène la sélection au début quand il prend le focus).
    await focusAt(ed, p(ed, "1 |"));
    await hover(ed, 50, 162, 0, p(ed, "Après") - 1); // bas du tableau (2 rangées : 100 + 60), ligne vide dessous
    expect(handle(ed).getAttribute("aria-label")).toBe("Ajouter une rangée à la fin");
    press(handle(ed));
    tree(ed);
    expect(ed.lfText).toBe("Avant\n\n| a | b |\n|---|---|\n| 1 | 2 |\n|  |  |\n\nAprès\n");
    await hover(ed, 203, 110); // bord droit
    expect(handle(ed).dataset.kind).toBe("col");
    expect(handle(ed).getAttribute("aria-label")).toBe("Ajouter une colonne à la fin");
    press(handle(ed));
    tree(ed);
    expect(ed.lfText).toBe("Avant\n\n| a | b |  |\n|---|---| --- |\n| 1 | 2 |\n|  |  |\n\nAprès\n");
  });

  it("entre deux colonnes : colonne insérée, curseur dans la rangée du curseur", async () => {
    setHandleGeometry(fakeGeometry);
    const ed = make(DOC);
    await focusAt(ed, p(ed, "2 |"));
    await hover(ed, 101, 110);
    expect(handle(ed).dataset.kind).toBe("col");
    press(handle(ed));
    tree(ed);
    expect(withCursor(ed)).toBe("Avant\n\n| a |  | b |\n|---| --- |---|\n| 1 | ‸ | 2 |\n\nAprès\n");
  });

  it("loin d'un bord, pendant un glissé, en lecture seule : pas de « + »", async () => {
    setHandleGeometry(fakeGeometry);
    const opts = options(DOC);
    const ed = make(DOC);
    await hover(ed, 50, 115);
    expect(layer(ed).classList.contains("cm-table-handles-on")).toBe(false);
    await hover(ed, 50, 131, 1);
    expect(layer(ed).classList.contains("cm-table-handles-on")).toBe(false);
    await hover(ed, 50, 131);
    expect(layer(ed).classList.contains("cm-table-handles-on")).toBe(true);
    ed.setOptions({ ...opts, readOnly: true });
    await frame();
    expect(layer(ed).classList.contains("cm-table-handles-on")).toBe(false);
    await hover(ed, 50, 131);
    expect(layer(ed).classList.contains("cm-table-handles-on")).toBe(false);
  });

  it("le calque ne prend pas la souris (seul le bouton) ; sortie de l'éditeur ⇒ masqué", async () => {
    setHandleGeometry(fakeGeometry);
    const ed = make(DOC);
    await hover(ed, 50, 131);
    expect(layer(ed).classList.contains("cm-table-handles-on")).toBe(true);
    expect(handle(ed).tabIndex).toBe(-1);
    ed.view.scrollDOM.dispatchEvent(new MouseEvent("mouseleave"));
    expect(layer(ed).classList.contains("cm-table-handles-on")).toBe(false);
  });

  it("jamais sur un tableau de repli", async () => {
    const seen: number[] = [];
    setHandleGeometry((v, t) => {
      seen.push(t.cols);
      return fakeGeometry(v, t);
    });
    const cols = 101;
    const big = `${"| h ".repeat(cols)}|\n${"|---".repeat(cols)}|\n${"| x ".repeat(cols)}|`;
    const ed = make(`Avant\n\n${big}\n\nAprès\n`);
    expect(ed.view.dom.querySelector(".cm-md-table")).not.toBeNull();
    await hover(ed, 150, 131, 0, p(ed, "| x"));
    expect(seen).toEqual([]);
    expect(layer(ed).classList.contains("cm-table-handles-on")).toBe(false);
  });

  it("modes : pas de calque en mode Markdown", () => {
    const ed = make(DOC, { mode: "markdown" });
    expect(ed.view.scrollDOM.querySelector(".cm-table-handles")).toBeNull();
  });
});

describe("plusieurs éditeurs, mémoire d'onglet", () => {
  it("deux éditeurs : la barre suit le focus, chacun agit sur son texte", async () => {
    const a = make(DOC);
    const b = make(DOC);
    await focusAt(a, p(a, "1 |"));
    b.view.dispatch({ selection: { anchor: p(b, "2 |") } });
    expect(bar(a)).not.toBeNull();
    expect(bar(b)).toBeNull();
    b.view.focus();
    await flush();
    at(b, p(b, "2 |")); // jsdom remet la sélection au début au retour du focus
    expect(bar(a)).toBeNull();
    expect(bar(b)).not.toBeNull();
    act(b, "row-below");
    expect(b.lfText).toBe("Avant\n\n| a | b |\n|---|---|\n| 1 | 2 |\n|  |  |\n\nAprès\n");
    expect(a.lfText).toBe(DOC);
    expect(sel(b).head).toBe(p(b, "|  |  |") + 5);
  });

  it("snapshot / restore : barre reprise, actions et annulation", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    act(ed, "row-below");
    const snap = ed.snapshot();
    const text = ed.text;
    editors.splice(editors.indexOf(ed), 1);
    ed.destroy();
    const again = make(text, { restore: snap });
    again.view.focus();
    await flush();
    expect(bar(again)).not.toBeNull();
    act(again, "delete-row");
    expect(again.lfText).toBe(DOC);
    undo(again.view);
    expect(again.lfText).toBe(text);
    undo(again.view);
    expect(again.lfText).toBe(DOC);
  });

  it("snapshot pris sans focus : barre masquée à la reprise tant que l'éditeur n'a pas le focus", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    const snap = ed.snapshot();
    const text = ed.text;
    editors.splice(editors.indexOf(ed), 1);
    ed.destroy();
    document.body.appendChild(document.createElement("button")).focus();
    const again = make(text, { restore: snap });
    await flush();
    expect(bar(again)).toBeNull();
  });
});

describe("barre : cas limites du Markdown", () => {
  it("rangée sans `|` (cellule unique) : barre présente", async () => {
    const doc = "Avant\n\n| a |\n|---|\nfoo\n\nAprès\n";
    const ed = make(doc);
    await focusAt(ed, p(ed, "foo") + 1);
    expect(bar(ed)).not.toBeNull();
    act(ed, "row-above");
    expect(ed.lfText).toBe("Avant\n\n| a |\n|---|\n|  |\nfoo\n\nAprès\n");
  });

  it("tableau sans `|` de bord : colonne ajoutée et rangée supprimée", async () => {
    const doc = "Avant\n\na | b\n--- | ---\n1 | 2\n\nAprès\n";
    const ed = make(doc);
    await focusAt(ed, p(ed, "2"));
    expect(bar(ed)).not.toBeNull();
    act(ed, "col-right");
    // Rangée du corps sans la nouvelle cellule dans le texte (complétée à l'affichage, voir `insertColumn`).
    expect(ed.lfText).toBe("Avant\n\na | b |  |\n--- | --- | --- |\n1 | 2\n\nAprès\n");
    at(ed, p(ed, "2\n"));
    act(ed, "delete-row");
    expect(ed.lfText).toBe("Avant\n\na | b |  |\n--- | --- | --- |\n\nAprès\n");
  });

  it("rangée courte : colonne insérée (curseur dans l'en-tête), suppression de colonne", async () => {
    const doc = "Avant\n\n| a | b |\n|---|---|\n| 1 |\n\nAprès\n";
    const ed = make(doc);
    await focusAt(ed, p(ed, "1 |"));
    act(ed, "col-right");
    expect(withCursor(ed)).toBe("Avant\n\n| a | ‸ | b |\n|---| --- |---|\n| 1 |\n\nAprès\n");
    undo(ed.view);
    at(ed, p(ed, "b |"));
    act(ed, "delete-col");
    expect(ed.lfText).toBe("Avant\n\n| a |\n|---|\n| 1 |\n\nAprès\n");
  });

  it("cellule en trop et `\\|` échappé : la structure est gardée", async () => {
    const doc = "Avant\n\n| a\\|x | b |\n|---|---|\n| 1 | 2 | 3 |\n\nAprès\n";
    const ed = make(doc);
    await focusAt(ed, p(ed, "b |"));
    act(ed, "col-left");
    expect(ed.lfText).toBe("Avant\n\n| a\\|x |  | b |\n|---| --- |---|\n| 1 |  | 2 | 3 |\n\nAprès\n");
    act(ed, "delete-col");
    expect(ed.lfText).toBe(doc);
    at(ed, p(ed, "a\\|x") + 1);
    expect(btn(ed, "delete-row").disabled).toBe(true);
  });
});

describe("barre : placement", () => {
  const rect = (top: number, bottom: number) => ({ left: 10, right: 300, top, bottom });
  const space = { left: 0, top: 100, right: 800, bottom: 600 };

  it("au-dessus de l'en-tête quand il est affiché avec la place au-dessus", () => {
    expect(toolbarAnchor(rect(200, 230), rect(300, 330), space, 34)).toEqual(rect(200, 230));
  });

  it("en-tête sorti de la vue ou collé au haut de la zone : au-dessus de la rangée du curseur", () => {
    expect(toolbarAnchor(rect(20, 50), rect(300, 330), space, 34)).toEqual(rect(300, 330));
    expect(toolbarAnchor(rect(120, 150), rect(300, 330), space, 34)).toEqual(rect(300, 330));
    expect(toolbarAnchor(null, rect(300, 330), space, 34)).toEqual(rect(300, 330)); // en-tête non rendu
  });

  it("zone des tooltips : conteneur défilant de la page, borné à la fenêtre", () => {
    const scroll = document.body.appendChild(document.createElement("div"));
    scroll.style.overflowY = "auto";
    const parent = scroll.appendChild(document.createElement("div"));
    const ed = new MarkdownEditor(parent, options(DOC));
    editors.push(ed);
    const spy = vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue({ left: 50, top: 80, right: 5000, bottom: 400, width: 4950, height: 320 } as DOMRect);
    expect(pageSpace(ed.view)).toEqual({ left: 50, top: 80, right: window.innerWidth, bottom: 400 });
    spy.mockRestore();
    // Sans mise en page (rectangle vide) : la fenêtre.
    expect(pageSpace(ed.view)).toEqual({ left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight });
  });
});

describe("barre : focus et alignement automatique", () => {
  it("passage par la barre au clavier puis sortie du focus hors de l'éditeur ⇒ tableau aligné", async () => {
    const ed = make(DOC);
    await focusAt(ed, p(ed, "1 |"));
    act(ed, "col-right"); // tableau modifié, curseur dedans
    const b = btn(ed, "row-below");
    b.focus(); // Échap puis Tab : focus dans la barre (toujours dans l'éditeur)
    await flush();
    expect(ed.lfText).toBe("Avant\n\n| a |  | b |\n|---| --- |---|\n| 1 |  | 2 |\n\nAprès\n"); // pas encore aligné
    document.body.appendChild(document.createElement("button")).focus();
    await flush();
    await flush();
    expect(ed.lfText).toBe("Avant\n\n| a   |     | b   |\n| --- | --- | --- |\n| 1   |     | 2   |\n\nAprès\n");
  });
});

describe("poignées : plafonds, destruction, aucun tableau", () => {
  const layer = (ed: MarkdownEditor) => ed.view.scrollDOM.querySelector<HTMLElement>(".cm-table-handles");
  async function hover(ed: MarkdownEditor, x: number, y: number, pos: number) {
    vi.spyOn(ed.view, "posAtCoords").mockReturnValue(pos);
    ed.view.scrollDOM.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y, bubbles: true }));
    await frame();
  }

  it("100 colonnes : pas de « + » de colonne (plafond), « + » de rangée oui", async () => {
    setHandleGeometry(fakeGeometry);
    const cols = 100;
    const t = `${"| h ".repeat(cols)}|\n${"|---".repeat(cols)}|\n${"| x ".repeat(cols)}|`;
    const ed = make(`Avant\n\n${t}\n\nAprès\n`);
    expect(ed.view.dom.querySelector(".cm-md-trow")).not.toBeNull();
    await hover(ed, 101, 110, p(ed, "| x"));
    expect(layer(ed)!.classList.contains("cm-table-handles-on")).toBe(false);
    await hover(ed, 50, 131, p(ed, "| x"));
    expect(layer(ed)!.classList.contains("cm-table-handles-on")).toBe(true);
  });

  it("aucun tableau modifiable affiché : rien n'est mesuré", async () => {
    const seen: number[] = [];
    setHandleGeometry((v, t) => {
      seen.push(t.cols);
      return fakeGeometry(v, t);
    });
    const ed = make("Pas de tableau ici.\n");
    await hover(ed, 50, 131, 0);
    expect(seen).toEqual([]);
  });

  it("calque retiré à la destruction de l'éditeur et au passage en mode Markdown", () => {
    const opts = options(DOC);
    const ed = make(DOC);
    const scroller = ed.view.scrollDOM;
    expect(layer(ed)).not.toBeNull();
    ed.setOptions({ ...opts, mode: "markdown" });
    expect(layer(ed)).toBeNull();
    ed.setOptions(opts);
    expect(layer(ed)).not.toBeNull();
    editors.splice(editors.indexOf(ed), 1);
    ed.destroy();
    expect(scroller.querySelector(".cm-table-handles")).toBeNull();
  });
});
