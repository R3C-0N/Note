//! État applicatif et logique des commandes, sans dépendance à une fenêtre :
//! les commandes Tauri (`commands.rs`) ne font qu'appeler ces méthodes hors du
//! thread principal.
//!
//! # Concurrence
//!
//! Ordre d'acquisition des verrous (jamais l'inverse) :
//! `open_lock` → `active` (écriture) → `registry_edit` → verrous « feuilles ».
//!
//! - `active` (`RwLock`) : chaque commande de workspace le prend **une seule
//!   fois en lecture** pour toute sa durée ; ouvrir, basculer, retirer ou fermer
//!   le workspace le prend en écriture et attend donc la fin des commandes en
//!   vol (pas de commande « partie pour A » qui s'applique à B, pas de second
//!   `FsPageStore` sur le même dossier). Le callback du watcher et le thread
//!   d'indexation ne prennent **aucun** verrou d'`AppCore` : fermer un workspace
//!   sous ce verrou ne peut pas les attendre en boucle.
//! - `registry_edit` sérialise les modifications du registre et reste tenu
//!   pendant leurs I/O (copie → I/O → sauvegarde → substitution) ;
//! - `registry`, `active_id`, `last_search_warning` sont des feuilles : tenus
//!   le temps d'une copie, sans I/O ni autre verrou.
//!
//! Chaque commande de workspace reçoit l'id du workspace attendu par le front :
//! s'il n'est plus l'actif, rien n'est fait (`workspaceChanged`).
//!
//! # Imports
//!
//! Un import (`import_files`, `attach_files`) tient `active` en lecture pendant
//! toute sa copie. `cancel_import` ne prend donc **pas** ce verrou (il
//! attendrait derrière un écrivain en attente) : il lève le drapeau de la table
//! `imports` (feuille). Bascule, retrait du workspace actif et fermeture
//! annulent d'abord les imports en cours (`cancel_imports`), puis attendent le
//! verrou en écriture : l'import s'arrête au bloc suivant et rend la main.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard, Weak};
use std::time::{Duration, Instant};

use note_core::paste::purge_paste_stash;
use note_core::{
    FsPageStore, ImportControl, ImportDest, KeptCode, PageStore, PasteUndoOutcome, StoreOptions,
    WatchEvent, WatchOptions, Workspace, WorkspaceWatcher, can_open, init_workspace, is_workspace,
    load_workspace, read_workspace, update_workspace,
};
use uuid::Uuid;

use crate::ai::{AiService, context::ContextSource};
use crate::attachments::{
    Opener, PathRefusal, Preview, checked_canonical, display_path, parse_preview_path, read_preview,
};
use crate::config::{ConfigStore, Registry, SessionState, Settings, WorkspaceEntry};
use crate::download::{
    self, DownloadPolicy, MAX_DOWNLOAD_URLS, download_permit, fetch_with, run_bounded,
};
use crate::drops::{DROP_TTL, DropRegistry, is_valid_drop_id};
use crate::dto::{
    AiAttachmentPick, AiErrorCode, AiRequest, AiScope, AiSetupAction, AiSetupStart, AiStart,
    AiStatus, AttachReport, AttachmentMeta, Backlink, ChartSvgReport, CommentAnchor,
    CommentMessage, CommentThread, DeletePreview, DownloadFailCode, DownloadFailure,
    DownloadedImage, FileTransferMode, FileTransferReport, ImportMode, ImportReport, LinkKind,
    OpenPageRequest, Page, PageLink, PageMeta, PasteKept, PasteKeptCode, PasteReport,
    PasteUndoReport, RecentPage, SearchHit, TreeNode, WorkspaceInfo, path_string,
};
use crate::error::{AppError, AppResult, ErrorKind};
use crate::events::{
    AppEvent, EventSink, ImportProgress, OpenPageRequested, PageChanged, PagesRewritten,
    StoreWarning, TreeChanged, WorkspaceChanged, WorkspaceUpdated,
};
use crate::files::{self, FILES_AI_WORKSPACE, FileSessions};
use crate::indexer::{ErrorCallback, TantivyIndexer, open_index};
use crate::paste::{Discard, PasteEntry, PasteRegistry, begin_busy, default_discard};
use crate::paths::{PathPolicy, is_within, normalize};
use crate::run::{self, RunLanguage, RunReport, RunRequest, Runner};

/// Nombre de résultats de recherche par défaut / maximal.
pub const DEFAULT_SEARCH_LIMIT: u32 = 50;
/// Attente des demandes à l'assistant à la fermeture (après annulation).
const AI_SHUTDOWN_WAIT: Duration = Duration::from_secs(2);
pub const MAX_SEARCH_LIMIT: u32 = 500;
/// Nombre de pages récentes par défaut.
pub const DEFAULT_RECENT_LIMIT: u32 = 10;

/// Attente maximale, à la fermeture d'un workspace, d'un callback du watcher en cours.
const CALLBACK_DRAIN_TIMEOUT: Duration = Duration::from_secs(10);

/// Intervalle minimal entre deux `import-progress` d'un même fichier (~10/s).
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// Entrées au plus dans la table des imports (en cours + pré-annulations).
const MAX_IMPORT_SLOTS: usize = 64;

/// Import inscrit dans la table `imports` (clé : `dropId`).
struct ImportSlot {
    ws: Uuid,
    cancel: Arc<AtomicBool>,
    /// `false` : pré-annulation (`cancel_import` arrivé avant l'import), purgée
    /// après [`DROP_TTL`].
    running: bool,
    at: Instant,
}

/// Remet à zéro le drapeau « fermeture en cours » une fois le verrou en
/// écriture obtenu (ou sur sortie anticipée).
struct ClosingGuard<'a>(&'a AtomicBool);

impl Drop for ClosingGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Retire l'import `drop_id` de la table `imports` à la sortie de l'import,
/// panique comprise (sinon l'entrée resterait « en cours » indéfiniment).
struct ImportSlotGuard<'a> {
    state: &'a AppCore,
    drop_id: &'a str,
}

impl Drop for ImportSlotGuard<'_> {
    fn drop(&mut self) {
        self.state.end_import(self.drop_id);
    }
}

/// Porte des callbacks d'un workspace ouvert : compte les callbacks en vol et
/// les refuse une fois le workspace fermé.
///
/// Le callback du watcher **peut écrire** (`reload`/`refresh_path` réécrivent
/// `.note/index.json`) : la fermeture attend donc qu'il ait fini, pour qu'un
/// A→B→A rapide ne fasse jamais écrire deux stores dans le même dossier.
#[derive(Default)]
pub struct CallbackGate {
    closed: AtomicBool,
    in_flight: Mutex<usize>,
    idle: Condvar,
}

/// Callback en vol (décompté au drop).
pub struct CallbackGuard<'a>(&'a CallbackGate);

impl Drop for CallbackGuard<'_> {
    fn drop(&mut self) {
        let mut n = lock(&self.0.in_flight);
        *n -= 1;
        if *n == 0 {
            self.0.idle.notify_all();
        }
    }
}

impl CallbackGate {
    /// `None` si le workspace est fermé. Compte d'abord, vérifie ensuite : une
    /// fermeture concurrente voit soit le compteur, soit fait refuser l'entrée.
    pub fn enter(&self) -> Option<CallbackGuard<'_>> {
        *lock(&self.in_flight) += 1;
        let guard = CallbackGuard(self);
        if self.closed.load(Ordering::SeqCst) {
            None
        } else {
            Some(guard)
        }
    }

    pub fn is_open(&self) -> bool {
        !self.closed.load(Ordering::SeqCst)
    }

    /// Ferme la porte puis attend (au plus `timeout`) la fin des callbacks en
    /// vol. `false` si le délai a expiré.
    pub fn close_and_wait(&self, timeout: Duration) -> bool {
        self.closed.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + timeout;
        let mut n = lock(&self.in_flight);
        while *n > 0 {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            n = self
                .idle
                .wait_timeout(n, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        true
    }
}

/// Relaie les événements tant que le workspace est ouvert : rien n'est émis
/// pour un workspace fermé (callback du watcher ou erreur d'indexation tardifs).
struct GatedSink {
    inner: Arc<dyn EventSink>,
    gate: Arc<CallbackGate>,
}

impl EventSink for GatedSink {
    fn emit(&self, event: AppEvent) {
        if self.gate.is_open() {
            self.inner.emit(event);
        }
    }
}

/// Workspace ouvert.
///
/// Fermeture (drop, sous `active` en écriture) : la porte des callbacks se
/// ferme (plus aucun événement, plus de nouveau callback), le watcher est
/// arrêté (sans joindre son thread), puis on **attend la fin d'un callback en
/// cours** (il peut réécrire `.note/index.json` ; il ne prend aucun verrou
/// d'`AppCore`, donc pas d'interblocage ; attente bornée), puis l'indexeur
/// (file appliquée, thread joint, verrou tantivy libéré), puis le store.
pub struct ActiveWorkspace {
    pub id: Uuid,
    pub store: Arc<FsPageStore>,
    /// `None` : pas d'index tantivy (verrouillé / indisponible) → recherche de repli.
    pub indexer: Option<Arc<TantivyIndexer>>,
    watcher: Option<WorkspaceWatcher>,
    gate: Arc<CallbackGate>,
    /// Feuille : jetons d'annulation des collages de cette session.
    pastes: Mutex<PasteRegistry>,
    /// Mise au rebut des fichiers mis de côté (corbeille).
    discard: Discard,
    /// Feuille : échecs de purge déjà signalés pendant cette session.
    purge_warned: Mutex<HashSet<String>>,
}

impl Drop for ActiveWorkspace {
    fn drop(&mut self) {
        self.gate.closed.store(true, Ordering::SeqCst);
        drop(self.watcher.take());
        if !self.gate.close_and_wait(CALLBACK_DRAIN_TIMEOUT) {
            eprintln!(
                "note-app: callback du watcher toujours en cours après {CALLBACK_DRAIN_TIMEOUT:?}"
            );
        }
        if let Some(ix) = &self.indexer {
            ix.shutdown();
        }
        // Collages annulés de la session : plus aucun historique ne peut les
        // rétablir, fichiers mis de côté envoyés à la corbeille.
        for e in purge_paste_stash(self.store.root(), None, &*self.discard) {
            eprintln!("note-app: fichier mis de côté non purgé : {e}");
        }
    }
}

/// Coeur de l'app (partagé via `Arc`).
pub struct AppCore {
    config: ConfigStore,
    sink: Arc<dyn EventSink>,
    watch_options: WatchOptions,
    policy: PathPolicy,
    /// Sérialise ouverture / bascule / retrait / fermeture.
    open_lock: Mutex<()>,
    /// Sérialise `set_settings` : écriture du fichier **et** application au
    /// service de l'assistant, pour que le service suive le dernier fichier écrit.
    settings_edit: Mutex<()>,
    active: RwLock<Option<ActiveWorkspace>>,
    registry_edit: Mutex<()>,
    /// Feuille.
    registry: Mutex<Registry>,
    /// Feuille : copie de l'id ouvert, lisible sans attendre `active`.
    active_id: Mutex<Option<Uuid>>,
    /// Feuille : dernier avertissement de recherche émis (pas un par frappe).
    last_search_warning: Mutex<Option<String>>,
    /// Posé par `shutdown` : toute commande ultérieure échoue (`shuttingDown`),
    /// aucun workspace n'est rouvert.
    closed: AtomicBool,
    /// Dépôts de fichiers en attente (`dropId` → chemins), remplis par le
    /// handler WebView2.
    drops: DropRegistry,
    /// Feuille : imports en cours et pré-annulations, par `dropId`.
    imports: Mutex<HashMap<String, ImportSlot>>,
    /// Bascule, retrait de l'actif ou fermeture en attente du verrou en
    /// écriture : un import qui démarre maintenant est annulé d'emblée.
    closing: AtomicBool,
    /// Feuille : mise au rebut des fichiers mis de côté par l'annulation d'un
    /// collage (corbeille Windows ; remplaçable en test).
    discard: Mutex<Discard>,
    /// Feuille : réglages des téléchargements d'images web (production ;
    /// remplaçables en test).
    download_policy: Mutex<DownloadPolicy>,
    /// Assistant IA : demandes en vol (annulées à la bascule, au retrait de
    /// l'actif et à la fermeture), CLI, journal. Ne prend aucun verrou
    /// d'`AppCore`.
    ai: AiService,
    /// Mode fichier simple : fichiers ouverts hors espace (`files.rs`). Ne
    /// prend aucun verrou d'`AppCore`.
    files: FileSessions,
    /// Feuille : page à ouvrir dans la fenêtre principale après « Ajouter à
    /// un espace » (fichier simple, § 11).
    open_request: Mutex<Option<OpenPageRequest>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn read<T>(m: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    m.read().unwrap_or_else(|e| e.into_inner())
}

fn write<T>(m: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    m.write().unwrap_or_else(|e| e.into_inner())
}

fn folder_name(root: &Path) -> String {
    root.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| root.to_string_lossy().into_owned())
}

fn require_dir(root: &Path) -> AppResult<()> {
    if root.is_dir() {
        Ok(())
    } else if root.exists() {
        Err(AppError::new(
            ErrorKind::InvalidPath,
            format!("{} n'est pas un dossier", root.display()),
        ))
    } else {
        Err(AppError::new(
            ErrorKind::WorkspaceMissing,
            format!("dossier introuvable : {}", root.display()),
        ))
    }
}

fn non_empty(value: &str, what: &str) -> AppResult<String> {
    let v = value.trim();
    if v.is_empty() {
        Err(AppError::new(
            ErrorKind::InvalidInput,
            format!("{what} vide"),
        ))
    } else {
        Ok(v.to_string())
    }
}

fn unknown_workspace(id: Uuid) -> AppError {
    AppError::new(
        ErrorKind::UnknownWorkspace,
        format!("workspace inconnu : {id}"),
    )
}

fn not_openable(name: &str) -> AppError {
    AppError::new(
        ErrorKind::InvalidInput,
        format!(
            "« {name} » ne s'ouvre pas depuis l'application : utiliser « Afficher dans l'Explorateur »"
        ),
    )
}

fn workspace_changed(expected: Uuid, actual: Option<Uuid>) -> AppError {
    let now = actual.map_or_else(|| "aucun".to_string(), |a| a.to_string());
    AppError::new(
        ErrorKind::WorkspaceChanged,
        format!(
            "le workspace actif a changé (attendu {expected}, actif : {now}) : commande ignorée"
        ),
    )
}

/// Jeton inconnu (fichier jamais touché) ou déjà en cours de traitement.
fn refused_paste(token: Uuid, busy: bool) -> PasteKept {
    let (code, reason) = if busy {
        (
            PasteKeptCode::Busy,
            "annulation déjà en cours pour ce collage",
        )
    } else {
        (
            PasteKeptCode::Unknown,
            "collage inconnu (application redémarrée ou historique expiré) : fichier laissé en place",
        )
    };
    PasteKept {
        token,
        name: String::new(),
        code,
        reason: reason.into(),
    }
}

fn info(entry: &WorkspaceEntry, active: Option<Uuid>) -> WorkspaceInfo {
    WorkspaceInfo {
        id: entry.id,
        name: entry.name.clone(),
        icon: entry.icon.clone(),
        root: path_string(&entry.root),
        missing: !entry.root.is_dir(),
        active: active == Some(entry.id),
    }
}

/// Motif d'arrêt quand l'échéance d'une commande `downloadImages` est passée.
const COMMAND_TIMEOUT_MESSAGE: &str = "délai de la commande dépassé : image non téléchargée";

/// Échec d'écriture d'une image téléchargée : workspace changé, page
/// supprimée ou application en fermeture ⇒ `cancelled` (arrête les adresses
/// restantes) ; sinon `store`.
fn write_failure(e: AppError) -> DownloadFailure {
    let code = match e.kind {
        ErrorKind::WorkspaceChanged
        | ErrorKind::NoActiveWorkspace
        | ErrorKind::NotFound
        | ErrorKind::ShuttingDown => DownloadFailCode::Cancelled,
        _ => DownloadFailCode::Store,
    };
    DownloadFailure::new(code, e.message)
}

/// Retire l'inscription d'une commande `downloadImages` (panique comprise).
struct EndImport<'a>(&'a AppCore, String);

impl Drop for EndImport<'_> {
    fn drop(&mut self) {
        self.0.end_import(&self.1);
    }
}

impl AppCore {
    pub fn new(config_dir: impl Into<PathBuf>, sink: Arc<dyn EventSink>) -> Self {
        Self::with_watch_options(config_dir, sink, WatchOptions::default())
    }

    pub fn with_watch_options(
        config_dir: impl Into<PathBuf>,
        sink: Arc<dyn EventSink>,
        watch_options: WatchOptions,
    ) -> Self {
        let config = ConfigStore::new(config_dir);
        let registry = config.load_registry();
        let settings = config.load_settings();
        let core = Self {
            config,
            sink: Arc::clone(&sink),
            watch_options,
            policy: PathPolicy::from_env(),
            open_lock: Mutex::new(()),
            settings_edit: Mutex::new(()),
            active: RwLock::new(None),
            registry_edit: Mutex::new(()),
            registry: Mutex::new(registry),
            active_id: Mutex::new(None),
            last_search_warning: Mutex::new(None),
            closed: AtomicBool::new(false),
            drops: DropRegistry::new(),
            imports: Mutex::new(HashMap::new()),
            closing: AtomicBool::new(false),
            discard: Mutex::new(default_discard()),
            download_policy: Mutex::new(DownloadPolicy::default()),
            ai: AiService::new(Arc::clone(&sink)),
            files: FileSessions::new(Arc::clone(&sink)),
            open_request: Mutex::new(None),
        };
        core.apply_ai_settings(&settings);
        core
    }

    /// Réglages de l'assistant (activé, modèles) appliqués au service.
    fn apply_ai_settings(&self, settings: &Settings) {
        self.ai.set_models(settings.ai_models());
        self.ai.set_consented(settings.ai_consent.unwrap_or(false));
        self.ai.set_enabled(settings.ai_enabled());
    }

    /// Dépôts en attente (rempli par le handler WebView2, consommé par les imports).
    pub fn drops(&self) -> &DropRegistry {
        &self.drops
    }

    /// Erreur `shuttingDown` après `shutdown`.
    fn ensure_running(&self) -> AppResult<()> {
        if self.closed.load(Ordering::SeqCst) {
            Err(AppError::new(
                ErrorKind::ShuttingDown,
                "l'application se ferme : commande ignorée",
            ))
        } else {
            Ok(())
        }
    }

    /// `shutdown` a eu lieu (fil de relecture des fichiers ouverts : arrêt).
    pub fn is_shut_down(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn config(&self) -> &ConfigStore {
        &self.config
    }

    fn emit(&self, e: AppEvent) {
        self.sink.emit(e);
    }

    fn warn(&self, workspace_id: Option<Uuid>, messages: Vec<String>) {
        if !messages.is_empty() {
            self.emit(AppEvent::StoreWarning(StoreWarning {
                workspace_id,
                messages,
            }));
        }
    }

    fn open_id(&self) -> Option<Uuid> {
        *lock(&self.active_id)
    }

    fn registry_snapshot(&self) -> Registry {
        lock(&self.registry).clone()
    }

    fn entry(&self, id: Uuid) -> AppResult<WorkspaceEntry> {
        lock(&self.registry)
            .get(id)
            .cloned()
            .ok_or_else(|| unknown_workspace(id))
    }

    fn info_for(&self, id: Uuid) -> AppResult<WorkspaceInfo> {
        let entry = self.entry(id)?;
        Ok(info(&entry, self.open_id()))
    }

    /// Sauvegarde `next` puis le substitue au registre en mémoire (seulement si
    /// la sauvegarde a réussi). `registry_edit` doit être tenu.
    fn commit_registry(&self, next: Registry) -> AppResult<()> {
        self.config.save_registry(&next)?;
        *lock(&self.registry) = next;
        Ok(())
    }

    // ------------------------------------------------------------- registre

    pub fn list_workspaces(&self) -> AppResult<Vec<WorkspaceInfo>> {
        self.ensure_running()?;
        let entries = self.registry_snapshot().workspaces;
        let active = self.open_id();
        Ok(entries.iter().map(|e| info(e, active)).collect())
    }

    /// Refuse un dossier imbriqué dans un workspace enregistré, ou qui en contient un.
    fn check_nesting(reg: &Registry, root: &Path, except: Option<Uuid>) -> AppResult<()> {
        for e in reg.workspaces.iter().filter(|e| Some(e.id) != except) {
            if is_within(root, &e.root) || is_within(&e.root, root) {
                return Err(AppError::new(
                    ErrorKind::InvalidPath,
                    format!(
                        "{} est imbriqué avec le workspace « {} » ({}) : un workspace ne peut pas en contenir un autre",
                        root.display(),
                        e.name,
                        e.root.display()
                    ),
                ));
            }
        }
        Ok(())
    }

    /// Enregistre un workspace lu sur le disque. `registry_edit` tenu ; `reg` est
    /// la copie de travail.
    fn register(&self, mut reg: Registry, ws: Workspace) -> AppResult<WorkspaceInfo> {
        if let Some(other) = reg.get(ws.id).cloned() {
            if other.root.is_dir() {
                return Err(AppError::new(
                    ErrorKind::InvalidWorkspace,
                    format!(
                        "ce dossier a le même identifiant que le workspace « {} » ({}) : copie d'un workspace ?",
                        other.name,
                        other.root.display()
                    ),
                ));
            }
            // L'ancien dossier a disparu : le workspace a été déplacé.
            Self::check_nesting(&reg, &ws.root, Some(ws.id))?;
            let entry = reg.get_mut(ws.id).ok_or_else(|| unknown_workspace(ws.id))?;
            entry.root = ws.root;
            entry.name = ws.name;
            entry.icon = ws.icon;
            let entry = entry.clone();
            self.commit_registry(reg)?;
            return Ok(info(&entry, self.open_id()));
        }
        Self::check_nesting(&reg, &ws.root, None)?;
        let entry = WorkspaceEntry {
            id: ws.id,
            name: ws.name,
            icon: ws.icon,
            root: ws.root,
        };
        reg.workspaces.push(entry.clone());
        self.commit_registry(reg)?;
        Ok(info(&entry, self.open_id()))
    }

    /// Ajoute un dossier existant. S'il n'a pas de `.note/workspace.json`,
    /// celui-ci est écrit (id stable), nommé d'après le dossier. Un dossier
    /// déjà enregistré renvoie son entrée (et son `workspace.json` reprend
    /// l'id du registre s'il manquait).
    pub fn add_existing_workspace(&self, path: &str) -> AppResult<WorkspaceInfo> {
        self.ensure_running()?;
        let root = normalize(path, true)?;
        self.add_existing_root(root)
    }

    /// `root` déjà normalisé.
    fn add_existing_root(&self, root: PathBuf) -> AppResult<WorkspaceInfo> {
        require_dir(&root)?;
        self.policy.check(&root)?;
        let _edit = lock(&self.registry_edit);
        let reg = self.registry_snapshot();
        if let Some(existing) = reg.find_by_root(&root).cloned() {
            if !is_workspace(&root) {
                let mut ws = load_workspace(&root);
                ws.id = existing.id;
                ws.name.clone_from(&existing.name);
                ws.icon.clone_from(&existing.icon);
                update_workspace(&mut ws)?;
            }
            return Ok(info(&existing, self.open_id()));
        }
        // Validation complète avant d'écrire quoi que ce soit dans le dossier.
        let mut ws = load_workspace(&root);
        if let Some(other) = reg.get(ws.id)
            && other.root.is_dir()
        {
            return Err(AppError::new(
                ErrorKind::InvalidWorkspace,
                format!(
                    "ce dossier a le même identifiant que le workspace « {} » ({}) : copie d'un workspace ?",
                    other.name,
                    other.root.display()
                ),
            ));
        }
        // `ws.id` exclu : entrée d'un workspace déplacé (ancien dossier disparu).
        Self::check_nesting(&reg, &root, Some(ws.id))?;
        if !is_workspace(&root) {
            update_workspace(&mut ws)?;
        }
        self.register(reg, ws)
    }

    /// Crée (au besoin) le dossier et l'initialise en workspace. Un dossier qui
    /// est déjà un workspace est simplement ajouté. Tout est validé avant de
    /// créer quoi que ce soit.
    pub fn create_workspace(&self, path: &str, name: &str) -> AppResult<WorkspaceInfo> {
        self.ensure_running()?;
        let root = normalize(path, false)?;
        if root.exists() && !root.is_dir() {
            return Err(AppError::new(
                ErrorKind::InvalidPath,
                format!("{} n'est pas un dossier", root.display()),
            ));
        }
        self.policy.check(&root)?;
        if root.is_dir() && is_workspace(&root) {
            return self.add_existing_root(root);
        }
        let _edit = lock(&self.registry_edit);
        let reg = self.registry_snapshot();
        if let Some(existing) = reg.find_by_root(&root) {
            return Err(AppError::new(
                ErrorKind::InvalidPath,
                format!(
                    "{} est déjà le workspace « {} »",
                    root.display(),
                    existing.name
                ),
            ));
        }
        Self::check_nesting(&reg, &root, None)?;
        std::fs::create_dir_all(&root)?;
        let name = if name.trim().is_empty() {
            folder_name(&root)
        } else {
            name.trim().to_string()
        };
        let ws = init_workspace(&root, &name)?;
        self.register(reg, ws)
    }

    /// Retire du registre (le dossier n'est pas touché). Si c'est l'actif, il
    /// est fermé (après attente des commandes en vol), seulement une fois le
    /// registre sauvegardé.
    pub fn remove_workspace(&self, id: Uuid) -> AppResult<()> {
        self.ensure_running()?;
        // `open_lock` empêche toute bascule entre la sauvegarde et la fermeture ;
        // `active` n'est pris qu'après la sauvegarde (pas d'attente d'I/O sous lui).
        let _open = lock(&self.open_lock);
        {
            let _edit = lock(&self.registry_edit);
            let mut next = self.registry_snapshot();
            if next.get(id).is_none() {
                return Err(unknown_workspace(id));
            }
            next.workspaces.retain(|w| w.id != id);
            if next.active_id == Some(id) {
                next.active_id = None;
            }
            self.commit_registry(next)?;
        }
        let closing = (self.open_id() == Some(id)).then(|| self.cancel_imports());
        let mut slot = write(&self.active);
        drop(closing);
        let closed = if slot.as_ref().is_some_and(|a| a.id == id) {
            self.ai.cancel_all(AiErrorCode::WorkspaceChanged);
            *lock(&self.active_id) = None;
            drop(slot.take());
            true
        } else {
            false
        };
        drop(slot);
        self.config.delete_session(id);
        if closed {
            self.emit(AppEvent::WorkspaceChanged(WorkspaceChanged {
                workspace: None,
            }));
        }
        Ok(())
    }

    /// Renommage / icône : `.note/workspace.json` puis registre. Si la
    /// sauvegarde du registre échoue, `workspace.json` est restauré à
    /// l'identique (ou supprimé s'il n'existait pas). Émet `workspace-updated`
    /// (jamais `workspace-changed` : l'actif ne change pas).
    fn edit_workspace(
        &self,
        id: Uuid,
        f: impl Fn(&mut String, &mut String),
    ) -> AppResult<WorkspaceInfo> {
        self.ensure_running()?;
        let entry = {
            let _edit = lock(&self.registry_edit);
            let mut next = self.registry_snapshot();
            let entry = next.get_mut(id).ok_or_else(|| unknown_workspace(id))?;
            f(&mut entry.name, &mut entry.icon);
            let entry = entry.clone();
            let ws_file = entry.root.join(".note").join("workspace.json");
            let mut backup: Option<Option<Vec<u8>>> = None;
            if entry.root.is_dir() {
                backup = Some(std::fs::read(&ws_file).ok());
                let mut ws =
                    read_workspace(&entry.root).unwrap_or_else(|| load_workspace(&entry.root));
                ws.id = id;
                f(&mut ws.name, &mut ws.icon);
                update_workspace(&mut ws)?;
            }
            if let Err(e) = self.commit_registry(next) {
                match backup {
                    Some(Some(bytes)) => {
                        let _ = std::fs::write(&ws_file, bytes);
                    }
                    Some(None) => {
                        let _ = std::fs::remove_file(&ws_file);
                    }
                    None => {}
                }
                return Err(e);
            }
            entry
        };
        let info = info(&entry, self.open_id());
        self.emit(AppEvent::WorkspaceUpdated(WorkspaceUpdated {
            workspace: info.clone(),
        }));
        Ok(info)
    }

    /// Renomme (registre + `.note/workspace.json` si le dossier est présent).
    pub fn rename_workspace(&self, id: Uuid, name: &str) -> AppResult<WorkspaceInfo> {
        let name = non_empty(name, "nom")?;
        self.edit_workspace(id, |n, _| n.clone_from(&name))
    }

    pub fn set_workspace_icon(&self, id: Uuid, icon: &str) -> AppResult<WorkspaceInfo> {
        let icon = non_empty(icon, "icône")?;
        self.edit_workspace(id, |_, i| i.clone_from(&icon))
    }

    // ------------------------------------------------------- workspace actif

    /// Ouvre le workspace `entry` (rien n'est encore publié). Renvoie aussi les
    /// avertissements d'ouverture, à émettre après `workspace-changed`.
    fn open(&self, entry: &WorkspaceEntry) -> AppResult<(ActiveWorkspace, Vec<String>)> {
        require_dir(&entry.root)?;
        let id = entry.id;
        let gate = Arc::new(CallbackGate::default());
        let gated: Arc<dyn EventSink> = Arc::new(GatedSink {
            inner: Arc::clone(&self.sink),
            gate: Arc::clone(&gate),
        });
        let opened = open_index(&entry.root);
        let indexer = opened.index.map(|ix| {
            let sink = Arc::clone(&gated);
            // Même erreur répétée (index cassé, une par lot) : signalée une fois.
            let last = Mutex::new(None::<String>);
            let on_error: ErrorCallback = Arc::new(move |message| {
                if lock(&last).replace(message.clone()).as_ref() != Some(&message) {
                    sink.emit(AppEvent::StoreWarning(StoreWarning {
                        workspace_id: Some(id),
                        messages: vec![message],
                    }));
                }
            });
            Arc::new(TantivyIndexer::spawn(ix, Some(on_error)))
        });
        let store_indexer = indexer
            .as_ref()
            .map(|ix| Arc::clone(ix) as Arc<dyn note_core::SearchIndexer>);
        let store = match FsPageStore::open_with(
            &entry.root,
            StoreOptions {
                indexer: store_indexer,
                ..StoreOptions::default()
            },
        ) {
            Ok(s) => Arc::new(s),
            Err(e) => {
                gate.closed.store(true, Ordering::SeqCst);
                return Err(e.into());
            }
        };
        let mut messages: Vec<String> = opened.warning.into_iter().collect();
        let weak = Arc::downgrade(&store);
        let sink = Arc::clone(&gated);
        let cb_gate = Arc::clone(&gate);
        let watcher = match store.watch(self.watch_options.clone(), move |events| {
            // Refusé si le workspace est en cours de fermeture ; sinon compté
            // jusqu'à la fin (la fermeture l'attend).
            let Some(_in_flight) = cb_gate.enter() else {
                return;
            };
            handle_watch_events(&weak, sink.as_ref(), id, &events);
        }) {
            Ok(w) => Some(w),
            Err(e) => {
                // L'app reste utilisable sans rechargement automatique.
                messages.push(format!("changements faits hors de l'app non suivis : {e}"));
                None
            }
        };
        messages.extend(drain_warnings(&store));
        // Fichiers mis de côté par une session interrompue : aucun historique
        // ne peut plus les rétablir.
        let discard = Arc::clone(&*lock(&self.discard));
        messages.extend(purge_paste_stash(store.root(), None, &*discard));
        let pastes = Mutex::new(PasteRegistry::default());
        let purge_warned = Mutex::new(HashSet::new());
        Ok((
            ActiveWorkspace {
                id,
                store,
                indexer,
                watcher,
                gate,
                pastes,
                discard,
                purge_warned,
            },
            messages,
        ))
    }

    /// Mémorise l'actif dans le registre. L'état en mémoire fait foi : en cas
    /// d'échec de sauvegarde, le registre en mémoire est quand même mis à jour
    /// et l'erreur renvoyée (pour un `store-warning`).
    fn persist_active(&self, id: Option<Uuid>) -> AppResult<()> {
        let _edit = lock(&self.registry_edit);
        let mut next = self.registry_snapshot();
        next.active_id = id;
        let saved = self.config.save_registry(&next);
        *lock(&self.registry) = next;
        saved
    }

    /// Change de workspace actif : attend les commandes en vol, ferme l'ancien
    /// (watcher, index) puis ouvre le nouveau. En cas d'échec d'ouverture,
    /// l'ancien est rouvert et l'erreur renvoyée. Si seule la mémorisation du
    /// choix échoue, la bascule est conservée : `workspace-changed` puis
    /// `store-warning` (le choix ne survivra pas à un redémarrage).
    pub fn set_active_workspace(&self, id: Uuid) -> AppResult<WorkspaceInfo> {
        let _open = lock(&self.open_lock);
        self.ensure_running()?;
        let entry = self.entry(id)?;
        if self.open_id() == Some(id) {
            return self.info_for(id);
        }
        require_dir(&entry.root)?;
        // Un import en cours tient `active` en lecture : annulé avant l'attente.
        let closing = self.cancel_imports();
        let mut slot = write(&self.active);
        drop(closing);
        // Sous le verrou en écriture : aucune demande ne peut plus partir pour
        // l'ancien workspace ; celles en vol finissent en `workspaceChanged`.
        self.ai.cancel_all(AiErrorCode::WorkspaceChanged);
        let previous = slot.take().map(|old| old.id);
        *lock(&self.active_id) = None;
        *lock(&self.last_search_warning) = None;
        // `slot.take()` a fermé l'ancien (drop) : plus aucun événement de sa part.
        match self.open(&entry) {
            Ok((ws, messages)) => {
                *slot = Some(ws);
                *lock(&self.active_id) = Some(id);
                drop(slot);
                let persisted = self.persist_active(Some(id));
                let info = self.info_for(id)?;
                self.emit(AppEvent::WorkspaceChanged(WorkspaceChanged {
                    workspace: Some(info.clone()),
                }));
                self.warn(Some(id), messages);
                if let Err(e) = persisted {
                    self.warn(
                        Some(id),
                        vec![format!("workspace actif non mémorisé (il ne sera pas rouvert au prochain lancement) : {e}")],
                    );
                }
                Ok(info)
            }
            Err(e) => {
                let back = previous
                    .and_then(|p| self.entry(p).ok())
                    .and_then(|p| self.open(&p).ok());
                let mut reopened = None;
                if let Some((ws, messages)) = back {
                    let pid = ws.id;
                    *slot = Some(ws);
                    *lock(&self.active_id) = Some(pid);
                    reopened = Some((pid, messages));
                }
                drop(slot);
                let workspace = reopened.as_ref().and_then(|(p, _)| self.info_for(*p).ok());
                self.emit(AppEvent::WorkspaceChanged(WorkspaceChanged { workspace }));
                if let Some((pid, messages)) = reopened {
                    self.warn(Some(pid), messages);
                }
                Err(e)
            }
        }
    }

    /// Ouvre le workspace actif du registre si rien n'est ouvert.
    fn ensure_open(&self) -> AppResult<()> {
        let _open = lock(&self.open_lock);
        // Sous `open_lock` : après `shutdown`, jamais de réouverture implicite.
        self.ensure_running()?;
        let mut slot = write(&self.active);
        if slot.is_some() {
            return Ok(());
        }
        let id = lock(&self.registry)
            .active_id
            .ok_or_else(AppError::no_active)?;
        let entry = self.entry(id)?;
        let (ws, messages) = self.open(&entry)?;
        *slot = Some(ws);
        *lock(&self.active_id) = Some(id);
        drop(slot);
        let info = self.info_for(id)?;
        self.emit(AppEvent::WorkspaceChanged(WorkspaceChanged {
            workspace: Some(info),
        }));
        self.warn(Some(id), messages);
        Ok(())
    }

    /// Exécute `f` sur le workspace actif, qui doit être `expected`. Le verrou
    /// de lecture est tenu pendant tout `f` (une seule acquisition : `f` ne
    /// doit pas rappeler une méthode publique d'`AppCore`).
    pub fn with_active<T>(
        &self,
        expected: Uuid,
        f: impl FnOnce(&ActiveWorkspace) -> AppResult<T>,
    ) -> AppResult<T> {
        self.ensure_running()?;
        for attempt in 0..2 {
            {
                let guard = read(&self.active);
                match guard.as_ref() {
                    Some(ws) if ws.id == expected => return f(ws),
                    Some(ws) => return Err(workspace_changed(expected, Some(ws.id))),
                    None => {}
                }
            }
            if attempt == 0 {
                let registered = lock(&self.registry).active_id;
                match registered {
                    None => return Err(AppError::no_active()),
                    Some(r) if r != expected => return Err(workspace_changed(expected, Some(r))),
                    Some(_) => self.ensure_open()?,
                }
            }
        }
        Err(AppError::no_active())
    }

    /// Workspace actif (`None` si aucun n'est choisi) ; l'ouvre si besoin.
    /// Erreur `workspaceMissing` si son dossier a disparu.
    pub fn get_active_workspace(&self) -> AppResult<Option<WorkspaceInfo>> {
        self.ensure_running()?;
        if self.open_id().is_none() {
            if lock(&self.registry).active_id.is_none() {
                return Ok(None);
            }
            self.ensure_open()?;
        }
        match self.open_id() {
            Some(id) => self.info_for(id).map(Some),
            None => Ok(None),
        }
    }

    /// Ferme proprement le workspace actif (fin de l'application) : attend les
    /// commandes en vol, arrête le watcher, applique la file de l'indexeur.
    /// Idempotent ; ensuite toute commande échoue (`shuttingDown`).
    pub fn shutdown(&self) {
        let _open = lock(&self.open_lock);
        self.closed.store(true, Ordering::SeqCst);
        let closing = self.cancel_imports();
        let mut slot = write(&self.active);
        drop(closing);
        self.ai.cancel_all(AiErrorCode::Cancelled);
        *lock(&self.active_id) = None;
        drop(slot.take());
        drop(slot);
        // Processus tués par l'annulation (et par le Job Object en dernier
        // recours) : courte attente pour que le journal soit écrit.
        if !self.ai.wait_idle(AI_SHUTDOWN_WAIT) {
            eprintln!("note-app: demandes à l'assistant encore en cours à la fermeture");
        }
    }

    // ---------------------------------------------------------------- imports

    /// Annule tous les imports en cours et fait annuler d'emblée ceux qui
    /// démarrent avant que l'appelant ait obtenu `active` en écriture.
    fn cancel_imports(&self) -> ClosingGuard<'_> {
        self.closing.store(true, Ordering::SeqCst);
        for slot in lock(&self.imports).values().filter(|s| s.running) {
            slot.cancel.store(true, Ordering::SeqCst);
        }
        ClosingGuard(&self.closing)
    }

    /// Inscrit l'import `drop_id` et renvoie son drapeau d'annulation, déjà levé
    /// si un `cancel_import` l'a précédé ou si une fermeture est en cours.
    fn begin_import(&self, ws: Uuid, drop_id: &str) -> Arc<AtomicBool> {
        let now = Instant::now();
        let mut imports = lock(&self.imports);
        imports.retain(|_, s| s.running || now.saturating_duration_since(s.at) <= DROP_TTL);
        let cancel = match imports.get(drop_id) {
            Some(s) if !s.running && s.ws == ws => Arc::clone(&s.cancel),
            _ => Arc::new(AtomicBool::new(false)),
        };
        imports.insert(
            drop_id.to_string(),
            ImportSlot {
                ws,
                cancel: Arc::clone(&cancel),
                running: true,
                at: now,
            },
        );
        drop(imports);
        if self.closing.load(Ordering::SeqCst) {
            cancel.store(true, Ordering::SeqCst);
        }
        cancel
    }

    fn end_import(&self, drop_id: &str) {
        lock(&self.imports).remove(drop_id);
    }

    /// **Tests uniquement** : état du drapeau d'annulation de l'import en cours
    /// `drop_id` (`None` s'il n'est pas en cours).
    #[doc(hidden)]
    pub fn import_cancel_requested(&self, drop_id: &str) -> Option<bool> {
        lock(&self.imports)
            .get(drop_id)
            .filter(|s| s.running)
            .map(|s| s.cancel.load(Ordering::SeqCst))
    }

    /// Demande l'arrêt de l'import `drop_id` du workspace `ws` : le fichier en
    /// cours de copie est abandonné (temporaire supprimé), les éléments déjà
    /// importés sont gardés, et en Maj plus aucune source n'est supprimée ;
    /// l'import renvoie alors un rapport partiel (`cancelled: true`). Ne prend
    /// **pas** le verrou du workspace actif. `true` si un import était en cours ;
    /// `false` sinon (une pré-annulation est notée : l'import annoncé par ce
    /// `dropId`, s'il démarre dans la minute, s'arrête d'emblée).
    pub fn cancel_import(&self, ws: Uuid, drop_id: &str) -> AppResult<bool> {
        self.ensure_running()?;
        if !is_valid_drop_id(drop_id) {
            return Err(AppError::new(
                ErrorKind::InvalidInput,
                format!("dropId invalide : « {drop_id} »"),
            ));
        }
        let now = Instant::now();
        let mut imports = lock(&self.imports);
        if let Some(s) = imports.get(drop_id).filter(|s| s.running) {
            if s.ws != ws {
                return Err(workspace_changed(ws, Some(s.ws)));
            }
            s.cancel.store(true, Ordering::SeqCst);
            return Ok(true);
        }
        imports.retain(|_, s| s.running || now.saturating_duration_since(s.at) <= DROP_TTL);
        if imports.len() < MAX_IMPORT_SLOTS {
            let cancel = Arc::new(AtomicBool::new(true));
            imports.insert(
                drop_id.to_string(),
                ImportSlot {
                    ws,
                    cancel,
                    running: false,
                    at: now,
                },
            );
        }
        Ok(false)
    }

    /// Import du dépôt `drop_id` vers `dest`, dans le workspace `ws` (qui doit
    /// être l'actif ; le dépôt n'est consommé qu'ensuite). Progression émise
    /// (`import-progress`, ~10/s par fichier + fin de fichier), puis un seul
    /// `tree-changed` si quelque chose a été importé.
    fn run_import(
        &self,
        ws: Uuid,
        drop_id: &str,
        dest: ImportDest,
        mode: ImportMode,
    ) -> AppResult<note_core::ImportReport> {
        self.with_active(ws, |a| {
            let paths = self.drops.take(drop_id).ok_or_else(|| {
                AppError::new(
                    ErrorKind::InvalidInput,
                    format!("dépôt « {drop_id} » inconnu, expiré ou déjà utilisé"),
                )
            })?;
            let cancel = self.begin_import(a.id, drop_id);
            let last: Mutex<Option<(String, Instant)>> = Mutex::new(None);
            let progress = |file: &str, done: u64, total: u64| {
                let now = Instant::now();
                {
                    let mut last = lock(&last);
                    let due = last.as_ref().is_none_or(|(f, at)| {
                        f != file
                            || done >= total
                            || now.saturating_duration_since(*at) >= PROGRESS_INTERVAL
                    });
                    if !due {
                        return;
                    }
                    *last = Some((file.to_string(), now));
                }
                self.emit(AppEvent::ImportProgress(ImportProgress {
                    workspace_id: a.id,
                    drop_id: drop_id.to_string(),
                    file: file.to_string(),
                    done: done as f64,
                    total: total as f64,
                }));
            };
            // Garde : l'entrée de `imports` est retirée même si l'import panique.
            let slot = ImportSlotGuard {
                state: self,
                drop_id,
            };
            let res = a.store.import(
                &paths,
                dest,
                mode.into(),
                &ImportControl {
                    cancel: &cancel,
                    progress: &progress,
                },
            );
            drop(slot);
            self.after_mutation(a, res.as_ref().is_ok_and(|r| !r.imported.is_empty()));
            Ok(res?)
        })
    }

    /// Dépôt dans l'arbre : `.md` ⇒ pages, autres fichiers ⇒ pièces jointes,
    /// dossiers ⇒ import récursif, sous `parent` à la position `index`, dans
    /// l'ordre du dépôt. `drop_id` inconnu, expiré ou déjà consommé : `invalidInput`.
    pub fn import_files(
        &self,
        ws: Uuid,
        drop_id: &str,
        parent: Option<Uuid>,
        index: u32,
        mode: ImportMode,
    ) -> AppResult<ImportReport> {
        self.run_import(
            ws,
            drop_id,
            ImportDest::Tree {
                parent,
                index: index as usize,
            },
            mode,
        )
        .map(Into::into)
    }

    /// Dépôt sur l'éditeur de `page` : fichiers dans le dossier de son `.md`
    /// réel, `.md` ⇒ pages sœurs ; renvoie les liens à insérer (ordre du dépôt).
    /// En copie, un jeton d'annulation par pièce jointe importée (`undoTokens`) ;
    /// en Maj, aucun (l'annulation ne retire que le lien).
    pub fn attach_files(
        &self,
        ws: Uuid,
        drop_id: &str,
        page: Uuid,
        mode: ImportMode,
    ) -> AppResult<AttachReport> {
        let r = self.run_import(ws, drop_id, ImportDest::Beside { page }, mode)?;
        // Seulement les fichiers DE PREMIER NIVEAU qui ont reçu un lien (jamais
        // une page, un dossier ni le contenu d'un dossier), avec le hachage
        // calculé pendant la copie.
        let atts: Vec<(Uuid, Option<u64>)> = r
            .linked
            .iter()
            .filter_map(|id| r.imported.iter().find(|i| i.id == *id))
            .filter(|i| i.kind == note_core::ImportedKind::Attachment)
            .map(|i| (i.id, i.content_hash))
            .collect();
        let mut report = AttachReport::from(r);
        if mode == ImportMode::Copy && !atts.is_empty() {
            // Workspace changé entre-temps : pas de jeton (lien seul à l'annulation).
            report.undo_tokens = self
                .with_active(ws, |a| {
                    Ok(atts
                        .iter()
                        .filter_map(|&(id, hash)| self.register_paste(a, page, id, hash))
                        .collect())
                })
                .unwrap_or_default();
        }
        Ok(report)
    }

    // ------------------------------------------------------------- collages

    /// **Tests uniquement** (feature `test-hooks`) : remplace la mise au rebut
    /// des fichiers mis de côté (corbeille Windows par défaut), pour les
    /// workspaces ouverts ensuite.
    #[cfg(any(test, feature = "test-hooks"))]
    pub fn set_discard(&self, discard: Discard) {
        *lock(&self.discard) = discard;
    }

    /// Image collée sans chemin sur l'éditeur de `page` (workspace actif `ws`) :
    /// écrite à côté de son `.md` sous un nom horodaté (heure locale `at`),
    /// format lu dans la signature, au plus 256 Mo ; un jeton d'annulation est
    /// enregistré (empreinte tirée des octets reçus, sans relire le fichier).
    /// `tree-changed` émis.
    pub fn paste_image(
        &self,
        ws: Uuid,
        page: Uuid,
        data: &[u8],
        at: chrono::NaiveDateTime,
    ) -> AppResult<PasteReport> {
        self.with_active(ws, |a| {
            let res = a.store.import_bytes(page, data, at);
            self.after_mutation(a, res.is_ok());
            let r = res?;
            let (Some(item), Some(link)) = (r.imported.first(), r.links.first()) else {
                return Err(AppError::internal("image collée sans élément importé"));
            };
            let undo_token = self.register_paste(a, page, item.id, item.content_hash);
            Ok(PasteReport {
                id: item.id,
                name: item.name.clone(),
                link: link.clone(),
                undo_token,
            })
        })
    }

    /// **Tests uniquement** (feature `test-hooks`) : remplace les réglages des
    /// téléchargements d'images web (serveur local : bouclage autorisé, délais
    /// courts, résolution simulée).
    #[cfg(any(test, feature = "test-hooks"))]
    pub fn set_download_policy(&self, policy: DownloadPolicy) {
        *lock(&self.download_policy) = policy;
    }

    /// Images web d'un collage (`<img src="https://…">`, confirmées par
    /// l'utilisateur) : téléchargées (voir [`crate::download`]) puis écrites
    /// chacune comme une image collée sur `page` ([`Self::paste_image`] : nom
    /// horodaté, jeton d'annulation). Un résultat par adresse, dans l'ordre.
    ///
    /// - Réseau hors de tout verrou : le workspace n'est pris que pour les
    ///   vérifications et pour chaque écriture. Au plus
    ///   [`crate::download::MAX_CONCURRENT_DOWNLOADS`] téléchargements à la
    ///   fois dans l'application ; le jeton couvre aussi l'écriture (tampon
    ///   libéré avant de le rendre).
    /// - Erreur globale seulement avant tout téléchargement (plus de
    ///   [`MAX_DOWNLOAD_URLS`] adresses, workspace changé, page introuvable).
    ///   Ensuite, chaque échec est rendu dans son résultat ; les images déjà
    ///   écrites gardent leur lien et leur jeton.
    /// - Avant chaque adresse : workspace, page et état de l'application
    ///   revérifiés, échéance de la commande ([`crate::download::COMMAND_TIMEOUT`])
    ///   contrôlée. Au premier changement (bascule, fermeture, page supprimée :
    ///   `cancelled` ; échéance : `timeout`), les adresses restantes sont
    ///   abandonnées avec le même motif, sans réseau.
    /// - Interruption : la commande est inscrite comme un import ; une bascule
    ///   ou une fermeture du workspace (`cancel_imports`) l'annule, y compris
    ///   pendant la lecture d'un corps (vérifié à chaque bloc). Les phases
    ///   résolution, connexion et attente des en-têtes ne sont pas
    ///   interruptibles : bornées par les délais (10 s, 30 s). Aucune commande
    ///   front ne l'annule (`cancel_import` vise un `dropId` qu'elle n'expose pas).
    pub fn download_images(
        &self,
        ws: Uuid,
        page: Uuid,
        urls: &[String],
    ) -> AppResult<Vec<DownloadedImage>> {
        if urls.len() > MAX_DOWNLOAD_URLS {
            return Err(AppError::new(
                ErrorKind::InvalidInput,
                format!(
                    "trop d'images à télécharger ({}, au plus {MAX_DOWNLOAD_URLS})",
                    urls.len()
                ),
            ));
        }
        // Workspace et page vérifiés avant d'occuper le réseau.
        self.breadcrumb(ws, page)?;
        let policy = lock(&self.download_policy).clone();
        let until = Instant::now() + policy.command_timeout;
        let id = format!("download-{}", Uuid::new_v4());
        let cancel = self.begin_import(ws, &id);
        let _end = EndImport(self, id);
        // Premier motif d'arrêt : appliqué tel quel aux adresses restantes.
        let stop: Mutex<Option<DownloadFailure>> = Mutex::new(None);
        let halt = |f: &DownloadFailure| {
            if f.code == DownloadFailCode::Cancelled || f.message == COMMAND_TIMEOUT_MESSAGE {
                lock(&stop).get_or_insert_with(|| f.clone());
            }
        };
        Ok(run_bounded(urls.len(), |i| {
            let url = urls[i].clone();
            let result = (|| {
                if let Some(f) = lock(&stop).clone() {
                    return Err(f);
                }
                let _permit = download_permit();
                // Revérifié juste avant le réseau (le jeton a pu se faire attendre).
                self.download_precheck(ws, page, &cancel, until)
                    .inspect_err(halt)?;
                let data = fetch_with(&url, &policy, &cancel, Some(until)).inspect_err(halt)?;
                // `data` est lâché avant `_permit` : tampon libéré avant de rendre le jeton.
                self.paste_image(ws, page, &data, chrono::Local::now().naive_local())
                    .map_err(write_failure)
                    .inspect_err(halt)
            })();
            match result {
                Ok(pasted) => DownloadedImage {
                    url,
                    pasted: Some(pasted),
                    failure: None,
                },
                Err(failure) => DownloadedImage {
                    url,
                    pasted: None,
                    failure: Some(failure),
                },
            }
        }))
    }

    /// Contrôles avant chaque adresse de [`Self::download_images`].
    fn download_precheck(
        &self,
        ws: Uuid,
        page: Uuid,
        cancel: &AtomicBool,
        until: Instant,
    ) -> Result<(), DownloadFailure> {
        if cancel.load(Ordering::SeqCst) {
            return Err(download::cancelled(
                "téléchargement annulé (bascule ou fermeture du workspace)",
            ));
        }
        if Instant::now() >= until {
            return Err(DownloadFailure::new(
                DownloadFailCode::Timeout,
                COMMAND_TIMEOUT_MESSAGE,
            ));
        }
        self.breadcrumb(ws, page).map(|_| ()).map_err(write_failure)
    }

    /// Jeton d'annulation pour la pièce jointe `att` créée sur la page `page`.
    /// `known_hash` : hachage calculé pendant l'écriture (sinon fichier relu).
    /// `None` (avertissement) si l'empreinte ne peut pas être prise :
    /// l'annulation ne retirera alors que le lien.
    fn register_paste(
        &self,
        a: &ActiveWorkspace,
        page: Uuid,
        att: Uuid,
        known_hash: Option<u64>,
    ) -> Option<Uuid> {
        match a.store.attachment_stamp(att, known_hash) {
            Ok((meta, stamp)) => {
                let entry = PasteEntry {
                    page,
                    att,
                    name: meta.name,
                    rel: meta.relative_path,
                    stamp,
                    stashed: false,
                    pinned: false,
                    busy: false,
                };
                let (token, evicted) = lock(&a.pastes).insert(entry);
                for (old, e) in evicted {
                    if e.purgeable() {
                        self.purge_token(a, old);
                    }
                }
                Some(token)
            }
            Err(e) => {
                self.warn(
                    Some(a.id),
                    vec![format!(
                        "annulation du collage indisponible (empreinte du fichier impossible) : {e}"
                    )],
                );
                None
            }
        }
    }

    /// Envoie à la corbeille le fichier mis de côté sous `token`. Échec :
    /// fichier gardé (retenté à la prochaine ouverture ou fermeture), une seule
    /// alerte par fichier et par session.
    fn purge_token(&self, a: &ActiveWorkspace, token: Uuid) {
        let errors = purge_paste_stash(a.store.root(), Some(token), &*a.discard);
        let fresh: Vec<String> = {
            let mut warned = lock(&a.purge_warned);
            errors
                .into_iter()
                .filter(|e| warned.insert(e.clone()))
                .collect()
        };
        self.warn(Some(a.id), fresh);
    }

    /// Ctrl+Z d'un collage : met de côté le fichier de chaque jeton (voir
    /// [`FsPageStore::stash_pasted`]) ; sinon il reste en place, avec le motif
    /// (`kept`) — le front a déjà retiré le lien. Jeton inconnu (application
    /// redémarrée, jeton relâché ou évincé) : fichier jamais touché. Le front
    /// enregistre d'abord les autres pages : le contrôle « une autre page y
    /// renvoie » ne voit que les liens enregistrés.
    pub fn undo_paste(&self, ws: Uuid, tokens: &[Uuid]) -> AppResult<PasteUndoReport> {
        self.with_active(ws, |a| {
            let mut report = PasteUndoReport::default();
            let mut changed = false;
            for &token in tokens {
                let (entry, mut guard) = match begin_busy(&a.pastes, token) {
                    Ok(g) => g,
                    Err(busy) => {
                        report.kept.push(refused_paste(token, busy));
                        continue;
                    }
                };
                if entry.stashed {
                    report.done.push(token);
                    continue;
                }
                let res =
                    a.store
                        .stash_pasted(entry.page, entry.att, &entry.rel, &entry.stamp, token);
                match res {
                    Ok(PasteUndoOutcome::Stashed) => {
                        guard.on_release(|e| e.stashed = true);
                        report.done.push(token);
                        changed = true;
                    }
                    Ok(PasteUndoOutcome::Kept { code, reason }) => {
                        if code == KeptCode::Pinned {
                            // Le fichier a quitté son dossier : retiré de l'arbre.
                            guard.on_release(|e| {
                                e.stashed = true;
                                e.pinned = true;
                            });
                            changed = true;
                        } else if code == KeptCode::Modified {
                            // Remis en place après un aller-retour : arbre relu.
                            changed = true;
                        }
                        report.kept.push(PasteKept {
                            token,
                            name: entry.name,
                            code: code.into(),
                            reason,
                        });
                    }
                    Ok(PasteUndoOutcome::Restored { .. }) => report.done.push(token),
                    Err(e) => report.kept.push(PasteKept {
                        token,
                        name: entry.name,
                        code: PasteKeptCode::Io,
                        reason: AppError::from(e).message,
                    }),
                }
                drop(guard);
            }
            self.after_mutation(a, changed);
            Ok(report)
        })
    }

    /// Ctrl+Y d'un collage annulé : remet chaque fichier mis de côté dans le
    /// dossier actuel de sa page (voir [`FsPageStore::unstash_pasted`]) ;
    /// sinon il reste de côté, avec le motif (`kept`) : le lien que le front
    /// vient de rétablir est alors **cassé** (voir [`PasteUndoReport`]).
    pub fn redo_paste(&self, ws: Uuid, tokens: &[Uuid]) -> AppResult<PasteUndoReport> {
        self.with_active(ws, |a| {
            let mut report = PasteUndoReport::default();
            let mut changed = false;
            for &token in tokens {
                let (entry, mut guard) = match begin_busy(&a.pastes, token) {
                    Ok(g) => g,
                    Err(busy) => {
                        report.kept.push(refused_paste(token, busy));
                        continue;
                    }
                };
                if !entry.stashed {
                    report.done.push(token);
                    continue;
                }
                if entry.pinned {
                    report.kept.push(PasteKept {
                        token,
                        name: entry.name,
                        code: PasteKeptCode::Pinned,
                        reason: "fichier modifié pendant l'annulation, gardé dans .note/paste-undo"
                            .into(),
                    });
                    continue;
                }
                let res = a
                    .store
                    .unstash_pasted(entry.page, token, &entry.name, &entry.stamp);
                match res {
                    Ok(PasteUndoOutcome::Restored { id, rel }) => {
                        guard.on_release(move |e| {
                            e.att = id;
                            e.rel = rel;
                            e.stashed = false;
                        });
                        report.done.push(token);
                        changed = true;
                    }
                    Ok(PasteUndoOutcome::Kept { code, reason }) => {
                        report.kept.push(PasteKept {
                            token,
                            name: entry.name,
                            code: code.into(),
                            reason,
                        });
                    }
                    Ok(PasteUndoOutcome::Stashed) => report.done.push(token),
                    Err(e) => report.kept.push(PasteKept {
                        token,
                        name: entry.name,
                        code: PasteKeptCode::Io,
                        reason: AppError::from(e).message,
                    }),
                }
                drop(guard);
            }
            self.after_mutation(a, changed);
            Ok(report)
        })
    }

    /// Jetons dont l'historique a disparu (éditeur détruit, historique restauré
    /// sans ses effets…) : oubliés ; un fichier mis de côté part à la corbeille
    /// (jamais un fichier « à garder »).
    pub fn release_pastes(&self, ws: Uuid, tokens: &[Uuid]) -> AppResult<()> {
        self.with_active(ws, |a| {
            for token in tokens {
                let entry = lock(&a.pastes).remove(token);
                if entry.is_some_and(|e| e.purgeable()) {
                    self.purge_token(a, *token);
                }
            }
            Ok(())
        })
    }

    // ----------------------------------------------------------------- pages

    /// Après une mutation : pages réécrites (liens), avertissements, arbre.
    fn after_mutation(&self, ws: &ActiveWorkspace, tree_changed: bool) {
        let rewritten = ws.store.take_changed_pages();
        if !rewritten.is_empty() {
            self.emit(AppEvent::PagesRewritten(PagesRewritten {
                workspace_id: ws.id,
                ids: rewritten,
            }));
        }
        self.warn(Some(ws.id), drain_warnings(&ws.store));
        if tree_changed {
            self.emit(AppEvent::TreeChanged(TreeChanged {
                workspace_id: ws.id,
                external: false,
            }));
        }
    }

    fn mutate<T>(
        &self,
        expected: Uuid,
        tree_changed: bool,
        f: impl FnOnce(&FsPageStore) -> note_core::Result<T>,
    ) -> AppResult<T> {
        self.with_active(expected, |ws| {
            let res = f(&ws.store);
            self.after_mutation(ws, tree_changed && res.is_ok());
            Ok(res?)
        })
    }

    /// Écriture du contenu/de l'icône d'une page existante. Si la page a disparu du
    /// disque, le store s'est resynchronisé et renvoie `NotFound` : l'arbre est alors
    /// signalé comme changé hors de l'app (le watcher peut ne pas l'avoir encore fait).
    fn write_existing<T>(
        &self,
        expected: Uuid,
        tree_changed: bool,
        f: impl FnOnce(&FsPageStore) -> note_core::Result<T>,
    ) -> AppResult<T> {
        self.with_active(expected, |ws| {
            let res = f(&ws.store);
            self.after_mutation(ws, tree_changed && res.is_ok());
            if matches!(res, Err(note_core::CoreError::NotFound(_))) {
                self.emit(AppEvent::TreeChanged(TreeChanged {
                    workspace_id: ws.id,
                    external: true,
                }));
            }
            Ok(res?)
        })
    }

    fn query<T>(
        &self,
        expected: Uuid,
        f: impl FnOnce(&FsPageStore) -> note_core::Result<T>,
    ) -> AppResult<T> {
        self.with_active(expected, |ws| Ok(f(&ws.store)?))
    }

    pub fn tree(&self, ws: Uuid) -> AppResult<Vec<TreeNode>> {
        Ok(self
            .query(ws, |s| s.tree())?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    pub fn get_page(&self, ws: Uuid, id: Uuid) -> AppResult<Page> {
        self.query(ws, |s| s.get_page(id)).map(Into::into)
    }

    pub fn create_page(&self, ws: Uuid, parent: Option<Uuid>, title: &str) -> AppResult<Page> {
        self.mutate(ws, true, |s| s.create_page(parent, title, false))
            .map(Into::into)
    }

    pub fn create_folder(&self, ws: Uuid, parent: Option<Uuid>, title: &str) -> AppResult<Page> {
        self.mutate(ws, true, |s| s.create_page(parent, title, true))
            .map(Into::into)
    }

    pub fn update_content(&self, ws: Uuid, id: Uuid, content: &str) -> AppResult<PageMeta> {
        self.write_existing(ws, false, |s| s.update_content(id, content))
            .map(Into::into)
    }

    pub fn update_icon(&self, ws: Uuid, id: Uuid, icon: &str) -> AppResult<PageMeta> {
        let icon = non_empty(icon, "icône")?;
        self.write_existing(ws, true, |s| s.update_icon(id, &icon))
            .map(Into::into)
    }

    pub fn rename_page(&self, ws: Uuid, id: Uuid, title: &str) -> AppResult<PageMeta> {
        self.mutate(ws, true, |s| s.rename(id, title))
            .map(Into::into)
    }

    pub fn move_page(
        &self,
        ws: Uuid,
        id: Uuid,
        new_parent: Option<Uuid>,
        index: u32,
    ) -> AppResult<PageMeta> {
        self.mutate(ws, true, |s| s.move_page(id, new_parent, index as usize))
            .map(Into::into)
    }

    pub fn reorder(&self, ws: Uuid, parent: Option<Uuid>, ordered: &[Uuid]) -> AppResult<()> {
        self.mutate(ws, true, |s| s.reorder(parent, ordered))
    }

    /// Ce que supprimerait `delete_page` (aucune écriture).
    pub fn delete_preview(&self, ws: Uuid, id: Uuid) -> AppResult<DeletePreview> {
        self.query(ws, |s| s.delete_preview(id)).map(Into::into)
    }

    pub fn delete_page(&self, ws: Uuid, id: Uuid) -> AppResult<Vec<Uuid>> {
        self.mutate(ws, true, |s| s.delete(id))
    }

    /// Renomme une pièce jointe : `name` = nom complet, extension comprise.
    pub fn rename_attachment(&self, ws: Uuid, id: Uuid, name: &str) -> AppResult<AttachmentMeta> {
        self.mutate(ws, true, |s| s.rename_attachment(id, name))
            .map(Into::into)
    }

    pub fn delete_attachment(&self, ws: Uuid, id: Uuid) -> AppResult<()> {
        self.mutate(ws, true, |s| s.delete_attachment(id))
    }

    /// Chemin vérifié de la pièce jointe `id` du workspace actif `ws` : chemin
    /// canonisé sous la racine canonisée, sans composant masqué (décisions 15
    /// et 26), sans préfixe verbatim. `open` : extension (nom normalisé, nom
    /// enregistré **et** nom canonique) dans la liste blanche d'ouverture, sinon
    /// `invalidInput`. Id inconnu ou fichier disparu : `notFound` ; chemin qui
    /// sort de la racine ou masqué : `invalidInput`.
    fn attachment_path(&self, ws: Uuid, id: Uuid, open: bool) -> AppResult<PathBuf> {
        self.with_active(ws, |active| {
            let att = active.store.get_attachment(id)?;
            if open && !can_open(&att.name) {
                return Err(not_openable(&att.name));
            }
            let segments: Vec<&str> = att
                .relative_path
                .split('/')
                .filter(|c| !c.is_empty())
                .collect();
            let canon = checked_canonical(active.store.root(), &segments).map_err(|r| match r {
                PathRefusal::Missing => AppError::new(
                    ErrorKind::NotFound,
                    format!("pièce jointe introuvable : {}", att.relative_path),
                ),
                PathRefusal::Forbidden => AppError::new(
                    ErrorKind::InvalidInput,
                    format!("chemin refusé pour la pièce jointe : {}", att.relative_path),
                ),
            })?;
            if open
                && !canon
                    .file_name()
                    .is_some_and(|n| can_open(&n.to_string_lossy()))
            {
                return Err(not_openable(&att.name));
            }
            Ok(display_path(&canon))
        })
    }

    /// Ouvre la pièce jointe `id` avec l'application système (décisions 15 et
    /// 29) si son extension est dans la liste blanche, sinon `invalidInput`.
    /// L'appel à `opener` se fait hors du verrou du workspace.
    pub fn open_attachment(&self, ws: Uuid, id: Uuid, opener: &dyn Opener) -> AppResult<()> {
        let path = self.attachment_path(ws, id, true)?;
        opener
            .open(&path)
            .map_err(|e| AppError::new(ErrorKind::Io, format!("ouverture impossible : {e}")))
    }

    /// Ouvre l'Explorateur sur le dossier de la pièce jointe `id`, fichier
    /// sélectionné (toute extension).
    pub fn reveal_attachment(&self, ws: Uuid, id: Uuid, opener: &dyn Opener) -> AppResult<()> {
        let path = self.attachment_path(ws, id, false)?;
        opener.reveal(&path).map_err(|e| {
            AppError::new(
                ErrorKind::Io,
                format!("affichage dans l'Explorateur impossible : {e}"),
            )
        })
    }

    /// Exécute `code` (bloc `language` de la page `page`) dans un terminal
    /// externe (décisions du 27/11/2026, section 10). Contrôles, dans l'ordre :
    /// système pris en charge (Windows) ; code ([`run::check_code`] : taille,
    /// `\0`, caractères invisibles) ; sous le verrou du workspace `ws` (sinon
    /// `workspaceChanged`) : page connue, pas une pièce jointe, `code` présent
    /// dans un bloc de ce langage du contenu **enregistré**
    /// ([`run::code_in_note`]), dossier de travail = dossier de la page
    /// (calculé ici, jamais reçu). Un refus est inscrit au journal
    /// ([`Runner::log_refusal`]). Détection, fichiers temporaires, lancement
    /// et journal hors du verrou ([`Runner::execute`]).
    pub fn run_code_block(
        &self,
        ws: Uuid,
        page: Uuid,
        language: RunLanguage,
        code: &str,
        runner: &Runner,
    ) -> AppResult<RunReport> {
        match self.run_checks(ws, page, language, code) {
            Ok(cwd) => runner.execute(&RunRequest {
                workspace_id: ws,
                page_id: page,
                language,
                code,
                cwd: &cwd,
            }),
            Err(e) => {
                runner.log_refusal(ws, page, language, code, &e);
                Err(e)
            }
        }
    }

    /// Contrôles de [`Self::run_code_block`] ; dossier de travail.
    fn run_checks(
        &self,
        ws: Uuid,
        page: Uuid,
        language: RunLanguage,
        code: &str,
    ) -> AppResult<PathBuf> {
        if !run::platform_supported() {
            return Err(AppError::new(
                ErrorKind::Unavailable,
                "L'exécution du code n'est prise en charge que sous Windows dans cette version.",
            ));
        }
        run::check_code(code)?;
        self.with_active(ws, |active| {
            if active.store.get_attachment(page).is_ok() {
                return Err(AppError::new(ErrorKind::InvalidInput, "Une pièce jointe ne s'exécute pas."));
            }
            let saved = active.store.get_page(page)?;
            if !run::code_in_note(&saved.content, language, code) {
                return Err(AppError::new(
                    ErrorKind::InvalidInput,
                    "Le code à exécuter ne correspond à aucun bloc enregistré de cette page. Réessayez après l'enregistrement.",
                ));
            }
            Ok(active.store.page_dir(page)?)
        })
    }

    /// Protocole `noteatt` : image désignée par le chemin d'URL `uri_path`
    /// (`/<workspaceId>/<segments encodés>`), lue seulement si `workspaceId`
    /// est le workspace **actif** et que le chemin passe toutes les
    /// vérifications de [`read_preview`]. `None` ⇒ 404. Ne déclenche aucune
    /// ouverture de workspace : un workspace pas encore ouvert donne 404.
    ///
    /// `active` n'est tenu que le temps de copier la racine : la lecture (jusqu'à
    /// 64 Mio) se fait **hors** du verrou et ne retarde ni une bascule ni la
    /// fermeture. Une requête lancée juste avant une bascule peut donc encore
    /// lire dans l'ancienne racine, avec toutes les vérifications de
    /// [`read_preview`] : jamais un fichier de l'autre workspace.
    pub fn preview_attachment(&self, uri_path: &str) -> Option<Preview> {
        let (ws, segments) = parse_preview_path(uri_path)?;
        if self.ensure_running().is_err() {
            return None;
        }
        let root = {
            let guard = read(&self.active);
            guard
                .as_ref()
                .filter(|a| a.id == ws)
                .map(|a| a.store.root().to_path_buf())
        };
        match root {
            Some(root) => read_preview(&root, &segments),
            // Mode fichier simple (§ 8) : id d'un fichier ouvert, racine = son dossier.
            None => self.files.preview(ws, &segments),
        }
    }

    pub fn favorites(&self, ws: Uuid) -> AppResult<Vec<PageMeta>> {
        Ok(self
            .query(ws, |s| s.favorites())?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    pub fn toggle_favorite(&self, ws: Uuid, id: Uuid) -> AppResult<bool> {
        self.mutate(ws, true, |s| s.toggle_favorite(id))
    }

    /// Recherche plein texte (tantivy, avec plages à surligner). Sans index, ou
    /// si tantivy échoue, recherche de repli (sous-chaîne insensible à la
    /// casse, sans surlignage) ; l'échec n'est signalé (`store-warning`) que
    /// lorsqu'il change, pas à chaque frappe.
    pub fn search(&self, ws: Uuid, query: &str, limit: Option<u32>) -> AppResult<Vec<SearchHit>> {
        let limit = limit
            .unwrap_or(DEFAULT_SEARCH_LIMIT)
            .clamp(1, MAX_SEARCH_LIMIT) as usize;
        self.with_active(ws, |a| self.search_in(a, query, limit))
    }

    /// Corps de [`Self::search`] sur le workspace déjà verrouillé.
    fn search_in(
        &self,
        a: &ActiveWorkspace,
        query: &str,
        limit: usize,
    ) -> AppResult<Vec<SearchHit>> {
        let Some(ix) = &a.indexer else {
            // Store ouvert sans indexer : `PageStore::search` est la recherche de repli du coeur.
            return Ok(a
                .store
                .search(query, limit)?
                .into_iter()
                .map(Into::into)
                .collect());
        };
        match ix.search_hits(query, limit) {
            Ok(hits) => {
                *lock(&self.last_search_warning) = None;
                Ok(hits.into_iter().map(Into::into).collect())
            }
            Err(message) => {
                let message = format!("recherche simplifiée (index indisponible : {message})");
                let new = lock(&self.last_search_warning)
                    .replace(message.clone())
                    .as_ref()
                    != Some(&message);
                if new {
                    self.warn(Some(a.id), vec![message]);
                }
                Ok(substring_search(&a.store.index_docs()?, query, limit))
            }
        }
    }

    // ------------------------------------------------- liens, récents, navigation

    pub fn outgoing_links(&self, ws: Uuid, id: Uuid) -> AppResult<Vec<PageLink>> {
        Ok(self
            .query(ws, |s| s.outgoing_links(id))?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    pub fn backlinks(&self, ws: Uuid, id: Uuid) -> AppResult<Vec<Backlink>> {
        Ok(self
            .query(ws, |s| s.backlinks(id))?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    pub fn resolve_link(&self, ws: Uuid, from: Uuid, raw: &str) -> AppResult<Option<Uuid>> {
        self.query(ws, |s| s.resolve_link(from, raw))
    }

    pub fn mark_opened(&self, ws: Uuid, id: Uuid) -> AppResult<()> {
        self.mutate(ws, false, |s| s.mark_opened(id))
    }

    pub fn recent(&self, ws: Uuid, limit: Option<u32>) -> AppResult<Vec<RecentPage>> {
        let limit = limit
            .unwrap_or(DEFAULT_RECENT_LIMIT)
            .clamp(1, MAX_SEARCH_LIMIT) as usize;
        Ok(self
            .query(ws, |s| s.recent(limit))?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    pub fn breadcrumb(&self, ws: Uuid, id: Uuid) -> AppResult<Vec<PageMeta>> {
        Ok(self
            .query(ws, |s| s.breadcrumb(id))?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    pub fn create_quick_note(&self, ws: Uuid, parent: Option<Uuid>) -> AppResult<Page> {
        self.mutate(ws, true, |s| s.create_quick_note(parent))
            .map(Into::into)
    }

    // ---------------------------------------------------------- commentaires

    pub fn list_comments(&self, ws: Uuid, page: Uuid) -> AppResult<Vec<CommentThread>> {
        Ok(self
            .query(ws, |s| s.list_comments(page))?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    pub fn add_comment_thread(
        &self,
        ws: Uuid,
        page: Uuid,
        anchor: CommentAnchor,
        body: &str,
        author: Option<&str>,
    ) -> AppResult<CommentThread> {
        let body = non_empty(body, "commentaire")?;
        self.mutate(ws, false, |s| {
            s.add_comment_thread(page, anchor.into(), &body, author)
        })
        .map(Into::into)
    }

    pub fn reply_comment(
        &self,
        ws: Uuid,
        page: Uuid,
        thread: Uuid,
        body: &str,
        author: Option<&str>,
    ) -> AppResult<CommentMessage> {
        let body = non_empty(body, "commentaire")?;
        self.mutate(ws, false, |s| s.reply_comment(page, thread, &body, author))
            .map(Into::into)
    }

    pub fn edit_comment(
        &self,
        ws: Uuid,
        page: Uuid,
        thread: Uuid,
        message: Uuid,
        body: &str,
    ) -> AppResult<CommentMessage> {
        let body = non_empty(body, "commentaire")?;
        self.mutate(ws, false, |s| s.edit_comment(page, thread, message, &body))
            .map(Into::into)
    }

    pub fn set_thread_resolved(
        &self,
        ws: Uuid,
        page: Uuid,
        thread: Uuid,
        resolved: bool,
    ) -> AppResult<CommentThread> {
        self.mutate(ws, false, |s| s.set_thread_resolved(page, thread, resolved))
            .map(Into::into)
    }

    pub fn delete_comment(
        &self,
        ws: Uuid,
        page: Uuid,
        thread: Uuid,
        message: Uuid,
    ) -> AppResult<()> {
        self.mutate(ws, false, |s| s.delete_comment(page, thread, message))
    }

    pub fn delete_thread(&self, ws: Uuid, page: Uuid, thread: Uuid) -> AppResult<()> {
        self.mutate(ws, false, |s| s.delete_thread(page, thread))
    }

    // ------------------------------------------------------------ assistant IA

    /// Assistant (doublure en test : `ai().set_provider(...)`).
    pub fn ai(&self) -> &AiService {
        &self.ai
    }

    /// État de l'assistant (CLI trouvé, version, modèles) ; aucun appel à l'IA.
    pub fn ai_status(&self) -> AppResult<AiStatus> {
        self.ensure_running()?;
        Ok(self.ai.status())
    }

    /// Bouton « Vérifier » : état relu sans cache de connexion
    /// (`AiService::recheck`).
    pub fn ai_recheck(&self) -> AppResult<AiStatus> {
        self.ensure_running()?;
        Ok(self.ai.recheck())
    }

    /// Installation, connexion, déconnexion ou mise à jour de Claude Code
    /// (`AiService::setup`) ; la fin arrive par l'événement `ai-setup-done`.
    pub fn ai_setup(&self, action: AiSetupAction) -> AppResult<AiSetupStart> {
        self.ensure_running()?;
        Ok(self.ai.setup(action))
    }

    /// Lance une demande à l'assistant pour la page `request.pageId` du
    /// workspace `ws` (l'actif). Page inconnue ou pièce jointe : `notFound`.
    /// Titre et, en portée « Tout l'espace », notes de l'espace lus ici sous
    /// le verrou de lecture ; le processus part aussi sous ce verrou, de sorte
    /// qu'une bascule (qui prend le verrou en écriture puis annule tout)
    /// l'arrête toujours.
    pub fn ai_start(&self, ws: Uuid, request: AiRequest) -> AppResult<AiStart> {
        self.ensure_running()?;
        // Désactivé ou consentement absent : refus immédiat, sans chercher le
        // CLI ni lire la page.
        if let Some(error) = self.ai.gate() {
            return Ok(AiStart::Refused { error });
        }
        // Détection hors verrou : la première fois, `claude.exe --version` (5 s au plus).
        let cli = self.ai.detect();
        self.with_active(ws, |a| {
            let page = a.store.get_page(request.page_id)?;
            let question = request.question.clone().unwrap_or_default();
            let src = WsContext { core: self, ws: a };
            self.ai.start(a.id, &request, &page.meta.title, cli, || {
                crate::ai::context::gather(&src, page.meta.id, &question)
            })
        })
    }

    /// Image SVG d'un graphique de l'assistant (bloc ```svg de l'action
    /// « graphique ») : assainie ([`crate::ai::svg::sanitize_svg`], liste
    /// blanche, au plus 512 Ko ; refus `invalidInput`), puis écrite à côté de
    /// la note `page` comme un dépôt sur l'éditeur (dossier de son `.md` réel ;
    /// page-dossier : dans son dossier), sous « Graphique AAAA-MM-JJ
    /// HH-MM-SS.svg » (heure locale `at`, « (2) » si doublon). Même chemin
    /// qu'un dépôt en copie : cache, ordre, `attachments.json`, `index.json`,
    /// `tree-changed`, jeton d'annulation ([`FsPageStore::import_named_bytes`]).
    /// Refus : workspace changé (`workspaceChanged`), page inconnue ou pièce
    /// jointe (`notFound`).
    pub fn ai_save_chart_svg(
        &self,
        ws: Uuid,
        page: Uuid,
        svg: &str,
        at: chrono::NaiveDateTime,
    ) -> AppResult<ChartSvgReport> {
        self.ensure_running()?;
        let clean = crate::ai::svg::sanitize_svg(svg)
            .map_err(|e| AppError::new(ErrorKind::InvalidInput, e.to_string()))?;
        self.with_active(ws, |a| {
            // Page (jamais une pièce jointe) : `notFound` sinon.
            a.store.get_page(page)?;
            let name = format!("Graphique {}.svg", at.format("%Y-%m-%d %H-%M-%S"));
            let res = a
                .store
                .import_named_bytes(page, clean.svg.as_bytes(), &name);
            self.after_mutation(a, res.as_ref().is_ok_and(|r| !r.imported.is_empty()));
            let mut r = res?;
            let (Some(item), Some(link)) = (r.imported.first(), r.links.first()) else {
                return Err(match r.failed.pop() {
                    Some(f) => f.error.into(),
                    None => AppError::internal("graphique SVG sans élément importé"),
                });
            };
            let undo_token = self.register_paste(a, page, item.id, item.content_hash);
            let (meta, _) = a.store.attachment_stamp(item.id, item.content_hash)?;
            Ok(ChartSvgReport {
                id: item.id,
                name: item.name.clone(),
                rel_path: meta.relative_path,
                markdown_link: link.clone(),
                undo_token,
                removed: u32::try_from(clean.removed).unwrap_or(u32::MAX),
            })
        })
    }

    /// Pièces jointes du panneau Assistant lues depuis le dépôt `drop_id`
    /// (consommé ; chemins rangés par le handler WebView2, jamais venus de la
    /// page). Dépôt inconnu, expiré ou déjà utilisé : `invalidInput`.
    pub fn ai_read_dropped_attachments(&self, drop_id: &str) -> AppResult<AiAttachmentPick> {
        self.ensure_running()?;
        let paths = self.drops.take(drop_id).ok_or_else(|| {
            AppError::new(
                ErrorKind::InvalidInput,
                format!("dépôt « {drop_id} » inconnu, expiré ou déjà utilisé"),
            )
        })?;
        Ok(crate::ai::attach::read_paths(&paths))
    }

    /// Pièces jointes lues depuis les fichiers choisis dans la boîte de
    /// dialogue native (« Joindre ») : chemins donnés par Rust, jamais par la page.
    pub fn ai_read_picked_attachments(&self, paths: &[PathBuf]) -> AppResult<AiAttachmentPick> {
        self.ensure_running()?;
        Ok(crate::ai::attach::read_paths(paths))
    }

    /// Annule la demande `request_id` (`cancelled`) ; `true` si elle était en
    /// vol. Ne prend **aucun** verrou du workspace.
    pub fn ai_cancel(&self, request_id: Uuid) -> AppResult<bool> {
        Ok(self.ai.cancel(request_id, AiErrorCode::Cancelled))
    }

    // ------------------------------------------- mode fichier simple (16/12)

    /// Fichiers ouverts hors espace (fenêtre « Fichiers »).
    pub fn files(&self) -> &FileSessions {
        &self.files
    }

    /// Demande à l'assistant depuis la fenêtre « Fichiers » (fichier simple,
    /// § 10) : `request.pageId` est l'id d'un fichier ouvert, dont le nom sert
    /// de titre ; portée ramenée à la note ; événements `ai-stream` sous
    /// [`FILES_AI_WORKSPACE`]. Aucun espace n'est lu.
    pub fn file_ai_start(&self, request: AiRequest) -> AppResult<AiStart> {
        self.ensure_running()?;
        if let Some(error) = self.ai.gate() {
            return Ok(AiStart::Refused { error });
        }
        let file = self.files.get(request.page_id)?;
        let mut request = request;
        request.scope = AiScope::Note;
        let cli = self.ai.detect();
        self.ai
            .start(FILES_AI_WORKSPACE, &request, &file.name, cli, Vec::new)
    }

    /// « Ajouter à un espace » (fichier simple, § 11) : importe le fichier
    /// ouvert `file` à la racine de l'espace `ws` (son store s'il est l'actif,
    /// sinon un store ouvert le temps de l'import, sous `open_lock`), ferme
    /// l'onglet, puis garde la page à ouvrir (`take_open_request`) et émet
    /// `open-page-requested`.
    pub fn file_add_to_workspace(
        &self,
        file: Uuid,
        ws: Uuid,
        mode: FileTransferMode,
    ) -> AppResult<FileTransferReport> {
        self.ensure_running()?;
        let source = self.files.transfer_source(file)?;
        let entry = self.entry(ws)?;
        require_dir(&entry.root)?;
        let imported = {
            let _open = lock(&self.open_lock);
            self.ensure_running()?;
            if self.open_id() == Some(ws) {
                self.with_active(ws, |a| {
                    let res = files::import_into(&a.store, &source, mode);
                    self.after_mutation(a, res.is_ok());
                    res
                })?
            } else {
                let store = FsPageStore::open(&entry.root)?;
                files::import_into(&store, &source, mode)?
            }
        };
        self.files.close(source.id);
        let request = OpenPageRequest {
            workspace_id: ws,
            page_id: imported.page_id,
        };
        *lock(&self.open_request) = Some(request);
        self.emit(AppEvent::OpenPageRequested(OpenPageRequested {
            workspace_id: ws,
            page_id: imported.page_id,
        }));
        Ok(FileTransferReport {
            workspace_id: ws,
            page_id: imported.page_id,
            title: imported.title,
            warnings: imported.warnings,
        })
    }

    /// Page en attente d'ouverture dans la fenêtre principale (consommée).
    pub fn take_open_request(&self) -> Option<OpenPageRequest> {
        lock(&self.open_request).take()
    }

    // ------------------------------------------------------ réglages / session

    pub fn get_settings(&self) -> AppResult<Settings> {
        self.ensure_running()?;
        Ok(self.config.load_settings())
    }

    pub fn set_settings(&self, settings: Settings) -> AppResult<Settings> {
        self.ensure_running()?;
        // Deux appels simultanés : sans ce verrou, le second fichier écrit
        // pourrait être appliqué avant le premier (service ≠ fichier).
        let _guard = lock(&self.settings_edit);
        let saved = self.config.save_settings(settings)?;
        self.apply_ai_settings(&saved);
        Ok(saved)
    }

    /// Session du workspace `ws`, qui doit être l'actif (pages disparues retirées).
    pub fn get_session(&self, ws: Uuid) -> AppResult<SessionState> {
        self.with_active(ws, |a| {
            let exists: HashSet<Uuid> = a.store.list_pages()?.into_iter().map(|m| m.id).collect();
            Ok(self.config.load_session(a.id).filtered(&exists))
        })
    }

    /// Enregistre la session du workspace `ws` (n'importe quel workspace
    /// enregistré : le front peut sauver la session de l'ancien workspace
    /// pendant une bascule).
    pub fn set_session(&self, ws: Uuid, session: SessionState) -> AppResult<SessionState> {
        self.ensure_running()?;
        self.entry(ws)?;
        self.config.save_session(ws, session)
    }
}

/// Lecture de l'espace pour le contexte de l'assistant (workspace déjà
/// verrouillé en lecture). Toute erreur : liste vide / note ignorée.
struct WsContext<'a> {
    core: &'a AppCore,
    ws: &'a ActiveWorkspace,
}

impl ContextSource for WsContext<'_> {
    fn search(&self, query: &str, limit: usize) -> Vec<(Uuid, f32)> {
        self.core
            .search_in(self.ws, query, limit)
            .map(|hits| hits.into_iter().map(|h| (h.id, h.score)).collect())
            .unwrap_or_default()
    }

    fn outgoing(&self, page: Uuid) -> Vec<Uuid> {
        let links = self.ws.store.outgoing_links(page).unwrap_or_default();
        links
            .into_iter()
            .map(PageLink::from)
            .filter(|l| l.kind != LinkKind::Attachment)
            .filter_map(|l| l.target)
            .collect()
    }

    fn backlinks(&self, page: Uuid) -> Vec<Uuid> {
        self.ws
            .store
            .backlinks(page)
            .unwrap_or_default()
            .into_iter()
            .map(|b| b.source.id)
            .collect()
    }

    fn read(&self, page: Uuid) -> Option<(String, String)> {
        self.ws
            .store
            .get_page(page)
            .ok()
            .map(|p| (p.meta.title, p.content))
    }
}

/// Avertissements du store et erreur d'indexer synchrone éventuelle (consommés).
fn drain_warnings(store: &FsPageStore) -> Vec<String> {
    let mut messages = store.take_warnings();
    messages.extend(
        store
            .take_indexer_error()
            .map(|e| format!("index de recherche : {e}")),
    );
    messages
}

/// Repli quand tantivy échoue en cours de route (celui de `note-core` n'est
/// pas public) : sous-chaîne insensible à la casse, titre avant contenu.
fn substring_search(docs: &[note_core::IndexDoc], query: &str, limit: usize) -> Vec<SearchHit> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Vec::new();
    }
    let mut hits: Vec<SearchHit> = docs
        .iter()
        .filter_map(|d| {
            let in_title = d.title.to_lowercase().contains(&needle);
            let line = d
                .content
                .lines()
                .find(|l| l.to_lowercase().contains(&needle));
            if !in_title && line.is_none() {
                return None;
            }
            let score = f32::from(u8::from(in_title)) * 2.0 + f32::from(u8::from(line.is_some()));
            let snippet: String = line.unwrap_or("").trim().chars().take(160).collect();
            Some(SearchHit {
                id: d.id,
                title: d.title.clone(),
                relative_path: d.relative_path.clone(),
                snippet,
                score,
                highlights: Vec::new(),
            })
        })
        .collect();
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });
    hits.truncate(limit);
    hits
}

/// Réaction aux changements disque (thread du watcher) : resynchronise le store
/// puis prévient le front. Ne prend aucun verrou d'`AppCore`.
pub(crate) fn handle_watch_events(
    store: &Weak<FsPageStore>,
    sink: &dyn EventSink,
    workspace_id: Uuid,
    events: &[WatchEvent],
) {
    let Some(store) = store.upgrade() else { return };
    let tree_changed = events.iter().any(|e| matches!(e, WatchEvent::TreeChanged));
    let mut emit_tree = tree_changed;
    let mut messages = Vec::new();
    if tree_changed && let Err(e) = store.reload() {
        messages.push(format!("rechargement du workspace impossible : {e}"));
    }
    let mut pages = Vec::new();
    for ev in events {
        let WatchEvent::PageChanged { id, path } = ev else {
            continue;
        };
        let resolved = if tree_changed {
            store.id_for_path(path).ok().flatten()
        } else {
            match store.refresh_path(path) {
                Ok(r) => r,
                Err(e) => {
                    messages.push(format!("relecture de {path} impossible : {e}"));
                    None
                }
            }
        };
        if resolved != *id {
            // Id changé ou fichier inconnu : `refresh_path` a tout rechargé.
            emit_tree = true;
        }
        pages.push(PageChanged {
            workspace_id,
            id: resolved.or(*id),
            path: path.clone(),
        });
    }
    if emit_tree {
        sink.emit(AppEvent::TreeChanged(TreeChanged {
            workspace_id,
            external: true,
        }));
    }
    for p in pages {
        sink.emit(AppEvent::PageChanged(p));
    }
    messages.extend(drain_warnings(&store));
    if !messages.is_empty() {
        sink.emit(AppEvent::StoreWarning(StoreWarning {
            workspace_id: Some(workspace_id),
            messages,
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// R2 : la fermeture attend la fin d'un callback en vol, puis refuse les suivants.
    #[test]
    fn closing_waits_for_in_flight_callback() {
        let gate = Arc::new(CallbackGate::default());
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let cb = {
            let gate = Arc::clone(&gate);
            std::thread::spawn(move || {
                let guard = gate.enter().expect("ouvert");
                entered_tx.send(()).unwrap();
                std::thread::sleep(Duration::from_millis(300));
                // Instant pris avant de libérer : sinon la fermeture peut se
                // terminer (et mesurer son instant) avant celui du callback.
                let done = Instant::now();
                drop(guard);
                done
            })
        };
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(gate.close_and_wait(Duration::from_secs(5)));
        let closed_at = Instant::now();
        let cb_done_at = cb.join().unwrap();
        assert!(
            cb_done_at <= closed_at,
            "fermeture terminée après la fin du callback"
        );
        assert!(gate.enter().is_none(), "plus de callback après fermeture");
        assert!(!gate.is_open());

        // Attente bornée : un callback bloqué n'empêche pas la fermeture indéfiniment.
        let stuck = Arc::new(CallbackGate::default());
        let _held = stuck.enter().unwrap();
        assert!(!stuck.close_and_wait(Duration::from_millis(50)));
    }
}
