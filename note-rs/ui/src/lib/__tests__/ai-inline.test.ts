// @vitest-environment jsdom
// Actions IA de la pilule (lot 9, `markdown/aiInline.ts`, `FormatPill.svelte`) :
// remplacement en flux décoré (document intact pendant la génération),
// Garder = une seule étape d'annulation, Abandonner = texte identique à
// l'octet, Échap, Stop, lecture seule, plage modifiée ailleurs ⇒ arrêt propre,
// IME, mode Markdown, insertion depuis le panneau. Aucun appel réel à l'IA :
// service simulé.
import { undo } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { type EditorOptions, MarkdownEditor, type SelectionInfo } from "../markdown/editor";
import { type AiInlineHost, aiBlockedReason, aiSession } from "../markdown/aiInline";
import type { AiFrontError, AiRunHandlers, AiRunRequest } from "../ai/service.svelte";
import FormatPill from "../../components/FormatPill.svelte";
import { rememberLanguage, resetLanguageMemory } from "../ai/actions";
import { loadMermaid } from "../markdown/mermaid/render";
import { codeLanguages } from "../markdown/code/languages";

// Svelte « browser » pour `mount` (comme format-pill.test.ts).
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
// Le service réel (Tauri) n'est pas chargé : seuls ses types servent ici.
vi.mock("../ai/service.svelte", () => ({}));

// jsdom n'a pas la géométrie des Range (voir editor-drop.test.ts).
const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

// Mermaid (chunk lourd, chargé à la demande au premier diagramme affiché) :
// chargé ici une fois, sinon son chargement bloque le fil pendant l'attente
// d'un test suivant (délai de 5 s dépassé sous charge).
beforeAll(async () => {
  // Idem pour la coloration ```js (test « refus … bloc de code »).
  // Le diagramme « graph » charge en plus son propre morceau de Mermaid.
  await Promise.all([
    loadMermaid()
      .then((m) => m.parse("graph TD; A-->B"))
      .catch(() => {}),
    codeLanguages("js")?.load().catch(() => {}),
  ]);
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
  resetLanguageMemory();
  try {
    localStorage.clear();
  } catch {
    /* rien */
  }
});

/** Service IA simulé : garde la dernière demande et ses rappels. */
function fakeHost(opts: { consent?: boolean } = {}) {
  const runs: { req: AiRunRequest; h: AiRunHandlers; cancel: ReturnType<typeof vi.fn> }[] = [];
  const notices: [string, string][] = [];
  const host: AiInlineHost = {
    pageId: "p1",
    ensureConsent: vi.fn(async () => opts.consent ?? true),
    run: (req, h) => {
      const cancel = vi.fn(() => h.onError?.({ code: "cancelled", message: "Demande annulée." }, ""));
      runs.push({ req, h, cancel });
      return { requestId: `r${runs.length}`, cancel };
    },
    onNotice: (k, m) => void notices.push([k, m]),
  };
  return { host, runs, notices, last: () => runs[runs.length - 1] };
}

function make(doc: string, host: AiInlineHost | null, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const changes: string[] = [];
  const sels: (SelectionInfo | null)[] = [];
  const ed = new MarkdownEditor(parent, {
    doc,
    mode: "rich",
    spellcheck: false,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: (t) => void changes.push(t),
    onOpenLink: () => {},
    onSelection: (s) => void sels.push(s),
    onCommentClick: () => {},
    ai: host,
    ...extra,
  });
  editors.push(ed);
  return { ed, changes, sels };
}

const select = (ed: MarkdownEditor, needle: string) => {
  const from = ed.lfText.indexOf(needle);
  ed.view.dispatch({ selection: { anchor: from, head: from + needle.length } });
};
/** Laisse passer `ensureConsent` (promesse) avant `run`. */
const tick = () => new Promise((r) => setTimeout(r, 0));
const outText = (ed: MarkdownEditor) => ed.view.dom.querySelector('[data-testid="ai-inline-out"]')?.textContent ?? null;

const DOC = "Premier paragraphe.\n\nTrois paris, chacun avec un résultat mesurable.\n\nFin.\n";

describe("aiInline : remplacement en flux", () => {
  it("envoie la sélection et son contexte ; le document reste intact pendant le flux", async () => {
    const f = fakeHost();
    const { ed, changes } = make(DOC, f.host);
    select(ed, "un résultat mesurable");
    expect(ed.aiStart("rewrite")).toBe(true);
    expect(aiSession(ed.view.state)?.status).toBe("pending");
    expect(ed.view.dom.querySelector('[data-testid="ai-inline-pending"]')).not.toBeNull();
    await tick();
    const { req } = f.last();
    expect(req).toMatchObject({ action: "rewrite", pageId: "p1", selection: "un résultat mesurable", targetLang: null });
    expect(req.before?.endsWith("chacun avec ")).toBe(true);
    expect(req.after?.startsWith(".\n\nFin.")).toBe(true);
    expect(req.noteText).toBe(DOC);

    f.last().h.onPhase?.("write");
    f.last().h.onDelta?.("une ", "une ");
    f.last().h.onDelta?.("mesure claire", "une mesure claire");
    expect(aiSession(ed.view.state)).toMatchObject({ status: "streaming", text: "une mesure claire" });
    expect(outText(ed)).toBe("une mesure claire");
    expect(ed.lfText).toBe(DOC);
    expect(changes).toEqual([]); // l'autosave ne voit rien
  });

  it("Garder : réponse appliquée en UNE étape d'annulation", async () => {
    const f = fakeHost();
    const { ed, changes } = make(DOC, f.host);
    // Une frappe AVANT : Ctrl+Z ne doit défaire que l'action IA.
    ed.view.dispatch({ changes: { from: 0, insert: "X" }, userEvent: "input.type" });
    select(ed, "un résultat mesurable");
    ed.aiStart("shorten");
    await tick();
    f.last().h.onDelta?.("une mesure", "une mesure");
    expect(ed.aiKeep()).toBe(false); // pas pendant le flux
    f.last().h.onDone?.("une mesure");
    expect(aiSession(ed.view.state)?.status).toBe("done");
    expect(ed.aiKeep()).toBe(true);
    expect(aiSession(ed.view.state)).toBeNull();
    expect(ed.lfText).toBe("X" + DOC.replace("un résultat mesurable", "une mesure"));
    expect(changes[changes.length - 1]).toBe(ed.text);
    undo(ed.view);
    expect(ed.lfText).toBe("X" + DOC);
    undo(ed.view);
    expect(ed.lfText).toBe(DOC);
  });

  it("Abandonner : texte identique à l'octet (CRLF compris), sélection rendue", async () => {
    const crlf = DOC.replaceAll("\n", "\r\n");
    const f = fakeHost();
    const { ed, changes } = make(crlf, f.host);
    select(ed, "Trois paris");
    ed.aiStart("expand");
    await tick();
    f.last().h.onDelta?.("abc", "abc");
    f.last().h.onDone?.("abc");
    ed.aiDiscard();
    expect(ed.text).toBe(crlf);
    expect(changes).toEqual([]);
    const s = ed.view.state.selection.main;
    expect(ed.lfText.slice(s.from, s.to)).toBe("Trois paris");
    expect(ed.view.dom.querySelector('[data-testid="ai-inline-out"]')).toBeNull();
  });

  it("Échap annule la demande et rend le texte d'origine ; ignoré pendant une composition IME", async () => {
    const f = fakeHost();
    const { ed } = make(DOC, f.host);
    select(ed, "Fin.");
    ed.aiStart("rewrite");
    await tick();
    f.last().h.onDelta?.("Bout", "Bout");
    let composing = true;
    Object.defineProperty(ed.view, "composing", { configurable: true, get: () => composing });
    ed.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(aiSession(ed.view.state)).not.toBeNull();
    composing = false;
    ed.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(aiSession(ed.view.state)).toBeNull();
    expect(f.last().cancel).toHaveBeenCalledTimes(1);
    expect(ed.lfText).toBe(DOC);
    expect(f.notices).toEqual([]); // annulation : aucun message
  });

  it("IME : les morceaux reçus pendant une composition sont appliqués après", async () => {
    const f = fakeHost();
    const { ed } = make(DOC, f.host);
    select(ed, "Fin.");
    ed.aiStart("rewrite");
    await tick();
    let composing = true;
    Object.defineProperty(ed.view, "composing", { configurable: true, get: () => composing });
    f.last().h.onDelta?.("Bou", "Bou");
    f.last().h.onDelta?.("t.", "Bout.");
    expect(aiSession(ed.view.state)?.text).toBe("");
    composing = false;
    ed.view.dispatch({ selection: { anchor: 0 } }); // fin de composition : une mise à jour
    await tick();
    expect(aiSession(ed.view.state)?.text).toBe("Bout.");
  });

  it("Stop : la réponse partielle reste proposée ; sans réponse, la session se ferme", async () => {
    const f = fakeHost();
    const { ed } = make(DOC, f.host);
    select(ed, "Fin.");
    ed.aiStart("rewrite");
    await tick();
    f.last().h.onDelta?.("Termin", "Termin");
    ed.aiStop();
    expect(f.last().cancel).toHaveBeenCalled();
    expect(aiSession(ed.view.state)).toMatchObject({ status: "done", text: "Termin" });
    expect(ed.aiKeep()).toBe(true);
    expect(ed.lfText).toBe(DOC.replace("Fin.", "Termin"));

    select(ed, "Premier");
    ed.aiStart("rewrite");
    await tick();
    ed.aiStop();
    expect(aiSession(ed.view.state)).toBeNull();
    expect(ed.lfText).toBe(DOC.replace("Fin.", "Termin"));
  });

  it("texte de la plage modifié en attente du 1er morceau ⇒ demande annulée, session fermée, frappe conservée", async () => {
    const f = fakeHost();
    const { ed } = make(DOC, f.host);
    select(ed, "Trois paris");
    ed.aiStart("rewrite");
    await tick();
    const at = ed.lfText.indexOf("paris");
    ed.view.dispatch({ changes: { from: at, insert: "Z" }, userEvent: "input.type" });
    expect(aiSession(ed.view.state)).toBeNull();
    expect(f.last().cancel).toHaveBeenCalled();
    expect(f.notices).toEqual([["info", "Génération arrêtée : le texte sélectionné a été modifié."]]);
    expect(ed.lfText).toBe(DOC.replace("paris", "Zparis"));
  });

  it("plage verrouillée pendant le flux et une fois terminée : frappe, Entrée, coupe, collage ignorés", async () => {
    const f = fakeHost();
    const { ed, changes } = make(DOC, f.host);
    select(ed, "Trois paris");
    ed.aiStart("rewrite");
    await tick();
    f.last().h.onDelta?.("Deux", "Deux");
    const at = ed.lfText.indexOf("paris");
    for (const userEvent of ["input.type", "input", "delete.cut", "input.paste", "delete.backward"]) {
      ed.view.dispatch({ changes: { from: at, to: at + 2, insert: userEvent === "input" ? "\n" : "Z" }, userEvent });
      expect(aiSession(ed.view.state)?.text).toBe("Deux");
    }
    f.last().h.onDone?.("Deux paris");
    ed.view.dispatch({ changes: { from: 0, to: ed.lfText.length, insert: "" }, userEvent: "delete.selection" });
    expect(aiSession(ed.view.state)?.status).toBe("done");
    expect(ed.lfText).toBe(DOC);
    expect(changes).toEqual([]);
    expect(f.last().cancel).not.toHaveBeenCalled();
    // Hors de la plage : accepté, la plage suit.
    ed.view.dispatch({ changes: { from: 0, insert: "A" }, userEvent: "input.type" });
    expect(ed.aiKeep()).toBe(true);
    expect(ed.lfText).toBe("A" + DOC.replace("Trois paris", "Deux paris"));
  });

  it("Ctrl+C / Ctrl+X sur la plage : la suggestion affichée est copiée, rien n'est coupé", async () => {
    const f = fakeHost();
    const { ed } = make(DOC, f.host);
    select(ed, "Trois paris");
    ed.aiStart("rewrite");
    await tick();
    f.last().h.onDone?.("Deux paris");
    select(ed, "\n\nTrois paris, chacun");
    for (const type of ["copy", "cut"]) {
      const data = new Map<string, string>();
      const ev = new Event(type, { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(ev, "clipboardData", { value: { setData: (k: string, v: string) => data.set(k, v), getData: () => "", clearData() {}, types: [] } });
      ed.view.contentDOM.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      expect(data.get("text/plain")).toBe("\n\nDeux paris, chacun");
    }
    expect(ed.lfText).toBe(DOC);
  });

  it("Garder : blancs de tête et de queue de la sélection rendus (paragraphe suivi d'un tableau, titre)", async () => {
    const TABLE = "Para\n| a | b |\n| - | - |\n| 1 | 2 |\n";
    for (const mode of ["rich", "markdown"] as const) {
      const f = fakeHost();
      const { ed } = make(TABLE, f.host, { mode });
      ed.view.dispatch({ selection: { anchor: 0, head: 5 } }); // « Para\n » (triple-clic)
      expect(ed.aiStart("rewrite")).toBe(true);
      await tick();
      f.last().h.onDone?.("Paragraphe"); // rognée par Rust
      expect(ed.aiKeep()).toBe(true);
      // Saut de ligne gardé : le tableau reste intact (en mode riche, la garde
      // des blocs peut ajouter une ligne vide de séparation).
      expect(ed.lfText).toMatch(/^Paragraphe\n\n?\| a \| b \|\n\| - \| - \|\n\| 1 \| 2 \|\n$/);
      undo(ed.view);
      expect(ed.lfText).toBe(TABLE);
    }
    const H = "## Titre\nTexte.\n";
    const f = fakeHost();
    const { ed } = make(H, f.host);
    ed.view.dispatch({ selection: { anchor: 0, head: 9 } });
    ed.aiStart("rewrite");
    await tick();
    f.last().h.onDone?.("\n## Nouveau titre  \n");
    expect(ed.aiKeep()).toBe(true);
    expect(ed.lfText).toBe("## Nouveau titre\nTexte.\n");
  });

  it("refus : plusieurs plages, bloc de code, Mermaid, tableau (raison donnée à la pilule)", () => {
    const f = fakeHost();
    const D = "Texte un.\n\n```js\nlet a = 1;\n```\n\n```mermaid\ngraph TD; A-->B\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nFin.\n";
    for (const mode of ["rich", "markdown"] as const) {
      const { ed, sels } = make(D, f.host, { mode });
      ed.view.coordsAtPos = () => ({ left: 0, right: 1, top: 0, bottom: 10 });
      Object.defineProperty(ed.view, "hasFocus", { configurable: true, get: () => true });
      const pick = (needle: string, len = needle.length) => {
        const at = ed.lfText.indexOf(needle);
        ed.view.dispatch({ selection: { anchor: at, head: at + len } });
      };
      pick("Texte un");
      expect(sels[sels.length - 1]?.aiBlocked).toBeNull();
      for (const n of ["let a", "graph TD", "| 1 |"]) {
        pick(n);
        expect(ed.aiStart("rewrite")).toBe(false);
      }
      pick("un.\n\n```js");
      expect(ed.aiStart("rewrite")).toBe(false);
      expect(sels[sels.length - 1]?.aiBlocked).toMatch(/Indisponible/);
    }
    // Plusieurs plages (si l'éditeur les permet un jour) : refusé.
    const multi = EditorState.create({
      doc: D,
      extensions: [EditorState.allowMultipleSelections.of(true)],
      selection: EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.range(5, 8)]),
    });
    expect(aiBlockedReason(multi)).toBe("Une seule sélection à la fois pour l'assistant");
  });

  it("changement d'onglet / page / panneau : « Suggestion abandonnée » s'il y en avait une", async () => {
    const f = fakeHost();
    const { ed } = make(DOC, f.host);
    ed.aiAbort();
    expect(f.notices).toEqual([]);
    select(ed, "Fin.");
    ed.aiStart("rewrite");
    await tick();
    f.last().h.onDone?.("Bout.");
    ed.aiAbort();
    expect(aiSession(ed.view.state)).toBeNull();
    expect(ed.lfText).toBe(DOC);
    expect(f.notices).toEqual([["info", "Suggestion abandonnée."]]);
  });

  it("IME : compositionend vide les morceaux mis de côté", async () => {
    const f = fakeHost();
    const { ed } = make(DOC, f.host);
    select(ed, "Fin.");
    ed.aiStart("rewrite");
    await tick();
    let composing = true;
    Object.defineProperty(ed.view, "composing", { configurable: true, get: () => composing });
    f.last().h.onDelta?.("Bout.", "Bout.");
    expect(aiSession(ed.view.state)?.text).toBe("");
    composing = false;
    ed.view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 5));
    expect(aiSession(ed.view.state)?.text).toBe("Bout.");
  });

  it("réponse annoncée à la fin (aria-live, aria-busy)", async () => {
    const f = fakeHost();
    const { ed } = make(DOC, f.host);
    select(ed, "Fin.");
    ed.aiStart("rewrite");
    await tick();
    f.last().h.onDelta?.("Bo", "Bo");
    const out = () => ed.view.dom.querySelector<HTMLElement>('[data-testid="ai-inline-out"]')!;
    expect(out().getAttribute("aria-live")).toBe("polite");
    expect(out().getAttribute("aria-busy")).toBe("true");
    f.last().h.onDone?.("Bout.");
    expect(out().getAttribute("aria-busy")).toBe("false");
  });

  it("modification ailleurs (autre colonne : setText) ⇒ la plage suit, Garder au bon endroit", async () => {
    const f = fakeHost();
    const { ed } = make(DOC, f.host);
    select(ed, "Fin.");
    ed.aiStart("rewrite");
    await tick();
    ed.setText("Intro.\n\n" + DOC);
    expect(aiSession(ed.view.state)?.original).toBe("Fin.");
    f.last().h.onDone?.("Clôture.");
    expect(ed.aiKeep()).toBe(true);
    expect(ed.lfText).toBe("Intro.\n\n" + DOC.replace("Fin.", "Clôture."));
  });

  it("erreur du service ⇒ message, texte intact ; réponse vide ⇒ message", async () => {
    const f = fakeHost();
    const { ed } = make(DOC, f.host);
    select(ed, "Fin.");
    ed.aiStart("rewrite");
    await tick();
    f.last().h.onDelta?.("x", "x");
    f.last().h.onError?.({ code: "rateLimited", message: "Limite atteinte." } as AiFrontError, "x");
    expect(aiSession(ed.view.state)).toBeNull();
    expect(ed.lfText).toBe(DOC);
    select(ed, "Fin.");
    ed.aiStart("rewrite");
    await tick();
    f.last().h.onDone?.("  ");
    expect(aiSession(ed.view.state)).toBeNull();
    expect(f.notices).toEqual([
      ["error", "Limite atteinte."],
      ["error", "L'assistant n'a rien proposé."],
    ]);
  });

  it("consentement refusé ⇒ aucune demande, session fermée", async () => {
    const f = fakeHost({ consent: false });
    const { ed } = make(DOC, f.host);
    select(ed, "Fin.");
    ed.aiStart("rewrite");
    expect(aiSession(ed.view.state)).not.toBeNull();
    await tick();
    expect(f.runs).toHaveLength(0);
    expect(aiSession(ed.view.state)).toBeNull();
  });

  it("refus : lecture seule, sélection vide, traduction sans langue, pas de service", () => {
    const f = fakeHost();
    const ro = make(DOC, f.host, { readOnly: true }).ed;
    select(ro, "Fin.");
    expect(ro.aiStart("rewrite")).toBe(false);
    const { ed } = make(DOC, f.host);
    ed.view.dispatch({ selection: { anchor: 3 } });
    expect(ed.aiStart("rewrite")).toBe(false);
    select(ed, "Fin.");
    expect(ed.aiStart("translate")).toBe(false);
    const none = make(DOC, null).ed;
    select(none, "Fin.");
    expect(none.aiStart("rewrite")).toBe(false);
  });

  it("Traduire : langue transmise ; mode Markdown : même comportement", async () => {
    const f = fakeHost();
    const { ed } = make(DOC, f.host, { mode: "markdown" });
    select(ed, "Fin.");
    ed.aiStart("translate", "en");
    await tick();
    expect(f.last().req).toMatchObject({ action: "translate", targetLang: "en" });
    f.last().h.onDone?.("End.");
    expect(ed.aiKeep()).toBe(true);
    expect(ed.lfText).toBe(DOC.replace("Fin.", "End."));
    undo(ed.view);
    expect(ed.lfText).toBe(DOC);
  });

  it("la pilule suit la session (même sans focus) ; instantané sans session", async () => {
    const f = fakeHost();
    const { ed, sels } = make(DOC, f.host);
    // jsdom n'a pas de géométrie : coordonnées fixes.
    ed.view.coordsAtPos = () => ({ left: 0, right: 1, top: 0, bottom: 10 });
    expect(ed.view.hasFocus).toBe(false);
    select(ed, "Fin.");
    ed.aiStart("rewrite");
    await tick();
    await new Promise((r) => setTimeout(r, 40));
    f.last().h.onDelta?.("a", "a");
    await new Promise((r) => setTimeout(r, 40));
    const n = sels.length;
    f.last().h.onDelta?.("ab", "ab");
    f.last().h.onDelta?.("abc", "abc");
    f.last().h.onDelta?.("abcd", "abcd");
    // Morceaux du flux : au plus une publication par image.
    await new Promise((r) => setTimeout(r, 40));
    expect(sels.length).toBe(n + 1);
    expect(sels[sels.length - 1]?.ai?.status).toBe("streaming");
    const snap = ed.snapshot();
    expect(aiSession(snap.state)).toBeNull();
    expect(f.last().cancel).toHaveBeenCalled();
  });

  it("insertAtCursor (panneau) : une étape d'annulation, sélection conservée, bloc sur sa ligne", () => {
    const { ed } = make(DOC, null);
    select(ed, "Premier");
    expect(ed.insertAtCursor("Un\nDeux")).toBe(true);
    expect(ed.lfText).toBe("Premier\n\nUn\nDeux\n\n paragraphe.\n\nTrois paris, chacun avec un résultat mesurable.\n\nFin.\n");
    undo(ed.view);
    expect(ed.lfText).toBe(DOC);
    ed.view.dispatch({ selection: { anchor: 3 } });
    expect(ed.insertAtCursor("x")).toBe(true);
    expect(ed.lfText.startsWith("Prexmier")).toBe(true);
    const ro = make(DOC, null, { readOnly: true }).ed;
    expect(ro.insertAtCursor("x")).toBe(false);
  });
});

// ------------------------------------------------------------------ pilule

function pill(extra: Record<string, unknown> = {}) {
  const onAi = vi.fn();
  const onAiStop = vi.fn();
  const onAiKeep = vi.fn();
  const onAiDiscard = vi.fn();
  const cmp = mount(FormatPill, {
    target: document.body,
    props: {
      x: 300,
      y: 200,
      active: { bold: false, italic: false, underline: false, strike: false, highlight: false, code: false, wikilink: false },
      onInline: vi.fn(),
      onLine: vi.fn(),
      onBlock: vi.fn(),
      onComment: vi.fn(),
      onAi,
      onAiStop,
      onAiKeep,
      onAiDiscard,
      ...extra,
    },
  });
  cleanup.push(() => unmount(cmp));
  flushSync();
  const q = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  const click = (id: string) => {
    q(id)!.click();
    flushSync();
  };
  return { onAi, onAiStop, onAiKeep, onAiDiscard, q, click };
}

describe("FormatPill : mode IA", () => {
  it("orbe ⇒ actions ; Retour ; Expliquer", () => {
    const p = pill();
    expect(p.q("pill-ai")).not.toBeNull();
    p.click("pill-ai");
    const labels = [...document.querySelectorAll('[data-testid="pill-ai-menu"] button.txt')].map((b) => b.textContent?.trim());
    expect(labels).toEqual(["Réécrire", "Raccourcir", "Développer", "Traduire ▸", "Expliquer"]);
    p.click("pill-ai-back");
    expect(p.q("pill-ai-menu")).toBeNull();
    p.click("pill-ai");
    p.click("pill-ai-explain");
    expect(p.onAi).toHaveBeenCalledWith("explain");
    expect(p.q("pill-ai")).not.toBeNull(); // retour à la mise en forme
  });

  it("Traduire ▸ : langues, dernière utilisée en tête", () => {
    rememberLanguage("de");
    const p = pill();
    p.click("pill-ai");
    p.click("pill-ai-translate");
    const langs = [...document.querySelectorAll('[data-testid="pill-ai-langs"] button.txt')].map((b) => b.textContent);
    expect(langs).toEqual(["Allemand", "Français", "Anglais", "Espagnol", "Italien"]);
    p.click("pill-ai-lang-es");
    expect(p.onAi).toHaveBeenCalledWith("translate", "es");
  });

  it("lecture seule ou tableau : bouton désactivé ; sans onAi : pas de bouton", () => {
    expect(pill({ readOnly: true }).q("pill-ai")!.disabled).toBe(true);
    document.body.innerHTML = "";
    expect(pill({ block: "table" }).q("pill-ai")!.disabled).toBe(true);
    document.body.innerHTML = "";
    expect(pill({ onAi: undefined }).q("pill-ai")).toBeNull();
    document.body.innerHTML = "";
    const b = pill({ aiBlocked: "Une seule sélection à la fois pour l'assistant" }).q("pill-ai")!;
    expect(b.disabled).toBe(true);
    expect(b.title).toBe("Une seule sélection à la fois pour l'assistant");
  });

  it("génération : Stop / Annuler, puis Garder / Abandonner ; Échap annule", () => {
    const gen = pill({ ai: { status: "streaming", phase: "write" } });
    expect(document.querySelector(".plab")?.textContent).toBe("Rédaction…");
    gen.click("pill-ai-stop");
    expect(gen.onAiStop).toHaveBeenCalled();
    gen.q("pill-ai-cancel")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(gen.onAiDiscard).toHaveBeenCalledTimes(1);
    document.body.innerHTML = "";
    const done = pill({ ai: { status: "done", phase: "done" } });
    expect(document.querySelector(".plab")?.textContent).toBe("Suggestion");
    done.click("pill-ai-keep");
    done.click("pill-ai-discard");
    expect(done.onAiKeep).toHaveBeenCalledTimes(1);
    expect(done.onAiDiscard).toHaveBeenCalledTimes(1);
  });

  it("suggestion contextuelle (lot 10b) : affichée en tête du mode IA", () => {
    const run = vi.fn();
    const p = pill({ aiSuggestion: { label: "Faire un graphique", run } });
    p.click("pill-ai");
    p.click("pill-ai-suggestion");
    expect(run).toHaveBeenCalled();
  });
});
