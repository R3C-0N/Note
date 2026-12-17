// État de la fenêtre « Fichiers » (mode fichier simple, décisions du
// 16/12/2026, docs/decisions-2026-12-16-fichier-simple.md) : onglets, texte
// enregistré / en cours, enregistrement automatique, conflits et bandeaux.
//
// - § 5 : enregistrement ~1 s après la dernière frappe, Ctrl+S tout de suite,
//   tampon vidé avant de fermer un onglet ou la fenêtre et avant la passerelle.
//   Rien n'est envoyé tant que le texte est celui du disque.
// - § 7 : `file-changed` ⇒ rechargement si rien n'attend, sinon bandeau de
//   conflit (« Recharger » / « Garder ma version ») ; suppression ⇒ bandeau,
//   texte gardé, enregistrement automatique arrêté (« Enregistrer ici »).
// - Les commandes ne prennent que l'id d'un fichier ouvert par Rust (§ 8).
import { ApiError, call, commands, errorText, events } from "../api";
import type { FileChangeKind, FileSaveStatus, FileSession, FileTransferMode, FileTransferReport, FileView, Settings, WorkspaceInfo } from "../api";

/** Délai de l'enregistrement automatique après la dernière frappe (§ 5). */
export const AUTOSAVE_MS = 1000;
/** Nouvel essai après une erreur d'écriture : 2 s, doublé à chaque échec, 30 s au plus. */
export const RETRY_MS = 2000;
export const RETRY_MAX_MS = 30_000;

export type FileBanner =
  | { kind: "conflict" }
  | { kind: "removed" }
  | { kind: "error"; message: string };

export interface FileTab {
  id: string;
  view: FileView;
  /** Dernier texte enregistré ou lu sur le disque (LF). */
  saved: string;
  /** Texte courant de l'éditeur (LF). */
  text: string;
  banner: FileBanner | null;
  /** Incrémenté quand le texte du disque doit remplacer celui de l'éditeur. */
  reloadSeq: number;
}

export interface Toast {
  id: number;
  kind: "info" | "warn" | "error";
  text: string;
}

type Res<T> = Promise<T>;

/** Accès au backend (remplacé en test). */
export interface FilesBackend {
  session(): Res<FileSession>;
  get(id: string): Res<FileView>;
  save(id: string, text: string, force: boolean): Res<FileSaveStatus>;
  reload(id: string): Res<FileView>;
  close(id: string): Res<null>;
  openDialog(): Res<FileView[]>;
  reveal(id: string): Res<null>;
  addToWorkspace(id: string, ws: string, mode: FileTransferMode): Res<FileTransferReport>;
  listWorkspaces(): Res<WorkspaceInfo[]>;
  getSettings(): Res<Settings>;
  setSettings(s: Settings): Res<Settings>;
  /** Abonnements aux événements Rust ; renvoie le désabonnement. */
  listen(h: {
    opened: (fileId: string) => void;
    changed: (fileId: string, kind: FileChangeKind) => void;
    notice: (messages: string[]) => void;
  }): Res<() => void>;
}

export const tauriBackend: FilesBackend = {
  session: () => call(commands.fileSession()),
  get: (id) => call(commands.fileGet(id)),
  save: (id, text, force) => call(commands.fileSave(id, text, force)),
  reload: (id) => call(commands.fileReload(id)),
  close: (id) => call(commands.fileClose(id)),
  openDialog: () => call(commands.fileOpenDialog()),
  reveal: (id) => call(commands.fileReveal(id)),
  addToWorkspace: (id, ws, mode) => call(commands.fileAddToWorkspace(id, ws, mode)),
  listWorkspaces: () => call(commands.listWorkspaces()),
  getSettings: () => call(commands.getSettings()),
  setSettings: (s) => call(commands.setSettings(s)),
  async listen(h) {
    const offs = await Promise.all([
      events.fileOpened.listen(({ payload }) => h.opened(payload.fileId)),
      events.fileChanged.listen(({ payload }) => h.changed(payload.fileId, payload.kind)),
      events.filesNotice.listen(({ payload }) => h.notice(payload.messages)),
    ]);
    return () => offs.forEach((off) => off());
  },
};

/** Confirmation (fermeture avec du texte non enregistré) ; remplacée en test. */
export type Confirm = (message: string) => boolean | Promise<boolean>;

export class FilesStore {
  tabs = $state<FileTab[]>([]);
  activeId = $state<string | null>(null);
  settings = $state<Settings | null>(null);
  /** Id de l'espace fictif des demandes à l'assistant (`ai-stream`). */
  aiWorkspaceId = $state<string | null>(null);
  loaded = $state(false);
  toasts = $state<Toast[]>([]);

  readonly #api: FilesBackend;
  readonly #confirm: Confirm;
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Enregistrement en cours par onglet (un seul à la fois, les suivants attendent). */
  readonly #inflight = new Map<string, Promise<boolean>>();
  /** Échecs d'écriture consécutifs par onglet (délai du nouvel essai). */
  readonly #failures = new Map<string, number>();
  #toastSeq = 0;
  #unlisten: (() => void) | null = null;

  constructor(api: FilesBackend = tauriBackend, confirm: Confirm = (m) => window.confirm(m)) {
    this.#api = api;
    this.#confirm = confirm;
  }

  get active(): FileTab | null {
    return this.tabs.find((t) => t.id === this.activeId) ?? null;
  }

  tab(id: string): FileTab | undefined {
    return this.tabs.find((t) => t.id === id);
  }

  /** Modifications pas encore écrites. */
  dirty(t: FileTab): boolean {
    return t.text !== t.saved;
  }

  // ---------------------------------------------------------------- démarrage

  /**
   * Abonnements d'abord (aucun fichier ouvert entre-temps n'est manqué), puis
   * fichiers ouverts et messages en attente. Les réglages sont lus en parallèle.
   */
  async init(): Promise<void> {
    const settingsP = this.#api.getSettings();
    settingsP.catch(() => {});
    try {
      this.#unlisten = await this.#api.listen({
        opened: (id) => void this.onOpened(id),
        changed: (id, kind) => void this.onExternal(id, kind),
        notice: (messages) => messages.forEach((m) => this.toast("warn", m)),
      });
    } catch {
      /* hors de Tauri */
    }
    try {
      const s = await this.#api.session();
      this.aiWorkspaceId = s.aiWorkspaceId;
      for (const f of s.files) this.add(f, false);
      if (!this.activeId && this.tabs.length) this.activeId = this.tabs[this.tabs.length - 1].id;
      s.notices.forEach((m) => this.toast("warn", m));
    } catch (e) {
      this.toast("error", errorText(e));
    }
    this.loaded = true;
    try {
      this.settings = await settingsP;
    } catch (e) {
      this.toast("error", errorText(e));
    }
  }

  dispose(): void {
    this.#unlisten?.();
    this.#unlisten = null;
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#timers.clear();
  }

  /** Ajoute l'onglet (ou le retrouve) ; `activate` : il devient l'onglet actif. */
  add(view: FileView, activate = true): FileTab {
    let t = this.tab(view.id);
    if (!t) {
      this.tabs.push({ id: view.id, view, saved: view.text, text: view.text, banner: view.missing ? { kind: "removed" } : null, reloadSeq: 0 });
      t = this.tabs[this.tabs.length - 1];
    }
    if (activate) this.activeId = view.id;
    return t;
  }

  /** `file-opened` : nouvel onglet, ou onglet existant activé (§ 2). */
  async onOpened(id: string): Promise<void> {
    if (this.tab(id)) {
      this.activeId = id;
      return;
    }
    try {
      this.add(await this.#api.get(id));
    } catch (e) {
      this.toast("error", errorText(e));
    }
  }

  activate(id: string): void {
    if (this.tab(id)) this.activeId = id;
  }

  /** Ctrl+Tab / Ctrl+Maj+Tab. */
  cycle(delta: number): void {
    const n = this.tabs.length;
    if (n < 2) return;
    const i = this.tabs.findIndex((t) => t.id === this.activeId);
    this.activeId = this.tabs[(((i + delta) % n) + n) % n].id;
  }

  // ------------------------------------------------------------ enregistrement

  /** Texte modifié dans l'éditeur : enregistrement différé (§ 5). */
  edit(id: string, text: string): void {
    const t = this.tab(id);
    if (!t) return;
    t.text = text;
    if (t.view.readOnly || this.blocked(t)) return;
    this.schedule(id);
  }

  /** Conflit ou fichier supprimé : seule une demande explicite écrit (une erreur d'écriture n'arrête rien). */
  private blocked(t: FileTab): boolean {
    return !!t.banner && t.banner.kind !== "error";
  }

  private schedule(id: string, delay = AUTOSAVE_MS): void {
    const prev = this.#timers.get(id);
    if (prev) clearTimeout(prev);
    this.#timers.set(
      id,
      setTimeout(() => {
        this.#timers.delete(id);
        void this.flush(id);
      }, delay),
    );
  }

  /** Erreur d'écriture : bandeau gardé, nouvel essai de plus en plus espacé. */
  private retryLater(id: string): void {
    const n = (this.#failures.get(id) ?? 0) + 1;
    this.#failures.set(id, n);
    const t = this.tab(id);
    if (t && this.dirty(t) && !t.view.readOnly) this.schedule(id, Math.min(RETRY_MS * 2 ** (n - 1), RETRY_MAX_MS));
  }

  private cancelTimer(id: string): void {
    const t = this.#timers.get(id);
    if (t) clearTimeout(t);
    this.#timers.delete(id);
  }

  /**
   * Écrit l'onglet `id` s'il a des modifications (`force` : même en conflit
   * ou fichier supprimé). `true` si plus rien n'attend.
   */
  async flush(id: string, force = false): Promise<boolean> {
    this.cancelTimer(id);
    const prev = this.#inflight.get(id);
    if (prev) await prev.catch(() => false);
    const run = this.write(id, force);
    this.#inflight.set(id, run);
    try {
      return await run;
    } finally {
      if (this.#inflight.get(id) === run) this.#inflight.delete(id);
    }
  }

  private async write(id: string, force: boolean): Promise<boolean> {
    const t = this.tab(id);
    if (!t) return true;
    if (!this.dirty(t) && !force) return true;
    if (t.view.readOnly) return !this.dirty(t);
    // Bandeau affiché : seule une demande explicite (force) écrit.
    if (this.blocked(t) && !force) return false;
    const text = t.text;
    let status: FileSaveStatus;
    try {
      status = await this.#api.save(id, text, force);
    } catch (e) {
      const cur = this.tab(id);
      if (cur) {
        cur.banner = { kind: "error", message: errorText(e) };
        this.retryLater(id);
      }
      return false;
    }
    const cur = this.tab(id);
    if (!cur) return true;
    switch (status) {
      case "saved":
      case "unchanged":
        this.#failures.delete(id);
        cur.saved = text;
        cur.banner = null;
        if (cur.view.missing) cur.view = { ...cur.view, missing: false };
        // Frappes arrivées pendant l'écriture : un nouvel enregistrement suivra.
        if (this.dirty(cur)) this.schedule(id);
        return !this.dirty(cur);
      case "conflict":
        cur.banner = { kind: "conflict" };
        return false;
      case "missing":
        cur.banner = { kind: "removed" };
        return false;
    }
  }

  /** Ctrl+S : écrit l'onglet actif tout de suite. */
  saveNow(): Promise<boolean> {
    return this.activeId ? this.flush(this.activeId) : Promise.resolve(true);
  }

  /** Vide le tampon de tous les onglets ; `true` si tout est écrit. */
  async flushAll(): Promise<boolean> {
    const results = await Promise.all(this.tabs.map((t) => this.flush(t.id)));
    return results.every(Boolean);
  }

  // ------------------------------------------------- changements externes (§ 7)

  async onExternal(id: string, kind: FileChangeKind): Promise<void> {
    const t = this.tab(id);
    if (!t) return;
    if (kind === "removed") {
      this.cancelTimer(id);
      t.banner = { kind: "removed" };
      t.view = { ...t.view, missing: true };
      return;
    }
    // Une écriture en cours finit d'abord (son issue dit s'il y a conflit).
    const pending = this.#inflight.get(id);
    if (pending) await pending.catch(() => false);
    const cur = this.tab(id);
    if (!cur) return;
    if (cur.banner?.kind === "removed") {
      // Fichier revenu (recréé, renommé en retour) : bandeau levé. Texte en
      // attente : écriture normale, Rust répond « conflit » si le contenu
      // revenu n'est pas celui qu'on connaissait.
      cur.banner = null;
      cur.view = { ...cur.view, missing: false };
      if (this.dirty(cur)) await this.flush(id);
      else await this.reload(id);
      return;
    }
    if (this.dirty(cur) || this.#timers.has(id)) cur.banner = { kind: "conflict" };
    else await this.reload(id);
  }

  /**
   * « Recharger » : le texte du disque remplace celui de l'éditeur. Frappe
   * arrivée pendant la relecture : rien n'est écrasé, bandeau de conflit.
   */
  async reload(id: string): Promise<void> {
    this.cancelTimer(id);
    const before = this.tab(id)?.text;
    try {
      const view = await this.#api.reload(id);
      const t = this.tab(id);
      if (!t) return;
      if (t.text !== before) {
        t.view = view;
        t.saved = view.text;
        t.banner = { kind: "conflict" };
        return;
      }
      this.#failures.delete(id);
      t.view = view;
      t.saved = view.text;
      t.text = view.text;
      t.banner = null;
      t.reloadSeq++;
    } catch (e) {
      const t = this.tab(id);
      if (t) t.banner = e instanceof ApiError && e.kind === "notFound" ? { kind: "removed" } : { kind: "error", message: errorText(e) };
    }
  }

  /** « Garder ma version » / « Enregistrer ici » : écriture forcée. */
  keepMine(id: string): Promise<boolean> {
    return this.flush(id, true);
  }

  // ------------------------------------------------------------- fermeture

  /**
   * Ferme l'onglet après avoir vidé son tampon ; texte non écrit : confirmation.
   * `false` si l'utilisateur garde l'onglet.
   */
  async close(id: string): Promise<boolean> {
    const t = this.tab(id);
    if (!t) return true;
    const ok = await this.flush(id);
    if (!ok && this.dirty(t) && !(await this.#confirm(`« ${t.view.name} » a des modifications non enregistrées. Fermer quand même ?`))) return false;
    this.drop(id);
    await this.#api.close(id).catch(() => null);
    return true;
  }

  /** Retire l'onglet localement (fermé côté Rust, ou à fermer). */
  private drop(id: string): void {
    this.cancelTimer(id);
    this.#failures.delete(id);
    const i = this.tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    this.tabs.splice(i, 1);
    if (this.activeId === id) this.activeId = this.tabs[Math.min(i, this.tabs.length - 1)]?.id ?? null;
  }

  /** Textes non enregistrés (fermeture de la fenêtre). */
  unsavedNames(): string[] {
    return this.tabs.filter((t) => this.dirty(t)).map((t) => t.view.name);
  }

  // ---------------------------------------------------------- passerelle (§ 11)

  workspaces(): Promise<WorkspaceInfo[]> {
    return this.#api.listWorkspaces();
  }

  /**
   * « Ajouter à un espace » : tampon vidé, puis copie ou déplacement par Rust,
   * qui ferme l'onglet et ouvre la page dans la fenêtre principale.
   */
  async addToWorkspace(id: string, ws: string, mode: FileTransferMode): Promise<FileTransferReport | null> {
    const t = this.tab(id);
    if (!t) return null;
    if (!(await this.flush(id))) {
      this.toast("error", "Enregistrez d'abord le fichier (modifications en attente ou conflit).");
      return null;
    }
    try {
      const report = await this.#api.addToWorkspace(id, ws, mode);
      this.drop(id);
      report.warnings.forEach((w) => this.toast("warn", w));
      return report;
    } catch (e) {
      this.toast("error", errorText(e));
      return null;
    }
  }

  async openDialog(): Promise<void> {
    try {
      const views = await this.#api.openDialog();
      for (const v of views) this.add(v);
    } catch (e) {
      this.toast("error", errorText(e));
    }
  }

  reveal(id: string): void {
    this.#api.reveal(id).catch((e) => this.toast("error", errorText(e)));
  }

  /** Réglages de l'assistant (consentement) : fusionnés aux réglages lus sur le disque. */
  async writeSettings(patch: Partial<Settings>): Promise<Settings | null> {
    try {
      const cur = await this.#api.getSettings();
      const saved = await this.#api.setSettings({ ...cur, ...patch });
      this.settings = saved;
      return saved;
    } catch (e) {
      this.toast("error", errorText(e));
      return null;
    }
  }

  // ------------------------------------------------------------------ toasts

  toast(kind: Toast["kind"], text: string): void {
    const id = ++this.#toastSeq;
    this.toasts.push({ id, kind, text });
    setTimeout(() => this.dismiss(id), kind === "error" ? 8000 : 5000);
  }

  dismiss(id: number): void {
    const i = this.toasts.findIndex((t) => t.id === id);
    if (i >= 0) this.toasts.splice(i, 1);
  }
}
