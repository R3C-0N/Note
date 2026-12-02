// @vitest-environment jsdom
// Clic dans le blanc de la page (sous le texte, dans les marges, fond de
// `.scroll`) : CodeMirror n'écoute la souris que sur `.cm-content` ; sans relais
// le clic restait hors de l'éditeur et la frappe suivante partait dans le vide.
// - PagePane réel (ZonesFixture) : le `mousedown` sur le blanc focalise
//   l'éditeur, curseur en fin de document ; boutons et titre ne sont pas volés ;
// - `blankClickPos` (géométrie simulée : jsdom n'a pas de mise en page) ;
// - modes Riche et Markdown : même relais.
// Pas d'étirement de l'éditeur (les encadrés restent juste sous le texte) : le
// relais seul couvre le blanc. Géométrie simulée là où elle compte.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { EditorState, Prec, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { TreeNode } from "$bindings";

const { browserEntry } = vi.hoisted(() => ({
  async browserEntry(spec: "svelte") {
    const { createRequire } = await import("node:module");
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const pkgPath = createRequire(import.meta.url).resolve("svelte/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const entry: string = pkg.exports["." + spec.slice("svelte".length)].browser;
    return import(/* @vite-ignore */ join(dirname(pkgPath), entry).replaceAll("\\", "/"));
  },
}));
vi.mock("svelte", () => browserEntry("svelte"));

const DOC = "Première ligne\nDeuxième ligne";
const meta = (id: string) => ({
  id, title: id, icon: "", parentId: null, sortOrder: 0, createdAt: "", updatedAt: "2026-11-30T09:00:00Z",
  isFavorite: false, isFolder: false, relativePath: `${id}.md`,
});

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      setSession: () => ok(null),
      markOpened: () => ok(null),
      recent: () => ok([]),
      getPage: (_w: string, id: string) => ok({ ...meta(id), content: "Première ligne\nDeuxième ligne" }),
      breadcrumb: () => ok([]),
      // Un encadré « Lié depuis » sous le texte (zones vides au-dessus et en dessous).
      backlinks: () => ok([{ source: meta("src"), context: "voir [[a]]", link: { target: "a" } }]),
      listComments: () => ok([]),
      updateContent: (_w: string, id: string) => ok(meta(id)),
    },
  };
});

import { app } from "../app.svelte";
import { newGroup } from "../layout";
import { newTab } from "../tabs";
import { MarkdownEditor, blankClickPos, isEditorChrome, type EditorOptions } from "../markdown/editor";
import ZonesFixture from "./ZonesFixture.svelte";

// jsdom n'a pas la géométrie des Range (mesures de CodeMirror) : rectangles vides.
const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

class NoResize {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", NoResize);

const page = (id: string): TreeNode => ({ ...meta(id), childCount: 0, children: [], attachment: null });

let cmp: Record<string, unknown> | null = null;
const editors: MarkdownEditor[] = [];
beforeEach(() => {
  document.body.innerHTML = "";
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
  app.tree = [page("a")];
  app.commentsPage = null;
  app.commentsGroup = null;
});
afterEach(() => {
  if (cmp) unmount(cmp);
  cmp = null;
  editors.splice(0).forEach((e) => e.destroy());
  vi.restoreAllMocks();
});

async function render(): Promise<EditorView> {
  app.layout = { groups: [newGroup([newTab("a")], 0, 1)], focused: 0 };
  const target = document.body.appendChild(document.createElement("div"));
  cmp = mount(ZonesFixture, { target });
  flushSync();
  let view: EditorView | null = null;
  await vi.waitFor(() => {
    const el = document.querySelector<HTMLElement>(".cm-editor");
    view = el ? EditorView.findFromDOM(el) : null;
    expect(view?.state.doc.toString()).toBe(DOC);
    expect(document.querySelector('[data-testid="backlinks"]')).not.toBeNull();
  });
  return view!;
}

/**
 * Géométrie de la page simulée (jsdom n'en a pas) : texte de 200 à 260 px,
 * encadré « Lié depuis » de 290 à 340 px, page jusqu'à 900 px. Pas
 * d'étirement : l'encadré suit le texte, le blanc est autour.
 */
function layoutPage(view: EditorView) {
  const host = document.querySelector<HTMLElement>('[data-testid="editor"]')!;
  vi.spyOn(host, "getBoundingClientRect").mockReturnValue(rect(200, 260, 40, 760));
  vi.spyOn(view.contentDOM, "getBoundingClientRect").mockReturnValue(rect(200, 260, 40, 760));
  vi.spyOn(view, "coordsAtPos").mockReturnValue({ top: 210, bottom: 236, left: 300, right: 301 });
}

/** Éditeur sans focus, curseur en `at`. */
function park(view: EditorView, at: number) {
  view.dispatch({ selection: { anchor: at } });
  (document.activeElement as HTMLElement | null)?.blur?.();
  expect(view.hasFocus).toBe(false);
}

/** `mousedown` (bouton principal par défaut) ; rend l'événement pour lire `defaultPrevented`. */
function down(el: Element, init: MouseEventInit = {}): MouseEvent {
  const e = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 10, clientY: 10, ...init });
  el.dispatchEvent(e);
  return e;
}

describe("clic dans le blanc de la page (PagePane réel)", () => {
  it.each([
    ["fond de .scroll", ".scroll"],
    ["article (marges, dessous du texte)", "article"],
    ["hôte de l'éditeur", '[data-testid="editor"]'],
    [".cm-editor", ".cm-editor"],
    [".cm-scroller", ".cm-scroller"],
  ])("%s : éditeur focalisé, curseur en fin de document, défaut empêché", async (_n, sel) => {
    const view = await render();
    park(view, 0);
    const e = down(document.querySelector(sel)!);
    expect(e.defaultPrevented).toBe(true);
    expect(view.hasFocus).toBe(true);
    expect(view.state.selection.main.head).toBe(DOC.length);
    // La frappe suivante va dans le document.
    view.dispatch(view.state.replaceSelection("!"));
    expect(view.state.doc.toString()).toBe(DOC + "!");
  });

  it.each([
    ["entre le texte et l'encadré (écart de l'article)", "article", 275],
    ["sous l'encadré (marge basse de l'article)", "article", 360],
    ["sous l'encadré (fond de .scroll)", ".scroll", 700],
  ])("%s : fin du document, l'encadré reste où il est", async (_n, sel, y) => {
    const view = await render();
    layoutPage(view);
    const at = vi.spyOn(view, "posAtCoords");
    park(view, 0);
    const e = down(document.querySelector(sel)!, { clientX: 300, clientY: y });
    expect(e.defaultPrevented).toBe(true);
    expect(view.hasFocus).toBe(true);
    expect(view.state.selection.main.head).toBe(DOC.length);
    expect(at).not.toHaveBeenCalled();
  });

  it("marge à hauteur d'une ligne : position de cette ligne (abscisse ramenée dans le texte)", async () => {
    const view = await render();
    layoutPage(view);
    const endOfFirst = DOC.indexOf("\n");
    const at = vi.spyOn(view, "posAtCoords").mockReturnValue(endOfFirst);
    park(view, 0);
    const e = down(document.querySelector("article")!, { clientX: 790, clientY: 215 });
    expect(e.defaultPrevented).toBe(true);
    expect(at).toHaveBeenLastCalledWith({ x: 759, y: 215 }, false);
    expect(view.hasFocus).toBe(true);
    expect(view.state.selection.main.head).toBe(endOfFirst);
  });

  it("encadré « Lié depuis » (fond, titre, lien) : garde ses clics", async () => {
    const view = await render();
    layoutPage(view);
    park(view, 3);
    for (const sel of ['[data-testid="backlinks"]', '[data-testid="backlinks"] .bh', '[data-testid="backlinks"] .bl']) {
      const e = down(document.querySelector(sel)!, { clientX: 300, clientY: 310 });
      expect(e.defaultPrevented, sel).toBe(false);
      expect(view.hasFocus, sel).toBe(false);
      expect(view.state.selection.main.head, sel).toBe(3);
    }
  });

  it("mode Markdown (PagePane) : même relais", async () => {
    app.mode = "markdown";
    try {
      const view = await render();
      expect(view.dom.classList.contains("cm-mode-markdown")).toBe(true);
      park(view, 0);
      const e = down(document.querySelector("article")!);
      expect(e.defaultPrevented).toBe(true);
      expect(view.hasFocus).toBe(true);
      expect(view.state.selection.main.head).toBe(DOC.length);
    } finally {
      app.mode = "rich";
    }
  });

  it("pas de défilement : la transaction ne demande pas scrollIntoView", async () => {
    const view = await render();
    park(view, 0);
    const spy = vi.spyOn(view, "dispatch");
    down(document.querySelector("article")!);
    expect(view.state.selection.main.head).toBe(DOC.length);
    // Seule la transaction du clic pose la sélection (les autres : écouteurs de l'app).
    const specs = spy.mock.calls.map((c) => c[0] as { scrollIntoView?: boolean; selection?: unknown }).filter((s) => s && "selection" in s);
    expect(specs).toEqual([{ selection: { anchor: DOC.length }, userEvent: "select.pointer" }]);
    expect(specs[0].scrollIntoView).toBeUndefined();
  });

  it("barre de défilement de .scroll (verticale, horizontale) : ignorée", async () => {
    const view = await render();
    park(view, 3);
    const scroller = document.querySelector<HTMLElement>(".scroll")!;
    // Zone utile 0..785 × 57..846 ; barres de 15 px à droite et en bas.
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 785 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 789 });
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(57, 861, 0, 800));
    for (const [x, y] of [[790, 400], [400, 850]]) {
      const e = down(scroller, { clientX: x, clientY: y });
      expect(e.defaultPrevented, `${x},${y}`).toBe(false);
      expect(view.hasFocus).toBe(false);
      expect(view.state.selection.main.head).toBe(3);
    }
    // Juste à gauche de la barre : blanc de la page, relayé.
    const e = down(scroller, { clientX: 780, clientY: 400 });
    expect(e.defaultPrevented).toBe(true);
    expect(view.hasFocus).toBe(true);
    expect(view.state.selection.main.head).toBe(DOC.length);
  });

  it("lecture seule : ni preventDefault ni dispatch", async () => {
    const view = await render();
    view.dispatch({ effects: StateEffect.appendConfig.of(Prec.highest(EditorState.readOnly.of(true))) });
    expect(view.state.readOnly).toBe(true);
    park(view, 3);
    const spy = vi.spyOn(view, "dispatch");
    const e = down(document.querySelector("article")!);
    expect(e.defaultPrevented).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(view.hasFocus).toBe(false);
    expect(view.state.selection.main.head).toBe(3);
  });

  it.each([["shiftKey"], ["ctrlKey"], ["altKey"], ["metaKey"]])("%s enfoncée : ignoré", async (key) => {
    const view = await render();
    park(view, 3);
    const e = down(document.querySelector("article")!, { [key]: true });
    expect(e.defaultPrevented).toBe(false);
    expect(view.hasFocus).toBe(false);
    expect(view.state.selection.main.head).toBe(3);
  });

  it("poignée « + » de tableau et bulle CodeMirror : non volées", async () => {
    const view = await render();
    park(view, 3);
    // Mêmes éléments que table/handles.ts (calque dans `.cm-scroller`) et qu'une
    // bulle (`.cm-tooltip` dans `.cm-editor`).
    const layer = view.scrollDOM.appendChild(document.createElement("div"));
    layer.className = "cm-table-handles";
    const plus = layer.appendChild(document.createElement("button"));
    plus.className = "cm-table-handle";
    const tip = view.dom.appendChild(document.createElement("div"));
    tip.className = "cm-tooltip cm-table-toolbar";
    const tipBtn = tip.appendChild(document.createElement("button"));
    for (const el of [layer, plus, tip, tipBtn]) {
      const e = down(el);
      expect(e.defaultPrevented, el.className).toBe(false);
      expect(view.hasFocus, el.className).toBe(false);
      expect(view.state.selection.main.head, el.className).toBe(3);
    }
  });

  it("boutons, titre, icône, en-tête : ni focus volé ni défaut empêché", async () => {
    const view = await render();
    park(view, 3);
    for (const sel of ['[data-testid="pin-button"]', "h1", ".bigicon", ".edited", ".iconrow", ".head"]) {
      const el = document.querySelector(sel);
      expect(el, sel).not.toBeNull();
      const e = down(el!);
      expect(e.defaultPrevented, sel).toBe(false);
      expect(view.hasFocus, sel).toBe(false);
      expect(view.state.selection.main.head, sel).toBe(3);
    }
  });

  it("texte lui-même (.cm-line) : laissé à CodeMirror", async () => {
    const view = await render();
    park(view, 3);
    const spy = vi.spyOn(MarkdownEditor.prototype, "focusAt");
    down(document.querySelector(".cm-line")!);
    expect(spy).not.toHaveBeenCalled();
  });

  it("bouton du milieu ou droit (menus contextuels) : ignoré", async () => {
    const view = await render();
    park(view, 3);
    for (const button of [1, 2]) {
      const e = down(document.querySelector(".scroll")!, { button });
      expect(e.defaultPrevented).toBe(false);
      expect(view.hasFocus).toBe(false);
      expect(view.state.selection.main.head).toBe(3);
    }
  });

  it("clic au-dessus de l'éditeur (entre le titre et le texte) : ignoré", async () => {
    const view = await render();
    park(view, 3);
    const host = document.querySelector<HTMLElement>('[data-testid="editor"]')!;
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(rect(200, 600, 0, 800));
    const e = down(document.querySelector("article")!, { clientY: 150 });
    expect(e.defaultPrevented).toBe(false);
    expect(view.hasFocus).toBe(false);
    expect(view.state.selection.main.head).toBe(3);
  });
});

function make(mode: "rich" | "markdown", doc = "Ligne une\nLigne deux") {
  const parent = document.body.appendChild(document.createElement("div"));
  const opts: EditorOptions = {
    doc,
    mode,
    spellcheck: true,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: () => {},
    onOpenLink: () => {},
    onSelection: () => {},
    onCommentClick: () => {},
  };
  const ed = new MarkdownEditor(parent, opts);
  editors.push(ed);
  return { ed, view: EditorView.findFromDOM(parent.querySelector<HTMLElement>(".cm-editor")!)! };
}

function rect(top: number, bottom: number, left = 100, right = 700): DOMRect {
  return { top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}

describe("blankClickPos (géométrie simulée)", () => {
  it("sans mise en page (jsdom) : fin du document", () => {
    const { view } = make("rich");
    expect(blankClickPos(view, { clientX: 50, clientY: 50 })).toBe(view.state.doc.length);
  });

  it("sous la dernière ligne : fin du document, sans interroger posAtCoords", () => {
    const { view } = make("rich");
    vi.spyOn(view.contentDOM, "getBoundingClientRect").mockReturnValue(rect(0, 900));
    vi.spyOn(view, "coordsAtPos").mockReturnValue({ top: 30, bottom: 50, left: 100, right: 101 });
    const at = vi.spyOn(view, "posAtCoords");
    expect(blankClickPos(view, { clientX: 300, clientY: 400 })).toBe(view.state.doc.length);
    expect(at).not.toHaveBeenCalled();
  });

  it("à hauteur d'une ligne, dans une marge : abscisse ramenée dans la colonne du texte", () => {
    const { view } = make("rich");
    vi.spyOn(view.contentDOM, "getBoundingClientRect").mockReturnValue(rect(0, 900));
    vi.spyOn(view, "coordsAtPos").mockReturnValue({ top: 30, bottom: 50, left: 100, right: 101 });
    const at = vi.spyOn(view, "posAtCoords").mockReturnValue(9);
    expect(blankClickPos(view, { clientX: 760, clientY: 10 })).toBe(9); // marge de droite
    expect(at).toHaveBeenLastCalledWith({ x: 699, y: 10 }, false);
    blankClickPos(view, { clientX: 20, clientY: 35 }); // marge de gauche
    expect(at).toHaveBeenLastCalledWith({ x: 101, y: 35 }, false);
  });
});

describe("MarkdownEditor.focusAt / isChrome", () => {
  it.each(["rich", "markdown"] as const)("mode %s : curseur en fin de document, éditeur focalisé", (mode) => {
    const { ed, view } = make(mode);
    expect(view.dom.classList.contains(`cm-mode-${mode}`)).toBe(true);
    expect(view.hasFocus).toBe(false);
    expect(ed.focusAt({ clientX: 0, clientY: 500 })).toBe(true);
    expect(view.hasFocus).toBe(true);
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
  });

  it("lecture seule : focusAt ne fait rien", () => {
    const { view } = make("rich");
    const ed = editors[editors.length - 1];
    ed.setOptions({ ...(ed as unknown as { opts: EditorOptions }).opts, readOnly: true });
    expect(view.state.readOnly).toBe(true);
    const spy = vi.spyOn(view, "dispatch");
    expect(ed.focusAt({ clientX: 0, clientY: 500 })).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(view.hasFocus).toBe(false);
  });

  it("isChrome : .cm-editor et .cm-scroller oui ; texte et ailleurs non", () => {
    const { ed, view } = make("rich");
    expect(ed.isChrome(view.dom)).toBe(true);
    expect(ed.isChrome(view.scrollDOM)).toBe(true);
    expect(isEditorChrome(view, view.contentDOM)).toBe(false);
    expect(ed.isChrome(view.contentDOM.firstElementChild)).toBe(false);
    expect(ed.isChrome(document.body)).toBe(false);
  });
});
