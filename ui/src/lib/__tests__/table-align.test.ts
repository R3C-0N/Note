// @vitest-environment jsdom
// Alignement automatique du Markdown d'un tableau en le quittant (lot 7), dans
// un vrai EditorView : hors historique, mode riche seulement, jamais en lecture
// seule ni pendant une composition IME, jamais pour un tableau de repli.
import { undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { Transaction } from "@codemirror/state";
import { runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});

import { type EditorOptions, MarkdownEditor, textChanges } from "../markdown/editor";
import { tableAligned } from "../markdown/table/align";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const TABLE = "| a | b |\n|---|---|\n| 1 | 2 |";
const DOC = `Avant\n\n${TABLE}\n\nAprès\n`;
/** `TABLE` après « xyz » tapé derrière « 1 », aligné. */
const ALIGNED = "| a    | b   |\n| ---- | --- |\n| 1xyz | 2   |";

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

/** Laisse passer la micro-tâche de l'alignement. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

const sel = (ed: MarkdownEditor) => ed.view.state.selection.main;
const at = (ed: MarkdownEditor, anchor: number, head = anchor) => {
  ed.view.dispatch({ selection: { anchor, head }, userEvent: "select" });
  tree(ed);
};
function type(ed: MarkdownEditor, text: string) {
  const r = sel(ed);
  ed.view.dispatch({ changes: { from: r.from, to: r.to, insert: text }, selection: { anchor: r.from + text.length }, userEvent: "input.type" });
  tree(ed);
}
const p = (ed: MarkdownEditor, s: string, from = 0) => ed.lfText.indexOf(s, from);
const key = (ed: MarkdownEditor, k: string, init: KeyboardEventInit = {}) => {
  const r = runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: k, ...init }), "editor");
  tree(ed);
  return r;
};

/** Tape « xyz » derrière « 1 », puis place le curseur dans « Après ». */
function editThenLeave(ed: MarkdownEditor) {
  at(ed, p(ed, "1 |") + 1);
  type(ed, "xyz");
  at(ed, p(ed, "Après") + 2);
}

describe("sortie du tableau", () => {
  it("le Markdown du tableau modifié est réaligné, hors de l'historique ; l'autosave reçoit le texte aligné", async () => {
    const changes: string[] = [];
    const ed = make(DOC, { onChange: (t) => changes.push(t) });
    editThenLeave(ed);
    expect(ed.lfText).toBe(DOC.replace("1 |", "1xyz |")); // pas encore (micro-tâche)
    await flush();
    expect(ed.lfText).toBe(`Avant\n\n${ALIGNED}\n\nAprès\n`);
    // Curseur suivi : toujours dans « Après ».
    expect(ed.lfText.slice(sel(ed).head - 2, sel(ed).head + 3)).toBe("Après");
    expect(changes[changes.length - 1]).toBe(ed.text);
  });

  it("Ctrl+Z annule encore les frappes ; l'alignement ne revient pas tout seul", async () => {
    const ed = make(DOC);
    editThenLeave(ed);
    await flush();
    expect(ed.lfText).toContain(ALIGNED);
    expect(undo(ed.view)).toBe(true);
    tree(ed);
    expect(ed.lfText).not.toContain("xyz");
    // L'annulation ramène le curseur dans le tableau : rien n'est aligné tant qu'il y est.
    const t0 = ed.lfText;
    await flush();
    expect(ed.lfText).toBe(t0);
    // Une seule entrée d'historique : la frappe. Plus rien à annuler.
    expect(undo(ed.view)).toBe(false);
  });

  it("tableau traversé sans être modifié : rien", async () => {
    const ed = make(DOC);
    at(ed, p(ed, "1 |") + 1);
    at(ed, p(ed, "Après"));
    await flush();
    expect(ed.lfText).toBe(DOC);
  });

  it("tableau déjà aligné : aucune transaction", async () => {
    const aligned = "| abc | b   |\n| --- | --- |\n| 1   | 2   |";
    const doc = `Avant\n\n${aligned}\n\nAprès\n`;
    let n = 0;
    const ed = make(doc, { onChange: () => n++ });
    at(ed, p(ed, "1"), p(ed, "1") + 1);
    type(ed, "x"); // même largeur
    expect(n).toBe(1);
    const spy = vi.spyOn(ed.view, "dispatch");
    at(ed, p(ed, "Après"));
    await flush();
    expect(spy).toHaveBeenCalledTimes(1); // le déplacement seulement
    expect(n).toBe(1);
    expect(ed.lfText).toBe(doc.replace("1  ", "x  "));
  });

  it("Tab qui ajoute une rangée (curseur gardé dans le tableau) : pas d'alignement", async () => {
    const ed = make(DOC);
    at(ed, p(ed, "2 |") + 1);
    type(ed, "z");
    expect(key(ed, "Tab")).toBe(true);
    const t0 = ed.lfText;
    expect(t0.split("\n").length).toBe(DOC.split("\n").length + 1);
    await flush();
    expect(ed.lfText).toBe(t0);
    // Puis sortie : alignement.
    at(ed, p(ed, "Après"));
    await flush();
    expect(ed.lfText).toContain("| a   | b   |\n| --- | --- |\n| 1   | 2z  |\n|     |     |");
  });

  it("Entrée sur une dernière rangée vide (sortie par la commande) : aligné", async () => {
    const ed = make(DOC);
    at(ed, p(ed, "2 |") + 1);
    type(ed, "zz");
    key(ed, "Enter"); // nouvelle rangée
    key(ed, "Enter"); // rangée vide retirée, curseur sous le tableau
    await flush();
    expect(ed.lfText).toBe("Avant\n\n| a   | b   |\n| --- | --- |\n| 1   | 2zz |\n\nAprès\n");
  });

  it("transaction d'alignement marquée `tableAligned`, hors historique", async () => {
    const ed = make(DOC);
    const spy = vi.spyOn(ed.view, "dispatch");
    editThenLeave(ed);
    await flush();
    const specs = spy.mock.calls.map((c) => c[0] as { annotations?: { type: unknown; value: unknown }[] });
    const marked = specs.filter((s) => s.annotations?.some((x) => x.type === tableAligned && x.value === true));
    expect(marked).toHaveLength(1);
    expect(marked[0].annotations!.some((x) => x.type === Transaction.addToHistory && x.value === false)).toBe(true);
  });
});

describe("jamais", () => {
  it("en mode Markdown", async () => {
    const ed = make(DOC, { mode: "markdown" });
    editThenLeave(ed);
    await flush();
    expect(ed.lfText).toBe(DOC.replace("1 |", "1xyz |"));
  });

  it("en lecture seule (passée entre la frappe et la sortie)", async () => {
    const opts = options(DOC);
    const ed = make(DOC);
    at(ed, p(ed, "1 |") + 1);
    type(ed, "xyz");
    ed.setOptions({ ...opts, readOnly: true });
    at(ed, p(ed, "Après"));
    await flush();
    expect(ed.lfText).toBe(DOC.replace("1 |", "1xyz |"));
  });

  it("pendant une composition IME : repoussé à la fin de la composition", async () => {
    const ed = make(DOC);
    at(ed, p(ed, "1 |") + 1);
    type(ed, "xyz");
    let composing = true;
    Object.defineProperty(ed.view, "composing", { get: () => composing, configurable: true });
    at(ed, p(ed, "Après"));
    await flush();
    expect(ed.lfText).toBe(DOC.replace("1 |", "1xyz |"));
    composing = false;
    ed.view.dispatch({}); // fin de la composition : une mise à jour
    await flush();
    expect(ed.lfText).toContain(ALIGNED);
  });

  it("tableau de repli (hors plafonds) : jamais aligné", async () => {
    const cols = 101;
    const head = `|${" h |".repeat(cols)}`;
    const delim = `|${"---|".repeat(cols)}`;
    const row = `|${" 1 |".repeat(cols)}`;
    const doc = `Avant\n\n${head}\n${delim}\n${row}\n\nAprès\n`;
    const ed = make(doc);
    const pos = p(ed, " 1 |") + 2;
    // Changement fait par programme (le bloc est atomique en mode riche).
    ed.view.dispatch({ changes: { from: pos, insert: "long" } });
    tree(ed);
    at(ed, p(ed, "Après"));
    await flush();
    expect(ed.lfText).toBe(doc.slice(0, pos) + "long" + doc.slice(pos));
  });

  it("tableau dans une citation (texte brut) : jamais aligné", async () => {
    const doc = "Avant\n\n> | a | b |\n> |---|---|\n> | 1 | 2 |\n\nAprès\n";
    const ed = make(doc);
    at(ed, p(ed, "1 |") + 1);
    type(ed, "xyz");
    at(ed, p(ed, "Après"));
    await flush();
    expect(ed.lfText).toBe(doc.replace("1 |", "1xyz |"));
  });

  it("`setText` (disque, autre zone) : ne déclenche rien, même si la sélection sort ensuite", async () => {
    let n = 0;
    const ed = make(DOC, { onChange: () => n++ });
    at(ed, p(ed, "1 |") + 1);
    ed.setText(DOC.replace("1 |", "1xyz |"));
    tree(ed);
    at(ed, p(ed, "Après"));
    await flush();
    expect(ed.lfText).toBe(DOC.replace("1 |", "1xyz |"));
    expect(n).toBe(0);
  });
});

describe("deux éditeurs sur la même note", () => {
  it("l'alignement de l'un arrive dans l'autre par la synchronisation, sans nouvel alignement", async () => {
    let b: MarkdownEditor | null = null;
    let bChanges = 0;
    const a = make(DOC, { onChange: (t) => b?.setText(t) });
    b = make(DOC, { onChange: () => bChanges++ });
    // Curseur de B dans le tableau : il y reste pendant que A modifie et aligne.
    at(b, p(b, "2 |") + 1);
    editThenLeave(a);
    await flush();
    tree(b);
    expect(a.lfText).toContain(ALIGNED);
    expect(b.lfText).toBe(a.lfText);
    // B quitte le tableau : il ne l'a pas modifié, rien ne part.
    at(b, p(b, "Avant"));
    await flush();
    expect(bChanges).toBe(0);
    expect(b.lfText).toBe(a.lfText);
  });
});

describe("deux éditeurs : `setText` en plusieurs plages (relecture)", () => {
  /** A et B sur la même note, synchronisés comme deux zones (onChange → setText de l'autre). */
  function pair(extraB: Partial<EditorOptions> = {}) {
    const box: { a: MarkdownEditor | null; b: MarkdownEditor | null } = { a: null, b: null };
    box.a = make(DOC, { onChange: (t) => box.b?.setText(t) });
    box.b = make(DOC, { onChange: (t) => box.a?.setText(t), ...extraB });
    return { a: box.a, b: box.b };
  }

  it("le curseur de B reste dans « 2 » ; l'historique de B annule encore sa frappe", async () => {
    const { a, b } = pair();
    at(b, p(b, "2 |") + 1);
    type(b, "q");
    expect(a.lfText).toBe(b.lfText);
    editThenLeave(a);
    await flush();
    tree(b);
    expect(a.lfText).toContain("| 1xyz | 2q  |");
    expect(b.lfText).toBe(a.lfText);
    expect(b.lfText.slice(sel(b).head - 2, sel(b).head)).toBe("2q");
    expect(undo(b.view)).toBe(true);
    expect(b.lfText).toContain("| 1xyz | 2  |"); // « q » retiré, espaces de l'alignement gardés
    expect(b.lfText).not.toContain("2q");
  });

  it("l'annulation d'un collage dans une cellule de B déclenche toujours `onPasteUndo`", async () => {
    const undone: unknown[] = [];
    const { a, b } = pair({ onPasteUndo: (r) => void undone.push(r) });
    expect(b.insertLinks(p(b, "2 |") + 1, ["[f](f.png)"], ["t1"])).toBe(true);
    tree(b);
    expect(a.lfText).toBe(b.lfText);
    expect(b.lfText).toContain("[f](f.png)");
    editThenLeave(a);
    await flush();
    tree(b);
    expect(b.lfText).toBe(a.lfText);
    expect(b.lfText).toMatch(/\| 1xyz +\| 2 ?\[f\]\(f\.png\) \|/);
    expect(undo(b.view)).toBe(true);
    expect(b.lfText).not.toContain("[f](f.png)");
    expect(undone).toHaveLength(1);
  });

  it("textChanges : une plage par zone modifiée, repli sur un seul remplacement si des lignes changent de nombre", () => {
    const before = `x\n${TABLE}\ny`;
    const after = `x\n${ALIGNED}\ny`.replace("1xyz", "1   ");
    const ch = textChanges(before, after);
    expect(ch.length).toBeGreaterThan(1);
    let out = before;
    for (const c of [...ch].reverse()) out = out.slice(0, c.from) + c.insert + out.slice(c.to);
    expect(out).toBe(after);
    // Aucun changement ne couvre le « 2 » de la dernière rangée.
    const two = before.lastIndexOf("2");
    expect(ch.some((c) => c.from <= two && c.to > two)).toBe(false);
    expect(textChanges("a\nb", "a\nb\nc")).toEqual([{ from: 3, to: 3, insert: "\nc" }]);
    expect(textChanges("same", "same")).toEqual([]);
    expect(textChanges("\nab", "\nac")).toEqual([{ from: 2, to: 3, insert: "c" }]);
  });
});

describe("relecture : perte du focus, composition, mémoire d'onglet", () => {
  it("perte du focus avec le curseur dans un tableau modifié : aligné, curseur gardé dans sa cellule", async () => {
    const ed = make(DOC);
    ed.view.focus();
    at(ed, p(ed, "1 |") + 1);
    type(ed, "xyz");
    expect(ed.view.hasFocus).toBe(true);
    ed.view.contentDOM.blur();
    await vi.waitFor(() => expect(ed.lfText).toContain(ALIGNED));
    expect(ed.lfText.slice(sel(ed).head - 4, sel(ed).head)).toBe("1xyz");
    // Pas un second alignement en sortant ensuite.
    const t0 = ed.lfText;
    at(ed, p(ed, "Après"));
    await flush();
    expect(ed.lfText).toBe(t0);
  });

  it("plusieurs tableaux quittés pendant une composition : tous alignés à la fin", async () => {
    const doc = `${TABLE}\n\nmilieu\n\n${TABLE}\n\nfin\n`;
    const ed = make(doc);
    let composing = true;
    at(ed, p(ed, "1 |") + 1);
    type(ed, "xyz");
    Object.defineProperty(ed.view, "composing", { get: () => composing, configurable: true });
    at(ed, p(ed, "1 |", p(ed, "milieu")) + 1);
    type(ed, "xyz");
    at(ed, p(ed, "fin"));
    await flush();
    expect(ed.lfText.split(ALIGNED).length - 1).toBe(0);
    composing = false;
    ed.view.dispatch({});
    await flush();
    expect(ed.lfText).toBe(`${ALIGNED}\n\nmilieu\n\n${ALIGNED}\n\nfin\n`);
  });

  it("état « tableau modifié » repris avec l'onglet (snapshot / restore)", async () => {
    const ed = make(DOC);
    at(ed, p(ed, "1 |") + 1);
    type(ed, "xyz");
    const snap = ed.snapshot();
    const text = ed.text;
    editors.splice(editors.indexOf(ed), 1);
    ed.destroy();
    const again = make(text, { restore: snap });
    at(again, p(again, "Après"));
    await flush();
    expect(again.lfText).toBe(`Avant\n\n${ALIGNED}\n\nAprès\n`);
  });
});
