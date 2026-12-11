// @vitest-environment jsdom
// Touches des tableaux modifiables en mode riche (lot 5) : Tab, Maj+Tab,
// Entrée, Maj+Entrée, Alt+↑/↓, dans un vrai EditorView.
import { moveLineDown, moveLineUp, undo } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});

import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import { tableSelection } from "../markdown/table/selection";
import { treePending } from "../markdown/table/toolbar";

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
  ed.view.dispatch({});
  editors.push(ed);
  return ed;
}

const sel = (ed: MarkdownEditor) => ed.view.state.selection.main;
const at = (ed: MarkdownEditor, anchor: number, head = anchor) => ed.view.dispatch({ selection: { anchor, head } });
const key = (ed: MarkdownEditor, k: string, init: KeyboardEventInit = {}) => {
  const r = runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: k, ...init }), "editor");
  tree(ed);
  return r;
};
const tab = (ed: MarkdownEditor) => key(ed, "Tab");
const shiftTab = (ed: MarkdownEditor) => key(ed, "Tab", { shiftKey: true });
const enter = (ed: MarkdownEditor) => key(ed, "Enter");
const shiftEnter = (ed: MarkdownEditor) => key(ed, "Enter", { shiftKey: true });
const altUp = (ed: MarkdownEditor) => key(ed, "ArrowUp", { altKey: true });
const altDown = (ed: MarkdownEditor) => key(ed, "ArrowDown", { altKey: true });
/** Texte sélectionné. */
const picked = (ed: MarkdownEditor) => ed.lfText.slice(sel(ed).from, sel(ed).to);
/** Frappe d'un texte à la place de la sélection (comme l'entrée de CodeMirror). */
function type(ed: MarkdownEditor, text: string) {
  const r = sel(ed);
  ed.view.dispatch({ changes: { from: r.from, to: r.to, insert: text }, selection: { anchor: r.from + text.length }, userEvent: "input.type" });
  tree(ed);
}
const p = (ed: MarkdownEditor, s: string, from = 0) => ed.lfText.indexOf(s, from);

describe("Tab / Maj+Tab", () => {
  it("Tab : cellule suivante (contenu sélectionné), puis rangée suivante", () => {
    const ed = make(DOC);
    at(ed, p(ed, "a", 7));
    expect(tab(ed)).toBe(true);
    expect(picked(ed)).toBe("b");
    tab(ed);
    expect(picked(ed)).toBe("1");
    tab(ed);
    expect(picked(ed)).toBe("2");
    expect(ed.lfText).toBe(DOC);
  });

  it("Tab dans la dernière cellule : nouvelle rangée, curseur dans sa première cellule ; un Ctrl+Z", () => {
    const ed = make(DOC);
    at(ed, p(ed, "2") + 1);
    tab(ed);
    expect(ed.lfText).toBe(DOC.replace("| 1 | 2 |", "| 1 | 2 |\n|  |  |"));
    expect(sel(ed).head).toBe(p(ed, "|  |  |") + 2);
    type(ed, "x");
    expect(ed.lfText).toBe(DOC.replace("| 1 | 2 |", "| 1 | 2 |\n| x |  |"));
    undo(ed.view);
    expect(ed.lfText).toBe(DOC.replace("| 1 | 2 |", "| 1 | 2 |\n|  |  |")); // la frappe seule
    undo(ed.view);
    expect(ed.lfText).toBe(DOC);
  });

  it("rangée courte : complétée de cellules vides en y arrivant", () => {
    const doc = "| a | b | c |\n|---|---|---|\n| 1 |\n\nfin";
    const ed = make(doc);
    at(ed, p(ed, "1") + 1);
    tab(ed);
    expect(ed.lfText).toBe("| a | b | c |\n|---|---|---|\n| 1 |  |\n\nfin");
    expect(sel(ed).head).toBe(p(ed, "| 1 |") + 6);
    undo(ed.view);
    expect(ed.lfText).toBe(doc);
  });

  it("Maj+Tab : cellule précédente ; première cellule de l'en-tête : rien (touche prise)", () => {
    const ed = make(DOC);
    at(ed, p(ed, "1"));
    expect(shiftTab(ed)).toBe(true);
    expect(picked(ed)).toBe("b");
    shiftTab(ed);
    expect(picked(ed)).toBe("a");
    expect(shiftTab(ed)).toBe(true);
    expect(picked(ed)).toBe("a");
    expect(ed.lfText).toBe(DOC);
  });

  it("tableau sans `|` de bord", () => {
    const doc = "a | b\n--|--\n1 | 2\n\nfin";
    const ed = make(doc);
    at(ed, 0);
    tab(ed);
    expect(picked(ed)).toBe("b");
    tab(ed);
    expect(picked(ed)).toBe("1");
    at(ed, p(ed, "2") + 1);
    tab(ed);
    expect(ed.lfText).toBe("a | b\n--|--\n1 | 2\n|  |  |\n\nfin");
    enter(ed);
    expect(ed.lfText).toBe(doc); // rangée vide retirée
    expect(sel(ed).head).toBe(p(ed, "\n\nfin") + 1);
  });

  it("hors tableau : Tab et Maj+Tab ne sont pas pris", () => {
    const ed = make(DOC);
    at(ed, 2);
    expect(tab(ed)).toBe(false);
    expect(shiftTab(ed)).toBe(false);
    expect(ed.lfText).toBe(DOC);
  });
});

describe("Entrée / Maj+Entrée", () => {
  it("Entrée : cellule du dessous, même colonne", () => {
    const ed = make(DOC);
    at(ed, p(ed, "b", 7));
    expect(enter(ed)).toBe(true);
    expect(picked(ed)).toBe("2");
    expect(ed.lfText).toBe(DOC);
  });

  it("Entrée sur la dernière rangée : nouvelle rangée dessous, même colonne ; un Ctrl+Z", () => {
    const ed = make(DOC);
    at(ed, p(ed, "2"));
    enter(ed);
    expect(ed.lfText).toBe(DOC.replace("| 1 | 2 |", "| 1 | 2 |\n|  |  |"));
    expect(sel(ed).head).toBe(p(ed, "|  |  |") + 5);
    undo(ed.view);
    expect(ed.lfText).toBe(DOC);
  });

  it("Entrée sur une dernière rangée vide : retirée, curseur sur la ligne vide sous le tableau", () => {
    const ed = make(DOC.replace("| 1 | 2 |", "| 1 | 2 |\n|  |  |"));
    at(ed, p(ed, "|  |  |") + 2);
    enter(ed);
    expect(ed.lfText).toBe(DOC);
    expect(sel(ed).head).toBe(p(ed, "\n\nAprès") + 1);
    undo(ed.view);
    expect(ed.lfText).toBe(DOC.replace("| 1 | 2 |", "| 1 | 2 |\n|  |  |"));
  });

  it("Entrée sur une dernière rangée vide : en fin de document, ligne vide ajoutée", () => {
    const ed = make(`${TABLE}\n|  |  |`);
    at(ed, p(ed, "|  |  |") + 5);
    enter(ed);
    expect(ed.lfText).toBe(`${TABLE}\n`);
    expect(sel(ed).head).toBe(ed.lfText.length);
  });

  it("Entrée deux fois depuis la dernière rangée : rangée ajoutée puis retirée, curseur sous le tableau", () => {
    const ed = make(`${TABLE}\n\nfin`);
    at(ed, p(ed, "2") + 1);
    enter(ed);
    enter(ed);
    expect(ed.lfText).toBe(`${TABLE}\n\nfin`);
    expect(sel(ed).head).toBe(TABLE.length + 1);
    type(ed, "x"); // sur la ligne vide : le tableau reste séparé du texte
    expect(ed.lfText).toBe(`${TABLE}\n\nx\nfin`);
  });

  it("Entrée sur l'en-tête seul (sans corps) : rangée ajoutée", () => {
    const ed = make("| a | b |\n|---|---|\n\nfin");
    at(ed, p(ed, "b"));
    enter(ed);
    expect(ed.lfText).toBe("| a | b |\n|---|---|\n|  |  |\n\nfin");
    expect(sel(ed).head).toBe(p(ed, "|  |  |") + 5);
  });

  it("Entrée sur une rangée vide qui n'est pas la dernière : cellule du dessous", () => {
    const doc = `${TABLE.replace("| 1 | 2 |", "|  |  |\n| 1 | 2 |")}\n\nfin`;
    const ed = make(doc);
    at(ed, p(ed, "|  |  |") + 2);
    enter(ed);
    expect(ed.lfText).toBe(doc);
    expect(picked(ed)).toBe("1");
  });

  it("Maj+Entrée : `<br>` dans la cellule, à la place de la sélection ; un Ctrl+Z", () => {
    const ed = make(DOC);
    at(ed, p(ed, "1") + 1);
    expect(shiftEnter(ed)).toBe(true);
    expect(ed.lfText).toBe(DOC.replace("| 1 |", "| 1<br> |"));
    expect(sel(ed).head).toBe(p(ed, "1<br>") + 5);
    undo(ed.view);
    expect(ed.lfText).toBe(DOC);
    at(ed, p(ed, "1"), p(ed, "1") + 1);
    shiftEnter(ed);
    expect(ed.lfText).toBe(DOC.replace("| 1 |", "| <br> |"));
  });

  it("Maj+Entrée après une barre oblique en attente : `<br>` non échappé", () => {
    const ed = make("| a\\ | b |\n|---|---|\n\nfin");
    at(ed, p(ed, "\\") + 1);
    shiftEnter(ed);
    expect(ed.lfText).toBe("| a\\ <br> | b |\n|---|---|\n\nfin");
  });

  it("hors tableau : Entrée et Maj+Entrée inchangées", () => {
    const ed = make(DOC);
    at(ed, 5);
    enter(ed);
    expect(ed.lfText).toBe(DOC.replace("Avant", "Avant\n"));
    const md = make("- a");
    at(md, 3);
    enter(md);
    expect(md.lfText).toBe("- a\n- ");
  });

  it("mode Markdown : aucune touche du tableau, comportement standard", () => {
    const ed = make(DOC, { mode: "markdown" });
    at(ed, p(ed, "2") + 1);
    expect(tab(ed)).toBe(false);
    expect(ed.lfText).toBe(DOC);
    enter(ed);
    // Entrée standard (Markdown) : saut de ligne, espaces de fin retirés.
    expect(ed.lfText).toBe(DOC.replace("| 1 | 2 |", "| 1 | 2\n|"));
  });

  it("lecture seule : aucune touche du tableau, rien ne change", () => {
    const ed = make(DOC, { readOnly: true });
    at(ed, p(ed, "2") + 1);
    expect(tab(ed)).toBe(false);
    expect(shiftTab(ed)).toBe(false);
    expect(altDown(ed)).toBe(false);
    enter(ed);
    shiftEnter(ed);
    expect(ed.lfText).toBe(DOC);
  });

  it("Entrée sur une dernière rangée vide suivie d'un titre : ligne vide ajoutée entre les deux", () => {
    const ed = make(`${TABLE}\n|  |  |\n# Titre`);
    at(ed, p(ed, "|  |  |") + 2);
    enter(ed);
    expect(ed.lfText).toBe(`${TABLE}\n\n# Titre`);
    expect(sel(ed).head).toBe(TABLE.length + 1);
  });

  it("Entrée sur une dernière rangée vide suivie d'une citation (sans ligne vide entre) : ligne vide ajoutée", () => {
    const ed = make(`Avant\n\n${TABLE}\n|  |  |\n> cite`);
    at(ed, p(ed, "|  |  |") + 2);
    enter(ed);
    expect(ed.lfText).toBe(`Avant\n\n${TABLE}\n\n> cite`);
    expect(sel(ed).head).toBe(p(ed, "\n\n> cite") + 1);
  });

  it("rangée vide suivie d'un texte sans `|` collé (GFM : c'est une rangée du tableau) : Entrée descend dessus", () => {
    const doc = `${TABLE}\n|  |  |\ntexte`;
    const ed = make(doc);
    at(ed, p(ed, "|  |  |") + 2);
    enter(ed);
    expect(ed.lfText).toBe(doc);
    expect(picked(ed)).toBe("texte");
  });
});

describe("Alt+↑ / Alt+↓", () => {
  const BODY = "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |";

  it("déplace la rangée dans le corps, curseur gardé ; un Ctrl+Z", () => {
    const ed = make(`${BODY}\n\nfin`);
    at(ed, p(ed, "3") + 1);
    expect(altDown(ed)).toBe(true);
    expect(ed.lfText).toBe(`${BODY.replace("| 3 | 4 |\n| 5 | 6 |", "| 5 | 6 |\n| 3 | 4 |")}\n\nfin`);
    expect(sel(ed).head).toBe(p(ed, "3") + 1);
    altUp(ed);
    altUp(ed);
    expect(ed.lfText).toBe(`${BODY.replace("| 1 | 2 |\n| 3 | 4 |", "| 3 | 4 |\n| 1 | 2 |")}\n\nfin`);
    expect(sel(ed).head).toBe(p(ed, "3") + 1);
    undo(ed.view);
    expect(ed.lfText).toBe(`${BODY}\n\nfin`);
  });

  it("jamais l'en-tête : en-tête, première rangée vers le haut, dernière vers le bas : rien (touche prise)", () => {
    const doc = `${BODY}\n\nfin`;
    const ed = make(doc);
    at(ed, p(ed, "a"));
    expect(altDown(ed)).toBe(true);
    expect(altUp(ed)).toBe(true);
    at(ed, p(ed, "1"));
    expect(altUp(ed)).toBe(true);
    at(ed, p(ed, "5"));
    expect(altDown(ed)).toBe(true);
    expect(ed.lfText).toBe(doc);
  });

  it("déplacement de ligne hors de la commande (`move.line`) : toujours refusé", () => {
    const doc = `${BODY}\n\nfin`;
    const ed = make(doc);
    at(ed, p(ed, "3"));
    moveLineDown(ed.view);
    moveLineUp(ed.view);
    expect(ed.lfText).toBe(doc);
  });

  it("hors tableau : Alt+↑ déplace la ligne comme avant", () => {
    const ed = make("x\ny");
    at(ed, 3);
    expect(altUp(ed)).toBe(true);
    expect(ed.lfText).toBe("y\nx");
  });
});

describe("ligne de délimitation (curseur posé dessus)", () => {
  const delim = (ed: MarkdownEditor) => at(ed, p(ed, "|---|") + 2);

  it("Tab et Entrée : première cellule du corps ; Maj+Tab : dernière cellule de l'en-tête ; rien d'écrit", () => {
    const ed = make(DOC);
    delim(ed);
    expect(tab(ed)).toBe(true);
    expect(picked(ed)).toBe("1");
    delim(ed);
    expect(enter(ed)).toBe(true);
    expect(picked(ed)).toBe("1");
    delim(ed);
    expect(shiftTab(ed)).toBe(true);
    expect(picked(ed)).toBe("b");
    delim(ed);
    expect(shiftEnter(ed)).toBe(true);
    expect(altDown(ed)).toBe(true);
    expect(ed.lfText).toBe(DOC);
  });

  it("sans corps : Tab et Entrée vont à la première cellule de l'en-tête", () => {
    const doc = "| a | b |\n|---|---|\n\nfin";
    const ed = make(doc);
    delim(ed);
    tab(ed);
    expect(picked(ed)).toBe("a");
    delim(ed);
    enter(ed);
    expect(picked(ed)).toBe("a");
    expect(ed.lfText).toBe(doc);
  });
});

describe("composition IME", () => {
  it("pendant une composition : aucune commande du tableau", () => {
    const ed = make(DOC);
    at(ed, p(ed, "1") + 1);
    Object.defineProperty(ed.view, "composing", { get: () => true, configurable: true });
    expect(tab(ed)).toBe(false);
    altDown(ed); // `moveLineDown` du keymap standard : refusé par la garde
    expect(ed.lfText).toBe(DOC);
  });
});

describe("analyse partielle", () => {
  it("tableau loin dans un long document (arbre incomplet) : les touches le trouvent", () => {
    const filler = "Paragraphe de remplissage.\n\n".repeat(3000);
    const doc = `${filler}${TABLE}\n\nfin`;
    const parent = document.body.appendChild(document.createElement("div"));
    const ed = new MarkdownEditor(parent, options(doc));
    editors.push(ed);
    const pos = doc.indexOf("| 1 |") + 2;
    ed.view.dispatch({ selection: { anchor: pos } });
    expect(runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Tab" }), "editor")).toBe(true);
    // Analyse terminée dans le budget : la touche agit ; sinon elle est prise sans effet (jamais le focus perdu).
    const got = ed.lfText.slice(sel(ed).from, sel(ed).to);
    if (got !== "2") expect(ed.lfText).toBe(doc);
  });

  // Cas déterministes de l'analyse partielle (le test ci-dessus dépend de la vitesse de la machine).
  /** Horloge qui avance d'une seconde à chaque lecture : toute analyse bornée dépasse son budget. */
  function slowClock<T>(f: () => T): T {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1000));
    try {
      return f();
    } finally {
      clock.mockRestore();
    }
  }
  /** Long document, tableau à la fin, curseur dans `row` ; sélection posée sans laisser l'analyse avancer. */
  const farTable = (row: string) => {
    const doc = `${"Paragraphe de remplissage.\n\n".repeat(3000)}${TABLE}\n\nfin`;
    const parent = document.body.appendChild(document.createElement("div"));
    const ed = new MarkdownEditor(parent, options(doc));
    editors.push(ed);
    const pos = doc.indexOf(row) + 2;
    slowClock(() => ed.view.dispatch({ selection: { anchor: pos } }));
    return { ed, doc, pos };
  };

  it("contexte d'analyse en avance sur l'arbre de l'état : le tableau est trouvé", () => {
    const { ed, pos } = farTable("| 1 |");
    // Un autre `ensureSyntaxTree` (barre d'outils…) complète le contexte sans transaction.
    expect(ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 60_000)).not.toBeNull();
    expect(syntaxTree(ed.view.state).length).toBeLessThan(pos); // arbre de l'état en retard
    expect(runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Tab" }), "editor")).toBe(true);
    expect(picked(ed)).toBe("2");
  });

  it("budget épuisé, ligne du curseur déjà analysée mais pas la suivante : touche prise sans effet", () => {
    const { ed, doc, pos } = farTable("| a |"); // en-tête : la ligne suivante est la délimitation
    const state = ed.view.state;
    const line = state.doc.lineAt(pos);
    expect(ensureSyntaxTree(state, line.to, 60_000)).not.toBeNull();
    expect(syntaxTreeAvailable(state, line.to)).toBe(true);
    expect(syntaxTreeAvailable(state, state.doc.lineAt(line.to + 1).to)).toBe(false);
    expect(slowClock(() => runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Tab" }), "editor"))).toBe(true);
    expect(ed.lfText).toBe(doc);
    expect(sel(ed).head).toBe(pos);
  });

  // Même règle (« arbre complet jusqu'à la ligne qui suit », marge comprise) pour la mise en forme et la barre.
  it("mise en forme : sélection à cheval sur un `|`, ligne suivante pas encore analysée : prudence (tableau)", () => {
    const { ed, pos } = farTable("| a |");
    const state = ed.view.state;
    const line = state.doc.lineAt(pos);
    expect(ensureSyntaxTree(state, line.to, 60_000)).not.toBeNull();
    expect(syntaxTreeAvailable(state, state.doc.lineAt(line.to + 1).to)).toBe(false);
    const from = p(ed, "a", line.from);
    const to = p(ed, "b", line.from) + 1; // « a | b » : deux cellules
    expect(slowClock(() => tableSelection(state, from, to))).toEqual({ kind: "table", table: null });
  });

  it("barre : ligne du curseur analysée mais pas la suivante : analyse en attente", () => {
    const { ed, pos } = farTable("| a |");
    const state = ed.view.state;
    const line = state.doc.lineAt(pos);
    expect(ensureSyntaxTree(state, line.to, 60_000)).not.toBeNull();
    expect(syntaxTreeAvailable(state, line.to)).toBe(true);
    expect(treePending(state)).toBe(true);
    expect(ensureSyntaxTree(state, state.doc.length, 60_000)).not.toBeNull();
    expect(treePending(state)).toBe(false);
  });

  it("pas de gel : document de plusieurs Mo avec des `|` hors tableau", () => {
    const filler = "texte a | b avec une barre\n\n".repeat(120_000); // ~3,4 Mo
    const doc = `${filler}fin | ici\nsans barre`;
    const parent = document.body.appendChild(document.createElement("div"));
    const ed = new MarkdownEditor(parent, options(doc));
    editors.push(ed);
    expect(doc.length).toBeGreaterThan(3_000_000);
    // Ligne du curseur sans `|` : rien n'est analysé, la touche n'est pas prise.
    ed.view.dispatch({ selection: { anchor: doc.length } });
    let t0 = performance.now();
    expect(runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Tab" }), "editor")).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);
    // Ligne avec un `|`, loin dans le document : analyse bornée (~150 ms), puis touche prise ou laissée.
    ed.view.dispatch({ selection: { anchor: doc.indexOf("fin | ici") + 2 } });
    t0 = performance.now();
    runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Tab" }), "editor");
    expect(performance.now() - t0).toBeLessThan(800);
    expect(ed.lfText).toBe(doc);
  }, 60_000);
});
