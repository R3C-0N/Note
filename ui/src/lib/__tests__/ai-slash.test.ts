// @vitest-environment jsdom
// Menu « / » et bloc « Écrire avec l'IA » (lot 10, `markdown/aiSlash.ts`,
// `AiSlashBlock.svelte`) : ouverture seulement après un blanc en mode riche,
// jamais dans le code, un tableau, un lien, un Mermaid ; la frappe n'est jamais
// bloquée ; fermeture (aucune entrée, Espace, Échap) ; bloc d'aperçu sans
// toucher au document ; Garder = une étape d'annulation à la place du « / » ;
// Réessayer, Abandonner (octets identiques), Stop ; fin de note. Aucun appel
// réel à l'IA : service simulé.
import { undo } from "@codemirror/commands";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { type EditorOptions, MarkdownEditor } from "../markdown/editor";
import { type AiSlashHost, PLAN_INSTRUCTION, SLASH_ITEMS, extractMermaid, insertionFor, slashMenu, slashSession, slashAllowedAt } from "../markdown/aiSlash";
import type { AiRunHandlers, AiRunRequest } from "../ai/service.svelte";
import AiSlashBlock from "../../components/ai/AiSlashBlock.svelte";
import { EditorState } from "@codemirror/state";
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
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
});

function fakeHost(opts: { consent?: boolean; enabled?: boolean; component?: boolean } = {}) {
  const runs: { req: AiRunRequest; h: AiRunHandlers; cancel: ReturnType<typeof vi.fn> }[] = [];
  const notices: [string, string][] = [];
  const host: AiSlashHost = {
    pageId: "p1",
    ensureConsent: vi.fn(async () => opts.consent ?? true),
    run: (req, h) => {
      const cancel = vi.fn(() => h.onError?.({ code: "cancelled", message: "Demande annulée." }, ""));
      runs.push({ req, h, cancel });
      return { requestId: `r${runs.length}`, cancel };
    },
    onNotice: (k, m) => void notices.push([k, m]),
    enabled: () => opts.enabled ?? true,
    mountSlashBlock: opts.component
      ? (target, model) => {
          const c = mount(AiSlashBlock, { target, props: { model } });
          return () => void unmount(c);
        }
      : undefined,
  };
  return { host, runs, notices, last: () => runs[runs.length - 1] };
}

function make(doc: string, host: AiSlashHost | null, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const changes: string[] = [];
  const ed = new MarkdownEditor(parent, {
    doc,
    mode: "rich",
    spellcheck: false,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: (t) => void changes.push(t),
    onOpenLink: () => {},
    onSelection: () => {},
    onCommentClick: () => {},
    ai: host,
    ...extra,
  });
  editors.push(ed);
  return { ed, changes };
}

/** Frappe d'un texte au curseur, caractère par caractère (comme le clavier). */
function type(ed: MarkdownEditor, text: string) {
  for (const ch of text) {
    const at = ed.view.state.selection.main.head;
    ed.view.dispatch({ changes: { from: at, insert: ch }, selection: { anchor: at + 1 }, userEvent: "input.type" });
  }
}
const cursorAt = (ed: MarkdownEditor, pos: number) => ed.view.dispatch({ selection: { anchor: pos } });
const key = (ed: MarkdownEditor, k: string) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
  ed.view.contentDOM.dispatchEvent(e);
  return e.defaultPrevented;
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("menu « / » : ouverture", () => {
  it("s'ouvre en début de ligne ; la frappe continue de filtrer", () => {
    const { ed } = make("Titre\n\n", fakeHost().host);
    cursorAt(ed, 7);
    type(ed, "/");
    expect(slashMenu(ed.view.state)?.items.map((i) => i.kind)).toEqual(["summarize", "continue", "plan", "write", "chart", "table"]);
    type(ed, "rés");
    expect(ed.lfText).toBe("Titre\n\n/rés"); // jamais bloquée
    expect(slashMenu(ed.view.state)?.items.map((i) => i.kind)).toEqual(["summarize"]);
  });

  it("s'ouvre après un blanc, pas collé à un mot (URL, date 1/2, chemin)", () => {
    const { ed } = make("Le 1", fakeHost().host);
    cursorAt(ed, 4);
    type(ed, "/2");
    expect(slashMenu(ed.view.state)).toBeNull();
    type(ed, " /");
    expect(slashMenu(ed.view.state)).not.toBeNull();
  });

  it("jamais dans un bloc de code, un Mermaid, un tableau, un lien", () => {
    const docs: [string, string][] = [
      ["```js\nlet a = 1\n\n```\n", "let a = 1\n"],
      ["```mermaid\npie\n\n```\n", "pie\n"],
      ["| a | b |\n| --- | --- |\n| 1 |  |\n", "| 1 | "],
      ["Voir [le site ](x) ici\n", "[le site "],
    ];
    for (const [doc, after] of docs) {
      const { ed } = make(doc, fakeHost().host);
      cursorAt(ed, doc.indexOf(after) + after.length);
      type(ed, "/");
      expect(slashMenu(ed.view.state), doc).toBeNull();
    }
  });

  it("ni en mode Markdown, ni en lecture seule, ni assistant désactivé, ni sans hôte", () => {
    for (const [host, extra] of [
      [fakeHost().host, { mode: "markdown" as const }],
      [fakeHost().host, { readOnly: true }],
      [fakeHost({ enabled: false }).host, {}],
      [null, {}],
    ] as const) {
      const { ed } = make("\n", host, extra);
      cursorAt(ed, 0);
      if (!("readOnly" in extra)) type(ed, "/");
      else expect(slashAllowedAt(ed.view.state, 0)).toBe(false);
      expect(slashMenu(ed.view.state)).toBeNull();
    }
  });
});

describe("menu « / » : fermeture", () => {
  it("Espace juste après le « / » : texte ordinaire ; une Espace plus loin est permise", () => {
    const { ed } = make("", fakeHost().host);
    type(ed, "/ ");
    expect(slashMenu(ed.view.state)).toBeNull();
    expect(ed.lfText).toBe("/ ");
    type(ed, "\n/continuer l");
    expect(slashMenu(ed.view.state)?.items.map((i) => i.kind)).toEqual(["continue"]);
  });

  it("aucune entrée ne correspond : fermé, et ne se rouvre pas avec la suite", () => {
    const { ed } = make("", fakeHost().host);
    type(ed, "/zz");
    expect(slashMenu(ed.view.state)).toBeNull();
    type(ed, "r");
    expect(slashMenu(ed.view.state)).toBeNull();
    expect(ed.lfText).toBe("/zzr");
  });

  it("Échap ferme le menu sans toucher au texte", () => {
    const { ed, changes } = make("", fakeHost().host);
    type(ed, "/r");
    expect(key(ed, "Escape")).toBe(true);
    expect(slashMenu(ed.view.state)).toBeNull();
    expect(ed.lfText).toBe("/r");
    expect(changes.at(-1)).toBe("/r");
  });

  it("curseur sorti de la saisie : fermé", () => {
    const { ed } = make("abc\n", fakeHost().host);
    cursorAt(ed, 4);
    type(ed, "/");
    cursorAt(ed, 1);
    expect(slashMenu(ed.view.state)).toBeNull();
  });

  it("↑ ↓ changent l'entrée choisie ; Entrée ouvre le bloc", async () => {
    const f = fakeHost();
    const { ed } = make("", f.host);
    type(ed, "/");
    key(ed, "ArrowDown");
    expect(slashMenu(ed.view.state)?.selected).toBe(1);
    key(ed, "ArrowUp");
    key(ed, "ArrowUp");
    expect(slashMenu(ed.view.state)?.selected).toBe(SLASH_ITEMS.length - 1);
    key(ed, "ArrowDown");
    key(ed, "ArrowDown");
    expect(key(ed, "Enter")).toBe(true);
    expect(slashMenu(ed.view.state)).toBeNull();
    expect(slashSession(ed.view.state)?.kind).toBe("continue");
    expect(ed.lfText).toBe("/"); // pas de saut de ligne tapé
    await tick();
    expect(f.last().req.action).toBe("continue");
  });
});

const DOC = "Intro de la note.\n\n";

async function openContinue(f = fakeHost()) {
  const r = make(DOC, f.host);
  cursorAt(r.ed, DOC.length);
  type(r.ed, "/cont");
  key(r.ed, "Enter");
  await tick();
  return { ...r, f };
}

describe("bloc d'aperçu", () => {
  it("demande : texte avant/après sans la saisie « /… » ; document intact pendant le flux", async () => {
    const { ed, changes, f } = await openContinue();
    const before = changes.length;
    const { req } = f.last();
    expect(req).toMatchObject({ action: "continue", pageId: "p1", noteText: DOC, before: DOC, after: "", cursor: DOC.length, instruction: null });
    f.last().h.onDelta?.("Suite", "Suite");
    f.last().h.onDelta?.(" du texte.", "Suite du texte.");
    expect(slashSession(ed.view.state)).toMatchObject({ status: "streaming", text: "Suite du texte." });
    expect(ed.lfText).toBe(DOC + "/cont");
    expect(changes.length).toBe(before);
    // La saisie est masquée, le bloc affiché.
    expect(ed.view.dom.querySelector('[data-testid="ai-slash-widget"]')).not.toBeNull();
    expect(ed.view.contentDOM.textContent).not.toContain("/cont");
  });

  it("Garder : remplace « /… » en UNE étape d'annulation", async () => {
    const { ed, f } = await openContinue();
    f.last().h.onDone?.("Suite du texte.");
    expect(ed.aiSlash?.status).toBe("done");
    expect(ed.view.state.field).toBeTruthy();
    const ctl = ed.aiSlash!.model;
    ctl.keep();
    expect(ed.lfText).toBe(DOC + "Suite du texte.");
    expect(ed.aiSlash).toBeNull();
    undo(ed.view);
    expect(ed.lfText).toBe(DOC + "/cont");
  });

  it("Abandonner et Échap : document identique à l'octet, demande annulée", async () => {
    const { ed, f } = await openContinue();
    f.last().h.onDelta?.("x", "x");
    ed.aiSlash!.model.discard();
    expect(f.last().cancel).toHaveBeenCalled();
    expect(ed.lfText).toBe(DOC + "/cont");
    expect(ed.aiSlash).toBeNull();

    const g = await openContinue();
    expect(key(g.ed, "Escape")).toBe(true);
    expect(g.ed.aiSlash).toBeNull();
    expect(g.ed.lfText).toBe(DOC + "/cont");
  });

  it("Réessayer : nouvelle demande, l'ancienne est ignorée", async () => {
    const { ed, f } = await openContinue();
    const first = f.last();
    first.h.onDone?.("Un.");
    ed.aiSlash!.model.retry();
    await tick();
    expect(f.runs.length).toBe(2);
    first.h.onDelta?.("périmé", "périmé");
    expect(ed.aiSlash).toMatchObject({ status: "pending", text: "" });
    f.last().h.onDone?.("Deux.");
    expect(ed.aiSlash?.text).toBe("Deux.");
  });

  it("Stop : la réponse partielle reste proposée", async () => {
    const { ed, f } = await openContinue();
    f.last().h.onDelta?.("Début", "Début");
    ed.aiSlash!.model.stop();
    expect(f.last().cancel).toHaveBeenCalled();
    expect(ed.aiSlash).toMatchObject({ status: "done", text: "Début" });
  });

  it("erreur : affichée dans le bloc, Réessayer possible, rien d'écrit", async () => {
    const { ed, f } = await openContinue();
    f.last().h.onError?.({ code: "timeout", message: "Trop long." }, "");
    expect(ed.aiSlash).toMatchObject({ status: "error", error: "Trop long." });
    expect(ed.aiSlash!.model.get().canKeep).toBe(false);
    expect(ed.lfText).toBe(DOC + "/cont");
  });

  it("consentement refusé : bloc fermé, aucune demande", async () => {
    const { ed, f } = await openContinue(fakeHost({ consent: false }));
    expect(f.runs.length).toBe(0);
    expect(ed.aiSlash).toBeNull();
    expect(ed.lfText).toBe(DOC + "/cont");
  });

  it("saisie masquée modifiée ailleurs (annuler) : arrêt propre", async () => {
    const { ed, f } = await openContinue();
    ed.view.dispatch({ changes: { from: DOC.length + 1, to: DOC.length + 3 } });
    expect(ed.aiSlash).toBeNull();
    expect(f.last().cancel).toHaveBeenCalled();
    expect(f.notices.at(-1)?.[1]).toMatch(/Génération arrêtée/);
  });

  it("frappe ailleurs : le bloc suit, Garder vise toujours la saisie", async () => {
    const { ed, f } = await openContinue();
    ed.view.dispatch({ changes: { from: 0, insert: "AA " }, userEvent: "input.type" });
    f.last().h.onDone?.("Suite.");
    ed.aiSlash!.model.keep();
    expect(ed.lfText).toBe("AA " + DOC + "Suite.");
  });

  it("« Transformer en plan » : action write avec la consigne préréglée ; réponse en bloc", async () => {
    const f = fakeHost();
    const { ed } = make("Para A\n", f.host);
    cursorAt(ed, 7);
    type(ed, "/plan");
    key(ed, "Enter");
    await tick();
    expect(f.last().req).toMatchObject({ action: "write", instruction: PLAN_INSTRUCTION });
    f.last().h.onDone?.("# Plan\n\n- A");
    ed.aiSlash!.model.keep();
    expect(ed.lfText).toBe("Para A\n\n# Plan\n\n- A");
  });

  it("consigne libre : rien n'est envoyé avant la consigne", async () => {
    const f = fakeHost();
    const { ed } = make("", f.host);
    type(ed, "/demander");
    key(ed, "Enter");
    await tick();
    expect(ed.aiSlash?.status).toBe("prompt");
    expect(f.runs.length).toBe(0);
    ed.aiSlash!.model.submit("  ");
    expect(f.runs.length).toBe(0);
    ed.aiSlash!.model.submit("Un haïku");
    await tick();
    expect(f.last().req).toMatchObject({ action: "write", instruction: "Un haïku", noteText: "" });
  });

  it("passage en mode Markdown : bloc abandonné (message)", async () => {
    const { ed, f } = await openContinue();
    ed.setOptions({ doc: "", mode: "markdown", spellcheck: false, lang: "fr-FR", defaultEol: "\n", onChange: () => {}, onOpenLink: () => {}, onSelection: () => {}, onCommentClick: () => {}, ai: f.host });
    expect(ed.aiSlash).toBeNull();
    expect(f.notices.at(-1)).toEqual(["info", "Suggestion abandonnée."]);
    expect(ed.lfText).toBe(DOC + "/cont");
  });

  it("aiAbort (changement de page) : demande annulée, « Suggestion abandonnée »", async () => {
    const { ed, f } = await openContinue();
    ed.aiAbort();
    expect(f.last().cancel).toHaveBeenCalled();
    expect(f.notices.at(-1)).toEqual(["info", "Suggestion abandonnée."]);
  });

  it("snapshot : jamais de bloc dans la mémoire d'onglet", async () => {
    const { ed } = await openContinue();
    const snap = ed.snapshot();
    expect(slashSession(snap.state)).toBeNull();
  });
});

describe("« Écrire avec l'IA » en fin de note", () => {
  it("ouvre le bloc avec consigne à la fin ; Garder ajoute un bloc séparé", async () => {
    const f = fakeHost();
    const { ed } = make("Dernière ligne", f.host);
    expect(ed.aiWriteAtEnd()).toBe(true);
    expect(ed.aiSlash).toMatchObject({ status: "prompt", origin: "end", from: 14, to: 14 });
    ed.aiSlash!.model.submit("Une conclusion");
    await tick();
    expect(f.last().req).toMatchObject({ action: "write", before: "Dernière ligne", after: "", instruction: "Une conclusion" });
    f.last().h.onDone?.("Conclusion.");
    ed.aiSlash!.model.keep();
    expect(ed.lfText).toBe("Dernière ligne\n\nConclusion.");
    undo(ed.view);
    expect(ed.lfText).toBe("Dernière ligne");
  });

  it("mode Markdown ou lecture seule : refusé", () => {
    expect(make("x", fakeHost().host, { mode: "markdown" }).ed.aiWriteAtEnd()).toBe(false);
    expect(make("x", fakeHost().host, { readOnly: true }).ed.aiWriteAtEnd()).toBe(false);
  });
});

describe("AiSlashBlock (composant)", () => {
  it("orbe, flux, puis Garder / Réessayer / Abandonner ; Échap abandonne", async () => {
    const f = fakeHost({ component: true });
    const { ed } = make(DOC, f.host);
    cursorAt(ed, DOC.length);
    type(ed, "/cont");
    key(ed, "Enter");
    await tick();
    flushSync();
    const q = (id: string) => ed.view.dom.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    expect(q("ai-slash-block")?.dataset.status).toBe("pending");
    expect(q("ai-slash-stop")).not.toBeNull();
    expect(q("ai-slash-block")?.querySelector('[role="img"]')).not.toBeNull(); // orbe
    f.last().h.onDelta?.("Suite", "Suite");
    flushSync();
    expect(q("ai-slash-out")?.textContent).toBe("Suite");
    f.last().h.onDone?.("Suite.");
    flushSync();
    expect(q("ai-slash-status")?.textContent).toBe("Suggestion prête");
    expect(q("ai-slash-keep")).not.toBeNull();
    expect(q("ai-slash-retry")).not.toBeNull();
    q("ai-slash-block")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(ed.aiSlash).toBeNull();
    expect(ed.lfText).toBe(DOC + "/cont");
  });

  it("consigne : champ, Écrire envoie ; Garder par le bouton", async () => {
    const f = fakeHost({ component: true });
    const { ed } = make("", f.host);
    ed.aiWriteAtEnd();
    flushSync();
    const q = (id: string) => ed.view.dom.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const input = q("ai-slash-input") as HTMLInputElement;
    input.value = "Liste";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    q("ai-slash-submit")!.click();
    await tick();
    expect(f.last().req.instruction).toBe("Liste");
    f.last().h.onDone?.("- a\n- b");
    flushSync();
    q("ai-slash-keep")!.click();
    expect(ed.lfText).toBe("- a\n- b");
  });
});

describe("utilitaires", () => {
  it("insertionFor : lignes vides autour d'un bloc, en ligne sinon", () => {
    const st = EditorState.create({ doc: "A\n/x\nB" });
    expect(insertionFor(st, 2, 4, "L1\nL2", false)).toEqual({ from: 2, to: 4, insert: "\nL1\nL2\n" });
    const st2 = EditorState.create({ doc: "Texte /x fin" });
    expect(insertionFor(st2, 6, 8, "suite", false).insert).toBe("suite");
    expect(insertionFor(st2, 6, 8, "a\nb", false).insert).toBe("\n\na\nb\n\n");
  });

  it("extractMermaid : seulement le bloc, null sans bloc", () => {
    expect(extractMermaid('Voici :\n```mermaid\nxychart-beta\n  bar [1, 2]\n```\nFin')).toBe("```mermaid\nxychart-beta\n  bar [1, 2]\n```");
    expect(extractMermaid("Pas de données chiffrées.")).toBeNull();
  });
});

describe("menu « / » : disponibilité connue après la frappe (état du CLI lu en différé)", () => {
  /** Hôte dont la disponibilité n'est connue qu'à la fin d'une lecture simulée. */
  function pendingHost() {
    let available = false;
    let resolve: () => void = () => {};
    let waits = 0;
    let read: Promise<void> | null = new Promise<void>((r) => (resolve = r));
    const { host } = fakeHost();
    host.enabled = () => available;
    host.whenAvailable = () => {
      waits++;
      return read;
    };
    return {
      host,
      waits: () => waits,
      finish(ok: boolean) {
        available = ok;
        read = null;
        resolve();
      },
    };
  }

  it("« / » tapé avant la fin de la lecture : menu ouvert à la fin si l'assistant est disponible", async () => {
    const p = pendingHost();
    const { ed } = make("Titre\n\n", p.host);
    cursorAt(ed, 7);
    type(ed, "/");
    expect(slashMenu(ed.view.state)).toBeNull();
    expect(p.waits()).toBe(1);
    type(ed, "rés"); // la requête tapée entre-temps filtre le menu rouvert
    p.finish(true);
    await tick();
    expect(slashMenu(ed.view.state)?.items.map((i) => i.kind)).toEqual(["summarize"]);
  });

  it("assistant indisponible à la fin de la lecture : pas de menu", async () => {
    const p = pendingHost();
    const { ed } = make("Titre\n\n", p.host);
    cursorAt(ed, 7);
    type(ed, "/");
    p.finish(false);
    await tick();
    expect(slashMenu(ed.view.state)).toBeNull();
  });

  it("« / » effacé ou texte modifié avant lui pendant la lecture : pas de menu", async () => {
    const p = pendingHost();
    const { ed } = make("Titre\n\n", p.host);
    cursorAt(ed, 7);
    type(ed, "/");
    ed.view.dispatch({ changes: { from: 7, to: 8 } }); // « / » effacé
    p.finish(true);
    await tick();
    expect(slashMenu(ed.view.state)).toBeNull();

    const q = pendingHost();
    const { ed: ed2 } = make("Titre\n\n", q.host);
    cursorAt(ed2, 7);
    type(ed2, "/");
    ed2.view.dispatch({ changes: { from: 0, insert: "Un " } }); // texte inséré avant
    q.finish(true);
    await tick();
    expect(slashMenu(ed2.view.state)).toBeNull();
  });

  it("rien à attendre (`whenAvailable` → null) : pas de nouvelle attente, rien ne s'ouvre", async () => {
    const { host } = fakeHost({ enabled: false });
    let waits = 0;
    host.whenAvailable = () => {
      waits++;
      return null;
    };
    const { ed } = make("Titre\n\n", host);
    cursorAt(ed, 7);
    type(ed, "/");
    await tick();
    expect(waits).toBe(1);
    expect(slashMenu(ed.view.state)).toBeNull();
  });
});
