// Réglages (lot 11, corrections) : `app.updateSettings` n'envoie pas les
// réglages de l'assistant absents du patch (Rust garde la valeur
// enregistrée), renvoie les réglages enregistrés ou `null` en cas d'échec ;
// `app.init` pose l'écrivain de l'assistant et ne lance la reprise de
// l'ancien consentement qu'une fois les réglages chargés. Commandes simulées.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "$bindings";
import appStoreSrc from "../app.svelte.ts?raw";

const calls = vi.hoisted(() => ({
  sent: [] as Record<string, unknown>[],
  fail: false,
}));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      setSettings: (s: Record<string, unknown>) => {
        calls.sent.push(s);
        if (calls.fail) return Promise.resolve({ status: "error", error: { kind: "io", message: "disque plein" } });
        // Rust complète les champs `ai*` absents avec la valeur enregistrée.
        return Promise.resolve({ status: "ok", data: { aiEnabled: true, aiPanelModel: "sonnet", aiInlineModel: "haiku", aiConsent: true, aiDefaultScope: "note", ...s } });
      },
    },
  };
});

const FULL: Settings = {
  theme: "system",
  spellcheckEnabled: true,
  spellcheckLanguage: "fr-FR",
  sidebarCollapsed: false,
  aiEnabled: true,
  aiPanelModel: "sonnet",
  aiInlineModel: "haiku",
  aiConsent: false, // copie locale périmée (l'accord vient d'être donné ailleurs)
  aiDefaultScope: "note",
};

beforeEach(() => {
  calls.sent = [];
  calls.fail = false;
});

describe("app.updateSettings", () => {
  it("les réglages `ai*` absents du patch ne sont pas envoyés ; renvoie la valeur enregistrée", async () => {
    const { app } = await import("../app.svelte");
    app.settings = { ...FULL };
    const saved = await app.updateSettings({ theme: "dark" });
    expect(calls.sent).toHaveLength(1);
    expect(calls.sent[0]).toEqual({ theme: "dark", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false });
    // L'accord enregistré n'a pas été écrasé par la copie locale.
    expect(saved?.aiConsent).toBe(true);
    expect(app.settings.aiConsent).toBe(true);

    await app.updateSettings({ aiConsent: false });
    expect(calls.sent[1]).toEqual({ theme: "dark", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false, aiConsent: false });
  });

  it("échec : `null` et toast", async () => {
    const { app } = await import("../app.svelte");
    app.settings = { ...FULL };
    app.toasts = [];
    calls.fail = true;
    expect(await app.updateSettings({ aiConsent: true })).toBeNull();
    expect(app.toasts.some((t) => t.kind === "error")).toBe(true);
  });
});

describe("app.init et l'assistant", () => {
  it("écrivain posé avant `ai.init` ; reprise de l'ancien consentement après le chargement des réglages", () => {
    const init = appStoreSrc.slice(appStoreSrc.indexOf("ai.setWriter("));
    expect(init.indexOf("ai.setWriter(")).toBeLessThan(init.indexOf("ai.init()"));
    const load = init.indexOf("this.settings = await call(commands.getSettings())");
    const migrate = init.indexOf("ai.applySettings(this.settings, { migrate: true })");
    expect(load).toBeGreaterThan(0);
    expect(migrate).toBeGreaterThan(load);
    // Plus d'import dynamique de l'app depuis le service.
    expect(appStoreSrc).toContain("ai.setWriter((patch) => this.updateSettings(patch))");
  });
});
