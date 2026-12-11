// @vitest-environment jsdom
// Lot 8 : panneau Assistant (AiPanel + sous-composants), dialogue de
// consentement, Ctrl+J et règles de largeur. Commandes `ai_*` et événement
// `ai-stream` simulés : aucun IPC, aucun appel à l'IA.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import type { AiStream, AiStreamEvent } from "$bindings";
import AiPanel, {
  AI_PANEL_MIN,
  AI_PANEL_W,
  aiPanelWidth,
  aiShortcut,
  commentsFit,
  toggleLabel,
  orbStateOf,
  panelFocus,
  shellWidthBeside,
} from "../../components/ai/AiPanel.svelte";
import AiConsent from "../../components/ai/AiConsent.svelte";
import tabBarSrc from "../../components/TabBar.svelte?raw";
import appSrc from "../../App.svelte?raw";
import { ai } from "../ai/service.svelte";
import { MIN_ZONE_PX, ZONE_GAP } from "../layout";
import { SIDEBAR_SPINE } from "../sidebarResize.svelte";

// Même contournement que ai-orb.test.ts : version « browser » de Svelte (mount).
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

const W = "11111111-1111-4111-8111-111111111111";
const PAGE = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";

const ipc = vi.hoisted(() => ({
  listeners: [] as ((e: { payload: unknown }) => void)[],
  starts: [] as { W: string; request: Record<string, unknown> }[],
  cancels: [] as string[],
  status: null as unknown,
}));

// Écrivain des réglages (`app.updateSettings`, posé par `app.init` via
// `ai.setWriter`) : remplacé ici par un faux qui note les écritures et renvoie
// les réglages « enregistrés ».
const settingsWrites: Record<string, unknown>[] = [];
let savedSettings: Record<string, unknown> = {};

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      aiStatus: () => Promise.resolve(ipc.status ? { status: "ok", data: ipc.status } : { status: "error", error: { kind: "io", message: "x" } }),
      aiStart: (w: string, request: Record<string, unknown>) => {
        ipc.starts.push({ W: w, request });
        return Promise.resolve({ status: "ok", data: { status: "started" } });
      },
      aiCancel: (id: string) => {
        ipc.cancels.push(id);
        return Promise.resolve({ status: "ok", data: true });
      },
    },
    events: {
      ...real.events,
      aiStream: {
        listen: (cb: (e: { payload: unknown }) => void) => {
          ipc.listeners.push(cb);
          return Promise.resolve(() => {
            ipc.listeners = ipc.listeners.filter((l) => l !== cb);
          });
        },
      },
    },
  };
});

const tick = () => new Promise((r) => setTimeout(r, 0));

function emit(requestId: string, event: AiStreamEvent) {
  const p: AiStream = { workspaceId: W, requestId, event };
  for (const l of ipc.listeners) l({ payload: p });
  ai.flush();
  flushSync();
}

let cleanup: (() => void)[] = [];

function editor(readOnly = false) {
  const inserted: string[] = [];
  const api = {
    getText: () => "Texte de la note",
    getCursor: () => 3,
    insertAtCursor: (t: string) => (readOnly ? false : (inserted.push(t), true)),
    isReadOnly: () => readOnly,
  };
  cleanup.push(ai.registerEditor("g1", PAGE, api, W));
  return inserted;
}

const TITLES: Record<string, string> = { [PAGE]: "Ma note", [OTHER]: "Autre note" };

function panel(modal = { open: false }) {
  const opened: string[] = [];
  const cmp = mount(AiPanel, {
    target: document.body,
    props: { onOpenPage: (id: string) => opened.push(id), modalOpen: () => modal.open, pageTitle: (id: string) => TITLES[id] },
  });
  cleanup.push(() => unmount(cmp));
  flushSync();
  return { opened };
}

const $ = <T extends Element = HTMLElement>(sel: string) => document.body.querySelector<T>(sel);
const byTest = <T extends Element = HTMLElement>(id: string) => $<T>(`[data-testid="${id}"]`);

function type(text: string) {
  const ta = byTest<HTMLTextAreaElement>("ai-input")!;
  ta.value = text;
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}
function press(el: Element, key: string, init: KeyboardEventInit = {}) {
  el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  flushSync();
}
function click(el: Element | null) {
  (el as HTMLElement).click();
  flushSync();
}
const lastRequestId = () => ipc.starts[ipc.starts.length - 1].request.requestId as string;

beforeEach(async () => {
  ipc.listeners = [];
  ipc.starts = [];
  ipc.cancels = [];
  ipc.status = null;
  localStorage.clear();
  ai.dispose();
  savedSettings = { aiEnabled: true, aiConsent: false };
  ai.setWriter((patch) => {
    settingsWrites.push(patch);
    savedSettings = { ...savedSettings, ...patch };
    return Promise.resolve({ ...savedSettings });
  });
  await ai.updatePrefs({ enabled: true });
  await ai.init();
  ai.setWorkspace(null);
  ai.setWorkspace(W);
  ai.conversations = {};
  ai.scope = "note";
  ai.quota = null;
  ai.cli = "unknown";
  ai.cliMessage = null;
  ai.phase = "idle";
  await ai.acceptConsent();
  settingsWrites.length = 0;
  panelFocus.next = false;
});

afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  ai.dispose();
  document.body.innerHTML = "";
});

describe("panneau : état vide", () => {
  it("grande orbe, titre, suggestions, statut « Prêt », portée « Cette note »", () => {
    panel();
    expect(byTest("ai-panel")?.getAttribute("aria-label")).toBe("Assistant");
    expect(byTest("ai-status")?.textContent).toBe("Prêt");
    expect(document.body.textContent).toContain("Interrogez vos notes");
    expect(document.body.querySelectorAll(".chip")).toHaveLength(4);
    const orb = $(".aipane [role='img']");
    expect(orb?.getAttribute("style") ?? "").toContain("--sz: 148px");
    const seg = byTest("ai-scope")!.querySelectorAll("button");
    expect([...seg].map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([
      ["Cette note", "true"],
      ["Tout l'espace", "false"],
    ]);
    expect(byTest("ai-send")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("suggestion « Retrouver dans mes notes » ⇒ question envoyée en portée espace", async () => {
    editor();
    panel();
    const chip = [...document.body.querySelectorAll(".chip")].find((b) => b.textContent === "Retrouver dans mes notes")!;
    click(chip);
    await tick();
    expect(ipc.starts).toHaveLength(1);
    expect(ipc.starts[0].request).toMatchObject({ action: "chat", scope: "workspace", pageId: PAGE });
    expect(ai.scope).toBe("workspace");
    // Le bouton disparu, le focus revient au champ (Échap reste utilisable).
    expect(document.activeElement).toBe(byTest("ai-input"));
  });
});

describe("question, flux, Stop", () => {
  it("Entrée envoie ; Envoyer devient Stop ; texte rendu en flux ; orbe réduite à 64 px", async () => {
    editor();
    panel();
    type("Résume");
    press(byTest("ai-input")!, "Enter");
    await tick();
    expect(ipc.starts).toHaveLength(1);
    expect(ipc.starts[0].request).toMatchObject({ question: "Résume", noteText: "Texte de la note", cursor: 3 });
    expect(byTest<HTMLTextAreaElement>("ai-input")!.value).toBe("");
    expect(byTest("ai-stop")).not.toBeNull();
    expect(byTest("ai-send")).toBeNull();
    expect(byTest("ai-user-msg")?.textContent).toBe("Résume");
    expect($(".aipane [role='img']")?.getAttribute("style") ?? "").toContain("--sz: 64px");

    const id = lastRequestId();
    emit(id, { type: "status", phase: "writing" });
    emit(id, { type: "delta", text: "**Bon**jour\n\n- un" });
    expect(byTest("ai-status")?.textContent).toBe("Rédaction…");
    const ans = byTest("ai-answer")!;
    expect(ans.querySelector("strong")?.textContent).toBe("Bon");
    expect(ans.querySelector("li")?.textContent).toBe("un");
    expect(ans.querySelector(".caret")).not.toBeNull();
    emit(id, { type: "delta", text: "\n- deux" });
    expect([...ans.querySelectorAll("li")].map((l) => l.textContent)).toEqual(["un", "deux"]);
    emit(id, { type: "done" });
    expect(byTest("ai-status")?.textContent).toBe("Terminé");
    expect(byTest("ai-send")).not.toBeNull();
    expect(ans.querySelector(".caret")).toBeNull();
    expect(byTest("ai-insert")).not.toBeNull();
  });

  it("bouton Stop ⇒ ai_cancel, réponse interrompue", async () => {
    editor();
    panel();
    type("Q");
    click(byTest("ai-send"));
    await tick();
    const id = lastRequestId();
    emit(id, { type: "delta", text: "début" });
    click(byTest("ai-stop"));
    expect(ipc.cancels).toEqual([id]);
    expect(byTest("ai-cancelled")?.textContent).toBe("Réponse interrompue.");
    expect(byTest("ai-answer")?.textContent).toContain("début");
    expect(byTest("ai-send")).not.toBeNull();
  });

  it("Échap dans le panneau ⇒ arrêt ; sans réponse en cours, Échap ne fait rien", async () => {
    editor();
    panel();
    press(byTest("ai-input")!, "Escape");
    expect(ipc.cancels).toHaveLength(0);
    type("Q");
    press(byTest("ai-input")!, "Enter");
    await tick();
    press(byTest("ai-input")!, "Escape");
    expect(ipc.cancels).toEqual([lastRequestId()]);
    expect(ai.busy).toBe(false);
  });

  it("Échap avec le focus hors du panneau (body) ⇒ arrêt ; pas sous un dialogue ni si la touche est déjà prise", async () => {
    editor();
    const modal = { open: false };
    panel(modal);
    type("Q");
    press(byTest("ai-input")!, "Enter");
    await tick();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    // Dialogue ouvert : Échap lui revient.
    modal.open = true;
    press(document.body, "Escape");
    expect(ipc.cancels).toHaveLength(0);
    modal.open = false;
    // Touche déjà prise par un autre composant (éditeur, menu).
    const taken = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    taken.preventDefault();
    document.body.dispatchEvent(taken);
    expect(ipc.cancels).toHaveLength(0);
    press(document.body, "Escape");
    expect(ipc.cancels).toEqual([lastRequestId()]);
  });

  it("lecteurs d'écran : aria-busy pendant le flux, annonce polie du texte à la fin seulement", async () => {
    editor();
    panel();
    type("Q");
    press(byTest("ai-input")!, "Enter");
    await tick();
    const id = lastRequestId();
    emit(id, { type: "delta", text: "**Bon**jour" });
    const ans = byTest("ai-answer")!;
    expect(ans.getAttribute("aria-busy")).toBe("true");
    const live = byTest("ai-announce")!;
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.textContent).toBe("");
    emit(id, { type: "done" });
    expect(ans.getAttribute("aria-busy")).toBe("false");
    expect(live.textContent).toBe("Bonjour");
  });

  it("Maj+Entrée ne part pas", async () => {
    editor();
    panel();
    type("Q");
    press(byTest("ai-input")!, "Enter", { shiftKey: true });
    await tick();
    expect(ipc.starts).toHaveLength(0);
  });

  it("aucune note ouverte ⇒ message local, question gardée dans le champ", async () => {
    panel();
    type("Q");
    click(byTest("ai-send"));
    await tick();
    expect(ipc.starts).toHaveLength(0);
    expect(byTest("ai-local-error")?.textContent).toBe("Ouvrez une note pour interroger l'assistant.");
    expect(byTest<HTMLTextAreaElement>("ai-input")!.value).toBe("Q");
  });

  it("Nouvelle conversation ⇒ liste vidée, retour à l'état vide", async () => {
    editor();
    panel();
    type("Q");
    click(byTest("ai-send"));
    await tick();
    emit(lastRequestId(), { type: "done" });
    click(byTest("ai-new"));
    expect(byTest("ai-answer")).toBeNull();
    expect(document.body.textContent).toContain("Interrogez vos notes");
  });

  it("Fermer ⇒ panneau fermé et demande annulée", async () => {
    editor();
    ai.openPanel();
    panel();
    type("Q");
    click(byTest("ai-send"));
    await tick();
    click(byTest("ai-close"));
    expect(ai.open).toBe(false);
    expect(ipc.cancels).toEqual([lastRequestId()]);
  });
});

describe("insertion et copie", () => {
  it("« Insérer dans la note » ⇒ texte au curseur, citations retirées, HTML neutralisé", async () => {
    const inserted = editor();
    panel();
    ai.scope = "workspace";
    type("Q");
    click(byTest("ai-send"));
    await tick();
    const id = lastRequestId();
    emit(id, { type: "sources", sources: [{ n: 1, pageId: OTHER, title: "Autre" }] });
    emit(id, { type: "delta", text: "Voir **ceci** [1] <img onerror=x>" });
    emit(id, { type: "done" });
    click(byTest("ai-insert"));
    expect(inserted).toEqual(["Voir **ceci** \\<img onerror=x>"]);
    expect(document.body.textContent).toContain("Inséré dans la note.");
  });

  it("images distantes : gardées si déjà dans la note cible, sinon changées en lien", async () => {
    const inserted: string[] = [];
    cleanup.push(
      ai.registerEditor(
        "g1",
        PAGE,
        { getText: () => "Logo ![l](https://ex.org/logo.png)", insertAtCursor: (t: string) => (inserted.push(t), true) },
        W,
      ),
    );
    panel();
    type("Q");
    click(byTest("ai-send"));
    await tick();
    emit(lastRequestId(), { type: "delta", text: "![l](https://ex.org/logo.png) ![p](https://evil.example/p.png)" });
    emit(lastRequestId(), { type: "done" });
    click(byTest("ai-insert"));
    expect(inserted).toEqual(["![l](https://ex.org/logo.png) [p](https://evil.example/p.png)"]);
  });

  it("éditeur actif sur une autre page que la question ⇒ cible nommée, confirmation demandée", async () => {
    const inserted = editor();
    panel();
    type("Q");
    click(byTest("ai-send"));
    await tick();
    emit(lastRequestId(), { type: "delta", text: "R" });
    emit(lastRequestId(), { type: "done" });
    // L'utilisateur passe dans une autre note (même espace) avant d'insérer.
    const other: string[] = [];
    cleanup.push(
      ai.registerEditor("g2", OTHER, { getText: () => "", insertAtCursor: (t: string) => (other.push(t), true) }, W),
    );
    click(byTest("ai-insert"));
    expect(other).toEqual([]);
    expect(byTest("ai-insert-confirm")?.textContent).toContain("« Autre note »");
    click(byTest("ai-insert-cancel"));
    expect(byTest("ai-insert-confirm")).toBeNull();
    expect(other).toEqual([]);
    click(byTest("ai-insert"));
    expect(byTest("ai-insert-ok")?.textContent).toBe("Insérer dans « Autre note »");
    click(byTest("ai-insert-ok"));
    expect(other).toEqual(["R"]);
    expect(inserted).toEqual([]);
  });

  it("après insertion, le focus revient au dernier éditeur actif", async () => {
    const inserted = editor();
    // Éditeur (hors panneau) qui a eu le focus avant le panneau.
    const cm = document.createElement("div");
    cm.className = "cm-editor";
    const content = document.createElement("div");
    content.tabIndex = 0;
    cm.appendChild(content);
    document.body.appendChild(cm);
    panel();
    content.focus();
    type("Q");
    byTest("ai-input")!.focus();
    press(byTest("ai-input")!, "Enter");
    await tick();
    emit(lastRequestId(), { type: "delta", text: "R" });
    emit(lastRequestId(), { type: "done" });
    click(byTest("ai-insert"));
    expect(inserted).toEqual(["R"]);
    expect(document.activeElement).toBe(content);
  });

  it("éditeur en lecture seule ⇒ refus affiché, rien d'inséré", async () => {
    const inserted = editor(true);
    panel();
    type("Q");
    click(byTest("ai-send"));
    await tick();
    emit(lastRequestId(), { type: "delta", text: "R" });
    emit(lastRequestId(), { type: "done" });
    click(byTest("ai-insert"));
    expect(inserted).toEqual([]);
    expect(document.body.textContent).toContain("Aucune note modifiable ouverte");
  });

  it("« Copier » ⇒ presse-papiers, libellé « Copié »", async () => {
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (t: string) => (writes.push(t), Promise.resolve()) } });
    editor();
    panel();
    type("Q");
    click(byTest("ai-send"));
    await tick();
    emit(lastRequestId(), { type: "delta", text: "Réponse" });
    emit(lastRequestId(), { type: "done" });
    click(byTest("ai-copy"));
    await tick();
    flushSync();
    expect(writes).toEqual(["Réponse"]);
    expect(byTest("ai-copy")?.textContent).toBe("Copié");
  });
});

describe("sources (portée « Tout l'espace »)", () => {
  it("puces « Lecture… » puis « Sources lues : », citation et source cliquables ⇒ page ouverte", async () => {
    editor();
    const { opened } = panel();
    click(byTest("ai-scope")!.querySelectorAll("button")[1]);
    expect(ai.scope).toBe("workspace");
    type("Qu'ai-je écrit ?");
    click(byTest("ai-send"));
    await tick();
    expect(ipc.starts[0].request.scope).toBe("workspace");
    const id = lastRequestId();
    emit(id, { type: "status", phase: "reading" });
    expect(byTest("ai-reads")?.textContent).toContain("Lecture…");
    expect(byTest("ai-status")?.textContent).toBe("Lecture de vos notes…");
    emit(id, { type: "sources", sources: [{ n: 1, pageId: OTHER, title: "Réunion" }, { n: 2, pageId: PAGE, title: "Ici" }] });
    emit(id, { type: "delta", text: "Vous en parlez [1]." });
    const reads = byTest("ai-reads")!;
    expect(reads.textContent).toContain("Sources lues :");
    expect([...reads.querySelectorAll(".rchip")].map((c) => c.textContent)).toEqual(["Réunion", "Ici"]);
    // Citation dans le texte.
    click(byTest("ai-answer")!.querySelector(".ai-cite"));
    expect(opened).toEqual([OTHER]);
    emit(id, { type: "done" });
    // Sources citées seulement (la 2 n'est pas citée).
    const srcs = byTest("ai-sources")!.querySelectorAll("button");
    expect(srcs).toHaveLength(1);
    click(srcs[0]);
    expect(opened).toEqual([OTHER, OTHER]);
  });
});

describe("états du CLI, erreurs, quota", () => {
  it("cliMissing renvoyé par ai_start ⇒ bandeau, statut « Indisponible », envoi bloqué", async () => {
    editor();
    panel();
    type("Q");
    click(byTest("ai-send"));
    await tick();
    emit(lastRequestId(), { type: "error", error: { code: "cliMissing", message: "Claude Code est introuvable." } });
    expect(byTest("ai-error")?.dataset.code).toBe("cliMissing");
    expect(byTest("ai-cli")?.textContent).toBe("Claude Code est introuvable.");
    // Bandeau hors de la zone qui défile : reste visible quelle que soit la position du fil.
    expect(byTest("ai-cli")?.closest(".scroll")).toBeNull();
    expect(byTest("ai-cli")?.nextElementSibling?.contains(byTest("ai-input"))).toBe(true);
    expect(byTest("ai-status")?.textContent).toBe("Indisponible");
    const ta = byTest<HTMLTextAreaElement>("ai-input")!;
    expect(ta.disabled).toBe(true);
    expect(ta.placeholder).toBe("Assistant indisponible…");
    type("Encore");
    expect(byTest("ai-send")?.getAttribute("aria-disabled")).toBe("true");
    click(byTest("ai-send"));
    await tick();
    expect(ipc.starts).toHaveLength(1);
    expect(toggleLabel(ai.phase, ai.cli)).toBe("Assistant — Indisponible");
  });

  it("non connecté ⇒ bandeau, nouvel essai possible", async () => {
    editor();
    panel();
    type("Q");
    click(byTest("ai-send"));
    await tick();
    emit(lastRequestId(), { type: "error", error: { code: "notLoggedIn", message: "Connectez Claude Code." } });
    expect(byTest("ai-cli")?.dataset.cli).toBe("notLoggedIn");
    type("Encore");
    expect(byTest("ai-send")?.getAttribute("aria-disabled")).toBe("false");
  });

  it("CLI absent au statut ⇒ bandeau dès l'ouverture, pas de suggestions", async () => {
    ipc.status = {
      available: false,
      cliFound: false,
      version: null,
      versionOk: false,
      problem: { code: "cliMissing", message: "Installez Claude Code." },
      models: { panel: "sonnet", inline: "haiku" },
    };
    ai.openPanel();
    await tick();
    panel();
    expect(byTest("ai-cli")?.textContent).toBe("Installez Claude Code.");
    expect(document.body.querySelectorAll(".chip")).toHaveLength(0);
    expect(orbStateOf(ai.phase, ai.cli)).toBe("error");
  });

  it("alerte de quota affichée puis masquée", async () => {
    editor();
    panel();
    type("Q");
    click(byTest("ai-send"));
    await tick();
    emit(lastRequestId(), { type: "quota", quota: { window: "fiveHour", utilization: 0.93, resetsAt: null, blocked: false } });
    expect(byTest("ai-quota")?.textContent).toContain("93 %");
    click(byTest("ai-quota")!.querySelector("button"));
    expect(byTest("ai-quota")).toBeNull();
  });
});

describe("consentement de première utilisation", () => {
  it("sans consentement : dialogue ; accepter ⇒ la question part", async () => {
    ai.revokeConsent();
    editor();
    panel();
    type("Q");
    click(byTest("ai-send"));
    expect(ai.consentPending).toBe(true);
    const dlg = mount(AiConsent, { target: document.body });
    cleanup.push(() => unmount(dlg));
    flushSync();
    const txt = byTest("ai-consent")!.textContent!;
    for (const part of ["Anthropic", "question", "titre de la note", "sélection avec le texte autour", "échanges précédents", "Tout l'espace", "notes trouvées"]) expect(txt).toContain(part);
    expect(txt).not.toContain("Rien d'autre");
    expect(ipc.starts).toHaveLength(0);
    click(byTest("ai-consent-accept"));
    await tick();
    expect(ai.consented).toBe(true);
    expect(settingsWrites).toContainEqual({ aiConsent: true });
    expect(ipc.starts).toHaveLength(1);
    expect(ipc.starts[0].request.question).toBe("Q");
  });

  it("Échap ⇒ refus, rien ne part, question gardée", async () => {
    ai.revokeConsent();
    editor();
    panel();
    type("Q");
    click(byTest("ai-send"));
    const dlg = mount(AiConsent, { target: document.body });
    cleanup.push(() => unmount(dlg));
    flushSync();
    press(window as unknown as Element, "Escape");
    await tick();
    expect(ai.consentPending).toBe(false);
    expect(ai.consented).toBe(false);
    expect(ipc.starts).toHaveLength(0);
    expect(byTest<HTMLTextAreaElement>("ai-input")!.value).toBe("Q");
  });

  it("dialogue modal : reste de l'app inerte, Échap n'atteint pas les autres écouteurs", async () => {
    ai.revokeConsent();
    editor();
    panel();
    type("Q");
    click(byTest("ai-send"));
    const others: string[] = [];
    const other = (e: KeyboardEvent) => others.push(e.key);
    window.addEventListener("keydown", other);
    cleanup.push(() => window.removeEventListener("keydown", other));
    const dlg = mount(AiConsent, { target: document.body });
    flushSync();
    const pane = byTest("ai-panel")!;
    expect(pane.inert).toBe(true);
    expect(byTest("ai-consent")!.closest("[inert]")).toBeNull();
    press(document.body, "Escape");
    expect(others).toEqual([]);
    expect(ai.consentPending).toBe(false);
    // Démonté : l'app redevient active.
    unmount(dlg);
    expect(pane.inert).toBe(false);
  });
});

describe("Ctrl+J", () => {
  const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", { cancelable: true, ...init });

  it("ouvre (focus demandé) puis ferme ; touche neutralisée", () => {
    ai.open = false;
    const e = key({ key: "j", ctrlKey: true });
    expect(aiShortcut(e, false)).toBe(true);
    expect(e.defaultPrevented).toBe(true);
    expect(ai.open).toBe(true);
    expect(panelFocus.next).toBe(true);
    panelFocus.next = false;
    expect(aiShortcut(key({ key: "J", ctrlKey: true }), false)).toBe(true);
    expect(ai.open).toBe(false);
    expect(panelFocus.next).toBe(false);
  });

  it("sous un dialogue : neutralisée sans effet ; autres combinaisons ignorées", () => {
    ai.open = false;
    const e = key({ key: "j", ctrlKey: true });
    expect(aiShortcut(e, true)).toBe(true);
    expect(e.defaultPrevented).toBe(true);
    expect(ai.open).toBe(false);
    expect(aiShortcut(key({ key: "j", ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(aiShortcut(key({ key: "j", ctrlKey: true, altKey: true }), false)).toBe(false);
    expect(aiShortcut(key({ key: "j" }), false)).toBe(false);
    expect(aiShortcut(key({ key: "k", ctrlKey: true }), false)).toBe(false);
    expect(ai.open).toBe(false);
  });

  it("focus demandé seulement si le panneau devient visible", () => {
    panelFocus.next = false;
    const stuck = { open: false, consentPending: false, enabled: true, togglePanel() {} };
    expect(aiShortcut(key({ key: "j", ctrlKey: true }), false, stuck)).toBe(true);
    expect(panelFocus.next).toBe(false);
  });

  it("assistant désactivé (réglages) : Ctrl+J neutralisé sans effet, panneau fermé", async () => {
    ai.open = true;
    await ai.updatePrefs({ enabled: false });
    expect(ai.enabled).toBe(false);
    expect(ai.open).toBe(false);
    expect(settingsWrites).toContainEqual({ aiEnabled: false });
    const e = key({ key: "j", ctrlKey: true });
    expect(aiShortcut(e, false)).toBe(true);
    expect(e.defaultPrevented).toBe(true);
    expect(ai.open).toBe(false);
    expect(panelFocus.next).toBe(false);
  });

  it("points d'entrée conditionnés par ai.enabled (barre d'onglets, panneau, consentement)", () => {
    expect(tabBarSrc).toMatch(/\{#if lastZone && ai\.enabled\}/);
    expect(appSrc).toMatch(/ai\.enabled && ai\.open && !!app\.ws/);
    expect(appSrc).toMatch(/\{#if ai\.enabled && ai\.consentPending\}<AiConsent/);
  });

  it("libellé du bouton de la barre d'onglets selon l'état", () => {
    expect(toggleLabel("idle", "ok")).toBe("Assistant — Prêt");
    expect(toggleLabel("write", "ok")).toBe("Assistant — Rédaction…");
    expect(toggleLabel("idle", "notLoggedIn")).toBe("Assistant — Erreur");
    expect(toggleLabel("idle", "disabled")).toBe("Assistant — Indisponible");
  });

  it("le panneau monté avec un focus demandé le donne au champ", async () => {
    panelFocus.next = true;
    panel();
    await tick();
    expect(document.activeElement).toBe(byTest("ai-input"));
    expect(panelFocus.next).toBe(false);
  });
});

describe("largeur : panneau, zones, commentaires", () => {
  /** Largeur d'une zone unique, navigation en dos, panneau ouvert. */
  const zoneWidth = (shell: number) => shellWidthBeside(shell, aiPanelWidth(shell)) - 2 * ZONE_GAP - SIDEBAR_SPINE - ZONE_GAP;

  it("340 px en fenêtre large, jamais sous 300", () => {
    expect(aiPanelWidth(1600)).toBe(AI_PANEL_W);
    expect(aiPanelWidth(720)).toBeLessThan(AI_PANEL_W);
    expect(aiPanelWidth(500)).toBe(AI_PANEL_MIN);
    expect(aiPanelWidth(0)).toBe(AI_PANEL_W);
  });

  it("fenêtre étroite : la zone garde ses 320 px tant que la fenêtre le permet (≥ 704 px)", () => {
    for (const w of [704, 720, 744, 800, 1000, 1600]) expect(zoneWidth(w)).toBeGreaterThanOrEqual(MIN_ZONE_PX);
    expect(zoneWidth(650)).toBeLessThan(MIN_ZONE_PX); // en dessous : la zone rétrécit
  });

  it("commentaires + Assistant ensemble seulement si la largeur le permet", () => {
    expect(commentsFit(1600, 1)).toBe(true);
    expect(commentsFit(1040, 1)).toBe(true);
    expect(commentsFit(1000, 1)).toBe(false);
    expect(commentsFit(1700, 3)).toBe(true);
    expect(commentsFit(1600, 3)).toBe(false);
  });
});
