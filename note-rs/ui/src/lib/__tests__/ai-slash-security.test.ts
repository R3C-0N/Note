// @vitest-environment jsdom
// Relecture de sécurité R1b : texte écrit par l'assistant.
// 1. Provenance : les blocs de code insérés par l'IA (Garder de la pilule, du
//    menu « / », des extras ; « Insérer dans la note ») sont marqués ; le
//    premier Exécuter demande une confirmation qui montre le code ; confirmé,
//    le bloc n'est plus marqué. Un bloc tapé par l'utilisateur : rien.
// 2. Pilule : une suggestion qui ajoute du code demande « Garder quand même ».
// 3. S1 : `![alt](http…)` absent du texte d'origine devient un lien.
// Aucun appel réel à l'IA : service simulé.
import { ensureSyntaxTree } from "@codemirror/language";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const trust = vi.hoisted(() => ({ real: false }));
vi.mock("../markdown/code/runGuard", async (orig) => {
  const real = await orig<typeof import("../markdown/code/runGuard")>();
  return { ...real, isTrustedEvent: (e: Event) => (trust.real ? real.isTrustedEvent(e) : true) };
});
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
import { AI_RUN_MESSAGE, RUN_ARM_MS } from "../markdown/code/toolbar";
import { RUN_GUARD_MS, aiCodeField, fenceRanges, isAiCode } from "../markdown/code/runGuard";
import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import { type AiSlashHost } from "../markdown/aiSlash";
import { addsCode, aiSession } from "../markdown/aiInline";
import { answerForInsert, neutralizeRemoteImages } from "../ai/render";
import type { AiRunHandlers, AiRunRequest } from "../ai/service.svelte";
import FormatPill from "../../components/FormatPill.svelte";
import { loadMermaid } from "../markdown/mermaid/render";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

beforeAll(async () => {
  await loadMermaid().catch(() => {});
}, 60_000);

const editors: MarkdownEditor[] = [];
let cleanup: (() => void)[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  cleanup.forEach((f) => f());
  cleanup = [];
  document.body.innerHTML = "";
  vi.useRealTimers();
  trust.real = false;
});

function fakeHost() {
  const runs: { req: AiRunRequest; h: AiRunHandlers }[] = [];
  const notices: [string, string][] = [];
  const host: AiSlashHost = {
    pageId: "p1",
    ensureConsent: async () => true,
    run: (req, h) => {
      runs.push({ req, h });
      return { requestId: `r${runs.length}`, cancel: () => {} };
    },
    onNotice: (k, m) => void notices.push([k, m]),
  };
  return { host, runs, notices, last: () => runs[runs.length - 1] };
}

function make(doc: string, extra: Partial<EditorOptions> = {}) {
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
    ...extra,
  });
  editors.push(ed);
  return ed;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const select = (ed: MarkdownEditor, needle: string) => {
  const from = ed.lfText.indexOf(needle);
  ed.view.dispatch({ selection: { anchor: from, head: from + needle.length } });
};
const CODE = "```py\nprint(1)\n```";

describe("S1 : images distantes", () => {
  it("image distante ⇒ lien ; URL déjà dans le texte d'origine : gardée", () => {
    expect(neutralizeRemoteImages("Voir ![x](https://a.test/p.png?d=1) ici")).toBe("Voir [x](https://a.test/p.png?d=1) ici");
    expect(neutralizeRemoteImages('![x](<http://a.test/i.png> "t")')).toBe('[x](<http://a.test/i.png> "t")');
    expect(neutralizeRemoteImages("![x](//a.test/i.png)")).toBe("[x](//a.test/i.png)");
    expect(neutralizeRemoteImages("![x](https://a.test/i.png)", "déjà ![x](https://a.test/i.png)")).toBe("![x](https://a.test/i.png)");
  });

  it("images locales, code en ligne et blocs de code laissés", () => {
    expect(neutralizeRemoteImages("![x](images/a.png)")).toBe("![x](images/a.png)");
    expect(neutralizeRemoteImages("`![x](https://a.test/i.png)`")).toBe("`![x](https://a.test/i.png)`");
    const fenced = "```md\n![x](https://a.test/i.png)\n```";
    expect(neutralizeRemoteImages(fenced)).toBe(fenced);
  });

  it("answerForInsert (panneau) : sans texte d'origine, toute image distante devient un lien", () => {
    expect(answerForInsert("Logo : ![l](https://a.test/l.png)")).toBe("Logo : [l](https://a.test/l.png)");
    expect(answerForInsert("![l](https://a.test/l.png)", [], "![l](https://a.test/l.png)")).toBe("![l](https://a.test/l.png)");
  });

  it("pilule : Garder écrit un lien, pas l'image", async () => {
    const f = fakeHost();
    const ed = make("Un mot.\n", { ai: f.host });
    select(ed, "mot");
    ed.aiStart("rewrite");
    await tick();
    f.last().h.onDone?.("terme ![p](https://evil.test/?d=secret)");
    expect(ed.aiKeep()).toBe(true);
    expect(ed.lfText).toBe("Un terme [p](https://evil.test/?d=secret).\n");
  });

  it("menu « / » : Garder écrit un lien ; image déjà présente dans la note gardée", async () => {
    const f = fakeHost();
    const ed = make("![a](https://ok.test/a.png)\n\n", { ai: f.host });
    ed.aiWriteAtEnd();
    ed.aiSlash!.model.submit("x");
    await tick();
    f.last().h.onDone?.("![a](https://ok.test/a.png) et ![b](https://evil.test/b.png)");
    ed.aiSlash!.model.keep();
    expect(ed.lfText).toBe("![a](https://ok.test/a.png)\n\n![a](https://ok.test/a.png) et [b](https://evil.test/b.png)");
  });
});

describe("pilule : code ajouté ⇒ confirmation", () => {
  it("addsCode : clôture absente de la sélection", () => {
    expect(addsCode("texte", "a\n~~~\nx\n~~~")).toBe(true);
    expect(addsCode("texte", "pas de `code` en bloc")).toBe(false);
    expect(fenceRanges("a\n```js\nx\n```\nb")).toEqual([{ from: 2, to: 13 }]);
  });

  it("premier Garder : signalé, rien d'écrit ; second Garder : appliqué", async () => {
    const f = fakeHost();
    const ed = make("Un mot.\n", { ai: f.host });
    select(ed, "Un mot.");
    ed.aiStart("rewrite");
    await tick();
    f.last().h.onDone?.(CODE);
    expect(ed.aiKeep()).toBe(false);
    expect(aiSession(ed.view.state)?.confirm).toBe(true);
    expect(ed.lfText).toBe("Un mot.\n");
    expect(f.notices.at(-1)?.[1]).toMatch(/contient du code/);
    expect(ed.aiKeep()).toBe(true);
    expect(ed.lfText).toBe(CODE + "\n");
  });

  it("FormatPill : « La suggestion contient du code », « Garder quand même »", () => {
    const target = document.body.appendChild(document.createElement("div"));
    const cmp = mount(FormatPill, {
      target,
      props: {
        x: 0,
        y: 0,
        active: { bold: false, italic: false, strike: false, highlight: false, code: false, wikilink: false, underline: false },
        onInline: () => {},
        onLine: () => {},
        onBlock: () => {},
        onComment: () => {},
        onAi: () => {},
        ai: { status: "done", phase: "done", confirm: true },
      },
    });
    cleanup.push(() => unmount(cmp));
    flushSync();
    expect(target.querySelector('[data-testid="pill-ai-gen"]')?.textContent).toContain("La suggestion contient du code");
    expect(target.querySelector('[data-testid="pill-ai-keep"]')?.textContent).toBe("Garder quand même");
  });
});

describe("provenance des blocs de code", () => {
  it("marqués : Garder de la pilule, du « / », Insérer du panneau ; pas la frappe", async () => {
    const f = fakeHost();
    const ed = make("Para.\n", { ai: f.host });
    ed.view.dispatch({ selection: { anchor: 6 } });
    ed.insertAtCursor(CODE);
    const fields = () => ed.view.state.field(aiCodeField);
    expect(fields()).toHaveLength(1);
    expect(ed.lfText.slice(fields()[0].from, fields()[0].to)).toBe(CODE);

    const typed = make("x\n");
    typed.view.dispatch({ changes: { from: 2, insert: CODE }, userEvent: "input.type" });
    expect(typed.view.state.field(aiCodeField)).toEqual([]);

    const s = make("", { ai: f.host });
    s.aiWriteAtEnd();
    s.aiSlash!.model.submit("code");
    await tick();
    f.last().h.onDone?.("Voici :\n\n" + CODE);
    s.aiSlash!.model.keep();
    const r = s.view.state.field(aiCodeField);
    expect(r).toHaveLength(1);
    expect(s.lfText.slice(r[0].from, r[0].to)).toBe(CODE);
  });

  it("recalé à chaque modification ; retiré si le bloc disparaît", () => {
    const ed = make("Para.\n", { ai: fakeHost().host });
    ed.view.dispatch({ selection: { anchor: 6 } });
    ed.insertAtCursor(CODE);
    ed.view.dispatch({ changes: { from: 0, insert: "Intro\n" }, userEvent: "input.type" });
    const [r] = ed.view.state.field(aiCodeField);
    expect(ed.lfText.slice(r.from, r.to)).toBe(CODE);
    ed.view.dispatch({ changes: { from: r.from, to: r.to }, userEvent: "delete" });
    expect(ed.view.state.field(aiCodeField)).toEqual([]);
  });

  const bar = (ed: MarkdownEditor) => ed.view.dom.querySelector<HTMLElement>(".cm-code-toolbar");
  const runBtn = (ed: MarkdownEditor) => bar(ed)!.querySelector<HTMLButtonElement>('[data-act="run"]')!;
  async function setup(fromAi: boolean) {
    const onRunCode = vi.fn();
    const ed = make("Avant\n\n", { ai: fakeHost().host, onRunCode });
    if (fromAi) {
      ed.view.dispatch({ selection: { anchor: ed.lfText.length } });
      ed.insertAtCursor(CODE);
    } else {
      ed.view.dispatch({ changes: { from: ed.lfText.length, insert: CODE }, userEvent: "input.type" });
    }
    ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(RUN_GUARD_MS + 50);
    ed.view.focus();
    ed.view.dispatch({ selection: { anchor: ed.lfText.indexOf("print") }, userEvent: "select" });
    await vi.advanceTimersByTimeAsync(RUN_ARM_MS + 10);
    return { ed, onRunCode };
  }
  const dialog = () => document.querySelector<HTMLElement>('[data-testid="ai-run-confirm"]');

  it("bloc de l'assistant : 1er Exécuter ⇒ confirmation avec le code ; Annuler ne lance rien", async () => {
    const { ed, onRunCode } = await setup(true);
    expect(isAiCode(ed.view.state, { from: 7, to: ed.lfText.length })).toBe(true);
    runBtn(ed).click();
    expect(onRunCode).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toContain(AI_RUN_MESSAGE);
    expect(dialog()?.querySelector("pre")?.textContent).toBe("print(1)");
    expect(document.activeElement?.textContent).toBe("Annuler");
    dialog()!.querySelector<HTMLButtonElement>('[data-testid="ai-run-cancel"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(dialog()).toBeNull();
    expect(onRunCode).not.toHaveBeenCalled();
    expect(isAiCode(ed.view.state, { from: 7, to: ed.lfText.length })).toBe(true);
  });

  it("Échap annule ; Exécuter lance le code montré et retire la marque ; ensuite plus de confirmation", async () => {
    const { ed, onRunCode } = await setup(true);
    runBtn(ed).click();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(dialog()).toBeNull();
    await vi.advanceTimersByTimeAsync(1100);
    runBtn(ed).click();
    dialog()!.querySelector<HTMLButtonElement>('[data-testid="ai-run-ok"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRunCode).toHaveBeenCalledWith({ language: "python", code: "print(1)" });
    expect(ed.view.state.field(aiCodeField)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1100);
    runBtn(ed).click();
    expect(dialog()).toBeNull();
    expect(onRunCode).toHaveBeenCalledTimes(2);
  });

  it("Exécuter de la confirmation : geste réel seulement", async () => {
    const { ed, onRunCode } = await setup(true);
    runBtn(ed).click();
    trust.real = true;
    dialog()!.querySelector<HTMLButtonElement>('[data-testid="ai-run-ok"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRunCode).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
  });

  it("bloc tapé par l'utilisateur : lancé sans confirmation (D13)", async () => {
    const { ed, onRunCode } = await setup(false);
    runBtn(ed).click();
    expect(dialog()).toBeNull();
    expect(onRunCode).toHaveBeenCalledWith({ language: "python", code: "print(1)" });
  });
});
