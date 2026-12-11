// @vitest-environment jsdom
// Mémoire par onglet : instantané de l'éditeur (EditorState gardé vivant :
// sélection, historique d'annulation, effets d'historique), registre borné,
// conditions d'enregistrement, et `setText` qui n'applique que l'écart.
import { invertedEffects, undo, redo, undoDepth } from "@codemirror/commands";
import { StateEffect, StateField } from "@codemirror/state";
import { afterEach, describe, expect, it, vi } from "vitest";

// Rendu Mermaid factice (pas de bibliothèque Mermaid sous jsdom), comme mermaid.test.ts.
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return {
    ...real,
    renderMermaid: vi.fn(async (code: string, theme: "light" | "dark" = "light") => {
      const id = real.nextId();
      const r = { ok: true, svg: `<svg id="${id}" viewBox="0 0 10 40"></svg>` } as const;
      real.remember(code, theme, id, r);
      return r;
    }),
  };
});

import { type EditorOptions, MarkdownEditor, minimalChange, trackedPositions } from "../markdown/editor";
import { commentField } from "../markdown/livePreview";
import { registerWindow } from "../markdown/mermaid/registry";
import type { Tab } from "../tabs";
import { ScrollKeeper, ViewStates, shouldRemember, viewKey } from "../viewStates";

// jsdom n'a pas la géométrie des Range (voir rich-edit.test.ts).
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
  return { ed, changes };
}

/** Frappe utilisateur (entre dans l'historique, comme une saisie au clavier). */
const typeAt = (ed: MarkdownEditor, pos: number, text: string) =>
  ed.view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, userEvent: "input.type" });

/** Ancien éditeur détruit puis nouveau créé sur `doc` avec son instantané (changement d'onglet aller-retour). */
function remount(ed: MarkdownEditor, doc: string, extra: Partial<EditorOptions> = {}) {
  ed.closeWindows();
  const snap = ed.snapshot();
  editors.splice(editors.indexOf(ed), 1);
  ed.destroy();
  return make(doc, { restore: snap, ...extra });
}

describe("instantané de l'éditeur (lot 3)", () => {
  it("texte identique : sélection et historique repris, Ctrl+Z annule la frappe d'avant le changement d'onglet", () => {
    const { ed } = make("Bonjour le monde");
    typeAt(ed, 7, " tout");
    ed.view.dispatch({ selection: { anchor: 2, head: 5 } });
    const { ed: back, changes } = remount(ed, "Bonjour tout le monde");
    expect(back.view.state.selection.main.from).toBe(2);
    expect(back.view.state.selection.main.to).toBe(5);
    expect(undoDepth(back.view.state)).toBe(1);
    expect(undo(back.view)).toBe(true);
    expect(back.lfText).toBe("Bonjour le monde");
    expect(changes.at(-1)).toBe("Bonjour le monde"); // l'annulation part à l'enregistrement
    expect(redo(back.view)).toBe(true);
    expect(back.lfText).toBe("Bonjour tout le monde");
  });

  it("texte changé ailleurs entre-temps : écart appliqué hors historique, Ctrl+Z annule toujours la frappe", () => {
    const { ed } = make("Un\nDeux\nTrois");
    typeAt(ed, 2, "!"); // « Un! »
    // Pendant que l'onglet est caché, une autre colonne a enregistré une modification de « Trois ».
    const { ed: back, changes } = remount(ed, "Un!\nDeux\nTrois et quatre");
    expect(back.lfText).toBe("Un!\nDeux\nTrois et quatre");
    expect(changes).toEqual([]); // modification externe : pas d'enregistrement
    expect(undoDepth(back.view.state)).toBe(1);
    undo(back.view);
    expect(back.lfText).toBe("Un\nDeux\nTrois et quatre");
  });

  it("nouvelle configuration appliquée à l'état repris (mode, lecture seule), écouteurs du nouvel éditeur", () => {
    const { ed } = make("abc");
    typeAt(ed, 3, "d");
    const { ed: back, changes } = remount(ed, "abcd", { mode: "markdown", readOnly: true });
    expect(back.view.state.readOnly).toBe(true);
    expect(back.view.dom.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    expect(undoDepth(back.view.state)).toBe(1);
    typeAt(back, 4, "e"); // transaction directe (la lecture seule ne bloque que la saisie)
    expect(changes).toEqual(["abcde"]); // onChange du NOUVEL éditeur
    expect(ed.view.state.doc.toString()).toBe("abcd"); // l'ancien n'a rien reçu
  });

  it("effets d'historique (invertedEffects) conservés : l'annulation les rejoue", () => {
    // Effet rattaché à une entrée d'historique (comme le fichier collé à venir).
    const mark = StateEffect.define<string>();
    const log = StateField.define<string[]>({
      create: () => [],
      update: (v, tr) => [...v, ...tr.effects.filter((e) => e.is(mark)).map((e) => e.value)],
    });
    const inverse = invertedEffects.of((tr) => tr.effects.filter((e) => e.is(mark)).map((e) => mark.of("annule:" + e.value)));
    const { ed } = make("x");
    ed.view.dispatch({ effects: StateEffect.appendConfig.of([log, inverse]) });
    ed.view.dispatch({ changes: { from: 1, insert: "y" }, effects: mark.of("colle"), userEvent: "input.paste" });
    // Extensions ajoutées à l'ancien éditeur seulement : perdues par la reprise
    // (à déclarer dans le constructeur) ; l'historique garde les effets inverses.
    const { ed: back } = remount(ed, "xy");
    back.view.dispatch({ effects: StateEffect.appendConfig.of([log, inverse]) });
    undo(back.view);
    expect(back.lfText).toBe("x");
    expect(back.view.state.field(log)).toContain("annule:colle");
  });
});

describe("instantané : cas limites", () => {
  it("focus suivi pendant la vie de la vue : DOM retiré ⇒ snapshot garde le dernier focus connu", () => {
    const { ed } = make("abc");
    ed.view.focus();
    ed.view.dispatch({}); // CodeMirror note le focus (focusChanged)
    expect(ed.view.hasFocus).toBe(true);
    ed.view.dom.parentElement!.remove(); // comme Svelte avant onDestroy
    expect(ed.snapshot().focused).toBe(true);
  });

  it("frappes en attente d'une fenêtre Mermaid : poussées par closeWindows, avant l'instantané et le texte", () => {
    const { ed } = make("Avant\n");
    registerWindow(ed.view, () => ed.view.dispatch({ changes: { from: ed.view.state.doc.length, insert: "frappe en attente" } }));
    ed.closeWindows();
    expect(ed.lfText).toBe("Avant\nfrappe en attente");
    expect(ed.snapshot().state.doc.toString()).toBe("Avant\nfrappe en attente");
  });

  it("fichier CRLF repris d'un instantané (LF) : texte enregistré en CRLF, Ctrl+Z annule la frappe", () => {
    const { ed } = make("Un\r\nDeux");
    typeAt(ed, 2, "!");
    expect(ed.text).toBe("Un!\r\nDeux");
    const { ed: back, changes } = remount(ed, "Un!\r\nDeux");
    expect(back.lfText).toBe("Un!\nDeux");
    expect(back.restoredChanges).toBeNull(); // même texte : aucun écart
    undo(back.view);
    expect(changes.at(-1)).toBe("Un\r\nDeux"); // fins de ligne d'origine rétablies
  });

  it("mode riche ⇒ Markdown avec un bloc Mermaid : état repris, texte et annulation intacts", () => {
    const DOC = "Avant\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\nAprès\n";
    const { ed } = make(DOC, { mode: "rich" });
    typeAt(ed, DOC.length, "Fin");
    const { ed: back } = remount(ed, DOC + "Fin", { mode: "markdown" });
    expect(back.lfText).toBe(DOC + "Fin");
    expect(back.view.dom.querySelector(".cm-mermaid")).toBeNull(); // pas de widget en mode Markdown
    undo(back.view);
    expect(back.lfText).toBe(DOC);
    const { ed: rich } = remount(back, DOC, { mode: "rich" });
    expect(rich.lfText).toBe(DOC);
    expect(redo(rich.view)).toBe(true);
    expect(rich.lfText).toBe(DOC + "Fin");
  });

  it("ancre recalée sur l'écart appliqué à la reprise (restoredChanges)", () => {
    const { ed } = make("ligne un\nligne deux\nligne trois");
    const { ed: back } = remount(ed, "AJOUT\nligne un\nligne deux\nligne trois");
    expect(back.restoredChanges?.mapPos(9, -1)).toBe(15); // « ligne deux » décalée de 6
  });

  it("positions suivies d'un dépôt de fichiers vidées à la reprise", () => {
    const { ed } = make("abc");
    ed.trackPos(1);
    expect(ed.view.state.field(trackedPositions).size).toBe(1);
    const { ed: back } = remount(ed, "abc");
    expect(back.view.state.field(trackedPositions).size).toBe(0);
  });
});

describe("setText : seul l'écart est appliqué", () => {
  it("historique gardé (même note dans deux colonnes) : Ctrl+Z annule la frappe locale, pas le texte reçu", () => {
    const { ed, changes } = make("Un\nDeux\nTrois");
    typeAt(ed, 2, "!");
    ed.view.dispatch({ selection: { anchor: 1 } });
    ed.setText("Un!\nDeux\nTrois et quatre"); // enregistré par l'autre colonne
    expect(changes).toEqual(["Un!\nDeux\nTrois"]); // pas d'autosave pour le texte reçu
    expect(ed.view.state.selection.main.head).toBe(1); // curseur en place
    expect(undoDepth(ed.view.state)).toBe(1);
    undo(ed.view);
    expect(ed.lfText).toBe("Un\nDeux\nTrois et quatre");
  });

  it("commentaires hors de la zone changée : gardés", () => {
    const { ed } = make("Un\nDeux\nTrois");
    ed.setComments([{ from: 3, to: 7, threadId: "t1" }]);
    ed.setText("Un\nDeux\nTrois et quatre");
    const ranges: [number, number][] = [];
    ed.view.state.field(commentField).between(0, ed.view.state.doc.length, (f, t) => void ranges.push([f, t]));
    expect(ranges).toEqual([[3, 7]]);
  });

  it("dépôt de fichiers en cours : position suivie périmée par un texte reçu (comme avant)", () => {
    const { ed } = make("Un\nDeux");
    const tp = ed.trackPos(2);
    ed.setText("Un\nDeux !");
    expect(tp.stale).toBe(true);
    tp.release();
  });

  it("bloc Mermaid hors de la zone changée : texte du bloc intact", () => {
    const DOC = "Avant\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\nAprès\n";
    const { ed } = make(DOC, { mode: "rich" });
    ed.setText(DOC + "Suite\n");
    expect(ed.lfText).toBe(DOC + "Suite\n");
  });
});

describe("minimalChange", () => {
  it("préfixe et suffixe communs gardés", () => {
    expect(minimalChange("abc", "abc")).toBeNull();
    expect(minimalChange("Un\nDeux", "Un\nDeux!")).toEqual({ from: 7, to: 7, insert: "!" });
    expect(minimalChange("aXc", "aYYc")).toEqual({ from: 1, to: 2, insert: "YY" });
    expect(minimalChange("aaa", "aa")).toEqual({ from: 2, to: 3, insert: "" });
    expect(minimalChange("", "z")).toEqual({ from: 0, to: 0, insert: "z" });
  });
});

describe("registre par onglet (ViewStates)", () => {
  const v = (n: number) => ({ editor: null, scroll: { top: n, anchor: null } });

  it("borné : les plus anciennes entrées partent", () => {
    const r = new ViewStates(3);
    r.save("a", v(1));
    r.save("b", v(2));
    r.save("c", v(3));
    r.save("a", v(9)); // réenregistrée : redevient la plus récente
    r.save("d", v(4)); // « b » part
    expect(r.size).toBe(3);
    expect(r.has("b")).toBe(false);
    expect(r.take("a")?.scroll.top).toBe(9);
  });

  it("take retire l'entrée : un état ne sert qu'une fois (pas de retour d'un état périmé)", () => {
    const r = new ViewStates();
    const k = viewKey("t", 0, "P");
    r.save(k, v(1)); // S1 : onglet T quitté sur la page P
    expect(r.take(k)?.scroll.top).toBe(1); // retour sur T : S1 repris…
    // … puis T passe à la page Q (replaceActive) : l'éditeur de P n'enregistre rien.
    expect(r.take(k)).toBeNull(); // revenu plus tard sur P : pas de S1 périmé
  });

  it("oubli d'un onglet (toutes ses colonnes, ou à partir d'une colonne) et vidage", () => {
    const r = new ViewStates();
    r.save(viewKey("t1", 0, "p"), v(1));
    r.save(viewKey("t1", 1, "q"), v(2));
    r.save(viewKey("t1", 2, "r"), v(3));
    r.save(viewKey("t2", 0, "p"), v(4));
    r.forgetTab("t1", 1);
    expect(r.has(viewKey("t1", 0, "p"))).toBe(true);
    expect(r.has(viewKey("t1", 1, "q"))).toBe(false);
    expect(r.has(viewKey("t1", 2, "r"))).toBe(false);
    r.forgetTab("t1");
    expect(r.has(viewKey("t1", 0, "p"))).toBe(false);
    expect(r.take(viewKey("t2", 0, "p"))?.scroll.top).toBe(4); // même page, autre onglet : intacte
    r.save("x", v(5));
    r.clear();
    expect(r.size).toBe(0);
  });

  it("shouldRemember : onglet quitté oui ; onglet fermé, colonne retirée ou changée, autre espace, texte écarté : non", () => {
    const tabs: Tab[] = [{ id: "t1", pageId: "p", panes: ["q"] }];
    const base = { tabs, tabId: "t1", column: 1, pageId: "q", sameWorkspace: true, abandoned: false };
    expect(shouldRemember(base)).toBe(true);
    expect(shouldRemember({ ...base, column: 0, pageId: "p" })).toBe(true);
    expect(shouldRemember({ ...base, tabs: [] })).toBe(false); // onglet fermé
    expect(shouldRemember({ ...base, tabs: [{ id: "t1", pageId: "p", panes: [] }] })).toBe(false); // panneau refermé
    expect(shouldRemember({ ...base, tabs: [{ id: "t1", pageId: "p", panes: ["z"] }] })).toBe(false); // autre page à cette colonne
    expect(shouldRemember({ ...base, sameWorkspace: false })).toBe(false);
    expect(shouldRemember({ ...base, abandoned: true })).toBe(false); // « Fermer sans enregistrer »
  });

  it("ScrollKeeper : DOM déjà retiré à la destruction ⇒ la dernière valeur notée est gardée", () => {
    const k = new ScrollKeeper();
    k.note(true, () => ({ top: 480, anchor: { pos: 120, delta: 8 } }));
    // onDestroy : Svelte a retiré la section, scrollTop vaut 0, rectangles vides.
    k.note(false, () => ({ top: 0, anchor: null }));
    expect(k.value).toEqual({ top: 480, anchor: { pos: 120, delta: 8 } });
  });
});
