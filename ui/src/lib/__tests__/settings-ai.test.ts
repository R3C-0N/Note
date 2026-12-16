// @vitest-environment jsdom
// Section « Assistant IA » des réglages (lot 11, corrections) : l'état de
// Claude Code est une région annoncée (« Vérifier ») ; « Retirer l'accord »
// ne perd pas le focus quand le bouton disparaît, et le changement est annoncé.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import SettingsDialog from "../../components/SettingsDialog.svelte";
import { ai } from "../ai/service.svelte";

// Même contournement que ai-panel.test.ts : version « browser » de Svelte (mount).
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

const ipc = vi.hoisted(() => ({ status: null as unknown, writes: [] as Record<string, unknown>[] }));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      aiStatus: () => Promise.resolve({ status: "ok", data: ipc.status }),
      // « Vérifier » : lecture sans cache de la connexion.
      aiRecheck: () => Promise.resolve({ status: "ok", data: ipc.status }),
      aiCancel: () => Promise.resolve({ status: "ok", data: true }),
      getSettings: () => Promise.resolve({ status: "ok", data: { theme: "system", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false, aiConsent: true } }),
    },
  };
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const byTest = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
let dlg: ReturnType<typeof mount> | null = null;

beforeEach(async () => {
  ipc.status = { enabled: true, available: true, cliFound: true, version: "2.1.339", versionOk: true, loggedIn: null, problem: null, models: { panel: "sonnet", inline: "haiku" } };
  ipc.writes = [];
  ai.setWriter((patch) => {
    ipc.writes.push(patch);
    return Promise.resolve({ aiEnabled: true, aiConsent: true, ...patch });
  });
  ai.applySettings({ aiEnabled: true, aiConsent: true });
  dlg = mount(SettingsDialog, { target: document.body });
  flushSync();
  await tick();
  flushSync();
});

afterEach(() => {
  if (dlg) unmount(dlg);
  dlg = null;
  ai.setWriter(null);
});

describe("réglages : Assistant IA", () => {
  it("10. état de Claude Code annoncé (région status, aria-live) et mis à jour par « Vérifier »", async () => {
    const state = byTest("ai-cli-state")!;
    const region = state.closest('[role="status"]')!;
    expect(region).not.toBeNull();
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(state.textContent).toContain("Version 2.1.339");
    ipc.status = { ...(ipc.status as object), cliFound: false, available: false, version: null, problem: { code: "cliMissing", message: "Introuvable." } };
    byTest("ai-cli-refresh")!.click();
    await tick();
    flushSync();
    expect(byTest("ai-cli-state")!.textContent).toBe("Introuvable");
    expect(byTest("ai-cli-state")!.closest('[role="status"]')).toBe(region);
  });

  it("5. « Retirer l'accord » : focus gardé sur l'état, changement annoncé, accord retiré", async () => {
    const btn = byTest("ai-consent-revoke")!;
    btn.focus();
    btn.click();
    flushSync();
    await tick();
    flushSync();
    expect(byTest("ai-consent-revoke")).toBeNull();
    const state = byTest("ai-consent-state")!;
    expect(document.activeElement).toBe(state);
    expect(state.getAttribute("role")).toBe("status");
    expect(state.textContent).toContain("Pas encore accepté");
    expect(ai.consented).toBe(false);
    expect(ipc.writes).toContainEqual({ aiConsent: false });
  });
});
