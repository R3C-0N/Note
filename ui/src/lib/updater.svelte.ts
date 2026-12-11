// Mise à jour automatique de Note (commandes Rust `check_update`,
// `download_update`, `install_update`, événement `update-progress` : le front n'a aucune
// permission du plugin updater).
//
// - Au démarrage (réglage « Rechercher les mises à jour au démarrage »,
//   activé par défaut) : recherche silencieuse quelques secondes après le
//   chargement ; une erreur (hors ligne, serveur) n'affiche rien.
// - « Rechercher maintenant » (réglages) : résultat toujours affiché.
// - Version trouvée : bandeau (version, notes de version, « Installer et
//   redémarrer » / « Plus tard ») ; « Plus tard » le masque jusqu'au prochain
//   démarrage ou à la prochaine recherche manuelle.
// - Installation : éditeurs non modifiables dès le clic (`locked`, lu par
//   `app.editLocked`), téléchargement avec progression, texte en cours
//   enregistré **après** le téléchargement (aucune frappe perdue), puis
//   l'installateur (mode passif) ferme et relance Note. Échec : éditeurs
//   rendus modifiables.

import { ApiError, call, commands, events } from "./api";
import type { UpdateCheck, UpdateInfo, UpdateProgress } from "./api";

/** Étape affichée par le bandeau. */
export type BannerPhase = "available" | "downloading" | "installing" | "error";

/** Résultat de la dernière recherche manuelle (ligne d'état des réglages). */
export type ManualState =
  | { kind: "checking" }
  | { kind: "upToDate"; version: string }
  | { kind: "available"; version: string }
  | { kind: "disabled" }
  | { kind: "error"; message: string };

/** Accès au backend (remplaçable dans les tests). */
export interface UpdaterBackend {
  check(): Promise<UpdateCheck>;
  download(): Promise<null>;
  install(): Promise<null>;
  onProgress(cb: (p: UpdateProgress) => void): Promise<() => void>;
}

const tauriBackend: UpdaterBackend = {
  check: () => call(commands.checkUpdate()),
  download: () => call(commands.downloadUpdate()),
  install: () => call(commands.installUpdate()),
  onProgress: (cb) => events.updateProgress.listen(({ payload }) => cb(payload)),
};

/** Délai de la recherche au démarrage (laisse l'app finir de s'ouvrir). */
export const STARTUP_DELAY_MS = 4000;

/** Message lisible d'une erreur de recherche ou d'installation. */
function message(e: unknown): string {
  const raw = e instanceof ApiError || e instanceof Error ? e.message : String(e);
  return raw || "erreur inconnue";
}

/** Pourcentage téléchargé (`null` : taille inconnue). */
export function percent(downloaded: number, total: number | null): number | null {
  if (!total || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((downloaded / total) * 100)));
}

export class UpdaterStore {
  /** Version proposée (bandeau). */
  info = $state<UpdateInfo | null>(null);
  /** Bandeau affiché. */
  bannerOpen = $state(false);
  phase = $state<BannerPhase>("available");
  downloaded = $state(0);
  total = $state<number | null>(null);
  /** Erreur d'installation (bandeau, phase `error`) et son détail technique. */
  error = $state<string | null>(null);
  errorDetail = $state<string | null>(null);
  /** Ligne d'état de « Rechercher maintenant » (réglages). */
  manual = $state<ManualState | null>(null);
  /** Éditeurs non modifiables : du clic sur « Installer et redémarrer » à la
   * fermeture de l'app (ou à l'échec). */
  locked = $state(false);

  #backend: UpdaterBackend;
  #beforeInstall: () => Promise<boolean> = async () => true;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #checking: Promise<UpdateCheck> | null = null;

  constructor(backend: UpdaterBackend = tauriBackend) {
    this.#backend = backend;
  }

  /** Entre le téléchargement et l'installation : enregistrer le texte en cours
   * (posé par `app.init`). `false` : quelque chose n'a pas pu être
   * enregistré, l'installation est annulée. */
  setBeforeInstall(f: () => Promise<boolean>): void {
    this.#beforeInstall = f;
  }

  get busy(): boolean {
    return this.bannerOpen && (this.phase === "downloading" || this.phase === "installing");
  }

  /** Recherche au démarrage, après `delay` ms, si le réglage est activé. */
  scheduleStartupCheck(enabled: boolean, delay = STARTUP_DELAY_MS): void {
    if (!enabled || this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#check(false);
    }, delay);
  }

  /** Annule la recherche au démarrage pas encore partie (réglage désactivé). */
  cancelStartupCheck(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  /** « Rechercher maintenant » : résultat affiché dans les réglages (et le
   * bandeau si une version est disponible, même après « Plus tard »). */
  async checkNow(): Promise<void> {
    this.cancelStartupCheck();
    this.manual = { kind: "checking" };
    await this.#check(true);
  }

  async #check(manual: boolean): Promise<UpdateCheck | null> {
    if (this.busy) return null;
    // Une recherche déjà en cours est partagée (démarrage puis clic).
    const p = this.#checking ?? Promise.resolve().then(() => this.#backend.check());
    this.#checking = p;
    try {
      const r = await p;
      if (manual) this.manual = manualState(r);
      if (r.status === "available" && (manual || !this.bannerOpen)) this.#offer(r.update);
      return r;
    } catch (e) {
      // Démarrage : silencieux (hors ligne, serveur indisponible).
      if (manual) this.manual = { kind: "error", message: message(e) };
      return null;
    } finally {
      if (this.#checking === p) this.#checking = null;
    }
  }

  #offer(info: UpdateInfo): void {
    this.info = info;
    this.phase = "available";
    this.error = null;
    this.errorDetail = null;
    this.downloaded = 0;
    this.total = null;
    this.bannerOpen = true;
  }

  /** « Plus tard » : bandeau masqué (proposé de nouveau au prochain démarrage). */
  later(): void {
    if (this.busy) return;
    this.bannerOpen = false;
    this.error = null;
    this.errorDetail = null;
  }

  /** « Installer et redémarrer ». En cas de succès sous Windows, Note se ferme
   * (la promesse du backend ne se résout pas) ; sinon, erreur dans le bandeau. */
  async install(): Promise<void> {
    if (!this.info || this.busy) return;
    this.error = null;
    this.errorDetail = null;
    this.downloaded = 0;
    this.total = null;
    this.phase = "downloading";
    this.locked = true;
    let unlisten: (() => void) | null = null;
    try {
      unlisten = await this.#backend.onProgress((p) => this.#onProgress(p));
      await this.#backend.download();
      // Éditeurs non modifiables depuis le clic : ce qui est enregistré
      // maintenant est tout le texte (y compris les frappes d'avant le clic).
      if (!(await this.#beforeInstall())) {
        this.#fail("Des modifications n'ont pas pu être enregistrées : mise à jour annulée. Réessayez une fois le texte enregistré.", null);
        return;
      }
      await this.#backend.install();
      // Retour sans fermeture (autre système que Windows) : l'installateur a fini.
      this.phase = "installing";
    } catch (e) {
      this.#fail("La mise à jour a échoué. Note n'a pas été modifiée.", message(e));
    } finally {
      unlisten?.();
    }
  }

  #onProgress(p: UpdateProgress): void {
    if (this.phase === "error") return;
    if (p.phase === "installing") {
      this.phase = "installing";
      return;
    }
    this.phase = "downloading";
    this.downloaded = p.downloaded ?? 0;
    this.total = p.total;
  }

  #fail(text: string, detail: string | null): void {
    this.locked = false;
    this.phase = "error";
    this.error = text;
    this.errorDetail = detail;
  }
}

function manualState(r: UpdateCheck): ManualState {
  switch (r.status) {
    case "available":
      return { kind: "available", version: r.update.version };
    case "upToDate":
      return { kind: "upToDate", version: r.currentVersion };
    case "disabled":
      return { kind: "disabled" };
  }
}

/** Texte de la ligne d'état des réglages. */
export function manualText(m: ManualState | null): string | null {
  if (!m) return null;
  switch (m.kind) {
    case "checking":
      return "Recherche en cours…";
    case "upToDate":
      return `Note est à jour (version ${m.version}).`;
    case "available":
      return `Version ${m.version} disponible.`;
    case "disabled":
      return "Recherche indisponible dans cette version de développement.";
    case "error":
      return "Recherche impossible. Vérifiez la connexion à Internet.";
  }
}

export const updater = new UpdaterStore();
