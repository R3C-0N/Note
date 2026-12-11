// @vitest-environment jsdom
// Collage et dépôt en copie rattachés à l'historique d'annulation (lot L4,
// décisions du 27/11/2026, section 8) : Ctrl+Z qui retire les liens prévient
// l'éditeur (fichiers mis de côté), Ctrl+Y qui les remet aussi.
import { history, redo, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { type EditorOptions, MarkdownEditor, type PasteRec, insertLinks } from "../markdown/editor";
import { pasteCreated, pasteRemoved, pasteUndo } from "../markdown/pasteUndo";

// jsdom n'a pas la géométrie des Range (voir editor-drop.test.ts).
const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
});

interface Log {
  undo: PasteRec[];
  redo: PasteRec[];
  released: string[][];
}

function make(doc: string, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const log: Log = { undo: [], redo: [], released: [] };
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
    onPasteUndo: (r) => void log.undo.push(r),
    onPasteRedo: (r) => void log.redo.push(r),
    onReleasePastes: (t) => void log.released.push(t),
    ...extra,
  });
  editors.push(ed);
  return { ed, log, changes };
}

/** Frappe utilisateur (entre dans l'historique comme une saisie au clavier). */
const typeAt = (ed: MarkdownEditor, pos: number, text: string) =>
  ed.view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, userEvent: "input.type" });

const L1 = "![a](<Image collée 2026-11-30 10-00-00.png>)";
const L2 = "[b](<doc b.pdf>)";

describe("collage : Ctrl+Z / Ctrl+Y", () => {
  it("Ctrl+Z retire les liens et prévient une fois ; Ctrl+Y les remet et prévient une fois", () => {
    const { ed, log } = make("avant\n\naprès");
    expect(ed.insertLinks(6, [L1], ["t1"])).toBe(true);
    expect(ed.lfText).toBe(`avant\n${L1}\naprès`);
    expect(log.undo).toEqual([]);

    expect(undo(ed.view)).toBe(true);
    expect(ed.lfText).toBe("avant\n\naprès");
    expect(log.undo).toHaveLength(1);
    expect(log.undo[0].tokens).toEqual(["t1"]);
    expect(log.redo).toEqual([]);

    expect(redo(ed.view)).toBe(true);
    expect(ed.lfText).toBe(`avant\n${L1}\naprès`);
    expect(log.undo).toHaveLength(1);
    expect(log.redo).toHaveLength(1);
    // Plage du texte remis, dans le document courant.
    const r = log.redo[0];
    expect(r.tokens).toEqual(["t1"]);
    expect(ed.lfText.slice(r.from, r.to)).toBe(L1);

    // Encore un cycle : l'effet survit aux allers-retours.
    undo(ed.view);
    redo(ed.view);
    expect(log.undo).toHaveLength(2);
    expect(log.redo).toHaveLength(2);
  });

  it("sans jetons (dépôt en déplacement) : Ctrl+Z retire le lien sans prévenir", () => {
    const { ed, log } = make("x");
    ed.insertLinks(1, [L2]);
    undo(ed.view);
    expect(ed.lfText).toBe("x");
    expect(log.undo).toEqual([]);
  });

  it("plusieurs liens en une transaction : un seul Ctrl+Z, un seul appel avec tous les jetons", () => {
    const { ed, log } = make("");
    ed.insertLinks(0, [L1, L2], ["t1", "t2"]);
    expect(ed.lfText).toBe(`${L1}\n${L2}`);
    undo(ed.view);
    expect(ed.lfText).toBe("");
    expect(log.undo).toHaveLength(1);
    expect(log.undo[0].tokens).toEqual(["t1", "t2"]);
    redo(ed.view);
    expect(log.redo).toHaveLength(1);
    expect(log.redo[0].tokens).toEqual(["t1", "t2"]);
  });

  it("une frappe voisine n'est pas fusionnée : le premier Ctrl+Z ne retire qu'elle", () => {
    const { ed, log } = make("abc");
    typeAt(ed, 3, "d");
    ed.insertLinks(4, [L1], ["t1"]);
    const withLink = ed.lfText;
    typeAt(ed, withLink.length, "e");
    undo(ed.view);
    expect(ed.lfText).toBe(withLink);
    expect(log.undo).toEqual([]);
    undo(ed.view);
    expect(ed.lfText).toBe("abcd");
    expect(log.undo).toHaveLength(1);
    undo(ed.view);
    expect(ed.lfText).toBe("abc");
    expect(log.undo).toHaveLength(1);
  });

  it("setText (écart minimal hors historique) qui remplace la zone des liens, puis Ctrl+Z : rien ne se déclenche", () => {
    const { ed, log } = make("avant\n\naprès");
    ed.insertLinks(6, [L1], ["t1"]);
    // Rechargement disque / autre colonne : la ligne du lien a été remplacée.
    ed.setText("avant\nautre chose\naprès");
    undo(ed.view);
    expect(log.undo).toEqual([]);
    expect(ed.lfText).toContain("autre chose");
  });

  it("setText qui change le texte ailleurs : Ctrl+Z retire toujours les liens et prévient", () => {
    const { ed, log } = make("avant\n\naprès");
    ed.insertLinks(6, [L1], ["t1"]);
    // Un écart par appel (minimalChange) : après les liens, puis avant.
    ed.setText(`avant\n${L1}\naprès, suite`);
    ed.setText(`avant !\n${L1}\naprès, suite`);
    undo(ed.view);
    expect(ed.lfText).toBe("avant !\n\naprès, suite");
    expect(log.undo).toHaveLength(1);
    expect(log.undo[0].tokens).toEqual(["t1"]);
  });

  it("lien supprimé à la main, puis Ctrl+Z : le lien revient, rien ne se déclenche", () => {
    const { ed, log } = make("x\n");
    ed.insertLinks(2, [L1], ["t1"]);
    const from = ed.lfText.indexOf(L1);
    ed.view.dispatch({ changes: { from, to: from + L1.length }, userEvent: "delete.backward" });
    expect(ed.lfText).toBe("x\n");
    undo(ed.view);
    expect(ed.lfText).toBe(`x\n${L1}`);
    expect(log.undo).toEqual([]);
  });

  it("lien supprimé hors historique (autre colonne), puis Ctrl+Z : rien", () => {
    const { ed, log } = make("x\n");
    ed.insertLinks(2, [L1], ["t1"]);
    ed.setText("x\n");
    undo(ed.view);
    expect(log.undo).toEqual([]);
    expect(ed.lfText).toBe("x\n");
  });

  it("transactions qui ne sont pas des Ctrl+Z / Ctrl+Y : jamais de rappel", () => {
    const { ed, log } = make("");
    ed.insertLinks(0, [L1], ["t1"]);
    typeAt(ed, ed.lfText.length, " suite");
    ed.setText("autre");
    expect(log.undo).toEqual([]);
    expect(log.redo).toEqual([]);
  });

  it("état repris par la mémoire d'onglet (snapshot puis restore) : Ctrl+Z prévient le nouvel éditeur", () => {
    const first = make("avant\n");
    first.ed.insertLinks(6, [L1], ["t1"]);
    const snap = first.ed.snapshot();
    const text = first.ed.text;
    first.ed.destroy();
    editors.splice(editors.indexOf(first.ed), 1);
    // Jetons gardés par l'instantané : pas relâchés.
    expect(first.log.released).toEqual([]);

    const second = make(text, { restore: snap });
    expect(undo(second.ed.view)).toBe(true);
    expect(second.ed.lfText).toBe("avant\n");
    expect(second.log.undo).toHaveLength(1);
    expect(second.log.undo[0].tokens).toEqual(["t1"]);
    expect(first.log.undo).toEqual([]);
    redo(second.ed.view);
    expect(second.log.redo).toHaveLength(1);
  });

  it("état repris avec un texte changé ailleurs sur la zone des liens : rien ne se déclenche", () => {
    const first = make("avant\n");
    first.ed.insertLinks(6, [L1], ["t1"]);
    const snap = first.ed.snapshot();
    first.ed.destroy();
    editors.splice(editors.indexOf(first.ed), 1);
    const second = make("avant\nremplacé", { restore: snap });
    undo(second.ed.view);
    expect(second.log.undo).toEqual([]);
  });
});

describe("collage : lien cassé au rétablissement (dropLinks)", () => {
  it("retire hors historique le texte remis par Ctrl+Y ; l'autosave part", () => {
    const { ed, log, changes } = make("avant\n\naprès");
    ed.insertLinks(6, [L1], ["t1"]);
    undo(ed.view);
    redo(ed.view);
    // L'utilisateur tape avant le lien pendant que `redoPaste` répond.
    typeAt(ed, 0, "> ");
    changes.length = 0;
    expect(ed.dropLinks(log.redo[0].tokens)).toBe(true);
    expect(ed.lfText).toBe("> avant\n\naprès");
    expect(changes).toEqual(["> avant\n\naprès"]);
    // Ctrl+Z suivant : annule la frappe, ne reprend pas le collage abandonné.
    undo(ed.view);
    expect(ed.lfText).toBe("avant\n\naprès");
    expect(log.undo).toHaveLength(1);
    expect(ed.dropLinks(["t1"])).toBe(false);
  });

  it("liens modifiés depuis : `false` (avertir), document inchangé", () => {
    const { ed, log } = make("");
    ed.insertLinks(0, [L1], ["t1"]);
    undo(ed.view);
    redo(ed.view);
    typeAt(ed, 3, "zz");
    const before = ed.lfText;
    expect(ed.dropLinks(log.redo[0].tokens)).toBe(false);
    expect(ed.lfText).toBe(before);
  });

  it("jetons inconnus : `false`", () => {
    const { ed } = make("x");
    expect(ed.dropLinks(["nope"])).toBe(false);
  });
});

describe("collage : relâchement des jetons", () => {
  it("destruction : onReleasePastes reçoit les jetons connus (liens présents et fichiers de côté)", () => {
    const { ed, log } = make("");
    ed.insertLinks(0, [L1], ["t1"]);
    ed.insertLinks(ed.lfText.length, [L2], ["t2", "t3"]);
    undo(ed.view); // t2, t3 mis de côté : toujours à relâcher.
    expect(ed.pasteTokens().sort()).toEqual(["t1", "t2", "t3"]);
    ed.destroy();
    editors.splice(editors.indexOf(ed), 1);
    expect(log.released).toHaveLength(1);
    expect(log.released[0].sort()).toEqual(["t1", "t2", "t3"]);
  });

  it("aucun collage : pas d'appel", () => {
    const { ed, log } = make("x");
    ed.destroy();
    editors.splice(editors.indexOf(ed), 1);
    expect(log.released).toEqual([]);
  });

  it("instantané remis à la mémoire d'onglet : seuls les jetons ajoutés après sont relâchés", () => {
    const { ed, log } = make("");
    ed.insertLinks(0, [L1], ["t1"]);
    ed.snapshot();
    ed.insertLinks(ed.lfText.length, [L2], ["t2"]);
    ed.destroy();
    editors.splice(editors.indexOf(ed), 1);
    expect(log.released).toEqual([["t2"]]);
  });

  it("l'éditeur qui reprend l'état relâche ses jetons à sa destruction", () => {
    const first = make("");
    first.ed.insertLinks(0, [L1], ["t1"]);
    const snap = first.ed.snapshot();
    const text = first.ed.text;
    first.ed.destroy();
    editors.splice(editors.indexOf(first.ed), 1);
    const second = make(text, { restore: snap });
    second.ed.destroy();
    editors.splice(editors.indexOf(second.ed), 1);
    expect(first.log.released).toEqual([]);
    expect(second.log.released).toEqual([["t1"]]);
  });
});

describe("pasteUndo hors MarkdownEditor", () => {
  it("vue nue avec l'extension : même comportement ; sans l'extension : effet ignoré", () => {
    const calls: PasteRec[] = [];
    const parent = document.body.appendChild(document.createElement("div"));
    const view = new EditorView({
      parent,
      state: EditorState.create({ doc: "", extensions: [history(), pasteUndo(() => ({ onPasteUndo: (r) => void calls.push(r) }))] }),
    });
    insertLinks(view, 0, [L1], ["t1"]);
    undo(view);
    expect(calls.map((c) => c.tokens)).toEqual([["t1"]]);
    view.destroy();

    const bare = new EditorView({ parent, state: EditorState.create({ doc: "", extensions: [history()] }) });
    expect(insertLinks(bare, 0, [L1], ["t1"])).toBe(true);
    expect(undo(bare)).toBe(true);
    expect(bare.state.doc.toString()).toBe("");
    bare.destroy();
  });
});

describe("collage : relecture L4 (cas limites)", () => {
  it("garde « undo » / « redo » : effets envoyés à la main, sans userEvent, n'appellent aucun rappel", () => {
    const { ed, log } = make("abc");
    ed.view.dispatch({ effects: pasteRemoved.of({ tokens: ["t1"], from: 0, to: 3 }) });
    ed.view.dispatch({ effects: pasteCreated.of({ tokens: ["t2"], from: 0, to: 3 }) });
    ed.view.dispatch({ effects: pasteRemoved.of({ tokens: ["t3"], from: 0, to: 3 }), userEvent: "input.type" });
    expect(log.undo).toEqual([]);
    expect(log.redo).toEqual([]);
  });

  it("sauts de ligne ajoutés autour des liens (milieu de ligne) puis setText contre la plage : Ctrl+Z retire tout et prévient", () => {
    const { ed, log } = make("abc def");
    ed.insertLinks(3, [L1], ["t1"]);
    expect(ed.lfText).toBe(`abc\n${L1}\n def`);
    // Autre colonne : l'espace juste après la plage retiré, et une fin ajoutée.
    ed.setText(`abc\n${L1}\ndef`);
    ed.setText(`abc\n${L1}\ndef fin`);
    undo(ed.view);
    expect(ed.lfText).toBe("abcdef fin");
    expect(log.undo).toHaveLength(1);
    expect(log.undo[0].tokens).toEqual(["t1"]);
  });

  it("rétablissement après un remplacement externe de la zone : REDO part, lien réinséré au point remappé", () => {
    const { ed, log } = make("avant\n\naprès");
    ed.insertLinks(6, [L1], ["t1"]);
    undo(ed.view);
    expect(log.undo).toHaveLength(1);
    // « ant\n » retiré ailleurs : le point d'insertion (6) tombe dans la zone retirée.
    ed.setText("av\naprès");
    expect(redo(ed.view)).toBe(true);
    expect(ed.lfText).toBe(`av${L1}\naprès`);
    expect(log.redo).toHaveLength(1);
    const r = log.redo[0];
    expect(r.tokens).toEqual(["t1"]);
    expect(ed.lfText.slice(r.from, r.to)).toBe(L1);
  });

  it("remappage différé sur une entrée basse : collage, frappe, setText ailleurs, Ctrl+Z ×2", () => {
    const { ed, log } = make("début\n\nfin");
    ed.insertLinks(7, [L1], ["t1"]);
    typeAt(ed, ed.lfText.length, "!");
    expect(ed.lfText).toBe(`début\n\n${L1}\nfin!`);
    // Autre colonne : seul « début » change (loin du lien). Le remappage est
    // rangé sur l'entrée du sommet (la frappe) et appliqué au collage au dépilage.
    ed.setText(`DÉBUT\n\n${L1}\nfin!`);
    undo(ed.view);
    expect(log.undo).toEqual([]);
    expect(ed.lfText).toBe(`DÉBUT\n\n${L1}\nfin`);
    undo(ed.view);
    expect(ed.lfText).toBe("DÉBUT\n\nfin");
    expect(log.undo).toHaveLength(1);
    expect(log.undo[0].tokens).toEqual(["t1"]);
  });

  it("insertion externe pile à `from` puis pile à `to` : UNDO part, le texte externe reste", () => {
    const { ed, log } = make("a\n\nb");
    ed.insertLinks(2, [L1], ["t1"]);
    expect(ed.lfText).toBe(`a\n${L1}\nb`);
    ed.setText(`a\nX${L1}\nb`);
    ed.setText(`a\nX${L1}Y\nb`);
    undo(ed.view);
    expect(ed.lfText).toBe("a\nXY\nb");
    expect(log.undo).toHaveLength(1);
  });

  it("lien supprimé à la main : 1er Ctrl+Z rend le lien sans rien déclencher, 2e Ctrl+Z déclenche UNDO", () => {
    const { ed, log } = make("x\n");
    ed.insertLinks(2, [L1], ["t1"]);
    const from = ed.lfText.indexOf(L1);
    ed.view.dispatch({ changes: { from, to: from + L1.length }, userEvent: "delete.backward" });
    undo(ed.view);
    expect(ed.lfText).toBe(`x\n${L1}`);
    expect(log.undo).toEqual([]);
    undo(ed.view);
    expect(ed.lfText).toBe("x\n");
    expect(log.undo).toHaveLength(1);
    expect(log.undo[0].tokens).toEqual(["t1"]);
  });

  it("Ctrl+Z puis nouvelle frappe (branche « rétablir » perdue) : jetons relâchés à la destruction", () => {
    const { ed, log } = make("x");
    ed.insertLinks(1, [L1], ["t1"]);
    undo(ed.view);
    typeAt(ed, 1, "y");
    expect(redo(ed.view)).toBe(false);
    ed.destroy();
    editors.splice(editors.indexOf(ed), 1);
    expect(log.released).toEqual([["t1"]]);
  });
});
