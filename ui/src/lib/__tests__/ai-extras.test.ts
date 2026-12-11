// @vitest-environment jsdom
// Extras de l'assistant (lot 10b) : « Faire un graphique » (suggestion de la
// pilule quand la sélection contient des chiffres, entrée du menu « / ») ⇒
// bloc Mermaid gardé ou abandonné ; emojis suggérés sur demande dans le
// sélecteur d'icône. Aucun appel réel à l'IA : service simulé.
import { undo } from "@codemirror/commands";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { type EditorOptions, MarkdownEditor, type SelectionInfo } from "../markdown/editor";
import { type AiSlashHost, hasNumbers, parseEmojis, slashSession } from "../markdown/aiSlash";
import type { AiRunHandlers, AiRunRequest } from "../ai/service.svelte";
import FormatPill from "../../components/FormatPill.svelte";
import EmojiPicker from "../../components/EmojiPicker.svelte";
import { loadMermaid } from "../markdown/mermaid/render";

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

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

// Mermaid (chunk lourd, chargé à la demande au premier diagramme affiché) :
// chargé ici une fois, sinon son chargement bloque le fil pendant l'attente
// d'un test suivant (délai de 5 s dépassé sous charge).
beforeAll(async () => {
  await loadMermaid().catch(() => {});
}, 60_000);

beforeAll(() => {
  Element.prototype.animate ??= function () {
    const a = { onfinish: null as null | (() => void), cancel() {}, finish() {}, play() {}, pause() {}, currentTime: 0, playState: "finished", effect: null };
    setTimeout(() => a.onfinish?.(), 0);
    return a as unknown as Animation;
  };
});

const editors: MarkdownEditor[] = [];
let cleanup: (() => void)[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  cleanup.forEach((f) => f());
  cleanup = [];
  document.body.innerHTML = "";
});

function fakeHost() {
  const runs: { req: AiRunRequest; h: AiRunHandlers; cancel: ReturnType<typeof vi.fn> }[] = [];
  const host: AiSlashHost = {
    pageId: "p1",
    ensureConsent: vi.fn(async () => true),
    run: (req, h) => {
      const cancel = vi.fn();
      runs.push({ req, h, cancel });
      return { requestId: `r${runs.length}`, cancel };
    },
  };
  return { host, runs, last: () => runs[runs.length - 1] };
}

function make(doc: string, host: AiSlashHost | null, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const sels: (SelectionInfo | null)[] = [];
  const ed = new MarkdownEditor(parent, {
    doc,
    mode: "rich",
    spellcheck: false,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: () => {},
    onOpenLink: () => {},
    onSelection: (s) => void sels.push(s),
    onCommentClick: () => {},
    ai: host,
    ...extra,
  });
  editors.push(ed);
  return { ed, sels };
}
const select = (ed: MarkdownEditor, needle: string) => {
  const from = ed.lfText.indexOf(needle);
  ed.view.dispatch({ selection: { anchor: from, head: from + needle.length } });
};
const tick = () => new Promise((r) => setTimeout(r, 0));

const DATA = "Ventes : janvier 12, février 18, mars 9.\n\nSuite.\n";
const CHART = "```mermaid\nxychart-beta\n  x-axis [jan, fev, mar]\n  bar [12, 18, 9]\n```";

describe("« Faire un graphique »", () => {
  it("suggestion proposée seulement si la sélection contient des chiffres", () => {
    expect(hasNumbers("janvier 12, février 18")).toBe(true);
    expect(hasNumbers("le 3e point")).toBe(false);
    expect(hasNumbers("Rien ici")).toBe(false);
    const { ed, sels } = make(DATA, fakeHost().host);
    ed.view.coordsAtPos = () => ({ left: 0, right: 1, top: 0, bottom: 10 });
    Object.defineProperty(ed.view, "hasFocus", { configurable: true, get: () => true });
    select(ed, "janvier 12, février 18, mars 9");
    expect(sels.at(-1)?.aiChart).toBe(true);
    select(ed, "Suite");
    expect(sels.at(-1)?.aiChart).toBe(false);
  });

  it("depuis la pilule : envoie la sélection ; Garder insère le bloc Mermaid sous la ligne (1 annulation)", async () => {
    const f = fakeHost();
    const { ed } = make(DATA, f.host);
    select(ed, "janvier 12, février 18, mars 9");
    expect(ed.aiChart()).toBe(true);
    await tick();
    expect(f.last().req).toMatchObject({ action: "chart", selection: "janvier 12, février 18, mars 9", instruction: null });
    expect(slashSession(ed.view.state)).toMatchObject({ origin: "pill", kind: "chart" });
    f.last().h.onDone?.("Voici le graphique :\n" + CHART);
    expect(ed.lfText).toBe(DATA); // rien avant Garder
    expect(ed.aiSlash!.model.get().canKeep).toBe(true);
    ed.aiSlash!.model.keep();
    expect(ed.lfText).toBe("Ventes : janvier 12, février 18, mars 9.\n\n" + CHART + "\n\nSuite.\n");
    undo(ed.view);
    expect(ed.lfText).toBe(DATA);
  });

  it("réponse sans bloc Mermaid (pas de données) : Garder indisponible, message", async () => {
    const f = fakeHost();
    const { ed } = make(DATA, f.host);
    select(ed, "janvier 12, février 18, mars 9");
    ed.aiChart();
    await tick();
    f.last().h.onDone?.("Le texte ne contient pas de données exploitables.");
    const v = ed.aiSlash!.model.get();
    expect(v.canKeep).toBe(false);
    expect(v.keepHint).toBe("Pas de données à représenter : rien à insérer");
    ed.aiSlash!.model.keep();
    expect(ed.lfText).toBe(DATA);
    ed.aiSlash!.model.discard();
    expect(ed.lfText).toBe(DATA);
  });

  it("entrée du menu « / » : la note entière (sans la saisie) ; bloc à la place du « / »", async () => {
    const f = fakeHost();
    const { ed } = make(DATA, f.host);
    ed.view.dispatch({ selection: { anchor: DATA.length } });
    for (const ch of "/graph") {
      const at = ed.view.state.selection.main.head;
      ed.view.dispatch({ changes: { from: at, insert: ch }, selection: { anchor: at + 1 }, userEvent: "input.type" });
    }
    ed.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await tick();
    expect(f.last().req).toMatchObject({ action: "chart", selection: null, noteText: DATA });
    f.last().h.onDone?.(CHART);
    ed.aiSlash!.model.keep();
    // Ligne vide entre « Suite. » et le bloc (sinon il prolongerait le paragraphe).
    expect(ed.lfText).toBe(`${DATA}\n${CHART}`);
  });

  it("FormatPill : la suggestion s'affiche en tête du mode IA et se lance", () => {
    const run = vi.fn();
    const target = document.body.appendChild(document.createElement("div"));
    const cmp = mount(FormatPill, {
      target,
      props: {
        x: 100,
        y: 100,
        active: { bold: false, italic: false, strike: false, highlight: false, code: false, wikilink: false, underline: false },
        onInline: () => {},
        onLine: () => {},
        onBlock: () => {},
        onComment: () => {},
        onAi: () => {},
        aiSuggestion: { label: "Faire un graphique", run },
      },
    });
    cleanup.push(() => unmount(cmp));
    flushSync();
    target.querySelector<HTMLButtonElement>('[data-testid="pill-ai"]')!.click();
    flushSync();
    const sugg = target.querySelector<HTMLButtonElement>('[data-testid="pill-ai-suggestion"]')!;
    expect(sugg.textContent).toBe("Faire un graphique");
    sugg.click();
    expect(run).toHaveBeenCalledOnce();
  });
});

describe("emojis suggérés", () => {
  it("parseEmojis : graphèmes pictographiques, sans doublon, 8 au plus", () => {
    expect(parseEmojis("📚 ✏️ 🧠 📚 👩🏽‍💻 🇫🇷 a")).toEqual(["📚", "✏️", "🧠", "👩🏽‍💻", "🇫🇷"]);
    expect(parseEmojis("😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃")).toHaveLength(8);
    expect(parseEmojis("Aucun")).toEqual([]);
  });

  function picker(suggest?: (s: AbortSignal) => Promise<string[]>) {
    const onPick = vi.fn();
    const onClose = vi.fn();
    const cmp = mount(EmojiPicker, { target: document.body, props: { onPick, onRemove: vi.fn(), onClose, suggest } });
    cleanup.push(() => unmount(cmp));
    flushSync();
    return { onPick, onClose, q: (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) };
  }

  it("pas de bouton sans assistant ; jamais d'appel automatique", () => {
    expect(picker().q("emoji-suggest")).toBeNull();
    document.body.innerHTML = "";
    const suggest = vi.fn(async () => ["📚"]);
    const p = picker(suggest);
    expect(p.q("emoji-suggest")).not.toBeNull();
    expect(suggest).not.toHaveBeenCalled();
  });

  it("« Suggérer » : affiche les emojis proposés ; un clic choisit l'icône", async () => {
    let resolve!: (v: string[]) => void;
    const suggest = vi.fn(() => new Promise<string[]>((r) => (resolve = r)));
    const p = picker(suggest);
    p.q("emoji-suggest")!.click();
    flushSync();
    expect(p.q("emoji-suggestions")?.textContent).toContain("Recherche");
    resolve(["📚", "🧠", "✏️", "🗂️", "📝", "💡"]);
    await tick();
    flushSync();
    const btns = p.q("emoji-suggestions")!.querySelectorAll<HTMLButtonElement>("button[data-emoji]");
    expect([...btns].map((b) => b.dataset.emoji)).toEqual(["📚", "🧠", "✏️", "🗂️", "📝", "💡"]);
    btns[1].click();
    expect(p.onPick).toHaveBeenCalledWith("🧠", expect.anything());
  });

  it("erreur affichée ; fermeture du sélecteur ⇒ demande annulée", async () => {
    const p = picker(async () => {
      throw new Error("L'assistant n'a proposé aucun emoji.");
    });
    p.q("emoji-suggest")!.click();
    await tick();
    flushSync();
    expect(p.q("emoji-suggestions")?.textContent).toContain("aucun emoji");

    document.body.innerHTML = "";
    let signal: AbortSignal | null = null;
    const onPick = vi.fn();
    const cmp = mount(EmojiPicker, {
      target: document.body,
      props: { onPick, onRemove: vi.fn(), onClose: vi.fn(), suggest: (s: AbortSignal) => ((signal = s), new Promise<string[]>(() => {})) },
    });
    flushSync();
    document.querySelector<HTMLElement>('[data-testid="emoji-suggest"]')!.click();
    expect(signal!.aborted).toBe(false);
    unmount(cmp);
    expect(signal!.aborted).toBe(true);
  });
});
