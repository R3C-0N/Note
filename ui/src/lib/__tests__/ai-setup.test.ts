// @vitest-environment jsdom
// Installation et connexion de Claude Code depuis le panneau Assistant et les
// réglages : carte selon l'état, un clic = une action, enchaînement
// installation ⇒ connexion ⇒ focus du champ, échecs, déconnexion et mise à
// jour. Commandes `ai_status` / `ai_setup` et événement `ai-setup-done`
// simulés : aucun IPC, aucun processus, aucun téléchargement.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import type { AiSetupAction, AiSetupDone, AiStatus } from "$bindings";
import AiPanel, { panelFocus } from "../../components/ai/AiPanel.svelte";
import { setupCardKind } from "../../components/ai/AiSetupCard.svelte";
import SettingsDialog from "../../components/SettingsDialog.svelte";
import { ai } from "../ai/service.svelte";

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

const ipc = vi.hoisted(() => ({
  status: null as unknown,
  statusCalls: [] as string[],
  setups: [] as string[],
  refuse: null as string | null,
  done: [] as ((e: { payload: unknown }) => void)[],
}));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      aiStatus: () => {
        ipc.statusCalls.push("status");
        return Promise.resolve({ status: "ok", data: ipc.status });
      },
      aiRecheck: () => {
        ipc.statusCalls.push("recheck");
        return Promise.resolve({ status: "ok", data: ipc.status });
      },
      aiSetup: (action: string) => {
        ipc.setups.push(action);
        return Promise.resolve({ status: "ok", data: ipc.refuse ? { status: "refused", message: ipc.refuse } : { status: "started" } });
      },
      aiCancel: () => Promise.resolve({ status: "ok", data: true }),
      getSettings: () => Promise.resolve({ status: "ok", data: { theme: "system", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false, aiConsent: true } }),
    },
    events: {
      ...real.events,
      aiStream: { listen: () => Promise.resolve(() => {}) },
      aiSetupDone: {
        listen: (cb: (e: { payload: unknown }) => void) => {
          ipc.done.push(cb);
          return Promise.resolve(() => {
            ipc.done = ipc.done.filter((l) => l !== cb);
          });
        },
      },
    },
  };
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const byTest = <T extends Element = HTMLElement>(id: string) => document.body.querySelector<T>(`[data-testid="${id}"]`);
async function settle() {
  for (let i = 0; i < 4; i++) {
    await tick();
    flushSync();
  }
}

const BASE: AiStatus = {
  enabled: true,
  available: true,
  cliFound: true,
  version: "2.1.339",
  versionOk: true,
  loggedIn: true,
  authMode: "subscription",
  problem: null,
  setup: null,
  models: { panel: "sonnet", inline: "haiku" },
};
const MISSING: AiStatus = { ...BASE, available: false, cliFound: false, version: null, versionOk: false, loggedIn: null, authMode: null, problem: { code: "cliMissing", message: "Claude Code n'est pas installé." } };
const LOGGED_OUT: AiStatus = { ...BASE, available: false, loggedIn: false, authMode: null, problem: { code: "notLoggedIn", message: "Claude Code n'est pas connecté." } };
const API_KEY: AiStatus = { ...BASE, available: false, authMode: "console", problem: { code: "apiKeyBilling", message: "Connecté avec une clé API." } };

async function done(action: AiSetupAction, ok: boolean, message: string | null = null) {
  const p: AiSetupDone = { action, ok, message };
  for (const l of ipc.done) l({ payload: p });
  await settle();
}

let cleanup: (() => void)[] = [];

async function openPanel(status: AiStatus) {
  ipc.status = status;
  panelFocus.next = true;
  const cmp = mount(AiPanel, { target: document.body, props: { onOpenPage: () => {} } });
  cleanup.push(() => unmount(cmp));
  ai.openPanel();
  await settle();
}

beforeEach(async () => {
  ipc.setups = [];
  ipc.statusCalls = [];
  ipc.refuse = null;
  ipc.done = [];
  ai.dispose();
  ai.setWriter((patch) => Promise.resolve({ aiEnabled: true, aiConsent: true, ...patch }));
  ai.applySettings({ aiEnabled: true, aiConsent: true });
  await ai.init();
  ai.cli = "unknown";
  ai.cliMessage = null;
  ai.setupBusy = null;
  ai.setupError = null;
  ai.status = null;
});

afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  ai.dispose();
  ai.setWriter(null);
  document.body.innerHTML = "";
});

describe("carte du panneau selon l'état", () => {
  it("installer, se connecter, ou rien", () => {
    expect(setupCardKind("missing")).toBe("install");
    expect(setupCardKind("notLoggedIn")).toBe("login");
    expect(setupCardKind("apiKey")).toBe("login");
    expect(setupCardKind("ok")).toBeNull();
    expect(setupCardKind("unknown")).toBeNull();
    expect(setupCardKind("disabled")).toBeNull();
  });

  it("connecté : aucune carte, le champ est utilisable", async () => {
    await openPanel(BASE);
    expect(byTest("ai-setup")).toBeNull();
    expect(byTest<HTMLTextAreaElement>("ai-input")!.disabled).toBe(false);
  });

  it("Claude Code absent : carte « Installer Claude Code », un seul bouton, focus dessus, champ désactivé", async () => {
    await openPanel(MISSING);
    const card = byTest("ai-setup")!;
    expect(card.dataset.kind).toBe("install");
    expect(card.querySelector("h3")?.textContent).toBe("Installer Claude Code");
    expect(card.textContent).toContain("claude.ai");
    expect(card.textContent).toContain("PowerShell");
    const buttons = card.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent?.trim()).toBe("Installer");
    expect(document.activeElement).toBe(buttons[0]);
    expect(byTest<HTMLTextAreaElement>("ai-input")!.disabled).toBe(true);
    // Pas de bandeau rouge en plus de la carte.
    expect(byTest("ai-cli")).toBeNull();
  });

  it("non connecté : carte « Se connecter à Claude » avec lien SSO discret", async () => {
    await openPanel(LOGGED_OUT);
    const card = byTest("ai-setup")!;
    expect(card.dataset.kind).toBe("login");
    expect(byTest("ai-setup-primary")!.textContent?.trim()).toBe("Se connecter");
    expect(card.textContent).toContain("navigateur");
    expect(card.textContent).toContain("abonnement");
    expect(byTest("ai-setup-sso")!.textContent).toBe("Connexion d'entreprise (SSO)");
    byTest("ai-setup-sso")!.click();
    await settle();
    expect(ipc.setups).toEqual(["loginSso"]);
  });

  it("clé API (console) : carte de connexion avec le message de facturation", async () => {
    await openPanel(API_KEY);
    expect(byTest("ai-setup")!.dataset.kind).toBe("login");
    expect(byTest("ai-setup-apikey")!.textContent).toBe("Connecté avec une clé API.");
    expect(ai.cli).toBe("apiKey");
  });
});

describe("enchaînement : installation ⇒ connexion ⇒ focus du champ", () => {
  it("deux clics en tout, rien d'autre à faire", async () => {
    await openPanel(MISSING);
    // Clic 1 : installer.
    byTest("ai-setup-primary")!.click();
    await settle();
    expect(ipc.setups).toEqual(["install"]);
    expect(ai.setupBusy).toBe("install");
    expect(byTest<HTMLButtonElement>("ai-setup-primary")!.disabled).toBe(true);
    const progress = byTest("ai-setup-progress")!;
    expect(progress.getAttribute("role")).toBe("status");
    expect(progress.textContent).toContain("PowerShell");

    // Rust a vu apparaître claude.exe : l'état relu dit « non connecté ».
    ipc.status = LOGGED_OUT;
    await done("install", true);
    expect(ai.setupBusy).toBeNull();
    expect(byTest("ai-setup")!.dataset.kind).toBe("login");
    expect(document.activeElement).toBe(byTest("ai-setup-primary"));

    // Clic 2 : se connecter.
    byTest("ai-setup-primary")!.click();
    await settle();
    expect(ipc.setups).toEqual(["install", "login"]);
    expect(byTest("ai-setup-progress")!.textContent).toContain("navigateur");

    ipc.status = BASE;
    await done("login", true);
    expect(byTest("ai-setup")).toBeNull();
    const input = byTest<HTMLTextAreaElement>("ai-input")!;
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
  });

  it("installation en échec : message, « Réessayer », lien vers la page officielle", async () => {
    await openPanel(MISSING);
    byTest("ai-setup-primary")!.click();
    await settle();
    await done("install", false, "L'installation de Claude Code a échoué (code 1).");
    const err = byTest("ai-setup-error")!;
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("code 1");
    expect(byTest("ai-setup-primary")!.textContent?.trim()).toBe("Réessayer l'installation");
    byTest("ai-setup-help")!.click();
    await settle();
    expect(ipc.setups).toEqual(["install", "openHelp"]);
    // Ouvrir l'aide ne bloque pas les boutons.
    expect(ai.setupBusy).toBeNull();
  });

  it("lancement refusé par Rust : message affiché, rien en cours", async () => {
    await openPanel(MISSING);
    ipc.refuse = "Impossible de lancer l'installation.";
    byTest("ai-setup-primary")!.click();
    await settle();
    expect(ai.setupBusy).toBeNull();
    expect(byTest("ai-setup-error")!.textContent).toContain("Impossible de lancer");
    expect(byTest<HTMLButtonElement>("ai-setup-primary")!.disabled).toBe(false);
  });

  it("connexion en échec : la carte reste, message annoncé", async () => {
    await openPanel(LOGGED_OUT);
    byTest("ai-setup-primary")!.click();
    await settle();
    await done("login", false, "La connexion à Claude n'a pas abouti.");
    expect(byTest("ai-setup")!.dataset.kind).toBe("login");
    expect(byTest("ai-setup-error")!.textContent).toContain("n'a pas abouti");
    expect(byTest("ai-setup-primary")!.textContent?.trim()).toBe("Réessayer");
  });

  it("connexion expirée : un « non connecté » relu l'emporte sur l'état « connecté » d'avant, la carte reste", async () => {
    await openPanel(BASE);
    expect(byTest("ai-setup")).toBeNull();
    expect(ai.cli).toBe("ok");
    // Demande terminée en notLoggedIn : Rust répond ensuite notLoggedIn même si
    // auth status disait « connecté » (échec récent prioritaire).
    ipc.status = LOGGED_OUT;
    await ai.refreshStatus();
    await settle();
    expect(ai.cli).toBe("notLoggedIn");
    expect(byTest("ai-setup")!.dataset.kind).toBe("login");
    expect(byTest<HTMLTextAreaElement>("ai-input")!.disabled).toBe(true);
  });

  it("opération déjà en cours (panneau rouvert) : suivie depuis ai_status", async () => {
    await openPanel({ ...MISSING, setup: "install" });
    expect(ai.setupBusy).toBe("install");
    expect(byTest<HTMLButtonElement>("ai-setup-primary")!.disabled).toBe(true);
  });
});

describe("réglages : compte Claude Code", () => {
  function unmountAll() {
    cleanup.forEach((f) => f());
    cleanup = [];
  }
  async function settings(status: AiStatus) {
    ipc.status = status;
    const dlg = mount(SettingsDialog, { target: document.body });
    cleanup.push(() => unmount(dlg));
    await settle();
  }

  it("connecté : « Se déconnecter » demande une confirmation, puis lance la déconnexion", async () => {
    await settings(BASE);
    expect(byTest("ai-cli-state")!.textContent).toContain("connecté");
    byTest("ai-logout")!.click();
    await settle();
    expect(byTest("ai-logout-question")!.getAttribute("role")).toBe("alert");
    expect(document.activeElement).toBe(byTest("ai-logout-confirm"));
    expect(ipc.setups).toEqual([]);
    // Annuler : rien n'est lancé, le focus revient au bouton.
    byTest("ai-logout-cancel")!.click();
    await settle();
    expect(ipc.setups).toEqual([]);
    expect(document.activeElement).toBe(byTest("ai-logout"));
    byTest("ai-logout")!.click();
    await settle();
    byTest("ai-logout-confirm")!.click();
    await settle();
    expect(ipc.setups).toEqual(["logout"]);
    ipc.status = LOGGED_OUT;
    await done("logout", true);
    expect(byTest("ai-cli-state")!.textContent).toContain("non connecté");
    expect(byTest("ai-login")).not.toBeNull();
  });

  it("absent : « Installer » ; non connecté : « Se connecter »", async () => {
    await settings(MISSING);
    byTest("ai-install")!.click();
    await settle();
    expect(ipc.setups).toEqual(["install"]);
    expect(byTest("ai-setup-state")!.textContent).toContain("PowerShell");
  });

  it("version plus ancienne que celle vérifiée : avertissement et « Mettre à jour Claude Code »", async () => {
    await settings({ ...BASE, version: "2.1.300", versionOk: false, problem: { code: "cliVersion", message: "Version plus ancienne." } });
    expect(byTest("ai-cli-state")!.textContent).toContain("2.1.300 (plus ancienne que celle vérifiée avec Note)");
    expect(byTest("ai-cli-detail")!.textContent).toBe("Version plus ancienne.");
    byTest("ai-update")!.click();
    await settle();
    expect(ipc.setups).toEqual(["update"]);
    await done("update", false, "La mise à jour de Claude Code a échoué (code 1).");
    expect(byTest("ai-setup-error")!.textContent).toContain("code 1");
  });

  it("version vérifiée ou plus récente : ni avertissement ni bouton de mise à jour", async () => {
    await settings(BASE);
    expect(byTest("ai-update")).toBeNull();
    unmountAll();
    // Rust compare les numéros : 2.1.345 ≥ 2.1.339 ⇒ versionOk.
    await settings({ ...BASE, version: "2.1.345", versionOk: true });
    expect(byTest("ai-update")).toBeNull();
    expect(byTest("ai-cli-state")!.textContent).not.toContain("plus ancienne");
    expect(byTest("ai-cli-detail")).toBeNull();
  });

  it("version illisible : pas de bouton de mise à jour", async () => {
    await settings({ ...BASE, version: null, versionOk: false, problem: { code: "cliVersion", message: "Version illisible." } });
    expect(byTest("ai-update")).toBeNull();
    expect(byTest("ai-cli-state")!.textContent).toContain("Version inconnue");
  });

  it("« Vérifier » relit la connexion sans cache (ai_recheck)", async () => {
    await settings(BASE);
    expect(ipc.statusCalls).toEqual(["status"]);
    // Déconnecté dans un terminal.
    ipc.status = LOGGED_OUT;
    byTest("ai-cli-refresh")!.click();
    await settle();
    expect(ipc.statusCalls).toEqual(["status", "recheck"]);
    expect(byTest("ai-cli-state")!.textContent).toContain("non connecté");
    expect(byTest("ai-login")).not.toBeNull();
  });

  it("déconnexion refusée pendant une demande : message clair", async () => {
    await settings(BASE);
    ipc.refuse = "Une demande à l'assistant est en cours : attendez sa fin (ou arrêtez-la) avant de vous déconnecter.";
    byTest("ai-logout")!.click();
    await settle();
    byTest("ai-logout-confirm")!.click();
    await settle();
    expect(ai.setupBusy).toBeNull();
    const err = byTest("ai-setup-error")!;
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("demande à l'assistant est en cours");
  });
});
