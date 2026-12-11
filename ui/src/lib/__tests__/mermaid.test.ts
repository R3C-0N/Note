// @vitest-environment jsdom
// Diagrammes Mermaid : détection des blocs dans l'arbre syntaxique, réécriture
// du code d'un bloc, insertion, garde des clôtures, modèles, widget du mode riche.
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { redo, undo } from "@codemirror/commands";
import { EditorSelection, EditorState, StateEffect } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

const rendered: string[] = [];
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return {
    ...real,
    // Rendu factice, mis en cache comme le vrai (id SVG unique).
    renderMermaid: vi.fn(async (code: string, theme: "light" | "dark" = "light") => {
      rendered.push(code);
      const id = real.nextId();
      const r = code.includes("ERREUR")
        ? ({ ok: false, error: "Parse error on line 2" } as const)
        : ({ ok: true, svg: `<svg id="${id}" viewBox="0 0 10 40"><g id="${id}-arrow"></g><a href="https://exemple.org"><text>${code.length}</text></a></svg>` } as const);
      real.remember(code, theme, id, r);
      return r;
    }),
  };
});
const opened: { kind: string; pos?: number }[] = [];
vi.mock("../markdown/mermaid/windows", () => ({
  openMermaidEditor: (_v: unknown, pos: number) => void opened.push({ kind: "editor", pos }),
  openMermaidGallery: () => void opened.push({ kind: "gallery" }),
  openMermaidViewer: () => void opened.push({ kind: "viewer" }),
}));

import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import {
  enterOnFence,
  findMermaidBlocks,
  guardEdit,
  insertBlockSpec,
  isMermaidFenceLine,
  locateBlock,
  mermaidBlockText,
  replaceBlockCode,
  rewriteBlockText,
} from "../markdown/mermaid/blocks";
import { swallowLinkClick, trapTab } from "../markdown/mermaid/dom";
import { closeWindows, openWindowCount, registerWindow } from "../markdown/mermaid/registry";
import { cachedRender, clearRenderCache, mermaidConfig, renameSvgId, standaloneSvg, svgSize } from "../markdown/mermaid/render";
import { MERMAID_TEMPLATES } from "../markdown/mermaid/templates";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

function st(doc: string, head = 0) {
  const s = EditorState.create({ doc, selection: EditorSelection.cursor(head), extensions: [markdown({ base: markdownLanguage })] });
  ensureSyntaxTree(s, s.doc.length, 5000);
  return s;
}

const DOC = "Avant\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\nAprès\n";

describe("détection des blocs", () => {
  it("bloc fermé : bornes, lignes de clôture et code", () => {
    const [b, ...rest] = findMermaidBlocks(st(DOC));
    expect(rest).toEqual([]);
    expect(DOC.slice(b.from, b.to)).toBe("```mermaid\nflowchart TD\n  A --> B\n```");
    expect(b.code).toBe("flowchart TD\n  A --> B");
    expect(b.openLine.text).toBe("```mermaid");
    expect(b.closeLine.text).toBe("```");
  });

  it("ignore les autres langages, les blocs non fermés, les blocs dans une liste", () => {
    expect(findMermaidBlocks(st("```js\nx\n```\n"))).toEqual([]);
    expect(findMermaidBlocks(st("```mermaid\nflowchart TD\n"))).toEqual([]);
    expect(findMermaidBlocks(st("- item\n  ```mermaid\n  graph TD\n  ```\n"))).toEqual([]);
    expect(findMermaidBlocks(st("```mermaidx\na\n```\n"))).toEqual([]);
  });

  it("info avec attributs, tildes, bloc vide, plusieurs blocs", () => {
    const doc = "~~~mermaid titre\npie\n~~~\n\n```mermaid\n```\n";
    const bs = findMermaidBlocks(st(doc));
    expect(bs.map((b) => b.code)).toEqual(["pie", ""]);
    expect(isMermaidFenceLine("   ```` mermaid")).toBe(true);
    expect(isMermaidFenceLine("    ```mermaid")).toBe(false);
  });
});

describe("réécriture du code", () => {
  const b = () => findMermaidBlocks(st(DOC))[0];

  it("garde les clôtures d'origine, remplace le code", () => {
    expect(rewriteBlockText(b(), "pie\n  \"a\" : 1\n")).toBe('```mermaid\npie\n  "a" : 1\n```');
    const s = st(DOC);
    const spec = replaceBlockCode(s, b(), "graph LR\n  X --> Y");
    const next = s.update(spec!).state.doc.toString();
    expect(next).toBe("Avant\n\n```mermaid\ngraph LR\n  X --> Y\n```\n\nAprès\n");
  });

  it("code inchangé : aucune modification", () => {
    expect(replaceBlockCode(st(DOC), b(), "flowchart TD\n  A --> B")).toBeNull();
  });

  it("code qui contient ``` : clôtures allongées", () => {
    expect(rewriteBlockText(b(), "a\n```\nb")).toBe("````mermaid\na\n```\nb\n````");
    expect(mermaidBlockText("a\n````\nb")).toBe("`````mermaid\na\n````\nb\n`````");
  });

  it("code vide : bloc vide", () => {
    expect(rewriteBlockText(b(), "")).toBe("```mermaid\n```");
    expect(mermaidBlockText("")).toBe("```mermaid\n```");
  });

  it("retrouve le bloc édité d'après son code, le plus proche", () => {
    const doc = "```mermaid\npie\n```\n\n```mermaid\ngraph\n```\n\n```mermaid\npie\n```\n";
    const bs = findMermaidBlocks(st(doc));
    expect(locateBlock(bs, 40, "pie")?.from).toBe(bs[2].from);
    expect(locateBlock(bs, 0, "pie")?.from).toBe(0);
    expect(locateBlock(bs, 0, "absent")).toBeNull();
  });
});

describe("insertion", () => {
  it("sur une ligne vide : la remplace ; en fin de document : ligne ajoutée dessous", () => {
    const s = st("Titre\n", 6);
    const { spec, blockFrom } = insertBlockSpec(s, "pie");
    const n = s.update(spec).state;
    expect(n.doc.toString()).toBe("Titre\n```mermaid\npie\n```\n");
    expect(blockFrom).toBe(6);
    expect(n.selection.main.head).toBe(n.doc.length);
  });

  it("sur une ligne de texte : sous elle ; curseur au début de la ligne suivante", () => {
    const s = st("Un\nDeux\n", 1);
    const n = s.update(insertBlockSpec(s, "pie").spec).state;
    expect(n.doc.toString()).toBe("Un\n```mermaid\npie\n```\nDeux\n");
    expect(n.doc.lineAt(n.selection.main.head).text).toBe("Deux");
    expect(findMermaidBlocks(n)).toHaveLength(1);
  });
});

describe("garde des clôtures", () => {
  // Texte collé au bloc : « Avant » au-dessus, « Après » en dessous.
  const GLUED = "Avant\n```mermaid\nflowchart TD\n  A --> B\n```\nAprès\n";
  const doc = st(GLUED).doc;
  const bs = findMermaidBlocks(st(GLUED));
  const b = bs[0];

  it("texte tapé contre le bloc : saut de ligne ajouté", () => {
    expect(guardEdit(bs, b.to, b.to, "x", doc)).toEqual({ kind: "insert", from: b.to, to: b.to, insert: "\nx", cursor: b.to + 2, newline: "before" });
    expect(guardEdit(bs, b.from, b.from, "x", doc)).toEqual({ kind: "insert", from: b.from, to: b.from, insert: "x\n", cursor: b.from + 1, newline: "after" });
    expect(guardEdit(bs, b.to, b.to, "\n", doc)).toEqual({ kind: "ok" });
  });

  it("suppression qui colle du texte au bloc ou l'entame : bloc sélectionné", () => {
    expect(guardEdit(bs, b.to, b.to + 1, "", doc)).toEqual({ kind: "select", block: b }); // Retour arrière en tête de « Après »
    expect(guardEdit(bs, b.from - 1, b.from, "", doc)).toEqual({ kind: "select", block: b }); // Suppr en fin de « Avant »
    expect(guardEdit(bs, b.from + 2, b.from + 5, "", doc).kind).toBe("select");
    expect(guardEdit(bs, b.from - 3, b.from, "xy", doc).kind).toBe("select"); // remplacement sans saut de ligne
  });

  it("ligne entière supprimée juste au-dessus ou en dessous : acceptée", () => {
    // Triple-clic sur « Avant » (ligne + saut de ligne) puis Suppr.
    expect(guardEdit(bs, 0, b.from, "", doc)).toEqual({ kind: "ok" });
    // « Supprimer la ligne » sur « Après » : (fin du bloc, fin de « Après »).
    expect(guardEdit(bs, b.to, b.to + 6, "", doc)).toEqual({ kind: "ok" });
    // Ligne vide sous le bloc : Retour arrière la retire.
    const d2 = st(DOC);
    const [b2] = findMermaidBlocks(d2);
    expect(guardEdit([b2], b2.to, b2.to + 1, "", d2.doc)).toEqual({ kind: "ok" });
  });

  it("remplacement de tout le bloc : accepté, sauf par une frappe", () => {
    expect(guardEdit(bs, b.from, b.to, "", doc)).toEqual({ kind: "ok" });
    expect(guardEdit(bs, b.from, b.to, "collé", doc)).toEqual({ kind: "ok" });
    expect(guardEdit(bs, b.from, b.to, "x", doc, true)).toEqual({ kind: "reject", block: b });
    expect(guardEdit(bs, 0, 2, "", doc)).toEqual({ kind: "ok" });
  });
});

describe("Entrée au bout de ```mermaid", () => {
  it("bloc non fermé : clôture ajoutée, curseur sous le bloc", () => {
    const doc = "Texte\n```mermaid";
    const s = st(doc, doc.length);
    const r = enterOnFence(s);
    expect(r && "insert" in r).toBe(true);
    if (!r || !("insert" in r)) return;
    const n = s.update({ changes: { from: r.insertAt, insert: r.insert }, selection: { anchor: r.cursor } }).state;
    expect(n.doc.toString()).toBe("Texte\n```mermaid\n\n```\n");
    const [b] = findMermaidBlocks(n);
    expect(b.from).toBe(r.blockFrom);
    expect(n.selection.main.head).toBe(b.to + 1);
  });

  it("bloc déjà fermé : signalé ; autre ligne : rien", () => {
    const s = st(DOC, DOC.indexOf("```mermaid") + 10);
    const r = enterOnFence(s);
    expect(r && "existing" in r && r.existing.code).toBe("flowchart TD\n  A --> B");
    expect(enterOnFence(st(DOC, 5))).toBeNull();
  });
});

describe("modèles de la galerie", () => {
  it("ids uniques, au moins les six types demandés, code non vide", () => {
    const ids = MERMAID_TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["flowchart", "sequence", "gantt", "state", "class", "pie"]) expect(ids).toContain(id);
    for (const t of MERMAID_TEMPLATES) {
      expect(t.name.trim()).not.toBe("");
      expect(t.code.trim()).not.toBe("");
    }
  });

  it("chaque modèle inséré redonne un bloc Mermaid au même code", () => {
    for (const t of MERMAID_TEMPLATES) {
      const s = st("");
      const n = s.update(insertBlockSpec(s, t.code).spec).state;
      ensureSyntaxTree(n, n.doc.length, 5000);
      const bs = findMermaidBlocks(n);
      expect(bs.map((b) => b.code)).toEqual([t.code]);
    }
  });
});

describe("rendu et export (fonctions pures)", () => {
  it("configuration : CSP stricte, libellés SVG, thème suivi", () => {
    const light = mermaidConfig("light");
    const dark = mermaidConfig("dark");
    expect(light.securityLevel).toBe("strict");
    expect(light.htmlLabels).toBe(false);
    expect(light.suppressErrorRendering).toBe(true);
    expect(dark.darkMode).toBe(true);
    expect(light.themeVariables?.background).not.toBe(dark.themeVariables?.background);
  });

  it("SVG autonome : taille du viewBox, fond, sans max-width", () => {
    const svg = '<svg id="x" width="100%" style="max-width: 120px;" viewBox="0 0 120.4 80" xmlns="http://www.w3.org/2000/svg"><g/></svg>';
    expect(svgSize(svg)).toEqual({ width: 121, height: 80 });
    const out = standaloneSvg(svg, "#ffffff");
    expect(out).toContain('width="121" height="80" style="background-color: #ffffff"');
    expect(out).not.toContain("max-width");
    expect(standaloneSvg(svg, null)).not.toContain("background-color");
  });
});

// ------------------------------------------------------------ éditeur

const editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
  opened.length = 0;
  rendered.length = 0;
  clearRenderCache();
});

function make(doc: string, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const ed = new MarkdownEditor(parent, {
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
  ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);
  ed.view.dispatch({}); // arbre complet ⇒ décorations recalculées
  editors.push(ed);
  return ed;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("MarkdownEditor", () => {
  it("mode riche : le bloc devient un diagramme, sans style de bloc de code", async () => {
    const ed = make(DOC);
    const frame = ed.view.dom.querySelector(".cm-mermaid");
    expect(frame).not.toBeNull();
    expect(ed.view.dom.querySelectorAll(".cm-md-codeblock")).toHaveLength(0);
    expect(ed.view.dom.textContent).not.toContain("flowchart TD");
    await flush();
    expect(rendered).toContain("flowchart TD\n  A --> B");
    expect(frame!.querySelector(".cm-mermaid-stage svg")).not.toBeNull();
  });

  it("erreur de syntaxe : message dans le cadre", async () => {
    const ed = make("```mermaid\nflowchart TD\n  ERREUR\n```\n");
    await flush();
    const err = ed.view.dom.querySelector(".cm-mermaid-error");
    expect(err?.textContent).toContain("Parse error on line 2");
  });

  it("mode Markdown : code seul, rien de rendu", () => {
    const ed = make(DOC, { mode: "markdown" });
    expect(ed.view.dom.querySelector(".cm-mermaid")).toBeNull();
    expect(ed.view.dom.textContent).toContain("flowchart TD");
  });

  it("autres blocs de code : style inchangé", () => {
    const ed = make("```js\nlet a = 1;\n```\n");
    expect(ed.view.dom.querySelector(".cm-mermaid")).toBeNull();
    expect(ed.view.dom.querySelectorAll(".cm-md-codeblock").length).toBeGreaterThan(0);
  });

  it("texte tapé juste après le diagramme : sur une nouvelle ligne", () => {
    const ed = make(DOC);
    const [b] = findMermaidBlocks(ed.view.state);
    ed.view.dispatch({ changes: { from: b.to, insert: "x" }, selection: { anchor: b.to + 1 }, userEvent: "input.type" });
    expect(ed.lfText).toContain("```\nx\n\nAprès");
    expect(findMermaidBlocks(ed.view.state)).toHaveLength(1);
  });

  it("Retour arrière en tête de la ligne sous le diagramme : sélectionne le bloc au lieu de casser la clôture", () => {
    const doc = "Avant\n```mermaid\npie\n```\nAprès\n";
    const ed = make(doc);
    const [b] = findMermaidBlocks(ed.view.state);
    ed.view.dispatch({ changes: { from: b.to, to: b.to + 1 }, userEvent: "delete.backward" });
    expect(ed.lfText).toBe(doc);
    expect(ed.view.state.selection.main.from).toBe(b.from);
    expect(ed.view.state.selection.main.to).toBe(b.to);
  });

  it("Entrée au bout de ```mermaid : bloc créé et fenêtre ✎ ouverte", async () => {
    const ed = make("Intro\n");
    ed.view.dispatch({ changes: { from: 6, insert: "```mermaid" }, selection: { anchor: 16 } });
    ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);
    ed.view.focus();
    const handled = runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Enter" }), "editor");
    expect(handled).toBe(true);
    expect(ed.lfText).toBe("Intro\n```mermaid\n\n```\n");
    await flush();
    expect(opened).toEqual([{ kind: "editor", pos: 6 }]);
  });

  it("insertDiagram : bloc inséré au curseur", () => {
    const ed = make("Un\n");
    ed.view.dispatch({ selection: { anchor: 1 } });
    expect(ed.insertDiagram("pie")).toBe(true);
    expect(ed.lfText).toBe("Un\n```mermaid\npie\n```\n");
  });

  it("diagramGallery : ouvre la galerie (sauf en lecture seule)", async () => {
    const ed = make("");
    expect(ed.diagramGallery()).toBe(true);
    await flush();
    expect(opened).toEqual([{ kind: "gallery" }]);
    const ro = make("", { readOnly: true });
    expect(ro.diagramGallery()).toBe(false);
  });
});

describe("garde de transaction (éditeur)", () => {
  const GLUED = "Avant\n```mermaid\npie\n```\nAprès\n";

  it("coller contre le diagramme : sur une nouvelle ligne", () => {
    const ed = make(GLUED);
    const [b] = findMermaidBlocks(ed.view.state);
    ed.view.dispatch({ changes: { from: b.to, insert: "collé" }, selection: { anchor: b.to + 5 }, userEvent: "input.paste" });
    expect(ed.lfText).toBe("Avant\n```mermaid\npie\n```\ncollé\nAprès\n");
    expect(findMermaidBlocks(ed.view.state)).toHaveLength(1);
  });

  it("plusieurs changements : chacun contrôlé, le fautif annulé, les autres gardés", () => {
    const ed = make(GLUED);
    const [b] = findMermaidBlocks(ed.view.state);
    // Multi-curseurs : un Retour arrière légitime dans « Avant », un qui casserait la clôture.
    ed.view.dispatch({ changes: [{ from: 4, to: 5 }, { from: b.to, to: b.to + 1 }], userEvent: "delete.backward" });
    expect(ed.lfText).toBe("Avan\n```mermaid\npie\n```\nAprès\n");
    expect(findMermaidBlocks(ed.view.state)).toHaveLength(1);
  });

  it("« Remplacer tout » qui entame un bloc : le reste est remplacé, le bloc intact", () => {
    const ed = make(GLUED);
    const [b] = findMermaidBlocks(ed.view.state);
    const pie = ed.lfText.indexOf("pie");
    expect(pie).toBeGreaterThan(b.from);
    ed.view.dispatch({ changes: [{ from: 0, to: 5, insert: "Début" }, { from: pie, to: pie + 3, insert: "graph" }], userEvent: "input.replace.all" });
    expect(ed.lfText).toBe("Début\n```mermaid\npie\n```\nAprès\n");
  });

  it("effets de la transaction gardés", () => {
    const ed = make(GLUED);
    const [b] = findMermaidBlocks(ed.view.state);
    const Probe = StateEffect.define<number>();
    const seen: number[] = [];
    ed.view.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of((u) => u.transactions.forEach((tr) => tr.effects.forEach((e) => e.is(Probe) && seen.push(e.value))))) });
    ed.view.dispatch({ changes: { from: b.to, insert: "x" }, effects: Probe.of(7), userEvent: "input.type" });
    expect(seen).toEqual([7]);
    expect(ed.lfText).toBe("Avant\n```mermaid\npie\n```\nx\nAprès\n");
  });

  it("composition IME : transaction laissée telle quelle", () => {
    const ed = make(GLUED);
    const [b] = findMermaidBlocks(ed.view.state);
    ed.view.dispatch({ changes: { from: b.to, insert: "é" }, userEvent: "input.type.compose" });
    expect(ed.lfText).toBe("Avant\n```mermaid\npie\n```é\nAprès\n");
  });

  it("annuler / refaire et setText : intacts", () => {
    const ed = make(GLUED);
    const [b] = findMermaidBlocks(ed.view.state);
    ed.view.dispatch({ changes: { from: b.to, insert: "x" }, userEvent: "input.type" });
    const typed = "Avant\n```mermaid\npie\n```\nx\nAprès\n";
    expect(ed.lfText).toBe(typed);
    expect(undo(ed.view)).toBe(true);
    expect(ed.lfText).toBe(GLUED);
    expect(redo(ed.view)).toBe(true);
    expect(ed.lfText).toBe(typed);
    const ext = "Autre\n```mermaid\ngraph TD\n```\nfin";
    ed.setText(ext);
    expect(ed.lfText).toBe(ext);
  });
});

describe("diagramme sélectionné", () => {
  const GLUED = "Avant\n```mermaid\npie\n```\nAprès\n";
  const selectBlock = (ed: MarkdownEditor) => {
    const [b] = findMermaidBlocks(ed.view.state);
    ed.view.dispatch({ selection: { anchor: b.from, head: b.to } });
    ed.view.focus();
    return b;
  };

  it("Entrée ouvre ✎ au lieu de le remplacer", async () => {
    const ed = make(GLUED);
    const b = selectBlock(ed);
    expect(runScopeHandlers(ed.view, new KeyboardEvent("keydown", { key: "Enter" }), "editor")).toBe(true);
    expect(ed.lfText).toBe(GLUED);
    await flush();
    expect(opened).toEqual([{ kind: "editor", pos: b.from }]);
  });

  it("une lettre tapée est ignorée : le diagramme reste", () => {
    const ed = make(GLUED);
    const b = selectBlock(ed);
    ed.view.dispatch({ changes: { from: b.from, to: b.to, insert: "a" }, userEvent: "input.type" });
    expect(ed.lfText).toBe(GLUED);
  });

  it("Suppr le retire (sélectionner puis supprimer)", () => {
    const ed = make(GLUED);
    const b = selectBlock(ed);
    ed.view.dispatch({ changes: { from: b.from, to: b.to }, userEvent: "delete.forward" });
    expect(ed.lfText).toBe("Avant\n\nAprès\n");
  });
});

describe("cadre du diagramme", () => {
  it("lien du diagramme : clic ignoré (pas de navigation)", async () => {
    const ed = make(DOC);
    await flush();
    const a = ed.view.dom.querySelector(".cm-mermaid-stage a");
    expect(a).not.toBeNull();
    const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
    a!.querySelector("text")!.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    // Hors lien : rien n'est bloqué.
    const div = document.body.appendChild(document.createElement("div"));
    div.addEventListener("click", swallowLinkClick, true);
    const other = new MouseEvent("click", { bubbles: true, cancelable: true });
    div.dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
  });

  it("menu « ⋯ » refermé par un clic ailleurs", async () => {
    const ed = make(DOC);
    await flush();
    const frame = ed.view.dom.querySelector<HTMLElement>(".cm-mermaid")!;
    frame.querySelector<HTMLButtonElement>(".cm-mermaid-more")!.click();
    expect(frame.classList.contains("cm-mermaid-menu-open")).toBe(true);
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(frame.classList.contains("cm-mermaid-menu-open")).toBe(false);
  });

  it("cache : un cadre recréé s'affiche tout de suite, avec un id SVG neuf", async () => {
    const a = make(DOC);
    await flush();
    const n = rendered.length;
    const b = make(DOC); // autre zone, même note
    const svgA = a.view.dom.querySelector(".cm-mermaid-stage svg")!;
    const svgB = b.view.dom.querySelector(".cm-mermaid-stage svg");
    expect(svgB).not.toBeNull(); // synchrone : pas d'attente du rendu
    expect(rendered.length).toBe(n);
    expect(svgB!.id).not.toBe(svgA.id);
    expect(svgB!.querySelector("g")!.id).toBe(`${svgB!.id}-arrow`);
    expect(cachedRender("flowchart TD\n  A --> B", "light")).toBeDefined();
  });

  it("renameSvgId : ne touche pas un id qui le prolonge", () => {
    expect(renameSvgId('<svg id="note-mermaid-1"><g id="note-mermaid-1-x"/><g id="note-mermaid-12"/></svg>', "note-mermaid-1", "note-mermaid-9")).toBe(
      '<svg id="note-mermaid-9"><g id="note-mermaid-9-x"/><g id="note-mermaid-12"/></svg>',
    );
  });
});

describe("fenêtres", () => {
  it("détruire l'éditeur ferme ses fenêtres (une seule fois), plus aucune ne s'ouvre", () => {
    const ed = make(DOC);
    const closed: string[] = [];
    registerWindow(ed.view, () => closed.push("✎"));
    registerWindow(ed.view, () => closed.push("galerie"));
    expect(openWindowCount(ed.view)).toBe(2);
    editors.splice(editors.indexOf(ed), 1);
    ed.destroy();
    expect(closed).toEqual(["✎", "galerie"]);
    expect(registerWindow(ed.view, () => closed.push("tard"))).toBe(false);
    closeWindows(ed.view);
    expect(closed).toHaveLength(2);
  });

  it("piège à focus : Tab boucle dans la fenêtre", () => {
    const root = document.body.appendChild(document.createElement("div"));
    root.innerHTML = '<button id="a">a</button><button id="b">b</button>';
    const outside = document.body.appendChild(document.createElement("button"));
    const a = root.querySelector<HTMLElement>("#a")!;
    const b = root.querySelector<HTMLElement>("#b")!;
    b.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    trapTab(tab, root);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(a);
    trapTab(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true }), root);
    expect(document.activeElement).toBe(b);
    outside.focus();
    trapTab(new KeyboardEvent("keydown", { key: "Tab", cancelable: true }), root);
    expect(document.activeElement).toBe(a);
  });
});
