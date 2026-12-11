// @vitest-environment jsdom
// Mise à jour automatique : bandeau (UpdateBanner.svelte) et section
// « Mises à jour » des réglages, commandes `check_update` / `install_update`
// et événement `update-progress` simulés (aucun appel réseau).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import UpdateBanner from "../../components/UpdateBanner.svelte";
import SettingsDialog from "../../components/SettingsDialog.svelte";
import { manualText, percent, updater } from "../updater.svelte";
import type { UpdateProgress } from "$bindings";

// Même contournement que settings-ai.test.ts : version « browser » de Svelte (mount).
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

type Res = { status: "ok"; data: unknown } | { status: "error"; error: { kind: string; message: string } };

const ipc = vi.hoisted(() => ({
  check: vi.fn<() => Promise<Res>>(),
  install: vi.fn<() => Promise<Res>>(),
  progress: null as ((p: UpdateProgress) => void) | null,
  unlistened: 0,
  sent: [] as Record<string, unknown>[],
}));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      checkUpdate: () => ipc.check(),
      installUpdate: () => ipc.install(),
      aiStatus: () => Promise.resolve({ status: "ok", data: null }),
      getSettings: () => Promise.resolve({ status: "ok", data: { theme: "system", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false } }),
      setSettings: (s: Record<string, unknown>) => {
        ipc.sent.push(s);
        // Rust complète les champs facultatifs absents avec la valeur enregistrée.
        return Promise.resolve({ status: "ok", data: { updateCheckEnabled: true, ...s } });
      },
    },
    events: {
      ...real.events,
      updateProgress: {
        listen: (cb: (e: { payload: UpdateProgress }) => void) => {
          ipc.progress = (p) => cb({ payload: p });
          return Promise.resolve(() => {
            ipc.progress = null;
            ipc.unlistened++;
          });
        },
      },
    },
  };
});

const ok = (data: unknown): Promise<Res> => Promise.resolve({ status: "ok", data });
const fail = (message: string): Promise<Res> => Promise.resolve({ status: "error", error: { kind: "unavailable", message } });
const AVAILABLE = {
  status: "available",
  update: { version: "1.6.0", currentVersion: "1.5.0", notes: "## Nouveautés\n- Mise à jour automatique\n<img src=x onerror=alert(1)>" },
};
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 4; i++) {
    await tick();
    flushSync();
  }
};
const byTest = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

let mounted: ReturnType<typeof mount>[] = [];
function show(component: typeof UpdateBanner | typeof SettingsDialog) {
  mounted.push(mount(component, { target: document.body }));
  flushSync();
}

beforeEach(() => {
  ipc.check.mockReset();
  ipc.install.mockReset();
  ipc.progress = null;
  ipc.unlistened = 0;
  ipc.sent = [];
  // Singleton remis à zéro.
  updater.cancelStartupCheck();
  updater.bannerOpen = false;
  updater.info = null;
  updater.phase = "available";
  updater.error = null;
  updater.errorDetail = null;
  updater.manual = null;
  updater.setBeforeInstall(async () => true);
});

afterEach(() => {
  mounted.forEach((m) => unmount(m));
  mounted = [];
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("recherche au démarrage", () => {
  it("réglage activé : recherche après le délai, bandeau avec version et notes (texte brut)", async () => {
    vi.useFakeTimers();
    ipc.check.mockReturnValue(ok(AVAILABLE));
    show(UpdateBanner);
    updater.scheduleStartupCheck(true, 4000);
    await vi.advanceTimersByTimeAsync(3999);
    expect(ipc.check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await settle();
    expect(ipc.check).toHaveBeenCalledTimes(1);
    const banner = byTest("update-banner")!;
    expect(banner.textContent).toContain("Nouvelle version de Note : 1.6.0");
    expect(banner.textContent).toContain("Version installée : 1.5.0");
    const notes = byTest("update-notes")!;
    expect(notes.textContent).toContain("- Mise à jour automatique");
    // Notes de la release : jamais interprétées comme du HTML.
    expect(notes.querySelector("img")).toBeNull();
    expect(notes.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(byTest("update-install")!.textContent!.trim()).toBe("Installer et redémarrer");
    expect(byTest("update-later")!.textContent!.trim()).toBe("Plus tard");
    // Les recherches manuelles n'ont rien affiché dans les réglages.
    expect(updater.manual).toBeNull();
  });

  it("réglage désactivé : aucune recherche", async () => {
    vi.useFakeTimers();
    updater.scheduleStartupCheck(false, 10);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ipc.check).not.toHaveBeenCalled();
  });

  it("hors ligne ou à jour : silencieux (ni bandeau ni message)", async () => {
    show(UpdateBanner);
    ipc.check.mockReturnValue(fail("recherche de mise à jour impossible : dns error"));
    updater.scheduleStartupCheck(true, 0);
    await settle();
    expect(ipc.check).toHaveBeenCalledTimes(1);
    expect(byTest("update-banner")).toBeNull();
    expect(updater.manual).toBeNull();
    ipc.check.mockReturnValue(ok({ status: "upToDate", currentVersion: "1.5.0" }));
    updater.scheduleStartupCheck(true, 0);
    await settle();
    expect(byTest("update-banner")).toBeNull();
    expect(updater.manual).toBeNull();
  });

  it("version de développement (`disabled`) : silencieux", async () => {
    show(UpdateBanner);
    ipc.check.mockReturnValue(ok({ status: "disabled", currentVersion: "1.5.0" }));
    updater.scheduleStartupCheck(true, 0);
    await settle();
    expect(byTest("update-banner")).toBeNull();
  });
});

describe("bandeau", () => {
  async function offered() {
    ipc.check.mockReturnValue(ok(AVAILABLE));
    show(UpdateBanner);
    updater.scheduleStartupCheck(true, 0);
    await settle();
    expect(byTest("update-banner")).not.toBeNull();
  }

  it("« Plus tard » masque le bandeau ; « Rechercher maintenant » le repropose", async () => {
    await offered();
    byTest("update-later")!.click();
    flushSync();
    expect(byTest("update-banner")).toBeNull();
    await updater.checkNow();
    await settle();
    expect(byTest("update-banner")).not.toBeNull();
    expect(manualText(updater.manual)).toBe("Version 1.6.0 disponible.");
  });

  it("installation : texte enregistré d'abord, puis progression et passage à l'installation", async () => {
    await offered();
    const order: string[] = [];
    updater.setBeforeInstall(async () => {
      order.push("flush");
      return true;
    });
    let finish!: (r: Res) => void;
    ipc.install.mockImplementation(() => {
      order.push("install");
      return new Promise<Res>((r) => (finish = r));
    });
    byTest("update-install")!.click();
    await settle();
    expect(order).toEqual(["flush", "install"]);
    expect(byTest("update-banner")!.dataset.phase).toBe("downloading");
    // Pas de « Plus tard » pendant le téléchargement.
    expect(byTest("update-later")).toBeNull();
    updater.later();
    expect(updater.bannerOpen).toBe(true);

    ipc.progress!({ phase: "downloading", downloaded: 5 * 1_048_576, total: 10 * 1_048_576 });
    flushSync();
    expect(byTest("update-progress")!.getAttribute("aria-valuenow")).toBe("50");
    expect(byTest("update-progress-text")!.textContent).toContain("50 %");
    expect(byTest("update-progress-text")!.textContent).toContain("5,0 Mo sur 10,0 Mo");

    // Taille inconnue : quantité reçue seulement.
    ipc.progress!({ phase: "downloading", downloaded: 3 * 1_048_576, total: null });
    flushSync();
    expect(byTest("update-progress")!.hasAttribute("aria-valuenow")).toBe(false);
    expect(byTest("update-progress-text")!.textContent!.trim()).toBe("Téléchargement… 3,0 Mo");

    ipc.progress!({ phase: "installing", downloaded: 0, total: null });
    flushSync();
    expect(byTest("update-banner")!.dataset.phase).toBe("installing");
    expect(byTest("update-progress-text")!.textContent).toContain("Note va se fermer puis redémarrer");
    // Sous Windows la promesse ne se résout jamais (l'app se ferme) ; ici on la résout.
    finish({ status: "ok", data: null });
    await settle();
    expect(ipc.unlistened).toBe(1);
  });

  it("échec du téléchargement ou de la signature : erreur, « Réessayer »", async () => {
    await offered();
    ipc.install.mockImplementation(() => {
      ipc.progress!({ phase: "downloading", downloaded: 10, total: 100 });
      return fail("mise à jour impossible : signature invalide");
    });
    byTest("update-install")!.click();
    await settle();
    expect(byTest("update-banner")!.dataset.phase).toBe("error");
    expect(byTest("update-error")!.textContent).toContain("La mise à jour a échoué");
    expect(byTest("update-error")!.textContent).toContain("signature invalide");
    expect(byTest("update-install")!.textContent!.trim()).toBe("Réessayer");
    expect(ipc.unlistened).toBe(1);
    // Réessayer relance l'installation.
    ipc.install.mockReturnValue(new Promise<Res>(() => {}));
    byTest("update-install")!.click();
    await settle();
    expect(ipc.install).toHaveBeenCalledTimes(2);
    expect(byTest("update-banner")!.dataset.phase).toBe("downloading");
  });

  it("texte non enregistré : installation annulée", async () => {
    await offered();
    updater.setBeforeInstall(async () => false);
    byTest("update-install")!.click();
    await settle();
    expect(ipc.install).not.toHaveBeenCalled();
    expect(byTest("update-error")!.textContent).toContain("mise à jour annulée");
  });
});

describe("réglages : Mises à jour", () => {
  it("réglage « Rechercher les mises à jour au démarrage » : activé par défaut, enregistré, annule la recherche en attente", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { app } = await import("../app.svelte");
    app.settings = { theme: "system", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false };
    show(SettingsDialog);
    const toggle = byTest("update-check-toggle") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    updater.scheduleStartupCheck(true, 4000);
    toggle.click();
    flushSync();
    expect(ipc.sent.at(-1)).toMatchObject({ updateCheckEnabled: false });
    await vi.advanceTimersByTimeAsync(5000);
    expect(ipc.check).not.toHaveBeenCalled();
    vi.useRealTimers();
    await settle();
    expect(app.settings.updateCheckEnabled).toBe(false);
    expect((byTest("update-check-toggle") as HTMLInputElement).checked).toBe(false);
    // Un autre réglage n'envoie pas le champ (Rust garde la valeur enregistrée).
    await app.updateSettings({ theme: "dark" });
    expect(ipc.sent.at(-1)).not.toHaveProperty("updateCheckEnabled");
  });

  it("« Rechercher maintenant » : à jour, hors ligne, version de développement", async () => {
    show(SettingsDialog);
    show(UpdateBanner);
    ipc.check.mockReturnValue(ok({ status: "upToDate", currentVersion: "1.5.0" }));
    byTest("update-check-now")!.click();
    await settle();
    expect(byTest("update-manual-state")!.textContent).toBe("Note est à jour (version 1.5.0).");
    expect(byTest("update-manual-state")!.closest('[role="status"]')).not.toBeNull();
    expect(byTest("update-banner")).toBeNull();

    ipc.check.mockReturnValue(fail("recherche de mise à jour impossible : dns error"));
    byTest("update-check-now")!.click();
    await settle();
    expect(byTest("update-manual-state")!.textContent).toBe("Recherche impossible. Vérifiez la connexion à Internet.");
    expect(byTest("update-manual-detail")!.textContent).toContain("dns error");

    ipc.check.mockReturnValue(ok({ status: "disabled", currentVersion: "1.5.0" }));
    byTest("update-check-now")!.click();
    await settle();
    expect(byTest("update-manual-state")!.textContent).toContain("version de développement");

    ipc.check.mockReturnValue(ok(AVAILABLE));
    byTest("update-check-now")!.click();
    await settle();
    expect(byTest("update-manual-state")!.textContent).toBe("Version 1.6.0 disponible.");
    expect(byTest("update-banner")).not.toBeNull();
  });

  it("recherche en cours : bouton désactivé, une seule demande", async () => {
    show(SettingsDialog);
    let answer!: (r: Res) => void;
    ipc.check.mockReturnValue(new Promise<Res>((r) => (answer = r)));
    byTest("update-check-now")!.click();
    await settle();
    expect(byTest("update-manual-state")!.textContent).toBe("Recherche en cours…");
    expect((byTest("update-check-now") as HTMLButtonElement).disabled).toBe(true);
    answer({ status: "ok", data: { status: "upToDate", currentVersion: "1.5.0" } });
    await settle();
    expect(ipc.check).toHaveBeenCalledTimes(1);
    expect((byTest("update-check-now") as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("percent", () => {
  it("borné, taille inconnue ⇒ null", () => {
    expect(percent(50, 200)).toBe(25);
    expect(percent(300, 200)).toBe(100);
    expect(percent(10, null)).toBeNull();
    expect(percent(10, 0)).toBeNull();
  });
});
