// Service front de l'assistant IA (lot 7).
//
// - État réactif (runes) partagé par le panneau (🩵), la pilule et le slash (🟨) :
//   ouverture du panneau, statut du CLI, conversation de l'espace courant,
//   phase de la demande du panneau, alerte de quota, consentement.
// - Une demande = un `requestId` choisi ICI avant `ai_start` (contrat) : le flux
//   `ai-stream` est écouté une fois pour toutes (`init`) et filtré par
//   `workspaceId` (espace courant) + `requestId` (demande connue et en vol).
// - Les `delta` sont regroupés et appliqués une fois par image
//   (`requestAnimationFrame`) ; `done` / `error` vident d'abord le tampon.
// - Annulation : locale et immédiate (les événements suivants de la demande sont
//   ignorés), puis `ai_cancel` en arrière-plan.
// - Conversations : en mémoire, par espace, pendant la session (Q7) ; rien sur disque.
// - Insertion « au curseur du dernier éditeur actif » (Q5, plan §3.4) : les
//   éditeurs s'enregistrent par `registerEditor(groupId, pageId, api)`, le
//   panneau appelle `insertAtCursor(text)`.
// - Réglages (lot 11) : `enabled` (désactivé ⇒ aucun point d'entrée : bouton de
//   la barre d'onglets, Ctrl+J, pilule, slash, extras), consentement de 1re
//   utilisation, modèles et portée par défaut, persistés dans `settings.json`
//   (commande `set_settings`, via `app.updateSettings` : un seul écrivain).
import { ApiError, call, commands, errorText, events } from "../api";
import type {
  AiAction,
  AiError,
  AiErrorCode,
  AiModel,
  AiPhase,
  AiQuota,
  AiRequest,
  AiScope,
  AiSetupAction,
  AiSetupDone,
  AiSource,
  AiStatus,
  AiStream,
  AiTurn,
  Settings,
} from "../api";
import { rememberLanguage } from "./actions";
import { newDropId, postDroppedFiles } from "../fileDrop";
import {
  MAX_ATTACHMENTS,
  MAX_TOTAL_BYTES,
  MSG as ATTACH_MSG,
  classify,
  classifySource,
  fileSource,
  MAX_TEXT_CHARS,
  mentionOf,
  pastedText,
  payloadOf,
  placeholder,
  prepareFile,
  refOf,
  totalBytes,
  wireSource,
  type AiAttachmentMention,
  type AiAttachmentPayload,
  type AiPendingAttachment,
  type AttachSource,
  type ImageCodec,
} from "./attachments";

// ------------------------------------------------------------------ types

/** État visuel (orbe) : dérivé des événements. */
export type AiUiPhase = "idle" | "listen" | "search" | "write" | "done" | "error";

/** Codes d'erreur vus par l'interface : ceux du contrat + refus locaux. */
export type AiFrontErrorCode = AiErrorCode | "consentRequired" | "noWorkspace" | "noEditor" | "failed";

export interface AiFrontError {
  code: AiFrontErrorCode;
  /** En français, à afficher tel quel. */
  message: string;
}

/** État du CLI Claude Code pour l'interface. */
export type AiCliState = "unknown" | "ok" | "missing" | "notLoggedIn" | "apiKey" | "disabled";

/** Libellés des opérations d'installation et de connexion (annonces, réglages). */
export const SETUP_PROGRESS: Record<AiSetupAction, string> = {
  install: "Installation de Claude Code en cours : suivez la fenêtre PowerShell. Note détectera Claude Code tout seul.",
  login: "Connexion en cours : terminez la connexion dans votre navigateur.",
  loginSso: "Connexion d'entreprise en cours : terminez la connexion dans votre navigateur.",
  logout: "Déconnexion de Claude Code…",
  update: "Mise à jour de Claude Code en cours…",
  openHelp: "",
};

export interface AiChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  action: AiAction;
  scope: AiScope;
  /** Notes lues (portée « Tout l'espace ») : cibles des `[n]`. */
  sources: AiSource[];
  state: "streaming" | "done" | "error" | "cancelled";
  error: AiFrontError | null;
  requestId: string | null;
  /** Page de l'éditeur au moment de la demande. */
  pageId: string | null;
  /** Pièces jointes à la question (mention et miniature seulement, jamais le contenu). */
  attachments?: AiAttachmentMention[];
}

/** Rappels d'une demande lancée par `run` (pilule, slash, extras). */
export interface AiRunHandlers {
  onPhase?(phase: AiUiPhase): void;
  onSources?(sources: AiSource[]): void;
  /** `chunk` : texte ajouté depuis le dernier appel ; `full` : réponse jusqu'ici. */
  onDelta?(chunk: string, full: string): void;
  onDone?(full: string): void;
  /** Fin en erreur (annulation comprise : `code === "cancelled"`) ; `partial` : texte déjà reçu. */
  onError?(error: AiFrontError, partial: string): void;
}

/** Demande sans identifiant (choisi par le service). */
export type AiRunRequest = Omit<AiRequest, "requestId" | "history" | "scope"> & {
  scope?: AiScope;
  history?: AiTurn[];
  /** Pièces jointes de la question du panneau (envoyées une seule fois). */
  attachments?: AiAttachmentPayload[];
};

export interface AiRun {
  requestId: string;
  cancel(): void;
}

/** Éditeur enregistré (PagePane) : contexte de la note et insertion au curseur. */
export interface AiEditorApi {
  /** Texte courant de l'éditeur (modifications non enregistrées comprises). */
  getText(): string;
  /** Position du curseur en unités UTF-16 (indice JS) ; facultative. */
  getCursor?(): number | null;
  /** Insère au curseur en UNE étape d'annulation ; `false` si impossible (lecture seule…). */
  insertAtCursor(text: string): boolean;
  isReadOnly?(): boolean;
  /** Rend le focus à l'éditeur (après « Insérer dans la note », fermeture du panneau…). */
  focus?(): void;
}

export interface AiEditorEntry {
  groupId: string;
  pageId: string;
  /** Espace de la page (par défaut : l'espace courant à l'enregistrement). */
  workspaceId: string | null;
  api: AiEditorApi;
}

/** Stockage du consentement de 1re utilisation, injecté en test. Par défaut :
 * les réglages persistés (`Settings.aiConsent`). */
export interface ConsentStore {
  get(): boolean;
  set(v: boolean): void;
}

/** Réglages de l'assistant (section « Assistant IA » des réglages). */
export interface AiPrefs {
  enabled: boolean;
  panelModel: AiModel;
  inlineModel: AiModel;
  consent: boolean;
  defaultScope: AiScope;
}

/** Champs `ai*` de `Settings` (les autres réglages ne sont jamais écrits ici). */
export type AiSettingsPatch = Partial<Pick<Settings, "aiEnabled" | "aiPanelModel" | "aiInlineModel" | "aiConsent" | "aiDefaultScope">>;

/**
 * Écriture des réglages : `app.updateSettings`, seul écrivain de
 * `settings.json`, posé par `app.init` (`ai.setWriter`). Renvoie les réglages
 * enregistrés (normalisés par Rust), ou `null` si l'écriture a échoué (l'écrivain
 * signale l'échec lui-même) ; une exception vaut échec.
 */
export type AiSettingsWriter = (patch: AiSettingsPatch) => Promise<Partial<Settings> | null>;

/** Lancement d'une demande (remplace `ai_start`, voir `AiService.setStarter`). */
export type AiStarter = (request: AiRequest) => ReturnType<typeof commands.aiStart>;

/** Défauts (décisions Q2, Q15) : activé, Sonnet pour le panneau, Haiku pour le reste. */
export const AI_PREFS_DEFAULT: Readonly<AiPrefs> = { enabled: true, panelModel: "sonnet", inlineModel: "haiku", consent: false, defaultScope: "note" };

const MODELS: readonly AiModel[] = ["haiku", "sonnet", "opus"];
const SCOPES: readonly AiScope[] = ["note", "workspace"];

/** Réglages lus (valeurs absentes ou inconnues ⇒ défauts). */
export function prefsFromSettings(s: Partial<Settings> | null | undefined): AiPrefs {
  const d = AI_PREFS_DEFAULT;
  const model = (m: unknown, def: AiModel) => (MODELS.includes(m as AiModel) ? (m as AiModel) : def);
  return {
    enabled: typeof s?.aiEnabled === "boolean" ? s.aiEnabled : d.enabled,
    panelModel: model(s?.aiPanelModel, d.panelModel),
    inlineModel: model(s?.aiInlineModel, d.inlineModel),
    consent: typeof s?.aiConsent === "boolean" ? s.aiConsent : d.consent,
    defaultScope: SCOPES.includes(s?.aiDefaultScope as AiScope) ? (s!.aiDefaultScope as AiScope) : d.defaultScope,
  };
}


// --------------------------------------------------------------- constantes

/** Bornes de l'historique renvoyé : tours (messages) et caractères, comme
 * `prompt.rs` (MAX_HISTORY_TURNS, MAX_HISTORY_CHARS). */
export const HISTORY_MAX_TURNS = 6;
export const HISTORY_MAX_CHARS = 16_000;
/** Seuil d'alerte de quota (plan §8). */
export const QUOTA_ALERT = 0.9;
/** Délai (ms) entre le premier affichage complet et la lecture de l'état de Claude Code (`ai_status`). */
export const STATUS_CHECK_DELAY_MS = 4000;

/** Ancien emplacement du consentement (avant le lot 11) : repris une fois dans les réglages. */
export const LEGACY_CONSENT_KEY = "note.ai.consent";

const DISABLED: AiFrontError = { code: "disabled", message: "L'assistant est désactivé dans les réglages." };

const LOCAL_MESSAGES: Record<"consentRequired" | "noWorkspace" | "noEditor", string> = {
  consentRequired: "Acceptez l'envoi des données à Anthropic pour utiliser l'assistant.",
  noWorkspace: "Aucun espace de travail ouvert.",
  noEditor: "Ouvrez une note pour interroger l'assistant.",
};

const CANCELLED: AiFrontError = { code: "cancelled", message: "Demande annulée." };

const PHASES: Record<AiPhase, AiUiPhase> = { reading: "search", thinking: "listen", writing: "write" };

/** Consentement laissé par une version précédente dans le localStorage. */
function readLegacyConsent(): boolean {
  try {
    return globalThis.localStorage?.getItem(LEGACY_CONSENT_KEY) === "1";
  } catch {
    return false;
  }
}

/** Efface l'ancienne clé (seulement une fois l'accord enregistré dans les réglages). */
function clearLegacyConsent(): void {
  try {
    globalThis.localStorage?.removeItem(LEGACY_CONSENT_KEY);
  } catch {
    /* stockage indisponible */
  }
}

function uuid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Ordonnanceur des vidages de deltas (remplaçable en test). */
export type FrameScheduler = (fn: () => void) => void;

const defaultScheduler: FrameScheduler = (fn) => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => fn());
  else setTimeout(fn, 16);
};

interface Inflight {
  id: string;
  W: string;
  action: AiAction;
  /** Texte appliqué (visible). */
  text: string;
  /** Deltas reçus pas encore appliqués. */
  pending: string;
  handlers: AiRunHandlers;
  /** Message assistant du panneau (sinon : demande « en ligne »). */
  message: AiChatMessage | null;
  /** Dernière phase signalée (rappel seulement à chaque changement). */
  phase: AiUiPhase | null;
  /** Annulée (Stop, bascule d'espace…), à distinguer d'une fin normale. */
  cancelled?: boolean;
}

// ----------------------------------------------------------------- service

export class AiService {
  /** Panneau ouvert. */
  open = $state(false);
  /** Dernier `ai_status` lu (null : pas encore lu). */
  status = $state<AiStatus | null>(null);
  /** État du CLI pour l'interface (message « introuvable », « non connecté »…). */
  cli = $state<AiCliState>("unknown");
  /** Message à afficher pour `cli` (null si `ok` / `unknown`). */
  cliMessage = $state<string | null>(null);
  /** Installation / connexion / mise à jour de Claude Code en cours (`ai_setup`). */
  setupBusy = $state<AiSetupAction | null>(null);
  /** Échec de la dernière opération (`ai_setup` refusé ou `ai-setup-done` en échec). */
  setupError = $state<{ action: AiSetupAction; message: string } | null>(null);
  /** Incrémenté quand le champ de question doit prendre le focus (connexion réussie). */
  focusTick = $state(0);
  /** Phase de la demande du panneau (orbe du panneau). */
  phase = $state<AiUiPhase>("idle");
  /** Portée du segment « Peut lire ». */
  scope = $state<AiScope>("note");
  /** Dernière alerte de quota (≥ 90 % ou limite atteinte), effaçable. */
  quota = $state<AiQuota | null>(null);
  /** Une demande de consentement attend la réponse de l'utilisateur (dialogue à afficher). */
  consentPending = $state(false);
  /** Consentement de 1re utilisation donné. */
  consented = $state(false);
  /**
   * Assistant activé (réglages). **État unique des points d'entrée** : faux ⇒
   * bouton de la barre d'onglets, Ctrl+J, bouton IA de la pilule, slash et
   * extras masqués ; `run` / `ask` / `explain` refusent (`disabled`).
   * Faux tant que les réglages ne sont pas lus (`prefsLoaded`) : rien ne
   * s'affiche puis disparaît ; si la lecture échoue, les défauts s'appliquent
   * (activé).
   */
  enabled = $state(false);
  /**
   * Outils IA « en ligne » affichables : assistant activé **et** CLI trouvé
   * (`ok`, ou `notLoggedIn` : le CLI est là, l'erreur dira de se connecter).
   * Faux tant que l'état du CLI est inconnu (`ai_status` lu quelques secondes
   * après le démarrage, ou à la première ouverture d'une fonction IA :
   * `scheduleStatusCheck` / `ensureStatus`, pas par
   * `init`) : bouton IA et suggestion de la pilule, menu « / », orbe « Écrire
   * avec l'IA » et « Suggérer » des emojis n'apparaissent pas puis
   * disparaissent. Le panneau, lui, suit `enabled` (il explique l'installation).
   */
  inlineAvailable = $derived(this.enabled && (this.cli === "ok" || this.cli === "notLoggedIn"));
  /** Réglages de l'assistant (section « Assistant IA »). */
  prefs = $state<AiPrefs>({ ...AI_PREFS_DEFAULT });
  /** Réglages lus depuis `settings.json` (sinon : défauts en attendant). */
  prefsLoaded = $state(false);
  /** Conversations par espace (mémoire de session). */
  conversations = $state<Record<string, AiChatMessage[]>>({});
  /** Id de la demande en cours du panneau. */
  panelRequestId = $state<string | null>(null);
  /** Pièces jointes en attente de la prochaine question du panneau (mémoire seulement). */
  attachments = $state<AiPendingAttachment[]>([]);
  /** Refus de pièces jointes (6e pièce, trop lourd, type refusé…), cumulés, effaçables. */
  attachNotices = $state<string[]>([]);

  #W: string | null = null;
  #inflight = new Map<string, Inflight>();
  #editors = new Map<string, AiEditorEntry>();
  /** Ordre d'activité des éditeurs (dernier = le plus récent). */
  #editorOrder: string[] = [];
  #flushQueued = false;
  #schedule: FrameScheduler;
  /** Consentement injecté (tests) ; `null` : réglages persistés. */
  #consent: ConsentStore | null;
  #writeSettings: AiSettingsWriter | null;
  #starter: AiStarter | null = null;
  #loadingPrefs: Promise<void> | null = null;
  /** Numéro de la dernière écriture (seule sa réponse resynchronise `prefs`). */
  #writeSeq = 0;
  #accepting: Promise<boolean> | null = null;
  #consentWaiters: ((ok: boolean) => void)[] = [];
  #unlisten: (() => void) | null = null;
  #listening: Promise<void> | null = null;
  #unlistenSetup: (() => void) | null = null;
  /** Génération d'écoute (invalidée par `dispose`). */
  #gen = 0;
  /** Génération des pièces jointes (invalidée quand elles sont vidées : préparations en cours ignorées). */
  #attachGen = 0;
  #codec: ImageCodec | undefined;
  /** Lecture différée de `ai_status` programmée (`scheduleStatusCheck`). */
  #statusTimer: ReturnType<typeof setTimeout> | null = null;
  /** Lecture de l'état du CLI demandée (délai écoulé ou fonction IA ouverte). */
  #statusDue = false;
  /** Lecture `ai_status` en cours (une ouverture ou une lecture différée n'en relance pas une autre). */
  #statusRead: Promise<AiStatus | null> | null = null;
  /** Lecture automatique déjà tentée (délai ou « / ») : pas de nouvel essai hors panneau. */
  #statusTried = false;

  constructor(opts: { schedule?: FrameScheduler; consent?: ConsentStore; writeSettings?: AiSettingsWriter; codec?: ImageCodec } = {}) {
    this.#schedule = opts.schedule ?? defaultScheduler;
    this.#codec = opts.codec;
    this.#consent = opts.consent ?? null;
    this.#writeSettings = opts.writeSettings ?? null;
    this.consented = this.#consent ? this.#consent.get() : false;
    // Consentement injecté (tests) : aucun réglage à attendre.
    if (this.#consent) {
      this.enabled = true;
      this.prefsLoaded = true;
    }
  }

  /** Écrivain des réglages (posé par `app.init` : `app.updateSettings`). */
  setWriter(w: AiSettingsWriter | null): void {
    this.#writeSettings = w;
  }

  /**
   * Lanceur des demandes : `ai_start` par défaut ; fenêtre « Fichiers » (mode
   * fichier simple, décisions du 16/12/2026 § 10) : `file_ai_start`, sans espace.
   */
  setStarter(s: AiStarter | null): void {
    this.#starter = s;
  }

  // ---------------------------------------------------------- réglages (lot 11)

  /**
   * Lit les réglages de l'assistant (`get_settings`) ; une seule fois sauf
   * `force` (resynchronisation après un échec d'écriture). Première lecture
   * en échec : défauts (activé, sans consentement) pour ne pas masquer
   * l'assistant pour toujours.
   */
  loadPrefs(force = false, from?: Promise<Partial<Settings>>): Promise<void> {
    if (!this.#loadingPrefs || force) {
      this.#loadingPrefs = (async () => {
        try {
          const s = await (from ?? call(commands.getSettings()));
          this.applySettings(s);
        } catch {
          if (!this.prefsLoaded) this.applySettings(null);
        }
      })();
    }
    return this.#loadingPrefs;
  }

  /**
   * Applique des réglages lus ou enregistrés. `migrate` (appelé par
   * `app.init` une fois `app.settings` chargé) : reprend le consentement
   * laissé dans le localStorage par une version précédente ; l'ancienne clé
   * n'est effacée qu'une fois l'accord enregistré.
   */
  applySettings(s: Partial<Settings> | null | undefined, opts: { migrate?: boolean } = {}): void {
    const prev = this.prefs;
    const next = prefsFromSettings(s);
    if (opts.migrate && !this.#consent && readLegacyConsent()) {
      if (next.consent) clearLegacyConsent();
      else
        void this.write({ aiConsent: true }).then((ok) => {
          if (ok) clearLegacyConsent();
        });
    }
    this.prefs = next;
    if (!this.prefsLoaded || next.defaultScope !== prev.defaultScope) this.scope = next.defaultScope;
    this.prefsLoaded = true;
    if (!this.#consent) this.consented = next.consent;
    this.setEnabledState(next.enabled);
  }

  /**
   * Modifie des réglages de l'assistant (dialogue des réglages) : appliqués
   * aussitôt, puis enregistrés ; la valeur enregistrée (normalisée) fait foi,
   * et un échec relit les réglages. Le consentement accordé, lui, ne compte
   * qu'une fois enregistré (`acceptConsent`) ; retiré, il l'est aussitôt.
   * Renvoie `true` si l'écriture a réussi.
   */
  async updatePrefs(patch: Partial<AiPrefs>): Promise<boolean> {
    const next: AiPrefs = { ...this.prefs, ...patch };
    const scopeChanged = next.defaultScope !== this.prefs.defaultScope;
    if (patch.consent === true && !this.#consent && this.#writeSettings) next.consent = this.prefs.consent;
    this.prefs = next;
    if (scopeChanged) this.scope = next.defaultScope;
    if (patch.consent === false) this.consented = false;
    if (patch.consent !== undefined && this.#consent) {
      this.#consent.set(patch.consent);
      this.consented = patch.consent;
    }
    if (patch.consent === true && !this.#consent && !this.#writeSettings) this.consented = true;
    this.setEnabledState(next.enabled);
    const out: AiSettingsPatch = {};
    if (patch.enabled !== undefined) out.aiEnabled = patch.enabled;
    if (patch.panelModel !== undefined) out.aiPanelModel = patch.panelModel;
    if (patch.inlineModel !== undefined) out.aiInlineModel = patch.inlineModel;
    if (patch.consent !== undefined) out.aiConsent = patch.consent;
    if (patch.defaultScope !== undefined) out.aiDefaultScope = patch.defaultScope;
    const ok = await this.write(out);
    if (ok && patch.consent === true) {
      this.consented = true;
      this.prefs = { ...this.prefs, consent: true };
    }
    if (patch.enabled !== undefined || patch.panelModel !== undefined || patch.inlineModel !== undefined) {
      // `ai_status` relu après l'enregistrement (activé ⇒ recherche du CLI ; modèles affichés).
      void this.refreshStatus();
    }
    return ok;
  }

  /**
   * Enregistre `patch` ; `true` si l'écriture a réussi (sans écrivain : rien
   * n'est persisté, réussite locale). La réponse de la dernière écriture
   * resynchronise `prefs` ; un échec relit les réglages.
   */
  private async write(patch: AiSettingsPatch): Promise<boolean> {
    if (Object.keys(patch).length === 0) return true;
    const w = this.#writeSettings;
    if (!w) return true;
    const my = ++this.#writeSeq;
    let saved: Partial<Settings> | null = null;
    try {
      saved = await w(patch);
    } catch {
      saved = null;
    }
    if (!saved) {
      // Échec (l'écrivain l'a signalé) : retour à ce qui est enregistré.
      await this.loadPrefs(true);
      return false;
    }
    if (my === this.#writeSeq) this.applySettings(saved);
    return true;
  }

  /** Activé / désactivé : désactiver ferme le panneau, annule tout et clôt la demande de consentement. */
  private setEnabledState(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    if (!on) {
      this.open = false;
      this.cancelAll();
      this.clearAttachments();
      this.settleConsent(false);
      this.phase = "idle";
      this.setCli("disabled", DISABLED.message);
    } else {
      this.setCli("unknown", null);
    }
  }

  // ------------------------------------------------------------ cycle de vie

  /** Écoute `ai-stream` (une seule fois). À appeler au démarrage de l'app. */
  init(settings?: Promise<Partial<Settings>>): Promise<void> {
    // Réglages de l'assistant. L'état du CLI (`ai_status`, qui lance
    // `claude --version`) n'est PAS lu ici : il ralentirait le démarrage ;
    // voir `scheduleStatusCheck` / `ensureStatus`.
    void this.loadPrefs(false, settings).then(() => {
      if (this.#statusDue) void this.ensureStatus();
    });
    if (!this.#listening) {
      const gen = ++this.#gen;
      // Fin des opérations d'installation et de connexion (`ai_setup`).
      try {
        void events.aiSetupDone
          .listen(({ payload }) => void this.onSetupDone(payload))
          .then((un) => {
            if (gen !== this.#gen) un();
            else this.#unlistenSetup = un;
          })
          .catch(() => {});
      } catch {
        // Pas d'IPC (tests) : rien à écouter.
      }
      this.#listening = events.aiStream
        .listen(({ payload }) => this.onStream(payload))
        .then((un) => {
          // `dispose` est passé entre-temps : cet écouteur tardif est
          // retiré aussitôt, jamais doublé.
          if (gen !== this.#gen) un();
          else this.#unlisten = un;
        })
        .catch((e: unknown) => {
          // Échec : un prochain `init` réessaie.
          if (gen === this.#gen) this.#listening = null;
          throw e;
        });
    }
    return this.#listening;
  }

  /** Arrête l'écoute, annule tout et clôt les attentes de consentement (tests, fermeture). */
  dispose(): void {
    if (this.#statusTimer !== null) clearTimeout(this.#statusTimer);
    this.#statusTimer = null;
    this.#gen++;
    this.cancelAll();
    this.clearAttachments();
    this.settleConsent(false);
    this.#unlisten?.();
    this.#unlisten = null;
    this.#unlistenSetup?.();
    this.#unlistenSetup = null;
    this.#listening = null;
  }

  /** Espace courant. Changer d'espace annule toutes les demandes en vol. */
  get workspaceId(): string | null {
    return this.#W;
  }

  setWorkspace(W: string | null): void {
    if (W === this.#W) return;
    this.cancelAll();
    // Pièces jointes de l'espace quitté : jamais envoyées dans un autre.
    this.clearAttachments();
    this.#W = W;
    this.phase = "idle";
    // Le quota concerne le compte, pas l'espace : l'alerte est gardée.
  }

  /**
   * Lecture différée de l'état du CLI au démarrage : `delayMs` après le premier
   * affichage complet (appelé par `app.init`), ou plus tôt à la première
   * ouverture d'une fonction IA (`ensureStatus`, `openPanel`), selon le premier
   * des deux. Tant que l'état est inconnu, les outils IA en ligne restent
   * masqués (`inlineAvailable`).
   */
  scheduleStatusCheck(delayMs = STATUS_CHECK_DELAY_MS): void {
    if (this.#statusTimer !== null || this.#statusDue) return;
    this.#statusTimer = setTimeout(() => {
      this.#statusTimer = null;
      void this.ensureStatus();
    }, delayMs);
  }

  /** Lecture demandée : le délai du démarrage n'a plus lieu d'attendre. */
  #statusAsked(): void {
    this.#statusDue = true;
    if (this.#statusTimer !== null) clearTimeout(this.#statusTimer);
    this.#statusTimer = null;
  }

  /**
   * Lit l'état du CLI s'il est encore inconnu (première ouverture d'une fonction
   * IA, ou délai du démarrage écoulé). Renvoie la lecture à attendre, ou `null`
   * s'il n'y a rien à attendre : état connu, assistant désactivé, ou lecture
   * déjà tentée sans résultat (une seule tentative automatique ; le panneau,
   * lui, relit à chaque ouverture). Lecture en cours : la même est renvoyée.
   * Réglages pas encore lus : lu dès qu'ils le sont.
   */
  ensureStatus(): Promise<void> | null {
    this.#statusAsked();
    if (this.#statusRead) return this.#statusRead.then(() => {});
    if (!this.prefsLoaded) return this.loadPrefs().then(() => this.ensureStatus() ?? undefined);
    if (!this.enabled || this.cli !== "unknown" || this.#statusTried) return null;
    this.#statusTried = true;
    return this.refreshStatus().then(() => {});
  }

  /**
   * Relit l'état du CLI (aucun appel à l'IA). `force` : bouton « Vérifier »
   * des réglages, l'état de connexion est relu sans cache (`ai_recheck`) ;
   * sinon Rust le garde quelques minutes (relu à l'ouverture du panneau s'il date).
   */
  refreshStatus(force = false): Promise<AiStatus | null> {
    const read = (async () => {
      try {
        const s = await call(force ? commands.aiRecheck() : commands.aiStatus());
        this.status = s;
        const p = s.problem;
        if (p?.code === "cliMissing") this.setCli("missing", p.message);
        else if (p?.code === "disabled" || !this.enabled) this.setCli("disabled", p?.message ?? DISABLED.message);
        else if (p?.code === "notLoggedIn") this.setCli("notLoggedIn", p.message);
        else if (p?.code === "apiKeyBilling") this.setCli("apiKey", p.message);
        // Connexion inconnue (lecture impossible) : un « non connecté » appris
        // d'une demande est gardé.
        else if (this.cli !== "notLoggedIn" || s.loggedIn === true) this.setCli(s.available ? "ok" : "unknown", s.available ? null : (p?.message ?? null));
        // Opération lancée avant (panneau rouvert, autre fenêtre) : suivie ici.
        if (s.setup && !this.setupBusy) this.setupBusy = s.setup;
        return s;
      } catch {
        return null;
      }
    })();
    this.#statusRead = read;
    void read.finally(() => {
      if (this.#statusRead === read) this.#statusRead = null;
    });
    return read;
  }

  private setCli(state: AiCliState, message: string | null) {
    this.cli = state;
    this.cliMessage = message;
  }

  // ------------------------------------------- installation et connexion

  /**
   * Lance une opération sur Claude Code (un clic = une action, sans autre
   * confirmation : la carte du panneau explique ce qui va se passer). Le
   * front n'envoie que l'intention ; Rust lance une commande constante. La fin
   * arrive par `ai-setup-done` (`onSetupDone`). Renvoie `false` si refusée.
   */
  async runSetup(action: AiSetupAction): Promise<boolean> {
    if (this.setupBusy && action !== "openHelp") return false;
    if (action !== "openHelp") {
      this.setupError = null;
      this.setupBusy = action;
    }
    let refused: string | null = null;
    try {
      const r = await call(commands.aiSetup(action));
      if (r.status === "refused") refused = r.message;
    } catch (e) {
      refused = errorText(e);
    }
    if (refused !== null) {
      if (action !== "openHelp") this.setupBusy = null;
      this.setupError = { action, message: refused };
      return false;
    }
    return true;
  }

  /**
   * Fin d'une opération : état relu ; échec ⇒ message ; connexion réussie ⇒
   * le champ de question prend le focus. Après une installation réussie, la
   * relecture montre « non connecté » : le panneau propose aussitôt la connexion.
   */
  async onSetupDone(d: AiSetupDone): Promise<void> {
    if (this.setupBusy === d.action) this.setupBusy = null;
    this.setupError = d.ok ? null : { action: d.action, message: d.message ?? "L'opération a échoué." };
    if (d.action === "login" || d.action === "loginSso" || d.action === "logout") {
      // L'état appris d'une demande ne vaut plus.
      if (this.cli === "notLoggedIn" || this.cli === "apiKey") this.setCli("unknown", null);
    }
    await this.refreshStatus();
    if (d.ok && (d.action === "login" || d.action === "loginSso") && this.cli === "ok") this.focusTick++;
  }

  // ------------------------------------------------------------- panneau

  openPanel(): void {
    if (!this.enabled) return;
    this.open = true;
    // Ouverture : la lecture différée du démarrage n'a plus lieu d'attendre ;
    // nouvel essai à chaque ouverture, sauf si une lecture est déjà en cours.
    this.#statusAsked();
    this.#statusTried = true;
    if (!this.#statusRead) void this.refreshStatus();
  }

  /** Ferme le panneau : la demande du panneau en cours est annulée. */
  closePanel(): void {
    this.open = false;
    this.stop();
  }

  togglePanel(): void {
    if (this.open) this.closePanel();
    else this.openPanel();
  }

  /** Messages de la conversation de l'espace courant. */
  get messages(): AiChatMessage[] {
    return (this.#W && this.conversations[this.#W]) || [];
  }

  /** Une demande du panneau est en cours. */
  get busy(): boolean {
    return this.panelRequestId !== null;
  }

  /** Message d'alerte de quota, ou null. */
  get quotaMessage(): string | null {
    return quotaText(this.quota);
  }

  dismissQuota(): void {
    this.quota = null;
  }

  /** Efface la conversation de l'espace courant (la demande en cours et les pièces en attente sont abandonnées). */
  newConversation(): void {
    this.stop();
    this.clearAttachments();
    if (this.#W) this.conversations[this.#W] = [];
    this.phase = "idle";
  }

  /**
   * Stop / Échap : annule la demande du panneau. Les pièces jointes en
   * attente sont gardées (elles servent à la question suivante).
   */
  stop(): void {
    if (this.panelRequestId) this.cancel(this.panelRequestId);
  }

  // ------------------------------------------------------- pièces jointes

  /** Toutes les pièces en attente sont prêtes (images réduites, fichiers lus). */
  get attachmentsReady(): boolean {
    return this.attachments.every((a) => a.ready);
  }

  /** Vide les pièces en attente et les refus ; les préparations en cours sont abandonnées. */
  clearAttachments(): void {
    this.#attachGen++;
    if (this.attachments.length) this.attachments = [];
    if (this.attachNotices.length) this.attachNotices = [];
  }

  removeAttachment(id: string): void {
    this.attachments = this.attachments.filter((a) => a.id !== id);
  }

  dismissAttachNotices(): void {
    this.attachNotices = [];
  }

  /** Ajoute des refus à la liste affichée (sans doublon consécutif, MAX_NOTICES derniers). */
  private notify(...messages: string[]): void {
    if (!messages.length) return;
    const next = [...this.attachNotices];
    for (const m of messages) if (next[next.length - 1] !== m) next.push(m);
    this.attachNotices = next.slice(-MAX_NOTICES);
  }

  /** Long texte collé dans le champ : devient une pièce « Texte collé n ». `false` si refusé (refus affiché). */
  addPastedText(text: string): boolean {
    if (this.attachments.length >= MAX_ATTACHMENTS) {
      this.notify(ATTACH_MSG.tooMany);
      return false;
    }
    const a = pastedText(text, this.attachments);
    if (text.length > MAX_TEXT_CHARS) {
      this.notify(ATTACH_MSG.longText(a.name));
      return false;
    }
    if (totalBytes(this.attachments) + a.bytes > MAX_TOTAL_BYTES) {
      this.notify(ATTACH_MSG.tooHeavy);
      return false;
    }
    this.attachments = [...this.attachments, a];
    return true;
  }

  /**
   * Fichiers déposés sur le panneau ou collés depuis l'Explorateur. Avec un
   * chemin : envoyés à Rust sous un `dropId` (`note-drop:<id>`), qui les lit
   * et les vérifie (jamais de chemin fourni par la page) ; une carte
   * « Préparation… » par fichier pendant la lecture. Sans chemin (capture
   * collée, hors WebView2) : `fallback` (par défaut les `File`), lus dans la
   * page. À appeler PENDANT l'événement (l'envoi à WebView2 est synchrone).
   */
  attachDropped(files: readonly File[], fallback: readonly AttachSource[] = files.map(fileSource)): Promise<void> {
    if (!files.length) return Promise.resolve();
    const dropId = newDropId();
    if (!postDroppedFiles(dropId, files)) return this.addAttachments(fallback);
    const gen = this.#attachGen;
    const room = Math.max(0, MAX_ATTACHMENTS - this.attachments.length);
    const holders = files.slice(0, room).map((f) => {
      const c = classify(f.name, f.type);
      return placeholder(f.name, c.ok ? c.kind : "text", c.ok ? c.mediaType : "");
    });
    this.attachments = [...this.attachments, ...holders];
    const ids = new Set(holders.map((h) => h.id));
    const unhold = () => (this.attachments = this.attachments.filter((a) => !ids.has(a.id)));
    return call(commands.aiReadDroppedAttachments(dropId)).then(
      (pick) => {
        if (gen !== this.#attachGen) return;
        unhold();
        return this.addAttachments(pick.attachments.map(wireSource), pick.refused.map((r) => r.message));
      },
      (e: unknown) => {
        if (gen !== this.#attachGen) return;
        unhold();
        this.notify(errorText(e));
      },
    );
  }

  /** « Joindre » : sélecteur natif, fichiers lus et vérifiés par Rust. */
  async pickAttachments(): Promise<void> {
    const gen = this.#attachGen;
    try {
      const pick = await call(commands.aiPickAttachments());
      if (gen !== this.#attachGen) return;
      if (!pick.attachments.length && !pick.refused.length) return; // sélection annulée
      return this.addAttachments(pick.attachments.map(wireSource), pick.refused.map((r) => r.message));
    } catch (e) {
      if (gen === this.#attachGen) this.notify(errorText(e));
    }
  }

  /**
   * Joint des fichiers (collés, déposés, choisis par « Joindre »). Refus
   * ajoutés à `attachNotices` ; les autres pièces sont gardées. Chaque carte
   * apparaît aussitôt (« Préparation… ») puis se remplit ; l'image est réduite
   * avant d'être comptée dans les 20 Mo. Pièce venue de Rust : sa nature et
   * son type font foi (pas l'extension). Renvoie la fin des préparations.
   */
  addAttachments(sources: readonly AttachSource[], refused: readonly string[] = []): Promise<void> {
    const gen = this.#attachGen;
    const notices: string[] = [...refused];
    const jobs: Promise<void>[] = [];
    for (const src of sources) {
      const c = classifySource(src);
      if (!c.ok) {
        notices.push(c.message);
        continue;
      }
      if (this.attachments.length >= MAX_ATTACHMENTS) {
        if (!notices.includes(ATTACH_MSG.tooMany)) notices.push(ATTACH_MSG.tooMany);
        continue;
      }
      // Fichier non image déjà plus lourd que le plafond : refusé sans le lire.
      if (c.kind !== "image" && totalBytes(this.attachments) + src.size > MAX_TOTAL_BYTES) {
        if (!notices.includes(ATTACH_MSG.tooHeavy)) notices.push(ATTACH_MSG.tooHeavy);
        continue;
      }
      const ph = placeholder(src.name, c.kind, c.mediaType);
      this.attachments = [...this.attachments, ph];
      jobs.push(
        prepareFile(src, c, this.#codec).then(
          (ready) => {
            if (gen !== this.#attachGen) return;
            const others = this.attachments.filter((a) => a.id !== ph.id);
            if (others.length === this.attachments.length) return; // retirée pendant la préparation
            if (totalBytes(others) + ready.bytes > MAX_TOTAL_BYTES) {
              this.attachments = others;
              this.notify(ATTACH_MSG.tooHeavy);
              return;
            }
            this.attachments = this.attachments.map((a) => (a.id === ph.id ? { ...ready, id: ph.id } : a));
          },
          (e: unknown) => {
            if (gen !== this.#attachGen) return;
            this.attachments = this.attachments.filter((a) => a.id !== ph.id);
            this.notify(e instanceof Error && e.message ? e.message : ATTACH_MSG.unreadable(src.name));
          },
        ),
      );
    }
    this.notify(...notices);
    return Promise.all(jobs).then(() => {});
  }

  /**
   * Question du panneau, sur la note de l'éditeur actif (et l'espace si
   * `scope === "workspace"`). Renvoie l'erreur locale éventuelle (rien n'est parti).
   * Les pièces jointes en attente partent avec la question ; elles ne sont
   * retirées qu'une fois la demande acceptée par Rust (`started`) : refusée
   * (`attachmentRefused`…), elles restent pour corriger et renvoyer.
   */
  ask(question: string, opts: { scope?: AiScope } = {}): AiFrontError | null {
    const q = question.trim();
    const pending = this.attachments;
    if (!q && pending.length === 0) return null;
    if (!this.attachmentsReady) return { code: "failed", message: "Pièces jointes en préparation : patientez un instant." };
    const ed = this.activeEditor();
    const scope = opts.scope ?? this.scope;
    const history = this.history();
    const sent = new Set(pending.map((a) => a.id));
    return this.panelRequest(
      { role: "user", text: q, action: "chat", scope, attachments: pending.map(mentionOf) },
      ed && {
        action: "chat",
        pageId: ed.pageId,
        scope,
        noteText: ed.api.getText(),
        cursor: ed.api.getCursor?.() ?? null,
        // Question vide avec des pièces : consigne par défaut (Rust exige une question).
        question: q || DEFAULT_ATTACH_QUESTION,
        history,
        ...(pending.length ? { attachments: payloadOf(pending) } : {}),
      },
      sent.size
        ? () => {
            // Acceptée : les octets ne restent pas en mémoire (la bulle garde la mention).
            this.attachments = this.attachments.filter((a) => !sent.has(a.id));
            this.attachNotices = [];
          }
        : undefined,
    );
  }

  /** Pilule « Expliquer » : la réponse arrive dans le panneau (ouvert au besoin). */
  explain(ctx: { pageId: string; noteText: string; selection: string; before?: string | null; after?: string | null; cursor?: number | null }): AiFrontError | null {
    this.openPanel();
    const shown = ctx.selection.length > 160 ? `${ctx.selection.slice(0, 160).trimEnd()}…` : ctx.selection;
    return this.panelRequest(
      { role: "user", text: `Expliquer : « ${shown} »`, action: "explain", scope: "note" },
      {
        action: "explain",
        pageId: ctx.pageId,
        scope: "note",
        noteText: ctx.noteText,
        cursor: ctx.cursor ?? null,
        selection: ctx.selection,
        before: ctx.before ?? null,
        after: ctx.after ?? null,
        history: [],
      },
    );
  }

  private panelRequest(user: Pick<AiChatMessage, "role" | "text" | "action" | "scope" | "attachments">, req: AiRunRequest | null, onStarted?: () => void): AiFrontError | null {
    if (!this.enabled) return { ...DISABLED };
    const W = this.#W;
    if (!W) return this.localError("noWorkspace");
    if (!req) return this.localError("noEditor");
    if (!this.consented) {
      this.requestConsent();
      return this.localError("consentRequired");
    }
    this.stop();
    // Relire depuis l'état : `??=` rendrait le tableau brut, pas le proxy réactif.
    if (!this.conversations[W]) this.conversations[W] = [];
    const list = this.conversations[W];
    list.push(this.newMessage({ ...user, pageId: req.pageId, state: "done" }));
    if (!user.attachments?.length) delete list[list.length - 1].attachments;
    list.push(this.newMessage({ role: "assistant", text: "", action: user.action, scope: user.scope, pageId: req.pageId, state: "streaming" }));
    // Lire l'élément depuis le tableau : c'est le proxy réactif.
    const message = list[list.length - 1];
    const run = this.launch(W, req, {}, message, onStarted);
    message.requestId = run.requestId;
    this.panelRequestId = run.requestId;
    return null;
  }

  private newMessage(m: Pick<AiChatMessage, "role" | "text" | "action" | "scope" | "pageId" | "state" | "attachments">): AiChatMessage {
    return { id: uuid(), sources: [], error: null, requestId: null, ...m };
  }

  /** Tours précédents (terminés sans erreur), bornés en nombre et en taille. */
  history(): AiTurn[] {
    // Paires question → réponse terminée (les réponses annulées ou en erreur,
    // et les explications de la pilule, ne font pas partie de l'échange).
    const msgs = this.messages;
    const pairs: [AiChatMessage, string][] = [];
    for (let i = 0; i + 1 < msgs.length; i++) {
      const q = msgs[i];
      const a = msgs[i + 1];
      if (q.role === "user" && a.role === "assistant" && a.action === "chat" && a.state === "done" && a.text.trim()) {
        pairs.push([q, a.text]);
        i++;
      }
    }
    // Même règle que Rust (`prompt.rs`, push_history) : les HISTORY_MAX_TURNS
    // derniers tours (messages), du plus récent au plus ancien, chacun tronqué
    // (fin gardée) à la place restante : un tour trop long est raccourci, il
    // ne fait pas perdre tout l'historique.
    // Pièces jointes : seulement leur mention (nom, nature), jamais le contenu ;
    // Rust écrit la ligne « [image jointe : nom] » dans le tour.
    const flat: AiTurn[] = pairs.flatMap(([q, a]) => [
      q.attachments?.length ? { role: "user" as const, text: q.text, attachments: q.attachments.map(refOf) } : { role: "user" as const, text: q.text },
      { role: "assistant" as const, text: a },
    ]);
    const turns: AiTurn[] = [];
    let chars = 0;
    for (let k = flat.length - 1; k >= 0 && turns.length < HISTORY_MAX_TURNS; k--) {
      const room = HISTORY_MAX_CHARS - chars;
      if (room <= 0) break;
      const text = tailChars(flat[k].text, room);
      chars += Array.from(text).length;
      turns.unshift({ ...flat[k], text });
    }
    return turns;
  }

  private localError(code: "consentRequired" | "noWorkspace" | "noEditor"): AiFrontError {
    return { code, message: LOCAL_MESSAGES[code] };
  }

  // ------------------------------------------------- demandes « en ligne »

  /**
   * Lance une demande de la pilule, du slash ou des extras. Les résultats
   * arrivent par `handlers` (refus compris, via `onError`). Le consentement
   * doit avoir été donné (`ensureConsent`) : sinon refus `consentRequired`.
   */
  run(req: AiRunRequest, handlers: AiRunHandlers = {}): AiRun {
    const W = this.#W;
    const refuse = (e: AiFrontError): AiRun => {
      queueMicrotask(() => safe(() => handlers.onError?.(e, "")));
      return { requestId: "", cancel: () => {} };
    };
    if (!this.enabled) return refuse({ ...DISABLED });
    if (!W) return refuse(this.localError("noWorkspace"));
    if (!this.consented) {
      this.requestConsent();
      return refuse(this.localError("consentRequired"));
    }
    return this.launch(W, req, handlers, null);
  }

  private launch(W: string, req: AiRunRequest, handlers: AiRunHandlers, message: AiChatMessage | null, onStarted?: () => void): AiRun {
    const id = uuid();
    const { attachments, ...rest } = req;
    const request: AiRequest = {
      ...rest,
      ...(attachments?.length ? { attachments } : {}),
      requestId: id,
      scope: req.scope ?? "note",
      history: req.history ?? [],
      cursor: req.cursor ?? null,
      selection: req.selection ?? null,
      before: req.before ?? null,
      after: req.after ?? null,
      question: req.question ?? null,
      instruction: req.instruction ?? null,
      targetLang: req.targetLang ?? null,
    };
    if (request.action === "translate" && request.targetLang) rememberLanguage(request.targetLang);
    const f: Inflight = { id, W, action: request.action, text: "", pending: "", handlers, message, phase: null };
    this.#inflight.set(id, f);
    this.setPhase(f, "listen");
    void this.start(f, W, request, onStarted);
    return { requestId: id, cancel: () => this.cancel(id) };
  }

  private async start(f: Inflight, W: string, request: AiRequest, onStarted?: () => void): Promise<void> {
    try {
      await this.init();
      // Annulée pendant `init` : rien n'est lancé.
      if (!this.#inflight.has(f.id)) return;
      const r = await call(this.#starter ? this.#starter(request) : commands.aiStart(W, request));
      if (r.status === "refused") {
        this.finish(f, r.error);
        return;
      }
      // Acceptée (et pas annulée entre-temps ; une réponse déjà finie compte).
      if (onStarted && !f.cancelled) safe(onStarted);
      // Annulée pendant l'appel : le premier `ai_cancel` a pu passer avant que
      // Rust n'enregistre la demande ; on le renvoie maintenant qu'elle existe.
      if (!this.#inflight.has(f.id) && f.cancelled) void commands.aiCancel(f.id).catch(() => {});
    } catch (e) {
      this.finish(f, startError(e));
    }
  }

  /** Annule une demande : effet local immédiat, `ai_cancel` en arrière-plan. */
  cancel(requestId: string): void {
    const f = this.#inflight.get(requestId);
    if (!f) return;
    f.cancelled = true;
    this.finish(f, CANCELLED);
    void commands.aiCancel(requestId).catch(() => {});
  }

  /** Annule toutes les demandes en vol (bascule d'espace, fermeture). */
  cancelAll(): void {
    for (const id of [...this.#inflight.keys()]) this.cancel(id);
  }

  /** Nombre de demandes en vol (tests, diagnostic). */
  get inflightCount(): number {
    return this.#inflight.size;
  }

  // ---------------------------------------------------------- flux ai-stream

  /** Événement `ai-stream` : filtré par espace courant et demande en vol. */
  onStream(p: AiStream): void {
    if (p.workspaceId !== this.#W) return;
    const f = this.#inflight.get(p.requestId);
    if (!f || f.W !== p.workspaceId) return;
    const ev = p.event;
    switch (ev.type) {
      case "status":
        this.setPhase(f, PHASES[ev.phase] ?? "listen");
        break;
      case "sources":
        if (f.message) f.message.sources = ev.sources;
        safe(() => f.handlers.onSources?.(ev.sources));
        break;
      case "delta":
        if (!ev.text) break;
        f.pending += ev.text;
        this.setPhase(f, "write");
        this.queueFlush();
        break;
      case "quota":
        this.quota = ev.quota;
        break;
      case "done":
        this.finish(f, null);
        break;
      case "error":
        this.finish(f, ev.error);
        break;
    }
  }

  private queueFlush() {
    if (this.#flushQueued) return;
    this.#flushQueued = true;
    this.#schedule(() => this.flush());
  }

  /** Applique les deltas en attente (une fois par image ; appelable en test). */
  flush(): void {
    this.#flushQueued = false;
    for (const f of [...this.#inflight.values()]) this.apply(f);
  }

  private apply(f: Inflight) {
    if (!f.pending) return;
    const chunk = f.pending;
    f.pending = "";
    f.text += chunk;
    if (f.message) f.message.text = f.text;
    safe(() => f.handlers.onDelta?.(chunk, f.text));
  }

  private setPhase(f: Inflight, phase: AiUiPhase) {
    if (f.phase === phase) return;
    f.phase = phase;
    if (f.message && (this.panelRequestId === null || this.panelRequestId === f.id)) this.phase = phase;
    safe(() => f.handlers.onPhase?.(phase));
  }

  /** Fin d'une demande : `error === null` ⇒ succès. */
  private finish(f: Inflight, error: AiError | AiFrontError | null) {
    if (!this.#inflight.has(f.id)) return;
    // Retirée AVANT tout rappel : une exception d'un rappel ne peut pas
    // laisser la demande « en vol » ni bloquer le panneau.
    this.#inflight.delete(f.id);
    this.apply(f);
    const cancelled = error?.code === "cancelled";
    if (error && !cancelled) this.noteCliError(error);
    if (!error && this.cli === "notLoggedIn") this.setCli("ok", null);
    if (error?.code === "rateLimited" && !this.quota?.blocked) {
      this.quota = { window: "other", utilization: 1, resetsAt: null, blocked: true };
    }
    if (f.message) {
      f.message.state = error ? (cancelled ? "cancelled" : "error") : "done";
      f.message.error = error && !cancelled ? { code: error.code, message: error.message } : null;
      if (this.panelRequestId === f.id) {
        this.panelRequestId = null;
        this.phase = error ? (cancelled ? "idle" : "error") : "done";
      }
    }
    if (!f.message) this.setPhase(f, error ? (cancelled ? "idle" : "error") : "done");
    const text = f.text;
    if (error) safe(() => f.handlers.onError?.({ code: error.code, message: error.message }, text));
    else safe(() => f.handlers.onDone?.(text));
  }

  private noteCliError(e: AiError | AiFrontError) {
    if (e.code === "cliMissing") this.setCli("missing", e.message);
    else if (e.code === "notLoggedIn") this.setCli("notLoggedIn", e.message);
    else if (e.code === "apiKeyBilling") this.setCli("apiKey", e.message);
    else if (e.code === "disabled") this.setCli("disabled", e.message);
  }

  // ------------------------------------------------------- consentement (Q15)

  /** Consentement donné ? Sinon ouvre la demande (`consentPending`) et attend la réponse. */
  async ensureConsent(): Promise<boolean> {
    if (!this.enabled) return false;
    // Réglages pas encore lus (tout début du lancement) : on les attend.
    if (!this.consented && !this.#consent && !this.prefsLoaded && this.#loadingPrefs) await this.#loadingPrefs;
    if (!this.enabled) return false;
    if (this.consented) return true;
    return new Promise((resolve) => {
      this.#consentWaiters.push(resolve);
      this.consentPending = true;
    });
  }

  /** Affiche la demande de consentement sans attendre. */
  requestConsent(): void {
    if (this.enabled && !this.consented) this.consentPending = true;
  }

  /**
   * Accord donné : il ne compte (`consented`, attentes résolues à `true`)
   * qu'une fois **enregistré** dans les réglages, sinon `ai_start` le
   * refuserait (`consentRequired`). Échec d'écriture : attentes à `false`.
   */
  acceptConsent(): Promise<boolean> {
    if (this.#accepting) return this.#accepting;
    if (this.#consent || !this.#writeSettings) {
      void this.updatePrefs({ consent: true });
      this.settleConsent(true);
      return Promise.resolve(true);
    }
    const p = this.updatePrefs({ consent: true }).then((ok) => {
      this.#accepting = null;
      this.settleConsent(ok && this.consented);
      return ok && this.consented;
    });
    this.#accepting = p;
    return p;
  }

  /** Refus, ou fermeture du dialogue sans accepter (Échap, croix) : les attentes reçoivent `false`. */
  declineConsent(): void {
    this.settleConsent(false);
  }

  /** Retire le consentement (réglages) : les demandes en cours sont annulées. */
  revokeConsent(): Promise<boolean> {
    this.cancelAll();
    return this.updatePrefs({ consent: false });
  }

  private settleConsent(ok: boolean) {
    this.consentPending = false;
    const w = this.#consentWaiters;
    this.#consentWaiters = [];
    for (const r of w) r(ok);
  }

  // ----------------------------------------------- éditeurs (insertion, §3.4)

  /**
   * Enregistre l'éditeur d'un groupe (PagePane). Un nouvel enregistrement du
   * même groupe remplace le précédent (changement de page). Renvoie la
   * fonction de désinscription (sans effet si un autre éditeur a pris la place).
   */
  registerEditor(groupId: string, pageId: string, api: AiEditorApi, workspaceId: string | null = this.#W): () => void {
    const entry: AiEditorEntry = { groupId, pageId, workspaceId, api };
    this.#editors.set(groupId, entry);
    this.touchEditor(groupId);
    return () => {
      if (this.#editors.get(groupId) !== entry) return;
      this.#editors.delete(groupId);
      this.#editorOrder = this.#editorOrder.filter((g) => g !== groupId);
    };
  }

  /** L'éditeur du groupe devient le « dernier actif » (focus, clic). */
  touchEditor(groupId: string): void {
    if (!this.#editors.has(groupId)) return;
    this.#editorOrder = [...this.#editorOrder.filter((g) => g !== groupId), groupId];
  }

  /** Dernier éditeur actif de l'espace courant, ou null. */
  activeEditor(): AiEditorEntry | null {
    for (let i = this.#editorOrder.length - 1; i >= 0; i--) {
      const e = this.#editors.get(this.#editorOrder[i]);
      if (e && e.workspaceId === this.#W) return e;
    }
    return null;
  }

  /**
   * « Insérer dans la note » : au curseur du dernier éditeur actif, en une
   * étape d'annulation (assurée par l'éditeur). `false` : aucun éditeur, ou
   * éditeur en lecture seule / insertion refusée.
   */
  insertAtCursor(text: string): boolean {
    const ed = this.activeEditor();
    if (!ed || !text) return false;
    if (ed.api.isReadOnly?.()) return false;
    return ed.api.insertAtCursor(text);
  }
}

// -------------------------------------------------------------- utilitaires

/** Refus de pièces jointes gardés à l'écran, au plus. */
const MAX_NOTICES = 6;

/** Consigne envoyée quand la question est vide mais que des pièces sont jointes. */
export const DEFAULT_ATTACH_QUESTION = "Que contiennent les pièces jointes ?";

/** Appelle un rappel de l'interface sans laisser son exception casser le service. */
function safe(fn: () => void): void {
  try {
    fn();
  } catch (e) {
    console.error("assistant : rappel en erreur", e);
  }
}

/** Derniers `max` caractères (points de code, comme Rust). */
function tailChars(s: string, max: number): string {
  const cps = Array.from(s);
  return cps.length <= max ? s : cps.slice(cps.length - max).join("");
}

/** Erreur de commande de `ai_start` ⇒ erreur d'assistant. */
function startError(e: unknown): AiFrontError {
  if (e instanceof ApiError && e.kind === "workspaceChanged") return { code: "workspaceChanged", message: "L'espace de travail a changé : demande arrêtée." };
  return { code: "failed", message: errorText(e) };
}

const WINDOW_LABEL: Record<AiQuota["window"], string> = {
  fiveHour: "sur 5 heures",
  sevenDay: "sur 7 jours",
  other: "",
};

/** Texte de l'alerte de quota (null sous le seuil). */
export function quotaText(q: AiQuota | null): string | null {
  if (!q) return null;
  const win = WINDOW_LABEL[q.window] ? ` ${WINDOW_LABEL[q.window]}` : "";
  const when = q.resetsAt ? ` (remise à zéro à ${new Date(q.resetsAt * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })})` : "";
  if (q.blocked) return `Limite d'utilisation de votre abonnement Claude atteinte${win}${when}.`;
  // `number` dans le contrat final (dto.rs) ; le test `typeof` reste juste si
  // les bindings le typent encore `number | null`.
  const u: unknown = q.utilization;
  if (typeof u !== "number" || u < QUOTA_ALERT) return null;
  return `Vous avez utilisé ${Math.round(u * 100)} % de votre limite d'utilisation${win}${when}.`;
}

/** Instance partagée. */
export const ai = new AiService();
