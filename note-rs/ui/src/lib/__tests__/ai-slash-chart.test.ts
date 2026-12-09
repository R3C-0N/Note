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
const guard = vi.hoisted(() => ({ reject: false }));
vi.mock("../markdown/atomicBlocks", async (orig) => {
  const real = await orig<typeof import("../markdown/atomicBlocks")>();
  return {
    ...real,
    guardEdit: ((...a: Parameters<typeof real.guardEdit>) =>
      guard.reject ? { kind: "reject", block: { from: 0, to: 1 } } : real.guardEdit(...a)) as typeof real.guardEdit,
  };
});
vi.mock("svelte", () => browserEntry("svelte"));
vi.mock("svelte/reactivity", () => browserEntry("svelte/reactivity"));
vi.mock("../app.svelte", () => ({ motionReduced: () => true }));
vi.mock("../ai/service.svelte", () => ({}));

import { flushSync, mount, unmount } from "svelte";
import { type EditorOptions, MarkdownEditor, type PasteRec } from "../markdown/editor";
import { type AiSlashHost, type ChartSvgSaved, SvgSaveError, TABLE_INSTRUCTION, chartAnswer, extractTable, slashMenu, svgSummary } from "../markdown/aiSlash";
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
const NL = String.fromCharCode(10);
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
  const opts: EditorOptions = {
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
  };
  const ed = new MarkdownEditor(parent, opts);
  optsOf.set(ed, opts);
  editors.push(ed);
  return ed;
}
const optsOf = new WeakMap<MarkdownEditor, EditorOptions>();
const setReadOnly = (ed: MarkdownEditor) => ed.setOptions({ ...optsOf.get(ed)!, readOnly: true });

/** Enregistrement simulé, résolu à la main. */
function deferredSave() {
  const calls: { resolve: (r: ChartSvgSaved) => void; reject: (e: unknown) => void }[] = [];
  const save = () => new Promise<ChartSvgSaved>((resolve, reject) => void calls.push({ resolve, reject }));
  return { save, calls, last: () => calls[calls.length - 1] };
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
    expect(chartAnswer(TABLE)).toEqual({ form: "table", body: TABLE, mixed: false });
    expect(chartAnswer("```mermaid\npie\n  \"a\" : 1\n```")?.form).toBe("mermaid");
    expect(chartAnswer(SVG_ANSWER)).toEqual({ form: "svg", svg: SVG, elements: 3, mixed: false });
    expect(chartAnswer("Aucune donnée exploitable.")).toEqual({ form: "sentence", message: "Aucune donnée exploitable." });
    expect(chartAnswer("  ")).toBeNull();
    // Un tableau dans un bloc de code (autre que Markdown) n'en est pas un ; une barre seule non plus.
    expect(extractTable("```text\n| a | b |\n| - | - |\n```")).toBeNull();
    expect(extractTable("a | b\nsuite")).toBeNull();
    expect(svgSummary(1)).toBe("Image SVG (≈ 1 élément, avant nettoyage)");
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
      throw new SvgSaveError("SVG refusé : DOCTYPE interdit.", false);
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
    expect(block.querySelector('[data-testid="ai-slash-svg"]')?.textContent).toBe("Image SVG (≈ 3 éléments, avant nettoyage)");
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

// ------------------------------------------------ relecture de 59fe80f
describe("relecture : formes de réponse", () => {
  it("2. tableau enveloppé dans ```markdown, ```md ou ``` sans langue : accepté", () => {
    for (const info of ["markdown", "md", ""]) {
      const c = chartAnswer("```" + info + "\n" + TABLE + "\n```");
      expect(c).toEqual({ form: "table", body: TABLE, mixed: false });
    }
    // Dans un bloc d'un autre langage : pas un tableau.
    expect(extractTable("```py\n" + TABLE + "\n```")).toBeNull();
  });

  it("3. bloc ```svg non fermé : « Image SVG incomplète »", async () => {
    expect(chartAnswer("```svg\n<svg><rect")).toEqual({ form: "svgIncomplete" });
    const f = fakeHost(async () => ({ markdownLink: LINK, undoToken: "t", removed: 0 }));
    const ed = make("x\n\n", f.host);
    await openEntry(ed, "chart");
    f.last().h.onDone?.("```svg\n<svg xmlns=\"http://www.w3.org/2000/svg\"><rect");
    const v = ed.aiSlash!.model.get();
    expect(v.canKeep).toBe(false);
    expect(v.keepHint).toBe("Image SVG incomplète");
  });

  it("6. réponse mixte : l'aperçu dit ce qui sera gardé", async () => {
    expect(chartAnswer("Voici :\n\n" + TABLE)).toMatchObject({ form: "table", mixed: true });
    expect(chartAnswer("Voici :\n" + SVG_ANSWER + "\nFin.")).toMatchObject({ form: "svg", mixed: true });
    const f = fakeHost(undefined, true);
    const ed = make("x\n\n", f.host);
    await openEntry(ed, "chart");
    f.last().h.onDone?.("Voici le graphique :\n\n```mermaid\npie\n  \"a\" : 1\n```\n\nBonne lecture.");
    flushSync();
    await tick();
    expect(ed.aiSlash!.model.get().keepNote).toBe("Seul le graphique sera inséré");
    expect(document.querySelector('[data-testid="ai-slash-note"]')?.textContent).toBe("Seul le graphique sera inséré");
  });

  it("7. « Faire un tableau » qui reçoit un graphique : rien d'inséré, message, Réessayer", async () => {
    const f = fakeHost(async () => ({ markdownLink: LINK, undoToken: "t", removed: 0 }));
    const ed = make("x\n\n", f.host);
    await openEntry(ed, "table");
    f.last().h.onDone?.("```mermaid\npie\n  \"a\" : 1\n```");
    let v = ed.aiSlash!.model.get();
    expect(v.canKeep).toBe(false);
    expect(v.keepHint).toBe("La réponse n'est pas un tableau");
    ed.aiSlash!.model.keep();
    expect(ed.lfText).toBe("x\n\n/");
    f.last().h.onDone?.(SVG_ANSWER);
    expect(ed.aiSlash!.model.get().keepHint).toBe("La réponse n'est pas un tableau");
    ed.aiSlash!.model.keep();
    expect(f.saved).toEqual([]);
    ed.aiSlash!.model.retry();
    await tick();
    f.last().h.onDone?.(TABLE);
    v = ed.aiSlash!.model.get();
    expect(v.canKeep).toBe(true);
    ed.aiSlash!.model.keep();
    expect(ed.lfText).toBe("x\n\n" + TABLE);
  });

  it("8. séparateur : autant de cellules que l'en-tête ; une règle `---` seule n'en est pas un", () => {
    expect(extractTable("a | b\n---\nc | d")).toBeNull();
    expect(extractTable("| a | b |\n| --- |\n| c | d |")).toBeNull();
    expect(extractTable("| a | b |\n| --- | :-: |\n| c | d |")).toBe("| a | b |\n| --- | :-: |\n| c | d |");
  });
});

describe("relecture : enregistrement de l'image SVG", () => {
  async function svgSession(extra: Partial<EditorOptions> = {}) {
    const d = deferredSave();
    const f = fakeHost(d.save);
    const ed = make("Ventes\n\n", f.host, extra);
    await openEntry(ed, "chart");
    f.last().h.onDone?.(SVG_ANSWER);
    return { d, f, ed };
  }

  it("1. lecture seule pendant l'enregistrement : plus « Enregistrement… », message, fichier relâché", async () => {
    const { d, f, ed } = await svgSession();
    ed.aiSlash!.model.keep();
    expect(ed.aiSlash!.model.get().saving).toBe(true);
    setReadOnly(ed);
    d.last().resolve({ markdownLink: LINK, undoToken: "ro", removed: 0 });
    await tick();
    expect(ed.lfText).toBe("Ventes\n\n/");
    expect(ed.aiSlash!.model.get().saving).toBe(false);
    expect(ed.aiSlash!.model.get().keepHint).toBe("Indisponible en lecture seule");
    expect(f.notices.at(-1)?.[1]).toMatch(/lecture seule/);
    expect(f.released).toEqual([["ro"]]);
  });

  it("4. échec réessayable : réponse gardée, « Réessayer l'enregistrement » sans relancer l'assistant", async () => {
    const { d, f, ed } = await svgSession();
    ed.aiSlash!.model.keep();
    d.last().reject(new SvgSaveError("La note n'existe plus : image non enregistrée.", true));
    await tick();
    const v = ed.aiSlash!.model.get();
    expect(v.status).toBe("done");
    expect(v.saveError).toBe("La note n'existe plus : image non enregistrée.");
    expect(v.canKeep).toBe(true);
    const runs = f.runs.length;
    ed.aiSlash!.model.keep();
    expect(f.runs.length).toBe(runs);
    expect(f.saved).toHaveLength(2);
    expect(ed.aiSlash!.model.get().saveError).toBeNull();
    d.last().resolve({ markdownLink: LINK, undoToken: "ok", removed: 0 });
    await tick();
    expect(ed.lfText).toBe("Ventes\n\n" + LINK);
  });

  it("4. bouton « Réessayer l'enregistrement » dans le bloc", async () => {
    const d = deferredSave();
    const f = fakeHost(d.save, true);
    const ed = make("x\n\n", f.host);
    await openEntry(ed, "chart");
    f.last().h.onDone?.(SVG_ANSWER);
    ed.aiSlash!.model.keep();
    d.last().reject(new SvgSaveError("Disque plein.", true));
    await tick();
    flushSync();
    await tick();
    expect(document.querySelector('[data-testid="ai-slash-keep"]')?.textContent).toBe("Réessayer l'enregistrement");
    expect(document.querySelector('[data-testid="ai-slash-save-error"]')?.textContent).toBe("Disque plein.");
  });

  it("5. insertion qui lève : fichier relâché, bloc utilisable, pas de rejet non géré", async () => {
    const { d, f, ed } = await svgSession();
    ed.aiSlash!.model.keep();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const real = ed.view.dispatch.bind(ed.view);
    let once = true;
    ed.view.dispatch = ((...a: Parameters<typeof real>) => {
      const spec = a[0] as { changes?: unknown };
      if (once && spec && spec.changes) {
        once = false;
        throw new Error("boum");
      }
      return real(...a);
    }) as typeof real;
    d.last().resolve({ markdownLink: LINK, undoToken: "x1", removed: 0 });
    await tick();
    expect(f.released).toEqual([["x1"]]);
    expect(ed.aiSlash!.model.get().saving).toBe(false);
    expect(ed.aiSlash!.model.get().saveError).toBe("Image non insérée.");
    expect(ed.lfText).toBe("Ventes\n\n/");
    spy.mockRestore();
  });

  it("Réessayer (l'assistant) pendant l'enregistrement : résultat relâché, nouvelle réponse", async () => {
    const { d, f, ed } = await svgSession();
    ed.aiSlash!.model.keep();
    ed.aiSlash!.model.retry();
    expect(ed.aiSlash!.model.get().saving).toBe(false);
    d.last().resolve({ markdownLink: LINK, undoToken: "old", removed: 0 });
    await tick();
    expect(ed.lfText).toBe("Ventes\n\n/");
    expect(f.released).toEqual([["old"]]);
    f.last().h.onDone?.(TABLE);
    ed.aiSlash!.model.keep();
    expect(ed.lfText).toBe("Ventes\n\n" + TABLE);
  });

  it("changement de page (session abandonnée) pendant l'enregistrement : fichier relâché", async () => {
    const { d, f, ed } = await svgSession();
    ed.aiSlash!.model.keep();
    ed.aiAbort();
    expect(ed.aiSlash).toBeNull();
    d.last().resolve({ markdownLink: LINK, undoToken: "gone", removed: 0 });
    await tick();
    expect(ed.lfText).toBe("Ventes\n\n/");
    expect(f.released).toEqual([["gone"]]);
  });

  it("garde des blocs qui refuse l'insertion : fichier relâché, message", async () => {
    const d = deferredSave();
    const f = fakeHost(d.save);
    const ed = make("x" + NL + NL, f.host);
    await openEntry(ed, "chart");
    f.last().h.onDone?.(SVG_ANSWER);
    ed.aiSlash!.model.keep();
    guard.reject = true; // un tableau ou un diagramme affiché serait cassé
    d.last().resolve({ markdownLink: LINK, undoToken: "g1", removed: 0 });
    await tick();
    guard.reject = false;
    expect(f.released).toEqual([["g1"]]);
    expect(f.notices.at(-1)).toEqual(["error", "Impossible de garder ici : un tableau ou un diagramme serait cassé."]);
    expect(ed.aiSlash!.model.get().saving).toBe(false);
    expect(ed.lfText).toBe("x" + NL + NL + "/");
  });

  it("undoToken null : lien inséré, rien à relâcher ni à rattacher", async () => {
    const undone: PasteRec[] = [];
    const { d, f, ed } = await svgSession({ onPasteUndo: (r) => void undone.push(r) });
    ed.aiSlash!.model.keep();
    d.last().resolve({ markdownLink: LINK, undoToken: null, removed: 0 });
    await tick();
    expect(ed.lfText).toBe("Ventes\n\n" + LINK);
    undo(ed.view);
    expect(ed.lfText).toBe("Ventes\n\n/");
    expect(undone).toEqual([]);
    expect(f.released).toEqual([]);
  });

  it("frappe ailleurs pendant l'enregistrement (avant, et juste à la fin de la saisie) : lien à la place du « / »", async () => {
    const { d, ed } = await svgSession();
    ed.aiSlash!.model.keep();
    ed.view.dispatch({ changes: { from: 0, insert: "Intro\n\n" }, userEvent: "input.type" });
    const end = ed.lfText.length; // juste après le « / »
    ed.view.dispatch({ changes: { from: end, insert: " suite" }, userEvent: "input.type" });
    expect(ed.aiSlash).not.toBeNull();
    d.last().resolve({ markdownLink: LINK, undoToken: "p1", removed: 0 });
    await tick();
    expect(ed.lfText).toBe("Intro\n\nVentes\n\n" + LINK + "\n\n suite");
  });
});
