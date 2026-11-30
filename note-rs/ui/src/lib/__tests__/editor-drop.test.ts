// @vitest-environment jsdom
// Éditeur réel sous jsdom : insertion des liens d'un dépôt de fichiers
// (dropPos / trackPos / insertLinks), cœur commun dépôt / collage
// (`insertImported`, lot L6) et aperçu des images en mode « Riche ».
import { redo, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type EditorLinkTarget, dropOnEditor, insertImported } from "../editorDrop";
import { type EditorOptions, MarkdownEditor, type PasteRec, dropPos, insertLinks, trackPos } from "../markdown/editor";
import { buildRichDecorations } from "../markdown/livePreview";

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
  const opts: EditorOptions = {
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
  };
  const ed = new MarkdownEditor(parent, opts);
  editors.push(ed);
  return { ed, changes, opts };
}

const L1 = "![a](<a.png>)";
const L2 = "[b](<doc b.pdf>)";

describe("insertLinks", () => {
  it("une seule transaction, un lien par ligne, autosave déclenché une fois", () => {
    const { ed, changes } = make("");
    let tx = 0;
    const before = ed.view.state;
    expect(insertLinks(ed.view, 0, [L1, L2])).toBe(true);
    if (ed.view.state !== before) tx++;
    expect(ed.text).toBe(`${L1}\n${L2}`);
    expect(changes).toEqual([`${L1}\n${L2}`]);
    expect(tx).toBe(1);
    expect(ed.view.state.selection.main.head).toBe(`${L1}\n${L2}`.length);
  });

  it("milieu de ligne ⇒ saut de ligne avant et après ; début / fin de ligne ⇒ un seul côté", () => {
    const mid = make("avant après").ed;
    insertLinks(mid.view, "avant".length, [L1]);
    expect(mid.text).toBe(`avant\n${L1}\n après`);
    const start = make("texte").ed;
    insertLinks(start.view, 0, [L1]);
    expect(start.text).toBe(`${L1}\ntexte`);
    const end = make("texte").ed;
    insertLinks(end.view, 5, [L1]);
    expect(end.text).toBe(`texte\n${L1}`);
    const empty = make("a\n\nb").ed;
    insertLinks(empty.view, 2, [L1, L2]);
    expect(empty.text).toBe(`a\n${L1}\n${L2}\nb`);
  });

  it("un seul Ctrl+Z retire tous les liens (même juste après une frappe)", () => {
    const { ed } = make("abc");
    ed.view.dispatch({ changes: { from: 3, insert: "d" }, userEvent: "input.type" });
    insertLinks(ed.view, 4, [L1, L2]);
    expect(ed.text).toBe(`abcd\n${L1}\n${L2}`);
    undo(ed.view);
    expect(ed.text).toBe("abcd");
    undo(ed.view);
    expect(ed.text).toBe("abc");
  });

  it("CRLF conservé à l'envoi", () => {
    const { ed, changes } = make("un\r\ndeux\r\n");
    insertLinks(ed.view, 3, [L1, L2]);
    expect(changes).toEqual([`un\r\n${L1}\r\n${L2}\r\ndeux\r\n`]);
  });

  it("rien à insérer ou lecture seule ⇒ false, document intact", () => {
    const { ed, changes } = make("x");
    expect(insertLinks(ed.view, 0, [])).toBe(false);
    const ro = make("x", { readOnly: true });
    expect(insertLinks(ro.ed.view, 0, [L1])).toBe(false);
    expect(ro.ed.text).toBe("x");
    expect(changes).toEqual([]);
  });

  it("position hors bornes ⇒ ramenée au document", () => {
    const { ed } = make("ab");
    insertLinks(ed.view, 99, [L1]);
    expect(ed.text).toBe(`ab\n${L1}`);
  });
});

describe("trackPos / dropPos", () => {
  it("position suivie après une frappe avant elle, puis insertion au bon endroit", () => {
    const { ed, changes } = make("début fin");
    const t = trackPos(ed.view, "début ".length);
    expect(changes).toEqual([]); // suivre ne modifie pas le document
    ed.view.dispatch({ changes: { from: 0, insert: "Mon " } });
    expect(t.pos).toBe("Mon début ".length);
    ed.view.dispatch({ changes: { from: ed.lfText.length, insert: " !" } }); // après : sans effet
    expect(t.pos).toBe("Mon début ".length);
    insertLinks(ed.view, t.pos, [L1]);
    t.release();
    expect(ed.text).toBe(`Mon début \n${L1}\nfin !`);
  });

  it("texte supprimé autour de la position ⇒ ramenée au début de la suppression ; release fige la valeur", () => {
    const { ed } = make("0123456789");
    const t = ed.trackPos(5);
    ed.view.dispatch({ changes: { from: 3, to: 8 } });
    expect(t.pos).toBe(3);
    t.release();
    ed.view.dispatch({ changes: { from: 0, insert: "xx" } });
    expect(t.pos).toBe(3);
  });

  it("frappe exactement au point de dépôt : le texte tapé reste après les liens", () => {
    const { ed } = make("ab");
    const t = trackPos(ed.view, 1);
    ed.view.dispatch({ changes: { from: 1, insert: "Z" } });
    ed.insertLinks(t.pos, [L1]);
    t.release();
    expect(ed.text).toBe(`a\n${L1}\nZb`);
  });

  it("plusieurs suivis indépendants", () => {
    const { ed } = make("abcdef");
    const a = trackPos(ed.view, 1);
    const b = trackPos(ed.view, 4);
    ed.view.dispatch({ changes: { from: 2, insert: "--" } });
    expect([a.pos, b.pos]).toEqual([1, 6]);
    a.release();
    b.release();
  });

  it("vue sans le champ installé : installé puis suivi (la position suit les frappes)", () => {
    const parent = document.body.appendChild(document.createElement("div"));
    const view = new EditorView({ parent, state: EditorState.create({ doc: "début fin" }) });
    try {
      const t = trackPos(view, "début ".length);
      expect(t.stale).toBe(false);
      view.dispatch({ changes: { from: 0, insert: "Mon " } });
      expect(t.pos).toBe("Mon début ".length);
      const u = trackPos(view, 2); // champ déjà présent : pas réinstallé
      view.dispatch({ changes: { from: 0, insert: "x" } });
      expect([t.pos, u.pos]).toEqual(["xMon début ".length, 3]);
      expect(insertLinks(view, t, [L1])).toBe(true);
      expect(view.state.doc.toString()).toBe(`xMon début \n${L1}\nfin`);
      t.release();
      u.release();
    } finally {
      view.destroy();
    }
  });

  it("frappe normale pendant le suivi ⇒ toujours valide, insertion acceptée", () => {
    const { ed } = make("abc def");
    const t = ed.trackPos(4);
    ed.view.dispatch({ changes: { from: 0, insert: "X" }, userEvent: "input.type" });
    ed.view.dispatch({ changes: { from: 0, to: 1 }, userEvent: "delete.backward" });
    ed.view.dispatch({ changes: { from: ed.lfText.length, insert: "!" }, userEvent: "input.type" });
    expect(t.stale).toBe(false);
    expect(ed.insertLinks(t, [L1])).toBe(true);
    t.release();
    expect(ed.text).toBe(`abc \n${L1}\ndef!`);
  });

  it("setText (autre page dans le même éditeur, rechargement) pendant le suivi ⇒ périmé, insertion refusée", () => {
    const { ed, changes } = make("page A : texte");
    const t = ed.trackPos(9);
    ed.setText("page B, toute autre");
    expect(t.stale).toBe(true);
    expect(ed.insertLinks(t, [L1])).toBe(false);
    expect(insertLinks(ed.view, t, [L1])).toBe(false);
    expect(ed.text).toBe("page B, toute autre");
    expect(changes).toEqual([]);
    // Même après une frappe, la position reste périmée.
    ed.view.dispatch({ changes: { from: 0, insert: "x" } });
    expect(t.stale).toBe(true);
    t.release();
  });

  it("tout le texte remplacé (sélection totale + frappe) ⇒ périmé", () => {
    const { ed } = make("abcdef");
    const t = ed.trackPos(3);
    ed.view.dispatch({ changes: { from: 0, to: ed.lfText.length, insert: "z" }, userEvent: "input.type" });
    expect(t.stale).toBe(true);
    expect(ed.insertLinks(t, [L1])).toBe(false);
    t.release();
  });

  it("suivi relâché ⇒ périmé (insertion refusée), position figée", () => {
    const { ed } = make("abcdef");
    const t = ed.trackPos(3);
    t.release();
    expect(t.stale).toBe(true);
    expect(t.pos).toBe(3);
    expect(ed.insertLinks(t, [L1])).toBe(false);
    expect(ed.text).toBe("abcdef");
  });

  it("dropPos : posAtCoords du point de dépôt ; null ou exception ⇒ repli sur le curseur", () => {
    const { ed } = make("abcdef");
    ed.view.dispatch({ selection: { anchor: 4 } });
    const spy = vi.spyOn(ed.view, "posAtCoords");
    spy.mockReturnValueOnce(2);
    expect(dropPos(ed.view, { clientX: 30, clientY: 8 })).toBe(2);
    expect(spy).toHaveBeenLastCalledWith({ x: 30, y: 8 });
    spy.mockReturnValueOnce(null);
    expect(ed.dropPos({ clientX: -10, clientY: -10 })).toBe(4);
    spy.mockImplementationOnce(() => {
      throw new Error("pas de mise en page");
    });
    expect(dropPos(ed.view, { clientX: 1, clientY: 1 })).toBe(4);
  });
});

describe("insertImported (cœur commun dépôt / collage, L6)", () => {
  function sink(ed: MarkdownEditor, state: { page: string | null; ro: boolean }): EditorLinkTarget {
    return {
      currentPageId: () => state.page,
      readOnly: () => state.ro,
      insertLinks: (at, links, tokens) => ed.insertLinks(at, links, tokens),
    };
  }

  it("inséré : une transaction, jetons joints à l'historique (Ctrl+Z ⇒ onPasteUndo, Ctrl+Y ⇒ onPasteRedo), rien de relâché", () => {
    const undone: PasteRec[] = [];
    const redone: PasteRec[] = [];
    const { ed } = make("ab", { onPasteUndo: (r) => void undone.push(r), onPasteRedo: (r) => void redone.push(r) });
    const t = ed.trackPos(2);
    const release = vi.fn();
    expect(insertImported(sink(ed, { page: "P", ro: false }), "P", t, [L1, L2], ["t1", "t2"], release)).toBe("inserted");
    t.release();
    expect(ed.text).toBe(`ab\n${L1}\n${L2}`);
    expect(ed.pasteTokens()).toEqual(["t1", "t2"]);
    expect(release).not.toHaveBeenCalled();
    undo(ed.view);
    expect(ed.text).toBe("ab");
    expect(undone.map((r) => r.tokens)).toEqual([["t1", "t2"]]);
    redo(ed.view);
    expect(redone.map((r) => r.tokens)).toEqual([["t1", "t2"]]);
  });

  it("sans jeton (déplacement) : inséré, Ctrl+Z ne prévient pas (lien seul)", () => {
    const undone: PasteRec[] = [];
    const { ed } = make("ab", { onPasteUndo: (r) => void undone.push(r) });
    const t = ed.trackPos(2);
    expect(insertImported(sink(ed, { page: "P", ro: false }), "P", t, [L1], [], vi.fn())).toBe("inserted");
    t.release();
    undo(ed.view);
    expect(ed.text).toBe("ab");
    expect(undone).toEqual([]);
  });

  it("page changée / lecture seule / position périmée : motif rendu, jetons relâchés une fois, document intact", () => {
    for (const [why, state, stale] of [
      ["pageChanged", { page: "Q", ro: false }, false],
      ["pageChanged", { page: null, ro: false }, false],
      ["readOnly", { page: "P", ro: true }, false],
      ["stale", { page: "P", ro: false }, true],
    ] as const) {
      const { ed } = make("abc");
      const t = ed.trackPos(1);
      if (stale) ed.setText("autre");
      const release = vi.fn();
      expect(insertImported(sink(ed, { ...state }), "P", t, [L1], ["t1"], release)).toBe(why);
      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(["t1"]);
      expect(ed.pasteTokens()).toEqual([]);
      t.release();
    }
  });

  it("échec sans jeton : rien à relâcher", () => {
    const { ed } = make("abc");
    const t = ed.trackPos(1);
    t.release(); // suivi relâché ⇒ périmé
    const release = vi.fn();
    expect(insertImported(sink(ed, { page: "P", ro: false }), "P", t, [L1], [], release)).toBe("stale");
    expect(release).not.toHaveBeenCalled();
  });

  it("dropOnEditor : jetons d'une copie joints à l'insertion ; liens vides avec jetons ⇒ relâchés, « empty »", async () => {
    const { ed } = make("x");
    const target = { ...sink(ed, { page: "P", ro: false }), dropPos: () => 1, trackPos: (p: number) => ed.trackPos(p) };
    const release = vi.fn();
    const files = [{ name: "a.png" }];
    const e = { clientX: 0, clientY: 0, shiftKey: false, files };
    const deps = { attach: async () => ({ links: [L1], tokens: ["t1"] }), toast: vi.fn(), release };
    expect(await dropOnEditor(target, e, deps)).toBe("inserted");
    expect(ed.pasteTokens()).toEqual(["t1"]);
    expect(release).not.toHaveBeenCalled();
    const empty = { ...deps, attach: async () => ({ links: [], tokens: ["t2"] }) };
    expect(await dropOnEditor(target, e, empty)).toBe("empty");
    expect(release).toHaveBeenCalledWith(["t2"]);
  });
});

describe("aperçu des images (mode Riche)", () => {
  const DOC = "Avant\n\n![Schéma](<img/a b.png>)\n\n![distante](https://x/y.png)\n\nAprès\n";
  const resolver = (d: string) => (d.startsWith("http") ? null : `http://noteatt.localhost/w1/${encodeURIComponent(d)}`);

  it("Riche + facette réglée ⇒ <img> à la place de la syntaxe (URL refusée : syntaxe gardée)", () => {
    const { ed } = make(DOC, { imageUrl: resolver });
    const imgs = ed.view.dom.querySelectorAll<HTMLImageElement>("img.cm-md-img");
    expect(imgs.length).toBe(1);
    expect(imgs[0].getAttribute("src")).toBe(`http://noteatt.localhost/w1/${encodeURIComponent("<img/a b.png>")}`);
    expect(imgs[0].alt).toBe("Schéma");
    expect(ed.view.contentDOM.textContent).not.toContain("![Schéma]");
    expect(ed.view.contentDOM.textContent).toContain("![distante](https://x/y.png)");
    expect(ed.text).toBe(DOC);
  });

  it("mode Markdown ⇒ aucune image, syntaxe visible ; retour en Riche ⇒ image", () => {
    const { ed, opts } = make(DOC, { mode: "markdown", imageUrl: resolver });
    expect(ed.view.dom.querySelector("img.cm-md-img")).toBeNull();
    expect(ed.view.contentDOM.textContent).toContain("![Schéma](<img/a b.png>)");
    ed.setOptions({ ...opts, mode: "rich" });
    expect(ed.view.dom.querySelector("img.cm-md-img")).not.toBeNull();
  });

  it("sans facette réglée ⇒ aucune image (comportement d'avant) ; réglée ensuite par setOptions", () => {
    const { ed, opts } = make(DOC);
    expect(ed.view.dom.querySelector("img.cm-md-img")).toBeNull();
    ed.setOptions({ ...opts, imageUrl: resolver });
    expect(ed.view.dom.querySelector("img.cm-md-img")).not.toBeNull();
    ed.setOptions({ ...opts, imageUrl: null });
    expect(ed.view.dom.querySelector("img.cm-md-img")).toBeNull();
  });

  it("image dans un bloc de code ⇒ aucun widget, syntaxe visible", () => {
    const doc = "```\n![code](a.png)\n```\n\n    ![indenté](b.png)\n";
    const { ed } = make(doc, { imageUrl: resolver });
    expect(ed.view.dom.querySelector("img.cm-md-img")).toBeNull();
    expect(ed.view.contentDOM.textContent).toContain("![code](a.png)");
    expect(ed.view.contentDOM.textContent).toContain("![indenté](b.png)");
    expect(ed.text).toBe(doc);
  });

  it("image dans un lien [![a](b.png)](c) ⇒ pas de plantage, syntaxe de l'image visible", () => {
    const doc = "Avant [![a](b.png)](c) après\n";
    const { ed } = make(doc, { imageUrl: resolver });
    expect(ed.view.dom.querySelector("img.cm-md-img")).toBeNull();
    expect(ed.view.contentDOM.textContent).toContain("![a](b.png)");
    expect(ed.view.dom.querySelector(".cm-link")).not.toBeNull();
    expect(ed.text).toBe(doc);
  });

  it("le widget image annonce une hauteur estimée", () => {
    const { ed } = make(DOC, { imageUrl: resolver });
    const heights: number[] = [];
    buildRichDecorations(ed.view).between(0, ed.view.state.doc.length, (_f, _t, d) => {
      const w = d.spec.widget as { estimatedHeight: number } | undefined;
      if (w && w.constructor.name === "ImageWidget") heights.push(w.estimatedHeight);
    });
    expect(heights).toEqual([240]);
  });

  // Décision 20 révisée : l'image est un bloc (jamais sa syntaxe en mode riche).
  it("curseur sur l'image (éditeur focalisé) ⇒ image toujours affichée, syntaxe jamais montrée", () => {
    const { ed } = make(DOC, { imageUrl: resolver });
    ed.view.focus();
    expect(ed.view.hasFocus).toBe(true);
    ed.view.dispatch({ selection: { anchor: DOC.indexOf("![Schéma]") + 3 } });
    expect(ed.view.dom.querySelector("img.cm-md-img")).not.toBeNull();
    expect(ed.view.contentDOM.textContent).not.toContain("![Schéma]");
    expect(ed.text).toBe(DOC);
  });

  it("clic sur l'image ⇒ sélectionnée entière (même élément <img>), rien d'ouvert ni modifié ; Suppr ⇒ image et ligne retirées ; Ctrl+Z ⇒ rétablie", () => {
    const opened: string[] = [];
    const { ed, changes } = make(DOC, { imageUrl: resolver, onOpenLink: (h) => void opened.push(h) });
    const img = ed.view.dom.querySelector<HTMLImageElement>("img.cm-md-img")!;
    const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 });
    img.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    const from = DOC.indexOf("![Schéma]");
    const to = from + "![Schéma](<img/a b.png>)".length;
    expect(ed.view.state.selection.main).toMatchObject({ from, to });
    const after = ed.view.dom.querySelector<HTMLImageElement>("img.cm-md-img")!;
    expect(after).toBe(img);
    expect(after.classList.contains("cm-md-img-selected")).toBe(true);
    expect(opened).toEqual([]);
    expect(changes).toEqual([]);
    runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Delete" }), "editor");
    expect(ed.text).toBe(DOC.replace("![Schéma](<img/a b.png>)\n", ""));
    undo(ed.view);
    expect(ed.text).toBe(DOC);
  });
});

describe("clic sur un lien (mode Riche)", () => {
  const click = (ed: MarkdownEditor, detail: number) => {
    const el = ed.view.dom.querySelector<HTMLElement>(".cm-link");
    expect(el).not.toBeNull();
    const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail });
    el!.dispatchEvent(ev);
    return ev;
  };

  it("simple clic ⇒ onOpenLink ; double-clic (detail 2) ⇒ ignoré, preventDefault conservé", () => {
    const opened: string[] = [];
    const { ed } = make("[b](<doc b.pdf>)" + "\n".repeat(2) + "texte", { onOpenLink: (h) => void opened.push(h) });
    ed.view.dispatch({ selection: { anchor: ed.text.length } });
    expect(click(ed, 1).defaultPrevented).toBe(true);
    expect(opened).toEqual(["<doc b.pdf>"]);
    expect(click(ed, 2).defaultPrevented).toBe(true);
    expect(opened).toEqual(["<doc b.pdf>"]);
  });
});
