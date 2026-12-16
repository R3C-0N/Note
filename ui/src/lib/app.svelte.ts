// État de l'application (runes Svelte 5) branché sur les commandes et
// événements du backend. Règles d'intégration (src-tauri/README.md) :
// getActiveWorkspace() au chargement, expectedWorkspaceId partout, événements
// filtrés par workspace, autosave débouncé + flush avant bascule/fermeture.
import { tick } from "svelte";
import { homeDir } from "@tauri-apps/api/path";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ApiError, call, commands, errorText, events, isKind } from "./api";
import type { AttachmentMeta, ErrorKind, ImportProgress, ImportReport, OpenPageRequest, PageMeta, RecentPage, RunLanguage, RunReport, Settings, TreeNode, WorkspaceInfo } from "./api";
import { attachmentNameError, deleteDetails, extensionChange, extensionWarning, stemEnd } from "./attachmentName";
import type { Autosaver } from "./autosave";
import { coalesce, forWorkspace } from "./events";
import { type LiveText, latestOnly } from "./sync";
import { type Draft, DraftKeeper, afterRetry, withoutDrafts } from "./drafts";
import * as L from "./layout";
import * as T from "./tabs";
import { viewStates } from "./viewStates";
import { ai } from "./ai/service.svelte";
import { updater } from "./updater.svelte";
import { flushFilesWindow } from "./files/flushBridge";
import { SIDEBAR_SPINE } from "./sidebarResize.svelte";
import { ancestorIds, indexTree, rememberMeta } from "./tree";
import type { DropSlot, WsDropPlan } from "./dnd";
import { type DropMode, newDropId, postDroppedFiles } from "./fileDrop";
import { type ImportJob, applyProgress, newJob } from "./importJobs";
import { importReportToast } from "./importReport";
import { linkedFileName } from "./linkTarget";
import { type EditorMode, type EditorOptions, type PasteRec, type TrackedPos, setPasteParts } from "./markdown/editor";
import { type AttachedLinks, type EditorLinkTarget, insertImported } from "./editorDrop";
import { pasteTokens } from "./markdown/pasteUndo";
import { type PastePlan, confirmDownloadText, confirmLargeText, ignoredLines, keptText, nameList, settleUnpathed, splitByPath } from "./editorPaste";
import { pasteImage } from "./pasteTransport";
import type { PaneView } from "./viewStates";

/** Cible d'un onglet glissé hors de sa barre, ou d'une page glissée depuis l'arbre, par zone (voir `splitTarget.ts`). */
export type DropTarget =
  | { kind: "bar"; groupId: string; index: number }
  | { kind: "edge"; groupId: string; side: "left" | "right" }
  | { kind: "center"; groupId: string };

/**
 * Aperçu d'un onglet glissé hors de sa barre, ou d'une page glissée depuis
 * l'arbre : lu par EditorGroup (calque fantôme de la colonne à venir, ou de la
 * zone qui le recevra) et TabBar (les onglets de la barre visée s'écartent de
 * `width`). `target` : `null` hors des zones ; `refuse` : dépôt impossible
 * (curseur de refus).
 */
export interface DropPreview {
  /** Onglet tenu ; `null` : page glissée depuis l'arbre (un nouvel onglet sera ouvert). */
  tabId: string | null;
  /** Pas d'écartement dans la barre visée (largeur de l'onglet tenu + écart). */
  width: number;
  target: DropTarget | { kind: "refuse"; groupId: string } | null;
}

/** Entrée du menu contextuel d'un onglet (compatible avec `MenuItem` de ContextMenu). */
export interface TabMenuItem {
  label: string;
  action?: () => void;
  separator?: boolean;
}

/** Texte en cours de rédaction dans le panneau des commentaires d'une page (gardé quand il se remonte). */
export interface CommentNotes {
  draftBody: string;
  replies: Record<string, string>;
  editing: { thread: string; msg: string; body: string } | null;
}

export interface Toast {
  id: number;
  kind: "info" | "warn" | "error";
  text: string;
}

export interface ConfirmRequest {
  title: string;
  message: string;
  details?: string[];
  confirmLabel: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}

export interface PromptRequest {
  title: string;
  label: string;
  value: string;
  confirmLabel: string;
  /** Fin de la présélection du champ (défaut : tout le texte). */
  selectEnd?: number;
  resolve: (v: string | null) => void;
}

export type { Draft };

export interface CommentDraft {
  pageId: string;
  anchor: { quote: string; prefix: string; suffix: string };
}

/** Fichiers déposés (`DataTransfer.files`, ou liste simulée par les tests). */
export type DroppedFiles = FileList | readonly File[];

/** Collage refusé : éditeur en lecture seule (bascule d'espace de travail en cours…). */
export const PASTE_READ_ONLY = "Note en lecture seule : collage impossible.";
/** Collage refusé sur une page pièce jointe. */
export const PASTE_ON_ATTACHMENT = "Collage impossible : cette page est une pièce jointe.";
/** Collage interrompu : l'espace de travail a changé pendant l'import. */
export const PASTE_WS_CHANGED = "Collage interrompu : l'espace de travail a changé.";

/**
 * Éditeur visé par un collage (`PagePane` le fournit autour de `MarkdownEditor`).
 * `W` et `pageId` : capturés à l'événement.
 */
export interface PasteTarget extends EditorLinkTarget {
  W: string;
  pageId: string;
}

/**
 * Refus commun au dépôt et au collage dans l'éditeur (`editorImportBlock`),
 * dans cet ordre : espace de travail changé, page pièce jointe, bascule
 * d'espace en cours, déplacement interne en cours. Chaque geste a ses textes.
 */
export type EditorImportBlock = "wsChanged" | "attachment" | "switching" | "moving";

/** Issue d'un collage (`app.pasteIntoPage`). */
export type PasteOutcome = "inserted" | "refused" | "empty" | "notInserted" | "aborted";

/**
 * Refus d'exécution d'un bloc de code côté front (`app.runCodeBlock`), avant
 * tout appel à Rust (mêmes cas que `EditorImportBlock`).
 */
export const RUN_REFUSED: Record<EditorImportBlock, string> = {
  wsChanged: "Exécution annulée : l'espace de travail a changé.",
  attachment: "Une pièce jointe ne s'exécute pas.",
  switching: "Exécution impossible pendant le changement d'espace de travail.",
  moving: "Exécution impossible pendant un déplacement.",
};
/** Exécution annulée : la note n'a pas pu être enregistrée (Rust vérifie le code dans le fichier enregistré, D6). */
export const RUN_UNSAVED = "Enregistrement impossible : exécution annulée.";
/** Exécution annulée : la note est en conflit avec le disque (bandeau « Recharger » / « Garder ma version »). */
export const RUN_CONFLICT = "Exécution annulée : la note est en conflit avec sa version sur le disque. Résolvez d'abord le conflit (« Recharger » ou « Garder ma version »).";
/** Second clic pendant l'envoi d'une exécution de la même page. */
export const RUN_BUSY = "Exécution déjà en cours d'envoi pour cette note.";

/** Toast de succès d'une exécution lancée. */
export function runLaunchedText(r: RunReport): string {
  const where = r.terminal === "windowsTerminal" ? "Windows Terminal" : "une console";
  return r.interpreter ? `Lancé dans ${where} : ${r.interpreter}` : `Lancé dans ${where}`;
}

/** Message quand les fichiers ne peuvent pas être transmis à Rust (hors WebView2). */
export const DROP_UNAVAILABLE = "Import impossible : les fichiers déposés n'ont pas pu être transmis à l'application (dépôt de fichiers disponible seulement dans l'application de bureau).";

/** Réglages de l'assistant : envoyés seulement s'ils sont dans le patch. */
const AI_SETTING_KEYS = ["aiEnabled", "aiPanelModel", "aiInlineModel", "aiConsent", "aiDefaultScope"] as const;
/** Réglages facultatifs en entrée (Rust garde la valeur enregistrée s'ils sont absents). */
const OPTIONAL_SETTING_KEYS = [...AI_SETTING_KEYS, "updateCheckEnabled"] as const;

const DEFAULT_SETTINGS: Settings = { theme: "system", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false };

/** Réglage « Animations » : `system` suit Windows (prefers-reduced-motion), `on` toujours, `off` jamais. */
export type Motion = "system" | "on" | "off";

function loadMotion(): Motion {
  try {
    const v = localStorage.getItem("note.motion");
    return v === "system" || v === "off" ? v : "on";
  } catch {
    return "on";
  }
}

/** Écrit le réglage sur `<html data-motion>` : app.css s'en sert pour couper les animations. */
function applyMotion(m: Motion) {
  if (typeof document !== "undefined") document.documentElement.dataset.motion = m;
}

/**
 * Animations coupées (« Jamais », ou « Système » avec le mouvement réduit de Windows) :
 * pour les transitions pilotées en JS (Svelte `out:`…), que la règle CSS globale n'atteint pas.
 */
export function motionReduced(): boolean {
  if (typeof document === "undefined") return false;
  const m = document.documentElement.dataset.motion;
  if (m === "off") return true;
  if (m !== "system") return false;
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Sens du glissement du contenu au changement d'onglet (maquette : inR / inL) :
 * 1 = le nouvel onglet était à droite de l'ancien, -1 = à gauche, 0 = pas de sens
 * (même onglet, page remplacée sur place, onglet seulement déplacé, premier
 * affichage). Les onglets sont repérés par leur identifiant (`Tab.id`, une même
 * page peut être ouverte deux fois) : une fermeture qui active le voisin de
 * droite donne 1.
 */
export type ZoneShortcut = { kind: "split" } | { kind: "group"; index: number } | null;

/**
 * Raccourci de zone d'une touche (décisions du 27/11, compléments) :
 * - Ctrl+Alt+→ : scinder à droite ;
 * - Ctrl+\ par la touche PHYSIQUE (`code` Backslash) et jamais avec Alt : sur un
 *   clavier AZERTY, AltGr+8 (= Ctrl+Alt sous Windows) tape « \ » et ne doit rien scinder ;
 * - Ctrl+1…8 (rangée ou pavé numérique, sans Maj ni Alt) : aller à la zone N.
 */
export function zoneShortcut(e: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">): ZoneShortcut {
  if (!e.ctrlKey || e.shiftKey || e.metaKey) return null;
  if (e.altKey) return e.key === "ArrowRight" ? { kind: "split" } : null;
  if (e.code === "Backslash") return { kind: "split" };
  const m = /^(?:Digit|Numpad)([1-8])$/.exec(e.code);
  return m ? { kind: "group", index: Number(m[1]) - 1 } : null;
}

export function slideDirection(prevIds: readonly string[], prevActive: number, ids: readonly string[], active: number): -1 | 0 | 1 {
  if (active < 0 || prevActive < 0) return 0;
  const id = ids[active];
  if (id === undefined || id === prevIds[prevActive]) return 0;
  const was = prevIds.indexOf(id);
  if (was >= 0) return was > prevActive ? 1 : -1;
  // Onglet absent avant : nouvel onglet ajouté au bout (à droite), sinon remplacé sur place.
  return ids.length > prevIds.length && active >= prevIds.length ? 1 : 0;
}

function loadMode(): EditorMode {
  try {
    return localStorage.getItem("note.editorMode") === "markdown" ? "markdown" : "rich";
  } catch {
    return "rich";
  }
}

class AppState {
  // ---- workspaces
  /** Réglages connus (thème, mise en page) : la structure de l'app s'affiche. */
  booted = $state(false);
  /**
   * Démarrage en cours : espace actif pas encore ouvert, ou arbre et session pas
   * encore chargés. Structure affichée avec des squelettes, raccourcis neutralisés,
   * sélecteur d'espace pas encore décidé. Repasse à faux quand `data-ready="1"` est posé.
   */
  loading = $state(false);
  /** Arbre de l'espace en cours de chargement (barre latérale : squelette, `aria-busy`). */
  treeLoading = $state(false);
  /** Session de l'espace en cours de restauration (zones : squelette, `aria-busy`). */
  restoring = $state(false);
  /** Session de l'espace pas encore lue (démarrage : squelette gardé, pas de saut de la barre latérale). */
  sessionPending = $state(false);
  /** Une modification de session a été mise de côté pendant la restauration. */
  private sessionDirty = false;
  workspaces = $state<WorkspaceInfo[]>([]);
  ws = $state<WorkspaceInfo | null>(null);
  pickerOpen = $state(false);
  switching = $state(false);

  /** Éditeurs non modifiables : bascule de workspace (C3) ou mise à jour en
   * cours de téléchargement / d'installation (C4 : aucune frappe perdue). */
  get editLocked(): boolean {
    return this.switching || updater.locked;
  }

  // ---- contenu du workspace
  tree = $state<TreeNode[]>([]);
  index = $derived(indexTree(this.tree));
  favorites = $state<PageMeta[]>([]);
  recent = $state<RecentPage[]>([]);

  // ---- session (zones, onglets, panneaux, barre latérale)
  /** Zones de la vue scindée (colonnes côte à côte) et leurs onglets. */
  layout = $state<L.Layout>(L.emptyLayout());
  /** Zone où le panneau des commentaires a été ouvert (il s'affiche à sa droite). */
  commentsGroup = $state<string | null>(null);
  /** Onglet glissé hors de sa barre : aperçu du dépôt (voir `DropPreview`), sinon `null`. */
  dropPreview = $state<DropPreview | null>(null);
  /**
   * L'utilisateur a demandé le panneau latéral (dos, Ctrl+K, dépliage) : il reste
   * ouvert même si les zones ne tiennent plus à côté (elles défilent). Oublié
   * quand il replie le panneau ou quand les zones tiennent de nouveau.
   */
  navForced = $state(false);
  expanded = $state<string[]>([]);
  /** Un déplacement (glisser-déposer ou « Déplacer vers ») est en cours : pas d'autre avant sa fin. */
  dropping = $state(false);
  /** Imports de fichiers en cours (un toast de progression chacun, voir `importJobs.ts`). */
  imports = $state<readonly ImportJob[]>([]);
  sidebarCollapsedOverride = $state<boolean | null>(null);
  sidebarWidth = $state<number | null>(null);
  /** Page du panneau que l'utilisateur vient d'ouvrir (animation paneIn), pas réactif. */
  paneEnter: string | null = null;

  // ---- réglages et préférences d'affichage
  settings = $state<Settings>({ ...DEFAULT_SETTINGS });
  mode = $state<EditorMode>(loadMode());
  /** Animations (réglage local, comme le mode d'édition) ; défaut « Toujours ». */
  motion = $state<Motion>(loadMotion());
  systemDark = $state(false);
  /** Dossier personnel de l'utilisateur courant (affichage des chemins en ~), `null` si inconnu. */
  home = $state<string | null>(null);

  // ---- surcouches
  settingsOpen = $state(false);
  confirmReq = $state<ConfirmRequest | null>(null);
  promptReq = $state<PromptRequest | null>(null);
  toasts = $state<Toast[]>([]);
  commentsPage = $state<string | null>(null);
  commentDraft = $state<CommentDraft | null>(null);
  focusThread = $state<string | null>(null);
  searchFocus = $state(0);

  // ---- signaux vers les panneaux (par page)
  extVersion = $state<Record<string, number>>({});
  rewriteVersion = $state<Record<string, number>>({});
  treeVersion = $state(0);
  commentsVersion = $state<Record<string, number>>({});
  liveText = $state<Record<string, LiveText>>({});
  /** Numéro de la dernière diffusion de `liveText` (croissant). */
  liveSeq = 0;
  /** Brouillons non enregistrés de pages dont le panneau a été détruit (C-a). */
  drafts = $state<Record<string, Draft>>({});
  private readonly settingsReq = latestOnly();
  /** Purge confirmée des brouillons de pages disparues (V1). */
  readonly draftKeeper = new DraftKeeper({
    get: () => this.drafts,
    set: (d) => (this.drafts = d),
    inTree: (id) => this.index.has(id),
    confirmGone: async (id) => {
      const W = this.W;
      if (!W) return false;
      try {
        await call(commands.getPage(W, id));
        return false;
      } catch (e) {
        return isKind(e, "notFound");
      }
    },
    onGone: (id) => this.forgetPages([id]),
  });

  /** Ferme onglets, panneaux et commentaires de pages qui n'existent plus. */
  forgetPages(ids: string[]) {
    const pruned = L.prune(this.layout, (id) => !ids.includes(id));
    if (pruned !== this.layout) {
      this.abandoned = new Set([...this.abandoned, ...ids]); // pas de brouillon pour une page disparue
      this.layout = pruned;
      this.scheduleSession();
    }
    if (this.commentsPage && ids.includes(this.commentsPage)) this.commentsPage = null;
  }
  renameFocus = $state<string | null>(null);

  /** Autosavers des panneaux ouverts (pour tout envoyer avant bascule/fermeture). */
  readonly savers = new Set<Autosaver>();
  /** Pages dont une exécution de bloc est en cours d'envoi (enregistrement puis commande). */
  private readonly runsInFlight = new Set<string>();
  /**
   * Autosavers de panneaux détruits qui envoient encore leur texte (démontage
   * avec frappe en attente). Un panneau de la même page monté au même moment
   * (onglet passé dans une autre zone) attend la fin de l'envoi avant de lire
   * le disque : sinon il lirait l'ancien texte, appliqué par-dessus l'état
   * repris de l'onglet (curseur déplacé, historique décalé).
   */
  readonly leavingSavers = new Set<Autosaver>();

  /** Attend la fin des envois des panneaux détruits de la page `pageId`. */
  async settleLeaving(pageId: string): Promise<void> {
    await Promise.all([...this.leavingSavers].filter((s) => s.key === pageId).map((s) => s.flush()));
  }
  private toastSeq = 0;
  private sessionTimer: ReturnType<typeof setTimeout> | null = null;

  get W(): string | null {
    return this.ws?.id ?? null;
  }

  /** Zone active (celle sur laquelle agissent Ctrl+W, Ctrl+Tab, l'arbre, la recherche). */
  get focusedGroup(): L.Group {
    return L.focusedGroup(this.layout);
  }

  /** Onglet actif de la zone active. */
  get activeTab(): T.Tab | null {
    return L.activeTab(this.layout);
  }

  /** Index de la zone `groupId` (`undefined` = zone active), -1 si elle n'existe plus. */
  private groupAt(groupId?: string): number {
    return L.groupIndex(this.layout, groupId);
  }

  /** Une zone a des panneaux empilés (la barre latérale se replie vers son dos). */
  get anyStacked(): boolean {
    return this.layout.groups.some((g) => g.active >= 0 && (g.tabs[g.active]?.panes.length ?? 0) > 0);
  }

  /**
   * Zone qui affiche le panneau des commentaires : celle où il a été ouvert si
   * elle montre encore la page, sinon la zone active, sinon une autre zone qui
   * la montre (il suit la page) ; `null` si aucune zone ne la montre (masqué).
   */
  get commentsHost(): string | null {
    const p = this.commentsPage;
    if (!p) return null;
    const gi = L.groupShowing(this.layout, p, this.commentsGroup ?? undefined);
    return gi >= 0 ? this.layout.groups[gi].id : null;
  }

  /** Rend la zone `gi` active (clic, focus, Ctrl+1…8). */
  focusGroup(gi: number) {
    const next = L.focus(this.layout, gi);
    if (next === this.layout) return;
    this.layout = next;
    this.scheduleSession();
  }

  /** Ctrl+Alt+→ (ou Ctrl+\ physique) : l'onglet actif de la zone active est ouvert aussi dans une nouvelle colonne à sa droite. */
  splitRight() {
    const tab = this.activeTab;
    if (!tab) return;
    this.splitWith({ pageId: tab.pageId, panes: [...tab.panes] });
  }

  /** « Ouvrir dans une nouvelle colonne » (arbre) : nouvelle zone à droite de la zone active. */
  openInNewColumn(id: string) {
    if (!this.index.has(id) || this.isAttachment(id)) return;
    if (this.splitWith({ pageId: id, panes: [] })) {
      this.revealInTree(id);
      this.markOpened(id);
    }
  }

  /**
   * Page glissée depuis l'arbre et déposée sur une zone : nouvel onglet dans la
   * barre de la zone (à `index`), au bout de ses onglets (centre), ou dans une
   * nouvelle colonne à gauche ou à droite (bord ; refusée avec un message
   * au-delà de MAX_GROUPS zones ou faute de place, comme `splitWith`). Doublon
   * voulu si la page est déjà ouverte (décisions du 27/11, § 6). L'onglet ouvert
   * devient actif et sa zone aussi. `false` si rien n'a été ouvert (page
   * inconnue, pièce jointe, zone disparue, refus).
   */
  openPageAt(id: string, target: DropTarget): boolean {
    if (!this.index.has(id) || this.isAttachment(id)) return false;
    const gi = this.groupAt(target.groupId);
    if (gi < 0) return false;
    if (target.kind === "edge") {
      if (!this.splitWith({ pageId: id, panes: [] }, gi, target.side)) return false;
    } else {
      const next = L.openIn(this.layout, gi, id, target.kind === "bar" ? target.index : undefined);
      if (next === this.layout) return false;
      this.focusTabOnMount = null;
      this.layout = next;
      this.scheduleSession();
    }
    this.revealInTree(id);
    this.markOpened(id);
    return true;
  }

  /**
   * Nouvelle colonne à côté de la zone `target` (zone active par défaut) avec
   * l'onglet `source` (« Scinder », « Ouvrir dans une nouvelle colonne », dépôt
   * sur un bord). Refusée, avec un message, au-delà de MAX_GROUPS zones ou si
   * une zone de plus ne tiendrait pas à MIN_ZONE_PX, panneau latéral replié
   * (`rowRoom`) ; le seul onglet d'une zone déplacé ne compte pas (elle se ferme).
   */
  private splitWith(source: L.SplitSource, target = this.layout.focused, side: "left" | "right" = "right", movedId?: string): boolean {
    const frees = L.freesGroup(this.layout, source);
    const n = this.layout.groups.length - (frees ? 1 : 0);
    if (n >= L.MAX_GROUPS) {
      this.toast("info", `${L.MAX_GROUPS} colonnes au plus.`);
      return false;
    }
    if (!frees && !L.fitsAnother(this.layout.groups.length, this.rowRoom())) {
      this.toast("info", "Pas assez de place pour une colonne de plus.");
      return false;
    }
    const next = L.split(this.layout, source, target, side);
    if (next === this.layout) return false;
    this.focusTabOnMount = null;
    if (movedId) this.markMoved(movedId);
    this.layout = next;
    this.scheduleSession();
    return true;
  }

  /**
   * Largeur (px) disponible pour les zones si le panneau latéral est replié
   * (voir `layout.rowRoom`), mesurée sur la fenêtre (marges et marge intérieure
   * réelles de la rangée) ; `Infinity` si elle n'est pas mesurable (tests).
   */
  rowRoom(): number {
    if (typeof document === "undefined") return Infinity;
    const shell = document.querySelector<HTMLElement>(".shell");
    const work = shell?.querySelector<HTMLElement>(":scope > .work");
    if (!shell || !work) return Infinity;
    const px = (v: string) => parseFloat(v) || 0;
    const cs = getComputedStyle(shell);
    const ws = getComputedStyle(work);
    return L.rowRoom({
      shellInner: shell.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight),
      spine: SIDEBAR_SPINE,
      gap: px(cs.columnGap),
      marginX: px(ws.marginLeft) + px(ws.marginRight),
      paddingX: px(ws.paddingLeft) + px(ws.paddingRight),
    });
  }

  /** Déplace le séparateur `sep` (entre les zones `sep` et `sep + 1`) de `delta` (part de la largeur), chaque zone gardant `min`. */
  resizeGroups(sep: number, delta: number, min?: number) {
    const next = L.resize(this.layout, sep, delta, min);
    if (next === this.layout) return;
    this.layout = next;
    this.scheduleSession();
  }

  /** Parts égales (double-clic sur un séparateur). */
  equalizeGroups() {
    const next = L.equalize(this.layout);
    if (next === this.layout) return;
    this.layout = next;
    this.scheduleSession();
  }

  /** Un dialogue modal est ouvert (confirmation, saisie, réglages, fenêtre `aria-modal` comme le zoom Mermaid). */
  get modalOpen(): boolean {
    if (this.confirmReq || this.promptReq || this.settingsOpen) return true;
    return typeof document !== "undefined" && !!document.querySelector('[aria-modal="true"]');
  }

  /**
   * Raccourcis des zones (Ctrl+Alt+→ ou Ctrl+\ : scinder à droite ; Ctrl+1…8 :
   * aller à la zone N). Ignorés sous un dialogue modal. `true` si traité (touche
   * consommée) ; sinon la touche suit son cours (AltGr+8 tape « \ »).
   */
  zoneKey(e: KeyboardEvent): boolean {
    const sc = zoneShortcut(e);
    if (!sc || this.modalOpen) return false;
    if (sc.kind === "split") {
      e.preventDefault();
      this.splitRight();
      return true;
    }
    const g = this.layout.groups[sc.index];
    if (!g) return false;
    e.preventDefault();
    this.focusGroup(sc.index);
    // Son éditeur reprend le focus (après la mise à jour du DOM).
    setTimeout(() => {
      const zone = typeof document !== "undefined" ? document.querySelector<HTMLElement>(`[data-group="${g.id}"]`) : null;
      zone?.querySelector<HTMLElement>("section.main .cm-content")?.focus();
      zone?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
    }, 0);
    return true;
  }

  get theme(): "light" | "dark" {
    const t = this.settings.theme;
    return t === "system" ? (this.systemDark ? "dark" : "light") : t;
  }

  get sidebarCollapsed(): boolean {
    return this.sidebarCollapsedOverride ?? this.settings.sidebarCollapsed;
  }

  meta(id: string): PageMeta | undefined {
    return this.index.get(id);
  }

  /** Dernières métadonnées connues (pages momentanément absentes de l'arbre comprises). */
  lastMeta = $state<Record<string, PageMeta>>({});

  /** Pour l'affichage (onglets…) : métadonnées actuelles, sinon les dernières connues. */
  shownMeta(id: string): PageMeta | undefined {
    return this.index.get(id) ?? this.lastMeta[id];
  }

  // ================================================================ démarrage
  async init() {
    try {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      this.systemDark = mq.matches;
      mq.addEventListener("change", (e) => (this.systemDark = e.matches));
    } catch {
      /* pas de matchMedia */
    }
    this.loading = true;
    // Réglages et registre des espaces demandés tout de suite, en parallèle de
    // l'abonnement aux événements (indépendants).
    const settingsP = call(commands.getSettings());
    const listP = call(commands.listWorkspaces());
    settingsP.catch(() => {});
    listP.catch(() => {});
    await this.listen();
    // Espace actif (son ouverture côté Rust est l'étape la plus longue) : demandé
    // dès les écouteurs posés (aucun événement de l'espace manqué), sans attendre les réglages.
    const activeP = call(commands.getActiveWorkspace());
    activeP.catch(() => {});
    // Assistant IA : écrivain de ses réglages (ce store, seul écrivain de
    // `settings.json`), puis écoute de `ai-stream` (échec sans effet sur le reste de l'app).
    // L'état de Claude Code (`ai_status`) n'est lu que plus tard (`scheduleStatusCheck`).
    ai.setWriter((patch) => this.updateSettings(patch));
    try {
      void ai.init(settingsP).catch(() => {});
    } catch {
      /* événement absent (tests) */
    }
    // Dossier personnel (permission core:path:default) : seulement pour abréger
    // l'affichage des chemins ; en cas d'échec, les chemins s'affichent en entier.
    homeDir()
      .then((h) => (this.home = h))
      .catch(() => (this.home = null));
    const [settings, list] = await Promise.allSettled([settingsP, listP]);
    if (settings.status === "fulfilled") {
      this.settings = settings.value;
      // Réglages chargés : l'assistant peut reprendre l'ancien consentement
      // du localStorage (écriture sûre : `this.settings` est le vrai fichier).
      ai.applySettings(this.settings, { migrate: true });
    } else this.toast("error", errorText(settings.reason));
    if (list.status === "fulfilled") this.workspaces = list.value;
    else this.toast("error", errorText(list.reason));
    // Thème et mise en page connus : structure affichée (squelettes) pendant
    // l'ouverture de l'espace, puis arbre, récents et session au fur et à mesure.
    this.booted = true;
    try {
      // Le backend rouvre le dernier workspace au démarrage : le demander.
      const ws = await activeP;
      // Déjà chargé (ou en cours) par `workspaceChanged` reçu entre-temps : pas de
      // second chargement, on attend celui en cours.
      if (ws && this.W !== ws.id) void this.loadWorkspace(ws, true);
      await this.settleLoads();
    } catch (e) {
      this.toast("error", errorText(e));
    }
    // Session appliquée et rendue avant la fin du chargement : repli de la
    // navigation restauré tel quel, sans animation (App.svelte).
    await tick();
    this.loading = false;
    document.documentElement.dataset.ready = "1";
    // Page ajoutée depuis la fenêtre « Fichiers » avant l'ouverture de celle-ci.
    void this.consumeOpenRequest();
    // État de Claude Code lu quelques secondes après le premier affichage complet
    // (ou plus tôt, à la première ouverture d'une fonction IA).
    ai.scheduleStatusCheck();
    // Mise à jour : texte en cours et session enregistrés avant l'installation
    // (l'installateur ferme l'app sans passer par onCloseRequested) ; recherche
    // silencieuse au démarrage si le réglage est activé (défaut).
    updater.setBeforeInstall(async () => {
      const saved = await this.flushAll();
      await this.saveSessionNow();
      // Fenêtre « Fichiers » ouverte : son tampon aussi (fichier simple, § 5).
      const files = await flushFilesWindow();
      return saved && files;
    });
    updater.scheduleStartupCheck(this.settings.updateCheckEnabled !== false);
    try {
      const win = getCurrentWindow();
      // Fermeture en cours (envoi ou confirmation) : un 2e close() / Alt+F4 est ignoré
      // au lieu de relancer l'envoi et d'ouvrir une 2e confirmation.
      let closing = false;
      await win.onCloseRequested(async (ev) => {
        if (closing) {
          ev.preventDefault();
          return;
        }
        closing = true;
        try {
          const saved = await Promise.race([this.flushAll(), new Promise<boolean>((r) => setTimeout(() => r(false), 3000))]);
          await this.saveSessionNow();
          if (saved) return; // la fenêtre se ferme
          // Il reste du texte non enregistré (échec d'écriture, conflit) : demander.
          ev.preventDefault();
          const quit = await this.confirm({
            title: "Quitter sans enregistrer ?",
            message: "Des modifications n'ont pas pu être enregistrées (écriture refusée ou conflit avec une modification externe). Elles seront perdues.",
            details: this.unsavedTitles(),
            confirmLabel: "Quitter sans enregistrer",
            danger: true,
          });
          if (quit) await win.destroy();
        } finally {
          closing = false;
        }
      });
    } catch {
      /* hors de Tauri */
    }
  }

  private async listen() {
    const cur = () => this.W;
    const refresh = coalesce(() => void this.refreshTree(), 80);
    await events.treeChanged.listen(forWorkspace(cur, () => refresh()));
    await events.pageChanged.listen(
      forWorkspace(cur, (p) => {
        if (p.id) this.extVersion = { ...this.extVersion, [p.id]: (this.extVersion[p.id] ?? 0) + 1 };
        refresh();
      }),
    );
    await events.pagesRewritten.listen(
      forWorkspace(cur, (p) => {
        const v = { ...this.rewriteVersion };
        for (const id of p.ids) v[id] = (v[id] ?? 0) + 1;
        this.rewriteVersion = v;
      }),
    );
    // Progression d'un import : filtrée par workspace et dropId (applyProgress).
    await events.importProgress.listen(({ payload }) => this.onImportProgress(payload));
    await events.storeWarning.listen(forWorkspace(cur, (p) => p.messages.forEach((m) => this.toast("warn", m)), true));
    await events.workspaceChanged.listen(({ payload }) => {
      const ws = payload.workspace;
      void this.refreshWorkspaces();
      if ((ws?.id ?? null) === this.W) {
        if (ws) this.ws = ws;
        return;
      }
      if (this.switching) return; // bascule lancée par ce front : déjà prise en charge
      if (ws) void this.loadWorkspace(ws, true);
      else this.unloadWorkspace();
    });
    // « Ajouter à un espace » depuis la fenêtre « Fichiers » : page à ouvrir ici.
    await events.openPageRequested.listen(() => void this.consumeOpenRequest());
    await events.workspaceUpdated.listen(({ payload }) => {
      const ws = payload.workspace;
      this.workspaces = this.workspaces.map((w) => (w.id === ws.id ? { ...ws, active: w.active } : w));
      if (ws.id === this.W) this.ws = { ...ws, active: true };
    });
  }

  /**
   * Page copiée ou déplacée depuis la fenêtre « Fichiers » (mode fichier
   * simple, décisions du 16/12/2026 § 11) : demande gardée par Rust, prise une
   * seule fois ; l'espace cible devient actif au besoin, puis la page s'ouvre.
   */
  async consumeOpenRequest() {
    let req: OpenPageRequest | null;
    try {
      req = await call(commands.takeOpenRequest());
    } catch {
      return;
    }
    if (!req) return;
    try {
      if (req.workspaceId !== this.W) {
        await this.settleLoads();
        if (req.workspaceId !== this.W) await this.switchWorkspace(req.workspaceId);
        await this.settleLoads();
      }
      if (req.workspaceId !== this.W) return;
      await this.refreshTree();
      this.openPage(req.pageId);
    } catch (e) {
      this.toast("error", errorText(e));
    }
  }

  async refreshWorkspaces() {
    try {
      this.workspaces = await call(commands.listWorkspaces());
    } catch (e) {
      this.toast("error", errorText(e));
    }
  }

  // ================================================================ workspace
  private unloadWorkspace() {
    this.ws = null; // d'abord : les jetons des états jetés ci-dessous ne sont pas relâchés (Rust purge à la fermeture)
    ai.setWorkspace(null); // demandes de l'assistant annulées ; conversations gardées par espace
    viewStates.clear(); // curseurs, défilements, historiques : propres aux onglets de cet espace
    this.focusTabOnMount = null;
    this.tree = [];
    this.favorites = [];
    this.recent = [];
    this.treeLoading = false;
    this.restoring = false;
    this.sessionPending = false;
    this.sessionDirty = false;
    this.layout = L.emptyLayout();
    this.commentsGroup = null;
    this.navForced = false;
    this.expanded = [];
    // Barre latérale réglée par workspace : rien n'est hérité de l'ancien (session illisible comprise).
    this.sidebarWidth = null;
    this.sidebarCollapsedOverride = null;
    this.commentsPage = null;
    this.commentDraft = null;
    this.commentNotes.clear();
    this.dropPreview = null;
    this.drafts = {}; // brouillons de l'ancien workspace : perte confirmée par switchWorkspace
    this.lastMeta = {};
    this.draftKeeper.reset();
    this.abandoned = new Set();
  }

  /**
   * Charge l'état d'un workspace devenu actif (sans réécrire sa session).
   * Chargements concurrents (événement `workspaceChanged` pendant le démarrage,
   * bascules rapprochées) : seul le dernier modifie l'état (`loadGen`).
   */
  loadWorkspace(ws: WorkspaceInfo, restoreSession: boolean): Promise<void> {
    const p = this.loadWorkspaceNow(ws, restoreSession);
    this.currentLoad = p;
    return p;
  }

  /** Numéro du dernier chargement d'espace lancé. */
  private loadGen = 0;
  /** Dernier chargement d'espace lancé (attendu par `init`). */
  private currentLoad: Promise<void> | null = null;

  /** Attend la fin du dernier chargement d'espace, y compris ceux lancés pendant l'attente. */
  private async settleLoads() {
    let p: Promise<void> | null;
    do {
      p = this.currentLoad;
      await p?.catch(() => {});
    } while (p !== this.currentLoad);
  }

  private async loadWorkspaceNow(ws: WorkspaceInfo, restoreSession: boolean) {
    const gen = ++this.loadGen;
    const mine = () => gen === this.loadGen && this.W === ws.id;
    this.unloadWorkspace();
    this.ws = ws;
    ai.setWorkspace(ws.id);
    this.pickerOpen = false;
    // Arbre et session demandés en parallèle. La barre latérale (repli, largeur)
    // est restaurée dès la session lue ; onglets et dépliages une fois l'arbre
    // connu (pages disparues élaguées).
    this.restoring = restoreSession;
    this.sessionPending = restoreSession;
    this.treeLoading = true;
    const session = restoreSession ? call(commands.getSession(ws.id)) : null;
    session
      ?.then((s) => {
        if (!mine()) return;
        this.sidebarCollapsedOverride = s.sidebarCollapsed;
        this.sidebarWidth = s.sidebarWidth;
      })
      .catch(() => {})
      .finally(() => mine() && (this.sessionPending = false));
    try {
      await this.refreshTree();
    } finally {
      if (mine()) this.treeLoading = false;
    }
    if (!session) return;
    try {
      const s = await session;
      if (!mine()) return;
      // Onglets ouverts par l'utilisateur pendant la restauration (la coquille est
      // inerte, mais rien ne doit être perdu) : rouverts par-dessus la session.
      const opened = L.allTabs(this.layout).map((t) => t.pageId);
      const unfolded = this.expanded;
      let layout = L.prune(L.fromSession(s), (id) => this.index.has(id));
      for (const id of opened) if (this.index.has(id)) layout = L.openPage(layout, id);
      this.layout = layout;
      this.expanded = [...new Set([...s.expandedNodes.filter((id) => this.index.has(id)), ...unfolded])];
      if (opened.length) this.sessionDirty = true;
    } catch (e) {
      if (!isKind(e, "workspaceChanged")) this.toast("error", errorText(e));
    } finally {
      if (mine()) {
        this.restoring = false;
        // Session mise de côté pendant la restauration : enregistrée maintenant, complète.
        if (this.sessionDirty) {
          this.sessionDirty = false;
          this.scheduleSession();
        }
      }
    }
  }

  /** Bascule vers un autre workspace : tout envoyer, sauver la session, puis basculer. */
  async switchWorkspace(id: string) {
    if (id === this.W) {
      this.pickerOpen = false;
      return;
    }
    // Pendant la bascule, les éditeurs sont en lecture seule (C3) : aucune frappe
    // ne peut partir vers l'ancien workspace après le flush.
    this.switching = true;
    try {
      if (!(await this.flushAll())) {
        const go = await this.confirm({
          title: "Changer d'espace sans enregistrer ?",
          message: "Des modifications n'ont pas pu être enregistrées. Elles seront perdues si vous changez d'espace.",
          details: this.unsavedTitles(),
          confirmLabel: "Changer quand même",
          danger: true,
        });
        if (!go) return;
      }
      await this.saveSessionNow();
      const ws = await call(commands.setActiveWorkspace(id));
      await this.loadWorkspace(ws, true);
      await this.refreshWorkspaces();
    } catch (e) {
      this.toast("error", errorText(e));
    } finally {
      this.switching = false;
    }
  }

  async addExistingWorkspace() {
    try {
      const path = await call(commands.pickFolder());
      if (!path) return;
      const ws = await call(commands.addExistingWorkspace(path));
      await this.refreshWorkspaces();
      await this.switchWorkspace(ws.id);
    } catch (e) {
      this.toast("error", errorText(e));
    }
  }

  async createWorkspace() {
    try {
      const path = await call(commands.pickFolder());
      if (!path) return;
      const base = path.split(/[\\/]/).filter(Boolean).pop() ?? "Notes";
      const name = await this.prompt({ title: "Nouvel espace de travail", label: "Nom", value: base, confirmLabel: "Créer" });
      if (!name) return;
      const ws = await call(commands.createWorkspace(path, name));
      await this.refreshWorkspaces();
      await this.switchWorkspace(ws.id);
    } catch (e) {
      this.toast("error", errorText(e));
    }
  }

  async removeWorkspace(w: WorkspaceInfo) {
    const ok = await this.confirm({
      title: `Retirer « ${w.name} » ?`,
      message: "L'espace est seulement retiré de la liste : le dossier et ses notes restent sur le disque.",
      details: [w.root],
      confirmLabel: "Retirer",
    });
    if (!ok) return;
    try {
      if (w.id === this.W) await this.flushAll();
      await call(commands.removeWorkspace(w.id));
      await this.refreshWorkspaces();
      if (w.id === this.W) this.unloadWorkspace();
    } catch (e) {
      this.toast("error", errorText(e));
    }
  }

  async renameWorkspace(name: string) {
    if (!this.ws || !name.trim() || name === this.ws.name) return;
    try {
      this.ws = await call(commands.renameWorkspace(this.ws.id, name.trim()));
      await this.refreshWorkspaces();
    } catch (e) {
      this.toast("error", errorText(e));
    }
  }

  // ================================================================ arbre, listes
  async refreshTree() {
    const W = this.W;
    if (!W) return;
    try {
      const [tree, favorites, recent] = await Promise.all([
        call(commands.getTree(W)),
        call(commands.listFavorites(W)),
        call(commands.recent(W, 2)),
      ]);
      if (this.W !== W) return;
      this.tree = tree;
      this.lastMeta = rememberMeta(this.lastMeta, this.index);
      this.favorites = favorites;
      this.recent = recent;
      this.treeVersion++;
      // R1 / V1 / F1 : une page absente de cet arbre peut n'être absente qu'un
      // instant (git checkout, synchro…). Ses onglets, panneaux, commentaires et
      // brouillon ne sont retirés qu'une fois la disparition confirmée (onGone).
      const watched = L.allTabs(this.layout).flatMap(T.columnsOf);
      if (this.commentsPage) watched.push(this.commentsPage);
      this.draftKeeper.reconcile(watched);
    } catch (e) {
      this.handle(e);
    }
  }

  async refreshRecent() {
    const W = this.W;
    if (!W) return;
    try {
      const r = await call(commands.recent(W, 2));
      if (this.W === W) this.recent = r;
    } catch (e) {
      this.handle(e);
    }
  }

  /** Erreur d'une commande : `workspaceChanged` est ignorée (une bascule a eu lieu). */
  handle(e: unknown) {
    if (isKind(e, "workspaceChanged")) return;
    this.toast("error", errorText(e));
  }

  // ================================================================ navigation
  private markOpened(id: string) {
    const W = this.W;
    if (!W) return;
    call(commands.markOpened(W, id))
      .then(() => this.refreshRecent())
      .catch((e) => this.handle(e));
  }

  private revealInTree(id: string) {
    const ids = ancestorIds(this.index, id).filter((a) => !this.expanded.includes(a));
    if (ids.length) this.expanded = [...this.expanded, ...ids];
  }

  /** Nœud « pièce jointe » de l'arbre (pas une page : ni onglet, ni favori, ni icône). */
  isAttachment(id: string): boolean {
    return !!this.index.get(id)?.attachment;
  }

  /** Ouvre une page (règle « page déjà ouverte », voir `layout.openPage`) ; `groupId` : zone rendue active d'abord. */
  openPage(id: string, opts: { newTab?: boolean; groupId?: string } = {}) {
    if (!this.index.has(id) || this.isAttachment(id)) return;
    this.focusTabOnMount = null;
    if (opts.groupId !== undefined) this.layout = L.focus(this.layout, this.groupAt(opts.groupId));
    this.layout = opts.newTab === false ? L.replaceActive(this.layout, id) : L.openPage(this.layout, id);
    this.revealInTree(id);
    this.markOpened(id);
    this.scheduleSession();
  }

  /** Suit un lien depuis la colonne `fromColumn` de l'onglet actif de la zone `groupId` (zone active par défaut). */
  openPane(fromColumn: number, id: string, groupId?: string) {
    if (this.isAttachment(id)) return;
    const gi = this.groupAt(groupId);
    if (gi < 0) return;
    this.layout = L.openPane(this.layout, fromColumn, id, gi);
    // Panneau ouvert par l'utilisateur : seul celui-ci s'élargit à son montage (paneIn).
    this.paneEnter = id;
    setTimeout(() => (this.paneEnter = null), 0);
    this.markOpened(id);
    this.scheduleSession();
  }

  /**
   * Avant de fermer des colonnes : envoie leur texte en attente ; s'il reste du
   * non-enregistré (échec, conflit), demande confirmation (B3).
   */
  private async canClose(pageIds: string[], closing?: { tabId: string; fromColumn: number }): Promise<boolean> {
    if (await this.flushPages(pageIds)) return true;
    const ok = await this.confirm({
      title: "Fermer sans enregistrer ?",
      message: "Des modifications de cette page n'ont pas pu être enregistrées (écriture refusée ou conflit). Elles seront perdues.",
      details: this.unsavedTitles(pageIds),
      confirmLabel: "Fermer sans enregistrer",
      danger: true,
    });
    if (ok) {
      // Même page encore ouverte ailleurs (autre zone, autre onglet) : son texte
      // y vit toujours ; ni abandonnée ni brouillon supprimé.
      const elsewhere = closing ? this.openElsewhere(closing.tabId, closing.fromColumn) : new Set<string>();
      const gone = pageIds.filter((id) => !elsewhere.has(id));
      this.abandoned = new Set([...this.abandoned, ...gone]);
      this.dropDrafts(gone);
    }
    return ok;
  }

  /** Pages ouvertes en dehors des colonnes `fromColumn`… de l'onglet `tabId` (toutes zones, tous onglets). */
  private openElsewhere(tabId: string, fromColumn: number): Set<string> {
    const out = new Set<string>();
    for (const t of L.allTabs(this.layout)) {
      const cols = T.columnsOf(t);
      (t.id === tabId ? cols.slice(0, fromColumn) : cols).forEach((id) => out.add(id));
    }
    return out;
  }

  /**
   * Pages dont l'utilisateur a accepté de perdre le texte (« Fermer sans
   * enregistrer ») : leur panneau détruit ne garde pas de brouillon.
   */
  abandoned = new Set<string>();

  /** Ferme la colonne `column` (≥ 1) de l'onglet actif de la zone `groupId` (zone active par défaut) et les suivantes. */
  async closePane(column: number, groupId?: string) {
    const g = this.layout.groups[this.groupAt(groupId)];
    const tab = g && g.active >= 0 ? g.tabs[g.active] : undefined;
    if (!g || !tab) return;
    if (!(await this.canClose(T.columnsOf(tab).slice(column), { tabId: tab.id, fromColumn: column }))) return;
    // La zone a pu bouger (ou partir) pendant la confirmation : retrouvée par son identifiant.
    const gi = this.groupAt(g.id);
    if (gi < 0) return;
    this.layout = L.closePane(this.layout, column, gi);
    viewStates.forgetTab(tab.id, column);
    this.scheduleSession();
  }

  /**
   * Onglet activé au clavier (Ctrl+Tab) : son éditeur reprend le focus à son
   * montage s'il l'avait en quittant l'onglet. Pas pour un clic (le focus va
   * là où l'on clique). Lu et effacé par PagePane.
   */
  focusTabOnMount: string | null = null;

  /** Active l'onglet `i` de la zone `groupId` (zone active par défaut), qui devient active. */
  activateTab(i: number, groupId?: string) {
    this.focusTabOnMount = null;
    this.layout = L.activate(this.layout, this.groupAt(groupId), i);
    this.scheduleSession();
  }

  cycleTab(delta: number) {
    this.layout = L.cycle(this.layout, delta);
    this.focusTabOnMount = this.activeTab?.id ?? null;
    this.scheduleSession();
  }

  /**
   * Déplace l'onglet `from` à la position `to` (glisser dans la barre,
   * Ctrl+Maj+PgPréc/PgSuiv). `activate` : l'onglet déplacé devient l'onglet
   * actif (glisser, comme Chrome et VS Code), même s'il est reposé à sa place.
   */
  moveTab(from: number, to: number, opts: { activate?: boolean; groupId?: string } = {}) {
    const gi = this.groupAt(opts.groupId);
    const tab = this.layout.groups[gi]?.tabs[from];
    if (!tab) return;
    let next = L.moveTab(this.layout, gi, from, gi, to);
    if (opts.activate) next = L.activate(next, gi, next.groups[gi].tabs.indexOf(tab));
    if (next === this.layout) return;
    this.layout = next;
    this.scheduleSession();
  }

  /** Déplace l'onglet actif d'un cran (`delta` = -1 : vers la gauche, 1 : vers la droite), sans boucler. */
  moveActiveTab(delta: number) {
    const i = this.focusedGroup.active;
    if (i >= 0) this.moveTab(i, i + delta);
  }

  /** Zone et position de l'onglet `tabId` (toutes zones), `null` s'il n'existe plus. */
  private findTab(tabId: string): { gi: number; index: number } | null {
    for (let gi = 0; gi < this.layout.groups.length; gi++) {
      const index = this.layout.groups[gi].tabs.findIndex((t) => t.id === tabId);
      if (index >= 0) return { gi, index };
    }
    return null;
  }

  /**
   * Dépôt d'un onglet glissé hors de sa barre : dans la barre d'une autre zone
   * (à `index`), au bout des onglets d'une zone (centre), ou dans une nouvelle
   * colonne à gauche ou à droite d'une zone (bord). L'onglet garde son
   * identifiant (curseur, défilement et historique le suivent, viewStates.ts),
   * devient l'onglet actif de sa zone, qui devient active ; une zone vidée se
   * ferme. `false` si rien n'a changé (zone ou onglet disparus, refus).
   */
  /**
   * Onglet qui vient de changer de zone (glisser, menu) : ni repli dans sa barre
   * de départ ni élargissement dans celle d'arrivée (les onglets s'y sont déjà
   * écartés ou refermés pendant le glisser). Pas réactif, oublié aussitôt.
   */
  movedTab: string | null = null;

  private markMoved(tabId: string) {
    this.movedTab = tabId;
    setTimeout(() => (this.movedTab = null), 0);
  }

  dropTab(tabId: string, target: DropTarget): boolean {
    const src = this.findTab(tabId);
    const tgi = this.groupAt(target.groupId);
    if (!src || tgi < 0) return false;
    if (target.kind === "edge") return this.splitWith({ group: src.gi, index: src.index }, tgi, target.side, tabId);
    const to = target.kind === "bar" ? target.index : this.layout.groups[tgi].tabs.length;
    let next = L.moveTab(this.layout, src.gi, src.index, tgi, to);
    // Même zone (barre ou centre) : l'onglet déposé devient actif, comme un réordonnancement.
    if (src.gi === tgi) next = L.activate(next, tgi, next.groups[tgi].tabs.findIndex((t) => t.id === tabId));
    if (next === this.layout) return false;
    this.focusTabOnMount = null;
    this.markMoved(tabId);
    this.layout = next;
    this.scheduleSession();
    return true;
  }

  /**
   * Menu contextuel de l'onglet `i` de la zone `groupId` : nouvelle colonne,
   * déplacement vers la zone voisine (s'il y en a une), fermer, fermer les autres.
   */
  tabMenuItems(i: number, groupId?: string): TabMenuItem[] {
    const gi = this.groupAt(groupId);
    const g = this.layout.groups[gi];
    if (!g?.tabs[i]) return [];
    const id = g.id;
    const items: TabMenuItem[] = [{ label: "Ouvrir dans une nouvelle colonne", action: () => this.openTabInNewColumn(i, id) }];
    if (gi > 0) items.push({ label: "Déplacer vers la colonne de gauche", action: () => this.moveTabToNeighbour(i, -1, id) });
    if (gi < this.layout.groups.length - 1) items.push({ label: "Déplacer vers la colonne de droite", action: () => this.moveTabToNeighbour(i, 1, id) });
    items.push({ label: "", separator: true });
    items.push({ label: "Fermer", action: () => void this.closeTab(i, id) });
    if (g.tabs.length > 1) items.push({ label: "Fermer les autres onglets de la zone", action: () => void this.closeOtherTabs(i, id) });
    return items;
  }

  /** « Ouvrir dans une nouvelle colonne » (menu d'un onglet) : copie de l'onglet `i` (page et panneaux) dans une nouvelle zone à droite de la sienne. */
  openTabInNewColumn(i: number, groupId?: string) {
    const gi = this.groupAt(groupId);
    const tab = this.layout.groups[gi]?.tabs[i];
    if (!tab) return;
    this.splitWith({ pageId: tab.pageId, panes: [...tab.panes] }, gi, "right");
  }

  /** « Déplacer vers la colonne de gauche / droite » (menu d'un onglet) : au bout des onglets de la zone voisine (`delta` = -1 ou 1). */
  moveTabToNeighbour(i: number, delta: -1 | 1, groupId?: string) {
    const gi = this.groupAt(groupId);
    const g = this.layout.groups[gi];
    const dst = this.layout.groups[gi + delta];
    const tab = g?.tabs[i];
    if (!tab || !dst) return;
    this.dropTab(tab.id, { kind: "center", groupId: dst.id });
  }

  /**
   * « Fermer les autres onglets de la zone » : chacun comme Ctrl+W (texte non
   * enregistré : confirmation). Une confirmation refusée arrête la série.
   */
  async closeOtherTabs(i: number, groupId?: string) {
    const g = this.layout.groups[this.groupAt(groupId)];
    const keep = g?.tabs[i];
    if (!g || !keep) return;
    for (const t of g.tabs.filter((x) => x.id !== keep.id)) {
      const cur = this.layout.groups[this.groupAt(g.id)];
      const idx = cur ? cur.tabs.findIndex((x) => x.id === t.id) : -1;
      if (idx >= 0 && !(await this.closeTab(idx, g.id))) break;
    }
    const cur = this.groupAt(g.id);
    const at = cur >= 0 ? this.layout.groups[cur].tabs.findIndex((x) => x.id === keep.id) : -1;
    if (at >= 0) this.activateTab(at, g.id);
  }

  /**
   * Ferme l'onglet `i` de la zone `groupId` (zone active par défaut) ; une zone
   * vidée se ferme (sauf la dernière). `false` si la fermeture a été annulée
   * (texte non enregistré gardé) ou si l'onglet n'existe pas.
   */
  async closeTab(i: number, groupId?: string): Promise<boolean> {
    const tab = this.layout.groups[this.groupAt(groupId)]?.tabs[i];
    if (!tab) return false;
    if (!(await this.canClose(T.columnsOf(tab), { tabId: tab.id, fromColumn: 0 }))) return false;
    // L'onglet a pu bouger pendant la confirmation (déplacé, autre zone) : retrouvé par son identifiant.
    const gi = this.layout.groups.findIndex((g) => g.tabs.some((t) => t.id === tab.id && t.pageId === tab.pageId));
    if (gi < 0) return true;
    const idx = this.layout.groups[gi].tabs.findIndex((t) => t.id === tab.id);
    this.layout = L.closeTab(this.layout, gi, idx);
    this.focusTabOnMount = null;
    viewStates.forgetTab(tab.id);
    this.scheduleSession();
    return true;
  }

  toggleExpanded(id: string) {
    this.expanded = this.expanded.includes(id) ? this.expanded.filter((x) => x !== id) : [...this.expanded, id];
    this.scheduleSession();
  }

  async expandSidebar() {
    this.navForced = true; // demande explicite : gagne sur une fenêtre trop étroite
    if (this.anyStacked) {
      // Maquette : le dos replié referme les panneaux empilés, ceux de la zone
      // active (sinon ceux d'une zone qui en a : le dos ne resterait pas sans effet).
      const g = this.activeTab?.panes.length ? this.focusedGroup : this.layout.groups.find((x) => x.active >= 0 && x.tabs[x.active]?.panes.length);
      if (g) await this.closePane(1, g.id);
      return;
    }
    this.sidebarCollapsedOverride = false;
    this.scheduleSession();
  }

  /**
   * Ctrl+K avec le panneau latéral fermé : le rouvre quoi qu'il arrive (panneaux
   * empilés de toutes les zones refermés, réglage de repli levé, fenêtre étroite
   * ignorée), puis donne le focus à la recherche. Rien si une fermeture est annulée.
   */
  async openSearch() {
    this.navForced = true;
    for (;;) {
      const g = this.layout.groups.find((x) => x.active >= 0 && (x.tabs[x.active]?.panes.length ?? 0) > 0);
      if (!g) break;
      const before = this.layout;
      await this.closePane(1, g.id);
      if (this.layout === before) return; // fermeture annulée (texte non enregistré gardé)
    }
    this.sidebarCollapsedOverride = false;
    this.scheduleSession();
    setTimeout(() => this.searchFocus++, 0);
  }

  /** Replie la navigation vers son dos pour ce workspace (poignée de la barre latérale). */
  collapseSidebar() {
    this.navForced = false;
    this.sidebarCollapsedOverride = true;
    this.scheduleSession();
  }

  /** Largeur de la barre latérale de ce workspace (déjà ramenée dans la plage par l'appelant). */
  setSidebarWidth(width: number) {
    if (this.sidebarWidth === width) return;
    this.sidebarWidth = width;
    this.scheduleSession();
  }

  /** Suit un lien (`[[…]]` ou `[…](…)`) cliqué dans la colonne `column` de l'onglet actif. */
  async followLink(fromId: string, column: number, raw: string, newTab: boolean, groupId?: string) {
    const W = this.W;
    if (!W) return;
    try {
      const target = await call(commands.resolveLink(W, fromId, raw));
      const file = linkedFileName(raw);
      if (target) {
        // Cible inconnue de l'arbre local (fichier ajouté depuis) : arbre relu d'abord.
        if (!this.index.has(target)) {
          await this.refreshTree();
          if (this.W !== W) return; // workspace changé pendant la relecture
        }
        // Pièce jointe (décision 29) : ouverte ou affichée, jamais en onglet ni panneau.
        if (this.isAttachment(target) || (file && !this.index.has(target))) return this.activateAttachment(target);
        if (newTab) this.openPage(target, { groupId });
        else this.openPane(column, target, groupId);
        return;
      }
      // Fichier (extension autre que .md) absent : pas de page à créer.
      if (file) {
        this.toast("error", `Fichier introuvable : ${file}`);
        return;
      }
      const title = raw.replace(/^\[\[|\]\]$/g, "").split("|")[0].split("#")[0].replace(/\.md$/i, "").trim();
      if (!title) return;
      const ok = await this.confirm({
        title: "Lien vers une page inexistante",
        message: `La page « ${title} » n'existe pas. La créer à côté de la page actuelle ?`,
        confirmLabel: "Créer la page",
      });
      if (!ok) return;
      const parent = this.meta(fromId)?.parentId ?? null;
      const page = await call(commands.createPage(W, parent, title));
      await this.refreshTree();
      this.openPane(column, page.id, groupId);
    } catch (e) {
      this.handle(e);
    }
  }

  // ================================================================ mutations
  /** Nouvelle note, ouverte dans la zone `groupId` (zone active par défaut ; « + » d'une barre d'onglets). */
  async newNote(parentId: string | null = null, groupId?: string) {
    const W = this.W;
    if (!W) return;
    try {
      const page = await call(commands.createQuickNote(W, parentId));
      await this.refreshTree();
      this.openPage(page.id, { groupId });
      this.renameFocus = page.id;
    } catch (e) {
      this.handle(e);
    }
  }

  async newPage(parentId: string | null) {
    const W = this.W;
    if (!W) return;
    const title = await this.prompt({ title: "Nouvelle page", label: "Titre", value: "", confirmLabel: "Créer" });
    if (!title) return;
    try {
      const page = await call(commands.createPage(W, parentId, title));
      if (parentId && !this.expanded.includes(parentId)) this.expanded = [...this.expanded, parentId];
      await this.refreshTree();
      this.openPage(page.id);
    } catch (e) {
      this.handle(e);
    }
  }

  async newFolder(parentId: string | null) {
    const W = this.W;
    if (!W) return;
    const title = await this.prompt({ title: "Nouveau dossier", label: "Nom du dossier", value: "", confirmLabel: "Créer" });
    if (!title) return;
    try {
      const f = await call(commands.createFolder(W, parentId, title));
      this.expanded = [...this.expanded, f.id, ...(parentId ? [parentId] : [])];
      await this.refreshTree();
      this.scheduleSession();
    } catch (e) {
      this.handle(e);
    }
  }

  /** Renomme (le fichier suit) ; les liens des autres pages sont réécrits par le backend. */
  async rename(id: string, title: string): Promise<PageMeta | null> {
    const W = this.W;
    const t = title.trim();
    if (!W || !t || t === this.meta(id)?.title) return null;
    try {
      // Les pages dont les liens seront réécrits doivent partir de leur dernier
      // texte : s'il reste du non-enregistré (conflit, échec), ne pas renommer.
      if (!(await this.flushAll())) {
        this.toast("warn", `Renommage annulé : des modifications ne sont pas enregistrées (${this.unsavedTitles().join(", ")}). Réglez-les d'abord.`);
        return null;
      }
      const meta = await call(commands.renamePage(W, id, t));
      await this.refreshTree();
      return meta;
    } catch (e) {
      this.handle(e);
      await this.refreshTree();
      return null;
    }
  }

  async renamePrompt(id: string) {
    const m = this.meta(id);
    if (!m) return;
    if (this.isAttachment(id)) return this.renameAttachmentPrompt(id);
    const title = await this.prompt({ title: "Renommer", label: "Titre", value: m.title, confirmLabel: "Renommer" });
    if (title) await this.rename(id, title);
  }

  /**
   * Change l'icône d'une page. `W` : espace où l'icône a été choisie (capturé au
   * clic) ; l'arbre n'est relu que si c'est toujours l'espace actif. Renvoie `true`
   * si tout a réussi (l'erreur éventuelle est signalée ici, pas relancée).
   */
  async setIcon(id: string, icon: string, W: string | null = this.W): Promise<boolean> {
    if (!W) return false;
    try {
      await call(commands.updateIcon(W, id, icon));
      if (this.W === W) await this.refreshTree();
      return true;
    } catch (e) {
      this.handle(e);
      return false;
    }
  }

  async toggleFavorite(id: string) {
    const W = this.W;
    if (!W || this.isAttachment(id)) return;
    try {
      await call(commands.toggleFavorite(W, id));
      await this.refreshTree();
    } catch (e) {
      this.handle(e);
    }
  }

  /** « Déplacer vers » (menu) : en dernier dans `parentId`, par le même chemin que le glisser-déposer. */
  async move(id: string, parentId: string | null): Promise<boolean> {
    const W = this.W;
    if (!W) return false;
    const siblings = parentId ? (this.index.get(parentId)?.children.length ?? 0) : this.tree.length;
    return this.applyDrop({ kind: "move", id, parentId, index: siblings, W });
  }

  /**
   * Exécute un plan de glisser-déposer (`dnd.ts`). Pas de mise à jour optimiste :
   * l'arbre est relu après la commande ; onglets et panneaux suivent (indexés par id).
   * Annulé, comme un renommage, s'il reste du texte non enregistré : les liens
   * réécrits par un déplacement doivent partir du dernier texte. Refusé (sans
   * message) si le workspace a changé depuis le calcul du plan, ou si un autre
   * déplacement est en cours (`dropping`).
   */
  async applyDrop(plan: WsDropPlan): Promise<boolean> {
    const W = this.W;
    if (!W || plan.W !== W || (plan.kind !== "reorder" && plan.kind !== "move")) return false;
    if (this.dropping) return false;
    this.dropping = true;
    try {
      if (!(await this.flushAll())) {
        this.toast("warn", `Déplacement annulé : des modifications ne sont pas enregistrées (${this.unsavedTitles().join(", ")}). Réglez-les d'abord.`);
        return false;
      }
      if (this.W !== W) return false; // bascule pendant l'envoi des brouillons
      if (plan.kind === "reorder") {
        await call(commands.reorder(W, plan.parentId, plan.orderedIds));
      } else {
        // Pièce jointe déplacée : nouvel id (uuid v5 du nouveau chemin), sans
        // effet ici : elle n'est ni dépliable, ni en onglet, ni épinglée.
        await call(commands.movePage(W, plan.id, plan.parentId, plan.index));
        if (plan.parentId) this.expandFolder(plan.parentId);
        this.scheduleSession();
      }
      await this.refreshTree();
      return true;
    } catch (e) {
      this.handle(e);
      await this.refreshTree();
      return false;
    } finally {
      this.dropping = false;
    }
  }

  // ================================================================ import de fichiers
  /**
   * Transmet les fichiers déposés à Rust sous un nouveau `dropId`
   * (`postDroppedFiles`). SYNCHRONE : à appeler dans le gestionnaire `drop`,
   * avant tout `await` (les fichiers ne sont lisibles que pendant l'événement).
   * `null` : aucun fichier, ou hors WebView2 (toast d'erreur) ; la commande
   * d'import n'est alors pas appelée.
   */
  private postDrop(files: DroppedFiles | null | undefined): string | null {
    if (!files || files.length === 0) return null;
    const dropId = newDropId();
    if (!postDroppedFiles(dropId, files)) {
      this.toast("error", DROP_UNAVAILABLE);
      return null;
    }
    return dropId;
  }

  /** Import refusé (toast) pendant un déplacement interne ou une bascule de workspace. */
  private refuseWhileBusy(): boolean {
    const why = this.dropping ? "un déplacement" : this.switching ? "le changement d'espace de travail" : null;
    if (!why) return false;
    this.toast("warn", `Import impossible pendant ${why}.`);
    return true;
  }

  private addJob(job: ImportJob) {
    this.imports = [...this.imports, job];
  }

  private endJob(dropId: string) {
    this.imports = this.imports.filter((j) => j.dropId !== dropId);
  }

  /** Événement `import-progress` (public pour les tests : `listen` est privé). */
  onImportProgress(p: ImportProgress) {
    const next = applyProgress(this.imports, p);
    if (next !== this.imports) this.imports = next;
  }

  /** Un seul toast récapitulatif (échecs, avertissements, annulation) ; rien si l'import est sans incident. */
  private reportToast(r: ImportReport) {
    const t = importReportToast(r);
    if (t) this.toast(t.level, t.text);
  }

  /**
   * Fichiers de l'Explorateur déposés dans l'arbre, à l'emplacement `target`
   * (`TreeDrag.externalDrop`). Fichiers transmis tout de suite (synchrone),
   * puis `importFiles` ; progression suivie dans `imports` ; à la fin : toast
   * récapitulatif, dossier visé déplié, arbre relu. Workspace changé depuis le
   * survol : rien. Workspace changé pendant l'import : ni dépliage ni relecture
   * (l'arbre affiché est celui d'un autre workspace), le toast reste.
   */
  async importDropped(files: DroppedFiles | null | undefined, target: DropSlot & { W: string }, mode: DropMode): Promise<ImportReport | null> {
    const W = this.W;
    if (!W || target.W !== W) return null;
    if (this.refuseWhileBusy()) return null;
    const dropId = this.postDrop(files);
    if (!dropId) return null;
    this.addJob(newJob(dropId, W, "tree", files!.length));
    try {
      const r = await call(commands.importFiles(W, dropId, target.parentId, target.index, mode));
      this.reportToast(r);
      if (this.W === W) {
        if (target.parentId) this.expandFolder(target.parentId);
        await this.refreshTree();
      }
      return r;
    } catch (e) {
      this.handle(e);
      if (this.W === W) await this.refreshTree();
      return null;
    } finally {
      this.endJob(dropId);
    }
  }

  /** Refus commun au dépôt et au collage dans l'éditeur de `pageId` de l'espace `W` (voir `EditorImportBlock`). */
  private editorImportBlock(W: string, pageId: string): EditorImportBlock | null {
    if (W !== this.W) return "wsChanged";
    if (this.isAttachment(pageId)) return "attachment";
    if (this.editLocked) return "switching";
    if (this.dropping) return "moving";
    return null;
  }

  /**
   * Fichiers déposés sur l'éditeur de la page `pageId` : copiés à côté de son
   * `.md` (`attachFiles`), renvoie les liens à insérer (un par élément importé,
   * dans l'ordre du dépôt) et, en copie, leurs jetons d'annulation (Ctrl+Z met
   * les fichiers de côté, comme pour un collage ; en déplacement, aucun : Ctrl+Z
   * ne retire que le lien) ; ou `null` (rien d'importé à insérer : erreur déjà
   * signalée, ou annulé). Fichiers transmis tout de suite (synchrone) ; puis,
   * comme `applyDrop`, le texte en cours est enregistré d'abord (`flushAll` :
   * un `.md` déposé devient une page sœur, `relink_all` peut s'appliquer) :
   * s'il reste du non-enregistré, import annulé avec un avertissement et dépôt
   * consommé sans rien importer (`discardDrop`).
   */
  async attachDropped(pageId: string, files: DroppedFiles | null | undefined, mode: DropMode): Promise<AttachedLinks | null> {
    const W = this.W;
    if (!W) return null;
    const block = this.editorImportBlock(W, pageId);
    if (block === "attachment") return null;
    if (block === "switching" || block === "moving") {
      // Ordre d'avant L6 (`refuseWhileBusy`) : le déplacement prime sur la bascule.
      this.toast("warn", `Import impossible pendant ${this.dropping ? "un déplacement" : "le changement d'espace de travail"}.`);
      return null;
    }
    const dropId = this.postDrop(files);
    if (!dropId) return null;
    this.addJob(newJob(dropId, W, "editor", files!.length));
    try {
      if (!(await this.flushAll())) {
        const unsaved = `des modifications ne sont pas enregistrées (${this.unsavedTitles().join(", ")})`;
        const imported = await this.discardDrop(W, dropId, pageId, mode);
        if (imported > 0) {
          // Ne devrait pas arriver (pré-annulation non prise) : le dire, sans prétendre avoir annulé.
          this.toast("info", `${imported} ${imported > 1 ? "éléments importés" : "élément importé"} malgré l'annulation (${unsaved}) : liens non insérés, fichiers dans le dossier de la note.`);
        } else {
          this.toast("warn", `Import annulé : ${unsaved}. Réglez-les d'abord.`);
        }
        return null;
      }
      if (this.W !== W) {
        // Bascule pendant l'envoi des brouillons. Le dépôt ne peut plus être
        // consommé (`attach_files` exige l'espace actif avant `drops.take`) :
        // Rust l'oublie après `DROP_TTL` (60 s), sans rien importer.
        this.toast("info", "Import abandonné : l'espace de travail a changé.");
        return null;
      }
      const r = await call(commands.attachFiles(W, dropId, pageId, mode));
      this.reportToast(r);
      // Pièces jointes et pages sœurs nouvelles : arbre relu sans retarder l'insertion des liens.
      if (this.W === W) void this.refreshTree();
      // Déplacement : aucun jeton (Rust n'en rend pas ; garde-fou si cela changeait).
      if (mode === "move") {
        this.releasePasteTokens(W, r.undoTokens);
        return { links: r.links, tokens: [] };
      }
      return { links: r.links, tokens: r.undoTokens };
    } catch (e) {
      this.handle(e);
      return null;
    } finally {
      this.endJob(dropId);
    }
  }

  /**
   * Dépôt `dropId` déjà transmis à Rust mais abandonné avant l'import (texte
   * non enregistré) : pré-annulé (`cancelImport` : l'import s'arrête avant le
   * premier élément) puis consommé par `attachFiles`, qui n'importe rien, ne
   * supprime aucune source (Maj) et retire le dépôt du registre (`drops.take`)
   * au lieu de le laisser en attente jusqu'à `DROP_TTL`. Renvoie le nombre
   * d'éléments importés malgré tout (0 attendu ; l'appelant choisit le toast).
   *
   * `cancelImport` rend `false` quand la pré-annulation est notée (cas
   * normal) ET quand la table des imports est pleine (`MAX_IMPORT_SLOTS`) :
   * Rust ne permet pas de les distinguer. `true` (un import de ce `dropId` est
   * déjà en cours) est la seule anomalie visible : le dépôt n'est alors pas
   * touché, et expire seul. Le cas « table pleine » est couvert par le compte
   * rendu (`imported` non vide ⇒ toast honnête).
   */
  private async discardDrop(W: string, dropId: string, pageId: string, mode: DropMode): Promise<number> {
    if (this.W !== W) {
      console.warn(`dépôt ${dropId} abandonné hors de l'espace actif : expire seul (DROP_TTL)`);
      return 0;
    }
    try {
      if (await call(commands.cancelImport(W, dropId))) {
        console.warn(`dépôt ${dropId} : import déjà en cours, pré-annulation impossible ; dépôt laissé expirer`);
        return 0;
      }
      const r = await call(commands.attachFiles(W, dropId, pageId, mode));
      this.releasePasteTokens(W, r.undoTokens);
      if (r.imported.length && this.W === W) void this.refreshTree();
      return r.imported.length;
    } catch (e) {
      console.error(e);
      return 0;
    }
  }

  /**
   * « Annuler » d'un import en cours : le backend abandonne le fichier en
   * cours et garde ce qui est déjà importé ; la commande d'import renvoie
   * alors un rapport partiel (`cancelled`), affiché par le toast récapitulatif.
   */
  async cancelImport(dropId: string): Promise<boolean> {
    const job = this.imports.find((j) => j.dropId === dropId);
    if (!job || job.cancelling) return false;
    const mark = (cancelling: boolean) => (this.imports = this.imports.map((j) => (j.dropId === dropId ? { ...j, cancelling } : j)));
    mark(true);
    try {
      return await call(commands.cancelImport(job.W, dropId));
    } catch (e) {
      mark(false);
      this.handle(e);
      return false;
    }
  }

  // ================================================================ collage (Ctrl+V)
  /**
   * Collage de fichiers ou d'images dans l'éditeur de `target.pageId`
   * (décisions du 27/11/2026, section 8 ; contrat : `onPasteFiles`,
   * `markdown/editor.ts`). Partie SYNCHRONE (pendant l'événement `paste`) :
   * refus, envoi par chemin (`splitByPath`, un `dropId` par lot), tri des
   * fichiers sans chemin (`settleUnpathed`) et LANCEMENT de tous les
   * `attachFiles`, en parallèle : Rust consomme le dépôt (`drops.take`) dès
   * le début de la commande, sur un fil bloquant à part, avant toute copie ;
   * aucun `dropId` n'attend donc une confirmation ou la copie d'un autre lot
   * (durée de vie : 60 s, `DROP_TTL`). Puis : confirmations (plus de 50 Mo,
   * téléchargement), `pasteImage` une image à la fois, `downloadImages` ;
   * liens insérés en une fois, dans l'ordre du presse-papiers, à la position
   * suivie `at` (relâchée dans tous les cas). Un seul toast récapitulatif.
   */
  async pasteIntoPage(target: PasteTarget, plan: PastePlan, at: TrackedPos): Promise<PasteOutcome> {
    const { W, pageId } = target;
    const refuse = (kind: Toast["kind"], text: string | null): PasteOutcome => {
      at.release();
      if (text) this.toast(kind, text);
      return "refused";
    };
    const block = this.editorImportBlock(W, pageId);
    if (block === "wsChanged") return refuse("info", PASTE_WS_CHANGED);
    if (block === "attachment") return refuse("warn", PASTE_ON_ATTACHMENT);
    if (block === "switching" || target.readOnly()) return refuse("warn", PASTE_READ_ONLY);
    if (block === "moving") return refuse("warn", "Collage impossible pendant un déplacement.");
    // Pendant l'événement : les fichiers ne sont transmissibles que maintenant.
    const split = splitByPath(plan.files, (batch) => {
      const id = newDropId();
      return postDroppedFiles(id, batch) ? id : null;
    });
    const p = settleUnpathed(plan, split.unpathed, split.skipped);
    // Chaque lot posté reçoit son `attachFiles` tout de suite (aucun dépôt orphelin).
    const attaching = split.pathed.map((b) => {
      this.addJob(newJob(b.result, W, "editor", b.files.length));
      return call(commands.attachFiles(W, b.result, pageId, "copy"))
        .then(
          (r) => ({ b, r, e: null as unknown }),
          (e: unknown) => ({ b, r: null, e }),
        )
        .finally(() => this.endJob(b.result));
    });
    // Rang de chaque fichier dans le presse-papiers (ordre des liens) ; images du HTML ensuite.
    const rank = new Map(plan.files.map((f, i) => [f, i] as const));
    const htmlRank = (k: number) => plan.files.length + k;
    const lines: string[] = ignoredLines(p.ignored);
    let failed = false;
    const parts: { rank: number; links: string[]; tokens: string[] }[] = [];
    const abort = (): PasteOutcome => {
      lines.length = 0; // un seul toast sur cette branche
      this.toast("info", PASTE_WS_CHANGED);
      return "aborted";
    };
    try {
      // 1. Confirmations (les lots avec chemin sont déjà en cours).
      const unpathed = p.images.length + p.dataImages.length;
      let sendBytes = unpathed > 0;
      if (sendBytes && p.needsConfirmLarge) {
        sendBytes = await this.confirm(confirmLargeText(unpathed, p.totalUnpathedBytes));
        if (!sendBytes) lines.push("Collage des images annulé.");
      }
      let download = p.remoteImages.length > 0;
      if (download) download = await this.confirm(confirmDownloadText(p.remoteImages));
      if (this.W !== W) return abort();
      // 2. Résultats des lots avec chemin : un échec n'arrête pas les autres.
      for (const { b, r, e } of await Promise.all(attaching)) {
        if (r) {
          parts.push({ rank: rank.get(b.files[0]) ?? 0, links: r.links, tokens: r.undoTokens });
          if (r.failed.length) {
            failed = true;
            lines.push(`${r.failed.length} ${r.failed.length > 1 ? "fichiers non importés" : "fichier non importé"} : ${nameList(r.failed.map((f) => f.name))}.`);
          }
        } else if (!isKind(e, "workspaceChanged")) {
          failed = true;
          lines.push(`${nameList(b.files.map((f) => f.name))} non ${b.files.length > 1 ? "importés" : "importé"} (${errorText(e)}).`);
        }
      }
      if (this.W !== W) return abort();
      // 3. Octets : une image à la fois, lus (ou décodés) juste avant l'envoi.
      const bytesFailed: string[] = [];
      if (sendBytes) {
        const sends: { rank: number; name: string; bytes: () => Promise<Uint8Array> }[] = [
          ...p.images.map((f) => ({ rank: rank.get(f) ?? 0, name: f.name, bytes: async () => new Uint8Array(await f.arrayBuffer()) })),
        ];
        let d = 0;
        p.htmlOrder.forEach((kind, k) => {
          if (kind !== "data") return;
          const img = p.dataImages[d++];
          if (img) sends.push({ rank: htmlRank(k), name: "image", bytes: async () => img.decode() });
        });
        for (const s of sends) {
          if (this.W !== W) break;
          try {
            const res = await pasteImage(W, pageId, await s.bytes(), p.needsConfirmLarge);
            if (res.status === "ok") parts.push({ rank: s.rank, links: [res.data.link], tokens: res.data.undoToken ? [res.data.undoToken] : [] });
            else if (res.error.kind !== "workspaceChanged") bytesFailed.push(`${s.name} (${errorText(new ApiError(res.error))})`);
          } catch (e) {
            bytesFailed.push(`${s.name} (${errorText(e)})`);
          }
        }
      }
      if (bytesFailed.length) {
        failed = true;
        lines.push(`${bytesFailed.length} ${bytesFailed.length > 1 ? "images non collées" : "image non collée"} : ${bytesFailed.slice(0, 3).join(", ")}.`);
      }
      // 4. Images web, après confirmation.
      if (download && this.W === W) {
        const ranks: number[] = [];
        p.htmlOrder.forEach((kind, k) => kind === "remote" && ranks.push(htmlRank(k)));
        try {
          const res = await call(commands.downloadImages(W, pageId, p.remoteImages.map((r) => r.url)));
          const bad: string[] = [];
          res.forEach((r, i) => {
            if (r.pasted) parts.push({ rank: ranks[i] ?? htmlRank(i), links: [r.pasted.link], tokens: r.pasted.undoToken ? [r.pasted.undoToken] : [] });
            else bad.push(r.failure?.message || r.url);
          });
          if (bad.length) {
            failed = true;
            lines.push(`${bad.length} ${bad.length > 1 ? "images web non téléchargées" : "image web non téléchargée"} : ${bad.slice(0, 3).join(" ; ")}${bad.length > 3 ? "…" : ""}.`);
          }
        } catch (e) {
          if (!isKind(e, "workspaceChanged")) {
            failed = true;
            lines.push(`Images web non téléchargées (${errorText(e)}).`);
          }
        }
      }
      if (this.W !== W) return abort();
      // 5. Liens : une seule insertion, dans l'ordre du presse-papiers.
      parts.sort((a, b) => a.rank - b.rank);
      const links = parts.flatMap((x) => x.links);
      const tokens = parts.flatMap((x) => x.tokens);
      if (links.length) void this.refreshTree();
      if (!links.length) return "empty";
      // Collage formaté : rang de chaque lien, pour placer chaque image réussie à sa place.
      setPasteParts(at, parts);
      // Cœur commun avec le dépôt : une insertion, jetons joints, relâchés sinon.
      const ins = insertImported(target, pageId, at, links, tokens, (t) => this.releasePasteTokens(W, t));
      if (ins === "inserted") return "inserted";
      failed = true;
      lines.push(`Liens non insérés (${ins === "stale" ? "le texte a été remplacé entre-temps" : "la page a changé"}) : les fichiers sont dans le dossier de la note.`);
      return "notInserted";
    } finally {
      at.release(); // idempotent (`trackPos`)
      if (lines.length) this.toast(failed ? "error" : "warn", lines.join(" "));
    }
  }

  /**
   * Opérations d'annulation / rétablissement d'un même collage (mêmes
   * jetons) exécutées l'une après l'autre : un Ctrl+Z puis Ctrl+Y rapides
   * arrivent à Rust dans cet ordre (`undoPaste` attend `flushAll`). Deux
   * collages différents restent indépendants.
   */
  private pasteOps = new Map<string, Promise<void>>();

  private serialPaste(tokens: readonly string[], op: () => Promise<void>): Promise<void> {
    const key = tokens.join("\n");
    const prev = this.pasteOps.get(key) ?? Promise.resolve();
    const next = prev.then(op, op);
    this.pasteOps.set(key, next);
    void next.finally(() => {
      if (this.pasteOps.get(key) === next) this.pasteOps.delete(key);
    });
    return next;
  }

  /**
   * Ctrl+Z a retiré les liens d'un collage (`onPasteUndo`) : texte enregistré
   * d'abord (`flushAll` : Rust ne voit que les liens enregistrés des autres
   * pages), puis `undoPaste` met les fichiers de côté. `kept` : toast avec le
   * motif. Espace de travail changé (`W` capturé par l'éditeur) : rien.
   * Sérialisé avec les autres opérations du même collage (`serialPaste`).
   */
  undoPasted(W: string, rec: PasteRec): Promise<void> {
    if (!rec.tokens.length) return Promise.resolve();
    return this.serialPaste(rec.tokens, async () => {
      if (W !== this.W) return;
      if (!(await this.flushAll())) {
        const titles = this.unsavedTitles();
        this.toast("warn", `Lien retiré, fichiers gardés : des modifications ne sont pas enregistrées${titles.length ? ` (${titles.join(", ")})` : ""}.`);
        return;
      }
      if (W !== this.W) return;
      try {
        const r = await call(commands.undoPaste(W, [...rec.tokens]));
        if (r.kept.length) this.toast("warn", keptText(r.kept, "undo"));
        if (r.done.length && this.W === W) void this.refreshTree();
      } catch (e) {
        this.handle(e);
      }
    });
  }

  /**
   * Ctrl+Y a remis les liens d'un collage (`onPasteRedo`) : `redoPaste` remet
   * les fichiers. Fichier non remis (`kept`) ou échec : lien cassé, tous les
   * liens du collage retirés (`dropLinks`, hors historique) avec un toast.
   * Sérialisé avec les autres opérations du même collage (`serialPaste`).
   */
  redoPasted(W: string, rec: PasteRec, dropLinks: (tokens: readonly string[]) => boolean): Promise<void> {
    if (!rec.tokens.length) return Promise.resolve();
    return this.serialPaste(rec.tokens, async () => {
      if (W !== this.W) return;
      try {
        const r = await call(commands.redoPaste(W, [...rec.tokens]));
        if (r.done.length && this.W === W) void this.refreshTree();
        if (!r.kept.length) return;
        if (this.W === W) dropLinks(rec.tokens);
        this.toast("warn", keptText(r.kept, "redo"));
      } catch (e) {
        if (isKind(e, "workspaceChanged") || this.W !== W) return;
        dropLinks(rec.tokens);
        this.handle(e);
      }
    });
  }

  /** Jetons de collage abandonnés (éditeur détruit, état jeté) : relâchés dans `W` s'il est toujours ouvert. */
  releasePasteTokens(W: string, tokens: readonly string[]) {
    // Espace fermé ou changé : Rust a déjà purgé ses jetons à la bascule.
    if (!tokens.length || W !== this.W) return;
    call(commands.releasePastes(W, [...tokens])).catch((e) => console.error(e));
  }

  /** État d'éditeur jeté par `viewStates` sans être repris : jetons qu'il est seul à porter, relâchés. */
  releaseView(view: PaneView, replacedBy: PaneView | null) {
    if (!view.editor || !view.W) return;
    const kept = new Set(replacedBy?.editor ? pasteTokens(replacedBy.editor.state) : []);
    this.releasePasteTokens(view.W, pasteTokens(view.editor.state).filter((t) => !kept.has(t)));
  }

  /** Déplie le dossier `id` (sans effet s'il l'est déjà). */
  expandFolder(id: string) {
    if (this.expanded.includes(id)) return;
    this.expanded = [...this.expanded, id];
    this.scheduleSession();
  }

  /** Suppression : aperçu (`deletePreview`) puis confirmation, plus insistante s'il part des fichiers non-pages. */
  async remove(id: string) {
    const W = this.W;
    const m = this.meta(id);
    if (!W || !m) return;
    if (this.isAttachment(id)) return this.removeAttachment(id);
    try {
      const p = await call(commands.deletePreview(W, id));
      // Pages et pièces jointes comptées à part (`p.attachments`, classées par le
      // backend) ; `otherFiles` = fichiers non affichés.
      const lines = deleteDetails(p, m.isFolder);
      const ok = await this.confirm({
        title: `Supprimer « ${m.title} » ?`,
        message: p.otherFiles > 0 ? "Attention : des fichiers qui ne sont pas affichés dans l'arbre seront aussi supprimés du disque." : "La suppression est définitive.",
        details: lines,
        confirmLabel: "Supprimer",
        danger: true,
      });
      if (!ok) return;
      await this.flushAll();
      const deleted = await call(commands.deletePage(W, id));
      // Suppression faite ici (certaine) : brouillons et onglets retirés tout de suite.
      this.dropDrafts(deleted); // R1 : pas de brouillon orphelin
      this.forgetPages(deleted);
      await this.refreshTree();
    } catch (e) {
      this.handle(e);
    }
  }

  // ================================================================ pièces jointes
  /**
   * Clic sur une pièce jointe (arbre ou lien dans l'éditeur ; lot 5b,
   * décision 29) : ouverte avec l'application système si `attachment.canOpen`,
   * sinon affichée dans l'Explorateur.
   */
  async activateAttachment(id: string): Promise<void> {
    const info = this.index.get(id)?.attachment;
    // Nœud inconnu de l'arbre local (lien vers une pièce jointe pas encore relue) :
    // on tente l'ouverture, le backend fait foi (repli sur l'Explorateur si refusée).
    // Verrou par id : un double-clic ne lance pas l'application deux fois.
    if (this.attachmentBusy.has(id)) return;
    this.attachmentBusy.add(id);
    try {
      if (info && !info.canOpen) return await this.revealAttachment(id);
      return await this.openAttachment(id);
    } finally {
      this.attachmentBusy.delete(id);
    }
  }

  private attachmentBusy = new Set<string>();

  /**
   * Ouvre la pièce jointe avec l'application système. Extension hors liste
   * blanche ou chemin refusé (`invalidInput`) : repli sur l'Explorateur
   * (décision 29) ; autres erreurs ⇒ toast.
   */
  async openAttachment(id: string): Promise<void> {
    const W = this.W;
    if (!W) return;
    try {
      await call(commands.openAttachment(W, id));
    } catch (e) {
      if (isKind(e, "invalidInput")) return this.revealAttachment(id);
      await this.attachmentError(id, e, "ouvrir");
    }
  }

  /** Affiche la pièce jointe dans l'Explorateur (fichier sélectionné). */
  async revealAttachment(id: string): Promise<void> {
    const W = this.W;
    if (!W) return;
    try {
      await call(commands.revealAttachment(W, id));
    } catch (e) {
      await this.attachmentError(id, e, "afficher");
    }
  }

  /**
   * Exécute un bloc de code de la page `pageId` de l'espace `W` (bouton
   * Exécuter de la barre du bloc ; `W` capturé à la création de l'éditeur).
   * Refus d'abord, sans appel : espace changé, pièce jointe, bascule ou
   * déplacement en cours (`RUN_REFUSED`). Puis la page est enregistrée
   * (`flushPages([pageId])` : Rust vérifie que le code figure dans le fichier
   * enregistré, D6) ; échec : rien n'est lancé (`RUN_UNSAVED`). Un seul envoi
   * à la fois par page (le bouton a déjà son anti double-clic ; sinon
   * `RUN_BUSY`) ; conflit en attente : `RUN_CONFLICT`. Erreurs de
   * Rust : son message tel quel (`unavailable`, `invalidInput`, `notFound`
   * sont rédigés pour l'utilisateur). Aucune confirmation (D13).
   */
  async runCodeBlock(W: string, pageId: string, req: { language: RunLanguage; code: string }): Promise<void> {
    const block = this.editorImportBlock(W, pageId);
    if (block) {
      this.toast(block === "attachment" ? "error" : "warn", RUN_REFUSED[block]);
      return;
    }
    if (this.runsInFlight.has(pageId)) {
      this.toast("info", RUN_BUSY);
      return;
    }
    this.runsInFlight.add(pageId);
    try {
      if (!(await this.flushPages([pageId]))) {
        this.toast("warn", this.inConflict(pageId) ? RUN_CONFLICT : RUN_UNSAVED);
        return;
      }
      const again = this.editorImportBlock(W, pageId);
      if (again) {
        this.toast("warn", RUN_REFUSED[again]);
        return;
      }
      const r = await call(commands.runCodeBlock(W, pageId, req.language, req.code));
      this.toast("info", runLaunchedText(r));
    } catch (e) {
      if (isKind(e, "workspaceChanged")) this.toast("warn", RUN_REFUSED.wsChanged);
      else if (isKind(e, "unavailable") || isKind(e, "invalidInput") || isKind(e, "notFound")) this.toast("error", (e as Error).message);
      else this.toast("error", `Exécution impossible : ${errorText(e)}`);
    } finally {
      this.runsInFlight.delete(pageId);
    }
  }

  /** La page a un conflit en attente de choix (panneau suspendu ou brouillon gardé en conflit). */
  private inConflict(pageId: string): boolean {
    return [...this.savers].some((s) => s.key === pageId && s.isSuspended) || !!this.drafts[pageId]?.conflict;
  }

  /**
   * Options de la barre du bloc de code pour l'éditeur de la page `pageId`
   * de l'espace `W` (capturé à la création du panneau, `PagePane`) :
   * messages en toast ; Exécuter absent pour une pièce jointe.
   */
  codeEditorOptions(W: string, pageId: string): Pick<EditorOptions, "onToast" | "onRunCode"> {
    return {
      onToast: (message) => this.toast("warn", message),
      onRunCode: this.isAttachment(pageId) ? undefined : (req) => void this.runCodeBlock(W, pageId, req),
    };
  }

  /**
   * Erreur d'ouverture / d'affichage : fichier disparu ⇒ toast et arbre relu ;
   * échec du système (`io`) ⇒ toast explicite ; le reste ⇒ `handle`.
   */
  private async attachmentError(id: string, e: unknown, verb: "ouvrir" | "afficher") {
    const name = this.meta(id)?.title ?? "pièce jointe";
    if (isKind(e, "notFound")) {
      this.toast("error", `Fichier introuvable : ${name}`);
      await this.refreshTree();
    } else if (isKind(e, "io")) {
      this.toast("error", `Impossible d'${verb} « ${name} » : ${e instanceof Error ? e.message : String(e)}`);
    } else {
      this.handle(e);
    }
  }

  /**
   * Renomme une pièce jointe (`name` = nom complet, extension comprise ;
   * décision 28). Les liens des pages vers elle sont réécrits par le backend :
   * comme un renommage de page, annulé s'il reste du texte non enregistré.
   * Renvoie la pièce jointe sous son nouvel id (uuid v5 du nouveau chemin) ;
   * aucun état du front n'est à remapper : une pièce jointe n'est ni dépliable,
   * ni en onglet ou panneau, ni épinglée.
   */
  async renameAttachment(id: string, name: string): Promise<AttachmentMeta | null> {
    const W = this.W;
    const n = name.trim();
    if (!W || !n || n === this.meta(id)?.title) return null;
    try {
      if (!(await this.flushAll())) {
        this.toast("warn", `Renommage annulé : des modifications ne sont pas enregistrées (${this.unsavedTitles().join(", ")}). Réglez-les d'abord.`);
        return null;
      }
      const meta = await call(commands.renameAttachment(W, id, n));
      await this.refreshTree();
      return meta;
    } catch (e) {
      this.handle(e);
      await this.refreshTree();
      return null;
    }
  }

  /**
   * « Renommer… » d'une pièce jointe : champ présélectionné sans l'extension.
   * Nom refusé (vide, `.md`) : message, puis retour au champ. Si l'extension
   * change (ou disparaît) : avertissement, puis retour au champ en cas de
   * refus (comme l'Explorateur).
   */
  async renameAttachmentPrompt(id: string) {
    const m = this.meta(id);
    if (!m) return;
    let value = m.title;
    for (;;) {
      const name = await this.prompt({ title: "Renommer le fichier", label: "Nom du fichier", value, confirmLabel: "Renommer", selectEnd: stemEnd(value) });
      if (!name || name === m.title) return;
      const refused = attachmentNameError(name);
      if (refused) {
        this.toast("error", refused);
        value = name;
        continue;
      }
      const change = extensionChange(m.title, name);
      if (change) {
        const ok = await this.confirm({
          title: "Changer l'extension ?",
          message: extensionWarning(change),
          details: [`${m.title} → ${name}`],
          confirmLabel: "Changer l'extension",
        });
        if (!ok) {
          value = name;
          continue;
        }
      }
      await this.renameAttachment(id, name);
      return;
    }
  }

  /** Supprime le fichier d'une pièce jointe, après une confirmation simple. */
  async removeAttachment(id: string) {
    const W = this.W;
    const m = this.meta(id);
    if (!W || !m) return;
    const ok = await this.confirm({
      title: `Supprimer « ${m.title} » ?`,
      message: "Le fichier sera supprimé du disque. La suppression est définitive.",
      confirmLabel: "Supprimer",
      danger: true,
    });
    if (!ok) return;
    try {
      await call(commands.deleteAttachment(W, id));
      await this.refreshTree();
    } catch (e) {
      this.handle(e);
      await this.refreshTree();
    }
  }

  // ================================================================ réglages, session
  /**
   * Enregistre `patch` ; renvoie les réglages enregistrés (normalisés par
   * Rust), ou `null` en cas d'échec (toast affiché). Les réglages de
   * l'assistant (`ai*`) absents du patch ne sont pas renvoyés : Rust garde la
   * valeur enregistrée (une copie locale périmée n'écrase jamais l'accord).
   */
  async updateSettings(patch: Partial<Settings>): Promise<Settings | null> {
    const next = { ...this.settings, ...patch };
    const sent: Settings = { ...next };
    for (const k of OPTIONAL_SETTING_KEYS) if (!(k in patch)) delete sent[k];
    // C2 : changer le réglage global « replier » annule la surcharge de ce workspace.
    if (patch.sidebarCollapsed !== undefined && this.sidebarCollapsedOverride !== null) {
      this.sidebarCollapsedOverride = null;
      this.scheduleSession();
    }
    this.settings = next;
    const my = this.settingsReq.next();
    try {
      const saved = await call(commands.setSettings(sent));
      if (this.settingsReq.isCurrent(my)) this.settings = saved; // réponses obsolètes ignorées
      return saved;
    } catch (e) {
      this.toast("error", errorText(e));
      return null;
    }
  }

  setMotion(m: Motion) {
    this.motion = m;
    applyMotion(m);
    try {
      localStorage.setItem("note.motion", m);
    } catch {
      /* stockage indisponible */
    }
  }

  setMode(m: EditorMode) {
    this.mode = m;
    try {
      localStorage.setItem("note.editorMode", m);
    } catch {
      /* stockage indisponible */
    }
  }

  /** La session n'est écrite qu'après une action de l'utilisateur (jamais au chargement). */
  scheduleSession() {
    if (this.sessionTimer) clearTimeout(this.sessionTimer);
    this.sessionTimer = setTimeout(() => void this.saveSessionNow(), 400);
  }

  async saveSessionNow() {
    if (!this.sessionTimer) return;
    // Restauration en cours : la session de l'espace n'est pas encore appliquée ;
    // l'enregistrer maintenant l'écraserait par un état partiel. Reportée à la fin.
    if (this.restoring) {
      clearTimeout(this.sessionTimer);
      this.sessionTimer = null;
      this.sessionDirty = true;
      return;
    }
    clearTimeout(this.sessionTimer);
    this.sessionTimer = null;
    const W = this.W;
    if (!W) return;
    const s = L.toSession(this.layout, {
      sidebarCollapsed: this.sidebarCollapsedOverride,
      sidebarWidth: this.sidebarWidth,
      expandedNodes: this.expanded,
    });
    try {
      await call(commands.setSession(W, s));
    } catch (e) {
      this.handle(e);
    }
  }

  /** Envoie tout le texte en attente ; `false` s'il reste du non-enregistré (échec, conflit). */
  async flushAll(): Promise<boolean> {
    return this.flushPages(null);
  }

  /**
   * Comme `flushAll`, limité aux pages `ids` (`null` = toutes) : panneaux
   * affichés ET brouillons gardés de panneaux détruits (C-a). Un brouillon en
   * échec est renvoyé ; un brouillon en conflit n'est jamais envoyé sans choix.
   */
  async flushPages(ids: string[] | null): Promise<boolean> {
    const has = (k: string | null) => !!k && (!ids || ids.includes(k));
    const r = await Promise.all([...this.savers].filter((s) => has(s.key)).map((s) => s.flush()));
    const drafts = await Promise.all(Object.keys(this.drafts).filter(has).map((id) => this.retryDraft(id)));
    return r.every(Boolean) && drafts.every(Boolean);
  }

  /** Titres des pages qui ont encore du texte non enregistré (panneaux et brouillons gardés). */
  unsavedTitles(ids?: string[]): string[] {
    const keys = [...this.savers].filter((s) => s.dirty && s.key && (!ids || ids.includes(s.key))).map((s) => s.key!);
    keys.push(...Object.keys(this.drafts).filter((k) => !ids || ids.includes(k)));
    return [...new Set(keys)].map((k) => this.meta(k)?.title ?? k);
  }

  // ---- brouillons : texte non enregistré d'un panneau détruit (changement
  // d'onglet, panneau remplacé ou replié…), gardé jusqu'au remontage.
  stashDraft(pageId: string, d: Draft) {
    this.drafts = { ...this.drafts, [pageId]: d };
  }

  /** Reprend (et retire du store) le brouillon d'une page, pour le panneau qui la remonte. */
  takeDraft(pageId: string): Draft | null {
    const d = this.drafts[pageId];
    if (!d) return null;
    const { [pageId]: _, ...rest } = this.drafts;
    this.drafts = rest;
    return d;
  }

  dropDrafts(ids: string[]) {
    this.drafts = withoutDrafts(this.drafts, ids);
  }

  private async retryDraft(pageId: string): Promise<boolean> {
    const d = this.drafts[pageId];
    if (!d) return true;
    if (d.conflict || d.W !== this.W) return false;
    let kind: ErrorKind | null = null;
    let message = "";
    try {
      await call(commands.updateContent(d.W, pageId, d.text));
    } catch (e) {
      kind = e instanceof ApiError ? e.kind : "internal";
      message = errorText(e);
    }
    switch (afterRetry(kind)) {
      case "saved":
        if (this.drafts[pageId] === d) this.takeDraft(pageId);
        return true;
      case "drop":
        // R1 / V1 / S-B1 : page introuvable. Le brouillon n'est purgé qu'une fois
        // la disparition confirmée ; d'ici là il reste « non enregistré » (fermeture
        // de fenêtre ou bascule demandent confirmation).
        this.draftKeeper.check(pageId);
        return false;
      default:
        this.drafts = { ...this.drafts, [pageId]: { ...d, error: message } };
        return false;
    }
  }

  /** Diffuse le texte enregistré par un panneau aux autres panneaux de la même page (B2). */
  publishLive(pageId: string, text: string, src: number) {
    this.liveText = { ...this.liveText, [pageId]: { text, src, seq: ++this.liveSeq } };
  }

  // ================================================================ commentaires
  /** Ouvre les commentaires de `pageId`, à droite de la zone `groupId` (zone active par défaut). */
  openComments(pageId: string, threadId: string | null = null, groupId?: string) {
    this.commentsPage = pageId;
    this.commentsGroup = groupId ?? this.focusedGroup.id;
    this.focusThread = threadId;
  }

  /**
   * Texte en cours de rédaction dans le panneau des commentaires, par page :
   * le panneau se remonte quand il change de zone ou de page, sans perdre le
   * nouveau commentaire, les réponses ni la modification commencés. En mémoire
   * seulement, propre à l'espace de travail (vidé à la bascule).
   */
  readonly commentNotes = new Map<string, CommentNotes>();

  /**
   * Note (ou oublie, s'il n'y a rien) le texte en cours du panneau des
   * commentaires de `pageId` dans l'espace `W` ; ignoré si l'espace a changé
   * (panneau détruit après la bascule).
   */
  keepCommentNotes(W: string, pageId: string, n: CommentNotes) {
    if (W !== this.W) return;
    const replies = Object.fromEntries(Object.entries(n.replies).filter(([, v]) => v.length > 0));
    if (!n.draftBody && !Object.keys(replies).length && !n.editing) this.commentNotes.delete(pageId);
    else this.commentNotes.set(pageId, { draftBody: n.draftBody, replies, editing: n.editing ? { ...n.editing } : null });
  }

  /** Texte en cours gardé pour `pageId` (vide s'il n'y en a pas). */
  commentNotesOf(pageId: string): CommentNotes {
    const n = this.commentNotes.get(pageId);
    return n ? { draftBody: n.draftBody, replies: { ...n.replies }, editing: n.editing ? { ...n.editing } : null } : { draftBody: "", replies: {}, editing: null };
  }

  bumpComments(pageId: string) {
    this.commentsVersion = { ...this.commentsVersion, [pageId]: (this.commentsVersion[pageId] ?? 0) + 1 };
  }

  // ================================================================ dialogues, notifications
  /** Confirmation ; si une autre est déjà ouverte, la nouvelle demande est refusée (`false`) tout de suite. */
  confirm(req: Omit<ConfirmRequest, "resolve">): Promise<boolean> {
    if (this.confirmReq) return Promise.resolve(false);
    return new Promise((resolve) => {
      this.confirmReq = {
        ...req,
        resolve: (ok) => {
          this.confirmReq = null;
          resolve(ok);
        },
      };
    });
  }

  prompt(req: Omit<PromptRequest, "resolve">): Promise<string | null> {
    return new Promise((resolve) => {
      this.promptReq = {
        ...req,
        resolve: (v) => {
          this.promptReq = null;
          resolve(v && v.trim() ? v.trim() : null);
        },
      };
    });
  }

  toast(kind: Toast["kind"], text: string) {
    const id = ++this.toastSeq;
    this.toasts = [...this.toasts.slice(-3), { id, kind, text }];
    setTimeout(() => this.dismiss(id), kind === "error" ? 8000 : 5000);
  }

  dismiss(id: number) {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }
}

export const app = new AppState();
viewStates.onDiscard = (view, replacedBy) => app.releaseView(view, replacedBy);
applyMotion(app.motion);
export { ApiError };
