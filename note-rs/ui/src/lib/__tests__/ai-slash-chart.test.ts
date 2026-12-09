// @vitest-environment jsdom
// Graphique de l'assistant (lot 10c, `markdown/aiSlash.ts`) : la réponse de
// l'action `chart` a une seule forme — tableau Markdown, bloc Mermaid, bloc
// SVG (écrit par Rust au Garder, lien inséré, jeton d'annulation rattaché
// comme un collage) ou une phrase (rien à insérer). Entrée « Faire un
// tableau ». Le SVG n'est jamais rendu dans l'aperçu. Aucun appel réel à
// l'IA ni à Rust : service et hôte simulés.
import { redo, undo } from "@codemirror/commands";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const { browserEntry } = vi.hoisted(() => ({
  async browserEntry(spec: "svelte" | "svelte/reactivity") {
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
vi.mock("svelte/reactivity", () => browserEntry("svelte/reactivity"));
vi.mock("../app.svelte", () => ({ motionReduced: () => true }));
vi.mock("../ai/service.svelte", () => ({}));

import { flushSync, mount, unmount } from "svelte";
import { type EditorOptions, MarkdownEditor, type PasteRec } from "../markdown/editor";
import { type AiSlashHost, type ChartSvgSaved, TABLE_INSTRUCTION, chartAnswer, extractTable, slashMenu, svgSummary } from "../markdown/aiSlash";
import type { AiRunHandlers, AiRunRequest } from "../ai/service.svelte";
import AiSlashBlock from "../../components/ai/AiSlashBlock.svelte";
import { loadMermaid } from "../markdown/mermaid/render";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

beforeAll(async () => {
  await loadMermaid().catch(() => {});
}, 60_000);

const editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/><circle r="2" onload="alert(1)"/></svg>';
const SVG_ANSWER = "```svg\n" + SVG + "\n```";
const TABLE = "| Mois | Ventes |\n| --- | ---: |\n| janvier | 12 |\n| février | 18 |";
const LINK = "![Graphique 2026-12-09 14-00-00.svg](<Graphique 2026-12-09 14-00-00.svg>)";

function fakeHost(save?: (svg: string) => Promise<ChartSvgSaved>, component = false) {
  const runs: { req: AiRunRequest; h: AiRunHandlers }[] = [];
  const notices: [string, string][] = [];
  const released: string[][] = [];
  const saved: string[] = [];
  const host: AiSlashHost = {
    pageId: "p1",
    ensureConsent: async () => true,
    run: (req, h) => {
      runs.push({ req, h });
      return { requestId: `r${runs.length}`, cancel: () => {} };
    },
    onNotice: (k, m) => void notices.push([k, m]),
    saveChartSvg: save
      ? (svg) => {
          saved.push(svg);
          return save(svg);
        }
      : undefined,
    releasePastes: (t) => void released.push([...t]),
    mountSlashBlock: component
      ? (target, model) => {
          const c = mount(AiSlashBlock, { target, props: { model } });
          return () => void unmount(c);
        }
      : undefined,
  };
  return { host, runs, notices, released, saved, last: () => runs[runs.length - 1] };
}

function make(doc: string, host: AiSlashHost, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const ed = new MarkdownEditor(parent, {
    doc,
    mode: "rich",
    spellcheck: false,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: () => {},
    onOpenLink: () => {},
    onSelection: () => {},
    onCommentClick: () => {},
    ai: host,
    ...extra,
  });
  editors.push(ed);
  return ed;
}

/** Menu « / » au bout de la note, entrée `kind` choisie. */
async function openEntry(ed: MarkdownEditor, kind: string) {
  const at = ed.lfText.length;
  ed.view.dispatch({ changes: { from: at, insert: "/" }, selection: { anchor: at + 1 }, userEvent: "input.type" });
  const m = slashMenu(ed.view.state)!;
  const i = m.items.findIndex((it) => it.kind === kind);
  for (let k = 0; k < i; k++) ed.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  ed.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await tick();
}

describe("forme de la réponse (chartAnswer)", () => {
  it("tableau, Mermaid, SVG, phrase", () => {
    expect(chartAnswer(TABLE)).toEqual({ form: "table", body: TABLE });
    expect(chartAnswer("```mermaid\npie\n  \"a\" : 1\n```")?.form).toBe("mermaid");
    expect(chartAnswer(SVG_ANSWER)).toEqual({ form: "svg", svg: SVG, elements: 3 });
    expect(chartAnswer("Aucune donnée exploitable.")).toEqual({ form: "sentence", message: "Aucune donnée exploitable." });
    expect(chartAnswer("  ")).toBeNull();
    // Un tableau dans un bloc de code n'en est pas un ; une barre seule non plus.
    expect(extractTable("```\n| a | b |\n| - | - |\n```")).toBeNull();
    expect(extractTable("a | b\nsuite")).toBeNull();
    expect(svgSummary(1)).toBe("Image SVG (1 élément)");
  });
});

describe("Garder", () => {
  it("tableau : inséré tel quel, une étape d'annulation", async () => {
    const f = fakeHost();
    const ed = make("Ventes\n\n", f.host);
    await openEntry(ed, "chart");
    f.last().h.onDone?.(TABLE);
    expect(ed.aiSlash!.model.get().canKeep).toBe(true);
    ed.aiSlash!.model.keep();
    expect(ed.lfText).toBe("Ventes\n\n" + TABLE);
    undo(ed.view);
    expect(ed.lfText).toBe("Ventes\n\n/");
  });

  it("« Faire un tableau » : action chart avec une consigne qui demande un tableau", async () => {
    const f = fakeHost();
    const ed = make("Ventes : 12, 18\n\n", f.host);
    await openEntry(ed, "table");
    expect(f.last().req.action).toBe("chart");
    expect(f.last().req.instruction).toBe(TABLE_INSTRUCTION);
    expect(ed.aiSlash!.model.get().label).toBe("Faire un tableau");
  });

  it("phrase seule : Garder indisponible, message, document intact", async () => {
    const f = fakeHost(async () => ({ markdownLink: LINK, undoToken: "t", removed: 0 }));
    const ed = make("x\n\n", f.host);
    await openEntry(ed, "chart");
    f.last().h.onDone?.("Le texte ne contient pas de données exploitables.");
    const v = ed.aiSlash!.model.get();
    expect(v.canKeep).toBe(false);
    expect(v.keepHint).toBe("Pas de données à représenter : rien à insérer");
    expect(v.chart?.form).toBe("sentence");
    ed.aiSlash!.model.keep();
    expect(ed.lfText).toBe("x\n\n/");
    expect(f.saved).toEqual([]);
  });

  it("SVG : enregistré par Rust, lien inséré ; Ctrl+Z / Ctrl+Y préviennent comme un collage", async () => {
    let resolve!: (r: ChartSvgSaved) => void;
    const f = fakeHost(() => new Promise((r) => (resolve = r)));
    const undone: PasteRec[] = [];
    const redone: PasteRec[] = [];
    const ed = make("Ventes\n\n", f.host, { onPasteUndo: (r) => void undone.push(r), onPasteRedo: (r) => void redone.push(r) });
    await openEntry(ed, "chart");
    f.last().h.onDone?.(SVG_ANSWER);
    expect(ed.aiSlash!.model.get().canKeep).toBe(true);
    ed.aiSlash!.model.keep();
    expect(f.saved).toEqual([SVG]);
    expect(ed.aiSlash!.model.get().saving).toBe(true);
    expect(ed.aiSlash!.model.get().canKeep).toBe(false);
    ed.aiSlash!.model.keep(); // second Garder pendant l'enregistrement : rien
    expect(f.saved).toHaveLength(1);
    resolve({ markdownLink: LINK, undoToken: "tok1", removed: 1 });
    await tick();
    expect(ed.aiSlash).toBeNull();
    expect(ed.lfText).toBe("Ventes\n\n" + LINK);
    expect(f.notices.at(-1)?.[1]).toMatch(/1 élément\(s\) retiré/);
    undo(ed.view);
    expect(ed.lfText).toBe("Ventes\n\n/");
    expect(undone.map((r) => r.tokens)).toEqual([["tok1"]]);
    redo(ed.view);
    expect(ed.lfText).toBe("Ventes\n\n" + LINK);
    expect(redone.map((r) => r.tokens)).toEqual([["tok1"]]);
    expect(f.released).toEqual([]);
  });

  it("SVG refusé (invalidInput) : message dans le bloc, rien d'inséré", async () => {
    const f = fakeHost(async () => {
      throw new Error("SVG refusé : DOCTYPE interdit.");
    });
    const ed = make("x\n\n", f.host);
    await openEntry(ed, "chart");
    f.last().h.onDone?.(SVG_ANSWER);
    ed.aiSlash!.model.keep();
    await tick();
    const v = ed.aiSlash!.model.get();
    expect(v.status).toBe("error");
    expect(v.error).toBe("SVG refusé : DOCTYPE interdit.");
    expect(v.saving).toBe(false);
    expect(ed.lfText).toBe("x\n\n/");
  });

  it("SVG : abandonné pendant l'enregistrement ⇒ lien non inséré, fichier relâché", async () => {
    let resolve!: (r: ChartSvgSaved) => void;
    const f = fakeHost(() => new Promise((r) => (resolve = r)));
    const ed = make("x\n\n", f.host);
    await openEntry(ed, "chart");
    f.last().h.onDone?.(SVG_ANSWER);
    ed.aiSlash!.model.keep();
    ed.aiSlash!.model.discard();
    resolve({ markdownLink: LINK, undoToken: "tok2", removed: 0 });
    await tick();
    expect(ed.lfText).toBe("x\n\n/");
    expect(f.released).toEqual([["tok2"]]);
  });

  it("SVG sans hôte capable de l'enregistrer : Garder indisponible", async () => {
    const f = fakeHost();
    const ed = make("x\n\n", f.host);
    await openEntry(ed, "chart");
    f.last().h.onDone?.(SVG_ANSWER);
    expect(ed.aiSlash!.model.get().canKeep).toBe(false);
    expect(ed.aiSlash!.model.get().keepHint).toBe("Image SVG indisponible ici");
  });
});

describe("aperçu (AiSlashBlock)", () => {
  it("SVG jamais rendu : résumé et code en texte ; tableau en texte", async () => {
    const f = fakeHost(async () => ({ markdownLink: LINK, undoToken: null, removed: 0 }), true);
    const ed = make("x\n\n", f.host);
    await openEntry(ed, "chart");
    f.last().h.onDone?.(SVG_ANSWER);
    flushSync();
    await tick();
    const block = document.querySelector('[data-testid="ai-slash-block"]')!;
    expect(block.querySelector('[data-testid="ai-slash-svg"]')?.textContent).toBe("Image SVG (3 éléments)");
    expect(block.querySelector("svg circle, svg rect")).toBeNull();
    expect(block.querySelector("pre")?.textContent).toBe(SVG);

    ed.aiSlash!.model.retry();
    await tick();
    f.last().h.onDone?.(TABLE);
    flushSync();
    await tick();
    expect(document.querySelector('[data-testid="ai-slash-out"]')?.textContent).toBe(TABLE);
    expect(document.querySelector("table")).toBeNull();
  });
});
