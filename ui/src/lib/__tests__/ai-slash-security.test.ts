// @vitest-environment jsdom
// Relecture de sécurité R1b : texte écrit par l'assistant.
// 1. Provenance : les blocs de code insérés par l'IA (Garder de la pilule, du
//    menu « / », des extras ; « Insérer dans la note ») sont marqués ; le
//    premier Exécuter demande une confirmation qui montre le code ; confirmé,
//    le bloc n'est plus marqué. Un bloc tapé par l'utilisateur : rien.
// 2. Pilule : une suggestion qui ajoute du code demande « Garder quand même ».
// 3. S1 : `![alt](http…)` absent du texte d'origine devient un lien.
// Aucun appel réel à l'IA : service simulé.
import { isolateHistory, redo, undo } from "@codemirror/commands";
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
import { type AiSlashHost, EMOJI_NOTE_CHARS, emojiNoteText, slashMenu } from "../markdown/aiSlash";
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
    // Vouvoiement, focus visible dans le dialogue, texte d'Exécuter sur le jeton de contraste.
    expect(AI_RUN_MESSAGE).toBe("Ce code a été écrit par l'assistant. Vérifiez-le avant de l'exécuter.");
    expect(dialog()?.querySelector("style")?.textContent).toMatch(/\.cm-ai-run-confirm button:focus[^{]*\{outline:2px solid var\(--accent/);
    expect(dialog()!.querySelector<HTMLButtonElement>('[data-testid="ai-run-ok"]')!.style.color).toBe("var(--primary-text, #fff)");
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

// ------------------------------------------------ relecture des commits 207948b / 7eaf6af
describe("relecture : provenance des blocs de code", () => {
  const bar = (ed: MarkdownEditor) => ed.view.dom.querySelector<HTMLElement>(".cm-code-toolbar");
  const runBtn = (ed: MarkdownEditor) => bar(ed)!.querySelector<HTMLButtonElement>('[data-act="run"]')!;
  const dialog = () => document.querySelector<HTMLElement>('[data-testid="ai-run-confirm"]');
  const okBtn = () => dialog()!.querySelector<HTMLButtonElement>('[data-testid="ai-run-ok"]')!;
  const marked = (ed: MarkdownEditor) => ed.view.state.field(aiCodeField).map((r) => ed.lfText.slice(r.from, r.to));

  async function armed(ed: MarkdownEditor, needle = "print") {
    ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(RUN_GUARD_MS + 50);
    ed.view.focus();
    ed.view.dispatch({ selection: { anchor: ed.lfText.indexOf(needle) }, userEvent: "select" });
    await vi.advanceTimersByTimeAsync(RUN_ARM_MS + 10);
  }

  it("1. clôtures en citation, en liste imbriquée, indentées : reconnues (fenceRanges, addsCode)", () => {
    const quoted = "> ```py\n> print(1)\n> ```";
    expect(fenceRanges(quoted)).toEqual([{ from: 0, to: quoted.length }]);
    // Liste imbriquée : clôture à 4 espaces (contenu de « b »), hors de l'ancien ` {0,3}`.
    const nested = "- a\n  - b\n\n    ```py\n    print(1)\n    ```";
    expect(fenceRanges(nested)).toEqual([{ from: nested.indexOf("    ```py"), to: nested.length }]);
    expect(fenceRanges("1. > ~~~js\n   > x\n   > ~~~")).toHaveLength(1);
    expect(addsCode("texte", quoted)).toBe(true);
    expect(addsCode("texte", nested)).toBe(true);
    expect(addsCode("texte", "pas de ```code``` en bloc")).toBe(false);
  });

  it("1. bloc de l'assistant en liste imbriquée (ou en citation) : marqué, 1er Exécuter confirmé", async () => {
    const q = make("x\n", { ai: fakeHost().host });
    q.view.dispatch({ selection: { anchor: 2 } });
    q.insertAtCursor("> ```py\n> print(1)\n> ```");
    expect(marked(q)).toEqual(["> ```py\n> print(1)\n> ```"]);
    const onRunCode = vi.fn();
    const ed = make("Avant\n\n", { ai: fakeHost().host, onRunCode });
    ed.view.dispatch({ selection: { anchor: ed.lfText.length } });
    ed.insertAtCursor("- a\n  - b\n\n    ```py\n    print(1)\n    ```");
    expect(marked(ed)).toEqual(["    ```py\n    print(1)\n    ```"]);
    await armed(ed);
    runBtn(ed).click();
    expect(onRunCode).not.toHaveBeenCalled();
    expect(dialog()?.querySelector("pre")?.textContent).toBe("print(1)");
  });

  it("2. Annuler puis Rétablir un Garder : la marque revient avec le bloc", () => {
    const ed = make("Para.\n", { ai: fakeHost().host });
    ed.view.dispatch({ selection: { anchor: 6 } });
    ed.insertAtCursor(CODE);
    expect(undo(ed.view)).toBe(true);
    expect(ed.lfText).toBe("Para.\n");
    expect(marked(ed)).toEqual([]);
    expect(redo(ed.view)).toBe(true);
    expect(marked(ed)).toEqual([CODE]);
  });

  it("2. supprimer le bloc de l'assistant puis Annuler : marqué de nouveau ; un bloc tapé ne l'est jamais", () => {
    const ed = make("Para.\n", { ai: fakeHost().host });
    ed.view.dispatch({ selection: { anchor: 6 } });
    ed.insertAtCursor(CODE);
    const [r] = ed.view.state.field(aiCodeField);
    ed.view.dispatch({ changes: { from: r.from, to: r.to }, userEvent: "delete", annotations: isolateHistory.of("full") });
    expect(marked(ed)).toEqual([]);
    undo(ed.view);
    expect(marked(ed)).toEqual([CODE]);

    const typed = make("x\n");
    typed.view.dispatch({ changes: { from: 2, insert: CODE }, userEvent: "input.type" });
    typed.view.dispatch({ changes: { from: 2, to: 2 + CODE.length }, userEvent: "delete", annotations: isolateHistory.of("full") });
    undo(typed.view);
    expect(typed.lfText).toBe("x\n" + CODE);
    expect(typed.view.state.field(aiCodeField)).toEqual([]);
  });

  it("3. vue scindée : l'autre colonne de la même note reçoit la marque ; une autre note non", () => {
    const a = make("Para.\n", { ai: fakeHost().host, noteKey: "W|split-1" });
    const b = make("Para.\n", { ai: fakeHost().host, noteKey: "W|split-1" });
    const other = make("Para.\n", { ai: fakeHost().host, noteKey: "W|split-2" });
    a.view.dispatch({ selection: { anchor: 6 } });
    a.insertAtCursor(CODE);
    b.setText(a.text);
    other.setText(a.text);
    expect(marked(b)).toEqual([CODE]);
    expect(other.view.state.field(aiCodeField)).toEqual([]);
    // Bloc tapé dans la première colonne : rien de plus dans l'autre.
    const typed = "\n\n```js\nconsole.log(2)\n```";
    a.view.dispatch({ changes: { from: a.lfText.length, insert: typed }, userEvent: "input.type" });
    b.setText(a.text);
    expect(marked(b)).toEqual([CODE]);
  });

  it("3. vue scindée : la colonne qui reçoit le texte demande la confirmation", async () => {
    const onRunCode = vi.fn();
    const a = make("Avant\n\n", { ai: fakeHost().host, noteKey: "W|split-3" });
    const b = make("Avant\n\n", { ai: fakeHost().host, noteKey: "W|split-3", onRunCode });
    a.view.dispatch({ selection: { anchor: a.lfText.length } });
    a.insertAtCursor(CODE);
    b.setText(a.text);
    await armed(b);
    runBtn(b).click();
    expect(onRunCode).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
  });

  it("confirmation : barre détruite (focus parti dans le dialogue) ⇒ Exécuter lance quand même", async () => {
    const onRunCode = vi.fn();
    const ed = make("Avant\n\n", { ai: fakeHost().host, onRunCode });
    ed.view.dispatch({ selection: { anchor: ed.lfText.length } });
    ed.insertAtCursor(CODE);
    await armed(ed);
    runBtn(ed).click();
    await vi.advanceTimersByTimeAsync(20); // focusout traité : barre retirée
    expect(bar(ed)).toBeNull();
    okBtn().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRunCode).toHaveBeenCalledWith({ language: "python", code: "print(1)" });
    expect(ed.view.state.field(aiCodeField)).toEqual([]);
  });

  it("confirmation : bloc déplacé ⇒ c'est lui qui est lancé ; langage changé ⇒ rien", async () => {
    const onRunCode = vi.fn();
    const ed = make("Avant\n\n", { ai: fakeHost().host, onRunCode });
    ed.view.dispatch({ selection: { anchor: ed.lfText.length } });
    ed.insertAtCursor(CODE);
    await armed(ed);
    runBtn(ed).click();
    ed.view.dispatch({ changes: { from: 0, insert: "Intro\n\n" }, userEvent: "input.type" });
    ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);
    okBtn().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRunCode).toHaveBeenCalledTimes(1);
    expect(ed.view.state.field(aiCodeField)).toEqual([]);

    const ed2 = make("Avant\n\n", { ai: fakeHost().host, onRunCode });
    ed2.view.dispatch({ selection: { anchor: ed2.lfText.length } });
    ed2.insertAtCursor(CODE);
    await armed(ed2);
    runBtn(ed2).click();
    const at = ed2.lfText.indexOf("py");
    ed2.view.dispatch({ changes: { from: at, to: at + 2, insert: "js" }, userEvent: "input.type" });
    ensureSyntaxTree(ed2.view.state, ed2.view.state.doc.length, 5000);
    okBtn().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRunCode).toHaveBeenCalledTimes(1);
    expect(ed2.view.state.field(aiCodeField)).toHaveLength(1);
  });

  it("confirmation : fermée (Annuler) quand l'éditeur est détruit ; Entrée maintenue n'y active rien", async () => {
    const onRunCode = vi.fn();
    const ed = make("Avant\n\n", { ai: fakeHost().host, onRunCode });
    ed.view.dispatch({ selection: { anchor: ed.lfText.length } });
    ed.insertAtCursor(CODE);
    await armed(ed);
    runBtn(ed).click();
    const rep = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(rep);
    expect(rep.defaultPrevented).toBe(true);
    expect(dialog()).not.toBeNull();
    editors.splice(editors.indexOf(ed), 1);
    ed.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(dialog()).toBeNull();
    expect(onRunCode).not.toHaveBeenCalled();
  });
});

describe("relecture : menu « / » et emojis", () => {
  it("6. Stop pendant la demande de consentement : Abandonner (bloc fermé, rien demandé)", async () => {
    const f = fakeHost();
    f.host.ensureConsent = () => new Promise<boolean>(() => {});
    const ed = make("Titre\n\n", { ai: f.host });
    ed.aiWriteAtEnd();
    ed.aiSlash!.model.submit("x");
    await tick();
    expect(ed.aiSlash?.status).toBe("pending");
    ed.aiSlash!.model.stop();
    expect(ed.aiSlash).toBeNull();
    expect(f.runs).toHaveLength(0);
    expect(ed.lfText).toBe("Titre\n\n");
  });

  it("menu « / » : Entrée, Tab, flèches laissées à l'IME pendant une composition", () => {
    const ed = make("Titre\n\n", { ai: fakeHost().host });
    ed.view.dispatch({ selection: { anchor: 7 } });
    ed.view.dispatch({ changes: { from: 7, insert: "/" }, selection: { anchor: 8 }, userEvent: "input.type" });
    expect(slashMenu(ed.view.state)).not.toBeNull();
    const press = (k: string) => ed.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    Object.defineProperty(ed.view, "composing", { get: () => true, configurable: true });
    press("Enter");
    press("Tab");
    expect(ed.aiSlash).toBeNull(); // rien choisi (la touche suit son cours : l'IME la reçoit)
    // Témoin : hors composition, Entrée choisit l'entrée.
    Object.defineProperty(ed.view, "composing", { get: () => false, configurable: true });
    ed.view.dispatch({ changes: { from: 0, to: ed.lfText.length, insert: "Titre\n\n" }, selection: { anchor: 7 } });
    ed.view.dispatch({ changes: { from: 7, insert: "/" }, selection: { anchor: 8 }, userEvent: "input.type" });
    expect(slashMenu(ed.view.state)).not.toBeNull();
    press("Enter");
    expect(ed.aiSlash).not.toBeNull();
  });

  it("emojis : 2 000 premiers caractères seulement, jamais une moitié de paire", () => {
    expect(emojiNoteText("court")).toBe("court");
    const long = "a".repeat(EMOJI_NOTE_CHARS - 1) + "😀" + "b".repeat(5000);
    const out = emojiNoteText(long);
    expect(Array.from(out)).toHaveLength(EMOJI_NOTE_CHARS);
    expect(out.endsWith("😀")).toBe(true);
  });
});

describe("relecture : S1, cas limites", () => {
  it("alt à crochets, référence, HTML brut, entités, file:, code déséquilibré", () => {
    expect(neutralizeRemoteImages("![a [b] c](https://e.test/x.png)")).toBe("[a [b] c](https://e.test/x.png)");
    expect(neutralizeRemoteImages("![x][r]\n\n[r]: https://e.test/x.png")).toBe("[x][r]\n\n\\[r]: https://e.test/x.png");
    expect(neutralizeRemoteImages("![r]\n\n[r]: <https://e.test/x.png>")).toBe("[r]\n\n\\[r]: <https://e.test/x.png>");
    expect(neutralizeRemoteImages('Voir <img src="https://e.test/x.png"> ici')).toBe('Voir &lt;img src="https://e.test/x.png"> ici');
    expect(neutralizeRemoteImages('<div>\n<img src="https://e.test/x.png">\n</div>')).toBe('<div>\n&lt;img src="https://e.test/x.png">\n</div>');
    expect(neutralizeRemoteImages("![x](&#104;ttps://e.test/x.png)")).toBe("[x](&#104;ttps://e.test/x.png)");
    expect(neutralizeRemoteImages("![x](file:///C:/secret.png)")).toBe("[x](file:///C:/secret.png)");
    expect(neutralizeRemoteImages("``a` ![x](https://e.test/x.png)")).toBe("``a` [x](https://e.test/x.png)");
    expect(neutralizeRemoteImages("> - ```md\n>   ![x](https://e.test/x.png)\n>   ```")).toBe("> - ```md\n>   ![x](https://e.test/x.png)\n>   ```");
    // Lien ordinaire par référence, lien HTML, images locales : laissés.
    expect(neutralizeRemoteImages("[site][r]\n\n[r]: https://e.test/")).toBe("[site][r]\n\n[r]: https://e.test/");
    expect(neutralizeRemoteImages('<a href="https://e.test/">site</a>')).toBe('<a href="https://e.test/">site</a>');
    expect(neutralizeRemoteImages("![x](img/a.png) ![y][l]\n\n[l]: img/b.png")).toBe("![x](img/a.png) ![y][l]\n\n[l]: img/b.png");
  });

  it("origine : URL entière, pas une sous-chaîne", () => {
    const origin = "![a](https://e.test/x.png?id=1)";
    expect(neutralizeRemoteImages("![a](https://e.test/x.png)", origin)).toBe("[a](https://e.test/x.png)");
    expect(neutralizeRemoteImages("![a](https://e.test/x.png?id=1)", origin)).toBe("![a](https://e.test/x.png?id=1)");
    expect(neutralizeRemoteImages('<img src="https://e.test/x.png?id=1">', origin)).toBe('<img src="https://e.test/x.png?id=1">');
    expect(neutralizeRemoteImages("![b][r]", "[r]: https://e.test/x.png?id=1")).toBe("![b][r]");
  });
});
