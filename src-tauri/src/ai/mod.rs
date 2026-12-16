//! Assistant IA : le CLI Claude Code (`claude.exe`, abonnement de
//! l'utilisateur) lancé en sous-processus, **sans aucun outil**.
//!
//! - [`prompt`] : consignes (prompts système) **constantes** par action et
//!   mise en forme du message envoyé sur l'entrée standard (contexte borné,
//!   délimiteurs neutralisés) ;
//! - [`protocol`] : lecture tolérante de la sortie `stream-json` du CLI et
//!   traduction en événements `ai-stream` ;
//! - `locate`, `spawn`, `run`, `journal`, `testing` : recherche du CLI,
//!   lancement (arguments constants, environnement filtré, Job Object),
//!   supervision (délais, plafonds, annulation), journal sans texte, doublures ;
//! - [`svg`] : assainissement du SVG d'un graphique (liste blanche) avant
//!   son écriture à côté de la note ;
//! - [`context`] : notes de l'espace lues pour la portée « Tout l'espace » ;
//! - [`AiService`] : requêtes en vol (au plus [`MAX_CONCURRENT`]), protocole
//!   branché sur le superviseur, événements `ai-stream`, annulation (une,
//!   toutes : bascule de workspace, fermeture), journal.
//!
//! Le front n'envoie qu'une [`AiAction`] et des paramètres bornés
//! ([`AiRequest`]) : il ne peut jamais fabriquer de consigne.

pub mod account;
pub mod attach;
pub mod context;
pub mod journal;
pub mod locate;
pub mod prompt;
pub mod protocol;
pub mod run;
pub mod spawn;
pub mod svg;
#[cfg(any(test, feature = "test-hooks"))]
pub mod testing;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, RwLock};

use uuid::Uuid;

use crate::dto::{AiSetupStart, AiStart, AiStatus};
use crate::error::{AppError, AppResult, ErrorKind};
use crate::events::{AiSetupDone, AppEvent, EventSink};

pub use crate::dto::{
    AiAction, AiAttachment, AiAttachmentKind, AiAttachmentPick, AiAttachmentRef,
    AiAttachmentRefusal, AiAuthMode, AiError, AiErrorCode, AiLanguage, AiModel, AiModels, AiPhase,
    AiQuota, AiQuotaWindow, AiRequest, AiRole, AiScope, AiSetupAction, AiSource, AiTurn,
};
pub use crate::events::{AiStream, AiStreamEvent};

impl AiModel {
    /// Alias passé à `--model` (liste fermée = `spawn::MODEL_ALIASES`).
    pub fn cli_alias(self) -> &'static str {
        match self {
            Self::Haiku => "haiku",
            Self::Sonnet => "sonnet",
            Self::Opus => "opus",
        }
    }
}

impl AiAction {
    pub const ALL: [AiAction; 11] = [
        Self::Chat,
        Self::Explain,
        Self::Rewrite,
        Self::Shorten,
        Self::Expand,
        Self::Translate,
        Self::Write,
        Self::Continue,
        Self::Summarize,
        Self::Chart,
        Self::SuggestEmoji,
    ];

    /// Réponse affichée dans le panneau (`chat`, `explain`) ; sinon dans
    /// l'éditeur (pilule, slash, extras).
    pub fn in_panel(self) -> bool {
        matches!(self, Self::Chat | Self::Explain)
    }

    /// Nom court (journal).
    pub fn id(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::Explain => "explain",
            Self::Rewrite => "rewrite",
            Self::Shorten => "shorten",
            Self::Expand => "expand",
            Self::Translate => "translate",
            Self::Write => "write",
            Self::Continue => "continue",
            Self::Summarize => "summarize",
            Self::Chart => "chart",
            Self::SuggestEmoji => "suggestEmoji",
        }
    }
}

impl AiErrorCode {
    pub const ALL: [AiErrorCode; 15] = [
        Self::CliMissing,
        Self::CliVersion,
        Self::NotLoggedIn,
        Self::RateLimited,
        Self::Timeout,
        Self::Cancelled,
        Self::ProcessFailed,
        Self::TooLarge,
        Self::ToolRefused,
        Self::WorkspaceChanged,
        Self::Busy,
        Self::Disabled,
        Self::ApiKeyBilling,
        Self::ConsentRequired,
        Self::AttachmentRefused,
    ];

    /// Nom camelCase (= sérialisation, = code du journal).
    pub fn id(self) -> &'static str {
        match self {
            Self::CliMissing => "cliMissing",
            Self::CliVersion => "cliVersion",
            Self::NotLoggedIn => "notLoggedIn",
            Self::RateLimited => "rateLimited",
            Self::Timeout => "timeout",
            Self::Cancelled => "cancelled",
            Self::ProcessFailed => "processFailed",
            Self::TooLarge => "tooLarge",
            Self::ToolRefused => "toolRefused",
            Self::WorkspaceChanged => "workspaceChanged",
            Self::Busy => "busy",
            Self::Disabled => "disabled",
            Self::ApiKeyBilling => "apiKeyBilling",
            Self::ConsentRequired => "consentRequired",
            Self::AttachmentRefused => "attachmentRefused",
        }
    }
}

impl AiModels {
    /// Modèle d'une action : panneau ou édition.
    pub fn for_action(self, action: AiAction) -> AiModel {
        if action.in_panel() {
            self.panel
        } else {
            self.inline
        }
    }
}

/// Note lue côté Rust pour la portée « Tout l'espace » (recherche + notes
/// liées), numérotée comme les `[n]` attendus dans la réponse.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextNote {
    pub n: u32,
    pub page_id: Uuid,
    pub title: String,
    pub content: String,
}

/// Demande prête à partir vers le CLI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedRequest {
    pub request_id: Uuid,
    pub workspace_id: Uuid,
    pub page_id: Uuid,
    pub action: AiAction,
    pub scope: AiScope,
    pub model: AiModel,
    /// Constante du code (passée à `--system-prompt`) : aucune donnée de
    /// l'utilisateur.
    pub system_prompt: &'static str,
    /// Message de l'utilisateur, écrit sur l'entrée standard (jamais sur la
    /// ligne de commande).
    pub user_prompt: String,
    /// Notes réellement incluses (portée « Tout l'espace ») : événement `sources`.
    pub sources: Vec<AiSource>,
}

/// Refus de préparation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrepareError {
    /// Champ requis absent ou vide, valeur incohérente : `invalidInput`.
    Invalid(String),
    /// Texte trop long (sélection, question…) : `refused` / `tooLarge`.
    TooLarge(String),
}

impl std::fmt::Display for PrepareError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(m) | Self::TooLarge(m) => f.write_str(m),
        }
    }
}

impl PrepareError {
    /// Refus à renvoyer dans `AiStart::Refused` (`tooLarge`), ou `None` pour
    /// une erreur de commande (`invalidInput`).
    pub fn as_ai_error(&self) -> Option<AiError> {
        match self {
            Self::TooLarge(m) => Some(AiError::with_message(AiErrorCode::TooLarge, m.clone())),
            Self::Invalid(_) => None,
        }
    }
}

/// Prépare la demande : consigne de l'action (constante), message borné,
/// modèle selon l'action. `title` : titre de la page lu côté Rust ;
/// `context` : notes de l'espace (ignorées hors `chat` en portée `workspace`).
pub fn prepare(
    workspace_id: Uuid,
    request: &AiRequest,
    title: &str,
    context: &[ContextNote],
    models: AiModels,
) -> Result<PreparedRequest, PrepareError> {
    if !request.attachments.is_empty() && request.action != AiAction::Chat {
        return Err(PrepareError::Invalid(
            "pièces jointes : question du panneau seulement".into(),
        ));
    }
    let built = prompt::build_user_prompt(request, title, context)?;
    Ok(PreparedRequest {
        request_id: request.request_id,
        workspace_id,
        page_id: request.page_id,
        action: request.action,
        scope: if request.action == AiAction::Chat {
            request.scope
        } else {
            AiScope::Note
        },
        model: models.for_action(request.action),
        system_prompt: prompt::system_prompt(request.action),
        user_prompt: built.text,
        sources: built.sources,
    })
}

// ------------------------------------------------------------------ service

/// Demandes simultanées au plus (au-delà : refus `busy`).
pub const MAX_CONCURRENT: usize = 2;

/// Fournisseur du CLI : détection (sans appel à l'IA) et lanceur.
pub trait Provider: Send + Sync {
    /// CLI trouvé (et sa version), ou emplacements essayés.
    fn detect(&self) -> Result<locate::CliInfo, Vec<String>>;
    /// Lanceur d'une demande (`action` : choix du scénario des doublures).
    fn backend(&self, info: &locate::CliInfo, action: AiAction) -> Arc<dyn run::Backend>;
    /// Délais et plafonds.
    fn limits(&self) -> run::Limits {
        run::Limits::default()
    }
    /// État de connexion (`claude auth status`, en cache) ; `None` : inconnu.
    fn auth(&self, _info: &locate::CliInfo) -> Option<account::AuthState> {
        None
    }
    /// Oublie l'état de connexion en cache (connexion, déconnexion…).
    fn forget_auth(&self) {}
    /// Variables ajoutées à l'environnement des commandes `claude.exe`
    /// (faux CLI des tests de bout en bout seulement ; vide en production).
    fn extra_env(&self) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
        Vec::new()
    }
}

/// Aucun CLI (défaut d'[`AiService::new`] : rien ne se lance tant que
/// l'application n'a pas installé [`SystemCli`]).
#[derive(Debug, Default)]
pub struct NoCli;

struct Unavailable;

impl run::Backend for Unavailable {
    fn start_boxed(
        &self,
        _launch: run::Launch,
        _handler: Box<dyn run::StreamHandler>,
        _done: run::Done<Box<dyn run::StreamHandler>>,
    ) -> Result<run::RunHandle, run::StartError> {
        Err(run::StartError::Io(std::io::Error::other(
            "Claude Code introuvable",
        )))
    }
}

impl Provider for NoCli {
    fn detect(&self) -> Result<locate::CliInfo, Vec<String>> {
        Err(Vec::new())
    }
    fn backend(&self, _info: &locate::CliInfo, _action: AiAction) -> Arc<dyn run::Backend> {
        Arc::new(Unavailable)
    }
}

/// Le vrai `claude.exe` (`locate`), version en cache.
#[derive(Debug, Default)]
pub struct SystemCli {
    cache: locate::CliCache,
    auth: account::AuthCache,
    /// Variables ajoutées à l'environnement du CLI (faux CLI des tests de
    /// bout en bout : `FAKE_CLAUDE_*`). **Tests seulement.**
    #[cfg(any(test, feature = "test-hooks"))]
    pub extra_env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
}

impl SystemCli {
    pub fn new() -> Self {
        Self::default()
    }
}

impl Provider for SystemCli {
    fn detect(&self) -> Result<locate::CliInfo, Vec<String>> {
        self.cache.detect()
    }
    fn backend(&self, info: &locate::CliInfo, _action: AiAction) -> Arc<dyn run::Backend> {
        #[cfg(any(test, feature = "test-hooks"))]
        if !self.extra_env.is_empty() {
            return Arc::new(run::CliBackend::for_tests(
                info.path.clone(),
                run::default_temp_root(),
                None,
                self.extra_env.clone(),
            ));
        }
        Arc::new(run::CliBackend::new(info.path.clone()))
    }
    fn auth(&self, info: &locate::CliInfo) -> Option<account::AuthState> {
        let extra = self.extra_env();
        self.auth.get_with(&info.path, |exe| {
            account::read_auth_status(exe, &extra, account::AUTH_TIMEOUT)
        })
    }
    fn forget_auth(&self) {
        self.auth.forget();
    }
    fn extra_env(&self) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
        #[cfg(any(test, feature = "test-hooks"))]
        return self.extra_env.clone();
        #[cfg(not(any(test, feature = "test-hooks")))]
        Vec::new()
    }
}

/// Doublure **sans processus** ([`testing::ScriptedBackend`]) : scénario fixe,
/// ou lu à chaque demande dans un fichier ou un dossier (`NOTEAPP_FAKE_AI`) :
/// dossier ⇒ `<action>.jsonl` (ex. `rewrite.jsonl`), sinon `default.jsonl`,
/// sinon [`testing::SUCCESS`] ; un fichier `cliMissing` dans le dossier
/// simule un CLI absent.
#[cfg(any(test, feature = "test-hooks"))]
#[derive(Debug, Clone)]
pub struct ScriptedCli {
    pub source: ScriptSource,
    pub limits: run::Limits,
    /// Entrées standard réellement envoyées (une par lancement), pour vérifier
    /// en test ce qui part au CLI.
    pub sent: Arc<Mutex<Vec<String>>>,
    /// Attente simulée dans le lancement (course annulation / lancement).
    pub start_delay: std::time::Duration,
    /// État de connexion simulé (`None` : inconnu). Dossier de scénarios :
    /// fichiers `notLoggedIn` (non connecté) ou `apiKey` (console), sinon
    /// connecté avec l'abonnement.
    pub auth: Arc<Mutex<Option<account::AuthState>>>,
}

#[cfg(any(test, feature = "test-hooks"))]
#[derive(Debug, Clone)]
pub enum ScriptSource {
    Text(String),
    Path(std::path::PathBuf),
}

#[cfg(any(test, feature = "test-hooks"))]
impl ScriptedCli {
    pub fn text(scenario: &str) -> Self {
        Self::with_source(ScriptSource::Text(scenario.to_string()))
    }

    pub fn path(path: impl Into<std::path::PathBuf>) -> Self {
        Self::with_source(ScriptSource::Path(path.into()))
    }

    fn with_source(source: ScriptSource) -> Self {
        ScriptedCli {
            source,
            limits: run::Limits::default(),
            sent: Arc::default(),
            start_delay: std::time::Duration::ZERO,
            auth: Arc::default(),
        }
    }

    /// Entrées standard envoyées jusqu'ici.
    pub fn sent(&self) -> Vec<String> {
        lock(&self.sent).clone()
    }

    fn scenario(&self, action: AiAction) -> String {
        match &self.source {
            ScriptSource::Text(t) => t.clone(),
            ScriptSource::Path(p) if p.is_dir() => [
                format!("{}.jsonl", action.id()),
                "default.jsonl".to_string(),
            ]
            .iter()
            .find_map(|f| std::fs::read_to_string(p.join(f)).ok())
            .unwrap_or_else(|| testing::SUCCESS.to_string()),
            ScriptSource::Path(p) => {
                std::fs::read_to_string(p).unwrap_or_else(|_| testing::SUCCESS.to_string())
            }
        }
    }
}

#[cfg(any(test, feature = "test-hooks"))]
impl Provider for ScriptedCli {
    fn detect(&self) -> Result<locate::CliInfo, Vec<String>> {
        if let ScriptSource::Path(p) = &self.source
            && p.join("cliMissing").exists()
        {
            return Err(vec!["cliMissing (scénario)".into()]);
        }
        Ok(locate::CliInfo {
            path: "fake-claude.exe".into(),
            version: Some(locate::EXPECTED_CLAUDE_VERSION.into()),
            version_ok: true,
        })
    }
    fn backend(&self, _info: &locate::CliInfo, action: AiAction) -> Arc<dyn run::Backend> {
        Arc::new(RecordingBackend {
            inner: testing::ScriptedBackend::new(&self.scenario(action)),
            sent: self.sent.clone(),
            delay: self.start_delay,
        })
    }
    fn limits(&self) -> run::Limits {
        self.limits
    }
    fn auth(&self, _info: &locate::CliInfo) -> Option<account::AuthState> {
        if let ScriptSource::Path(p) = &self.source
            && p.is_dir()
        {
            if p.join("notLoggedIn").exists() {
                return Some(account::AuthState::LOGGED_OUT);
            }
            if p.join("apiKey").exists() {
                return Some(account::AuthState::CONSOLE);
            }
            return Some(lock(&self.auth).unwrap_or(account::AuthState::SUBSCRIPTION));
        }
        *lock(&self.auth)
    }
}

/// [`testing::ScriptedBackend`] qui garde l'entrée standard de chaque lancement.
#[cfg(any(test, feature = "test-hooks"))]
struct RecordingBackend {
    inner: testing::ScriptedBackend,
    sent: Arc<Mutex<Vec<String>>>,
    delay: std::time::Duration,
}

#[cfg(any(test, feature = "test-hooks"))]
impl run::Backend for RecordingBackend {
    fn start_boxed(
        &self,
        launch: run::Launch,
        handler: Box<dyn run::StreamHandler>,
        done: run::Done<Box<dyn run::StreamHandler>>,
    ) -> Result<run::RunHandle, run::StartError> {
        if !self.delay.is_zero() {
            std::thread::sleep(self.delay);
        }
        lock(&self.sent).push(launch.stdin.clone());
        self.inner.start(launch, handler, done)
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn read_lock<T>(m: &RwLock<T>) -> std::sync::RwLockReadGuard<'_, T> {
    m.read().unwrap_or_else(|e| e.into_inner())
}

fn write_lock<T>(m: &RwLock<T>) -> std::sync::RwLockWriteGuard<'_, T> {
    m.write().unwrap_or_else(|e| e.into_inner())
}

/// Motif d'annulation (le premier gagne) : `cancelled`, `workspaceChanged`.
type CancelReason = Arc<Mutex<Option<AiErrorCode>>>;

struct Inflight {
    reason: CancelReason,
    /// `None` le temps du lancement.
    handle: Option<run::RunHandle>,
}

type InflightMap = Arc<Mutex<HashMap<Uuid, Inflight>>>;

/// Flux d'une demande : protocole + regroupement des deltas + émission.
struct Stream {
    sink: Arc<dyn EventSink>,
    workspace_id: Uuid,
    request_id: Uuid,
    decoder: protocol::Decoder,
    batcher: run::DeltaBatcher,
    /// Premiers événements (`status`, `sources`), émis au premier signe du
    /// superviseur : jamais pour une demande refusée au lancement.
    prelude: Option<Vec<AiStreamEvent>>,
    /// Événement final, retenu jusqu'à la fin du superviseur (la demande
    /// quitte la table des demandes en vol **avant** qu'il parte).
    final_event: Option<AiStreamEvent>,
}

impl Stream {
    fn emit(&self, event: AiStreamEvent) {
        self.sink.emit(AppEvent::AiStream(AiStream {
            workspace_id: self.workspace_id,
            request_id: self.request_id,
            event,
        }));
    }

    fn send_prelude(&mut self) {
        for e in self.prelude.take().unwrap_or_default() {
            self.emit(e);
        }
    }

    fn flush(&mut self) {
        if let Some(text) = self.batcher.flush() {
            self.emit(AiStreamEvent::Delta { text });
        }
    }

    fn push(&mut self, events: Vec<AiStreamEvent>) {
        for e in events {
            match e {
                AiStreamEvent::Delta { text } => {
                    if let Some(text) = self.batcher.push(&text) {
                        self.emit(AiStreamEvent::Delta { text });
                    }
                }
                AiStreamEvent::Done | AiStreamEvent::Error { .. } => {
                    self.flush();
                    self.final_event.get_or_insert(e);
                }
                other => {
                    self.flush();
                    self.emit(other);
                }
            }
        }
    }
}

/// [`run::StreamHandler`] branché sur le superviseur (état partagé avec la
/// fonction de fin, le superviseur ne rendant qu'une boîte opaque).
struct Handler(Arc<Mutex<Stream>>);

impl run::StreamHandler for Handler {
    fn on_line(&mut self, line: &str) -> run::Flow {
        let mut s = lock(&self.0);
        s.send_prelude();
        let events = s.decoder.on_line(line);
        s.push(events);
        match s.decoder.stop_requested() {
            None => run::Flow::Continue,
            Some(AiErrorCode::ToolRefused) => run::Flow::Stop(run::StopReason::ToolRefused),
            Some(AiErrorCode::TooLarge) => {
                run::Flow::Stop(run::StopReason::TooLarge(run::TooLargeKind::Text))
            }
            Some(code) => run::Flow::Stop(run::StopReason::Protocol(code.id())),
        }
    }

    fn on_tick(&mut self) {
        let mut s = lock(&self.0);
        s.send_prelude();
        if let Some(text) = s.batcher.tick() {
            s.emit(AiStreamEvent::Delta { text });
        }
    }
}

/// Assistant : requêtes en vol, lancement, annulation, journal.
pub struct AiService {
    sink: Arc<dyn EventSink>,
    provider: RwLock<Arc<dyn Provider>>,
    journal: RwLock<Option<Arc<journal::Journal>>>,
    models: Mutex<AiModels>,
    /// Réglage « Assistant IA activé » (désactivé : tout est refusé en `disabled`).
    enabled: std::sync::atomic::AtomicBool,
    /// Consentement de 1re utilisation enregistré dans les réglages (défense
    /// en profondeur : le front affiche le dialogue avant toute demande).
    consented: std::sync::atomic::AtomicBool,
    /// Connexion de Claude Code apprise des demandes terminées.
    learned: Arc<Mutex<Learned>>,
    inflight: InflightMap,
    /// Opération `ai_setup` en cours (une seule à la fois). Ordre des
    /// verrous : `inflight` **puis** `setup` (`start` et `setup`).
    setup: Arc<Mutex<Option<AiSetupAction>>>,
    /// Console d'installation encore ouverte (même après le délai signalé) :
    /// pas de seconde installation tant qu'elle l'est.
    install_console: Arc<std::sync::atomic::AtomicBool>,
    setup_launcher: RwLock<Arc<dyn account::SetupLauncher>>,
    setup_timing: Mutex<SetupTiming>,
}

/// Connexion apprise des demandes terminées.
#[derive(Debug, Clone, Copy, Default)]
struct Learned {
    /// `Some(true)` réponse reçue, `Some(false)` `notLoggedIn`, `None` inconnu.
    logged_in: Option<bool>,
    /// Dernière demande terminée en `notLoggedIn` (connexion expirée ou
    /// révoquée) : l'emporte sur `auth status` pendant [`NOT_LOGGED_IN_WINDOW`].
    failed_at: Option<std::time::Instant>,
    /// `auth status` déjà relu depuis `failed_at`.
    reread: bool,
}

/// Après une demande terminée en `notLoggedIn`, durée pendant laquelle
/// « non connecté » l'emporte sur un `auth status` qui dit « connecté » (jeton
/// expiré ou révoqué que le CLI croit encore valide) ; fin plus tôt : réponse
/// reçue, connexion ou déconnexion par Note, bouton « Vérifier » (`recheck`).
pub const NOT_LOGGED_IN_WINDOW: std::time::Duration = account::LOGGED_IN_TTL;

/// Refus d'une demande pendant une opération `ai_setup`.
pub const SETUP_RUNNING_MESSAGE: &str = "Une opération sur Claude Code est en cours (installation, connexion ou mise à jour) : attendez qu'elle se termine pour interroger l'assistant.";

/// Délais des opérations `ai_setup` (raccourcis par les tests).
#[derive(Debug, Clone, Copy)]
pub struct SetupTiming {
    /// Intervalle des attentes et de la scrutation de `claude.exe`.
    pub poll: std::time::Duration,
    /// Après la fin de l'installateur : recherche de `claude.exe` au plus.
    pub install_settle: std::time::Duration,
    /// Attente maximale du processus (sinon : celle de la commande).
    pub wait_limit: Option<std::time::Duration>,
}

impl Default for SetupTiming {
    fn default() -> Self {
        Self {
            poll: std::time::Duration::from_secs(1),
            install_settle: std::time::Duration::from_secs(30),
            wait_limit: None,
        }
    }
}

/// Ce qui part au journal en plus du bilan du superviseur.
#[derive(Clone, Copy)]
struct LogInfo {
    page_id: Uuid,
    action: AiAction,
    scope: AiScope,
    model: &'static str,
    /// Nombre, types et taille des pièces jointes (jamais noms ni contenu).
    attachments: attach::AttachmentStats,
}

impl AiService {
    /// Service sans CLI ([`NoCli`]) ni journal : l'application installe
    /// [`SystemCli`] et le journal au démarrage (`lib.rs`) ; les tests, une doublure.
    pub fn new(sink: Arc<dyn EventSink>) -> Self {
        AiService {
            sink,
            provider: RwLock::new(Arc::new(NoCli)),
            journal: RwLock::new(None),
            models: Mutex::new(AiModels::default()),
            enabled: std::sync::atomic::AtomicBool::new(true),
            consented: std::sync::atomic::AtomicBool::new(false),
            learned: Arc::new(Mutex::new(Learned::default())),
            inflight: Arc::new(Mutex::new(HashMap::new())),
            setup: Arc::new(Mutex::new(None)),
            install_console: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            setup_launcher: RwLock::new(Arc::new(account::SystemSetupLauncher)),
            setup_timing: Mutex::new(SetupTiming::default()),
        }
    }

    /// Lanceur des opérations `ai_setup` (doublure en test).
    pub fn set_setup_launcher(&self, launcher: Arc<dyn account::SetupLauncher>) {
        *write_lock(&self.setup_launcher) = launcher;
    }

    pub fn set_setup_timing(&self, timing: SetupTiming) {
        *lock(&self.setup_timing) = timing;
    }

    /// Oublie l'état de connexion en cache.
    pub fn forget_auth(&self) {
        self.provider().forget_auth();
    }

    /// Bouton « Vérifier » des réglages : état relu **sans cache** de
    /// connexion (l'utilisateur a pu se connecter ou se déconnecter dans un
    /// terminal). Un `notLoggedIn` récent appris d'une demande est levé : la
    /// relecture de `auth status` fait foi (`loginExpiresAt` passé vaut
    /// toujours « non connecté »). S'il dit « connecté » à tort, la prochaine
    /// demande échouera de nouveau en `notLoggedIn`.
    pub fn recheck(&self) -> AiStatus {
        *lock(&self.learned) = Learned::default();
        self.forget_auth();
        self.status()
    }

    /// Connexion vue par Note : `auth status` (en cache), sauf demande
    /// terminée en `notLoggedIn` depuis moins de [`NOT_LOGGED_IN_WINDOW`], qui
    /// l'emporte (`auth status` est alors relu une fois, sans cache). Lecture
    /// impossible : ce qu'a appris la dernière demande. Renvoie `loggedIn` et
    /// l'état lu (`LOGGED_OUT` si l'échec récent l'emporte).
    fn auth_view(
        &self,
        provider: &dyn Provider,
        info: &locate::CliInfo,
    ) -> (Option<bool>, Option<account::AuthState>) {
        let (learned, recent) = {
            let mut l = lock(&self.learned);
            let recent = l
                .failed_at
                .is_some_and(|t| t.elapsed() < NOT_LOGGED_IN_WINDOW);
            if recent && !l.reread {
                provider.forget_auth();
                l.reread = true;
            }
            if !recent {
                l.failed_at = None;
            }
            (*l, recent)
        };
        let auth = provider.auth(info);
        if recent {
            return (Some(false), auth.map(|_| account::AuthState::LOGGED_OUT));
        }
        (auth.map(|a| a.logged_in).or(learned.logged_in), auth)
    }

    pub fn set_provider(&self, provider: Arc<dyn Provider>) {
        *write_lock(&self.provider) = provider;
    }

    pub fn set_journal(&self, journal: Option<journal::Journal>) {
        *write_lock(&self.journal) = journal.map(Arc::new);
    }

    pub fn models(&self) -> AiModels {
        *lock(&self.models)
    }

    pub fn set_models(&self, models: AiModels) {
        *lock(&self.models) = models;
    }

    pub fn enabled(&self) -> bool {
        self.enabled.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn consented(&self) -> bool {
        self.consented.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Consentement de 1re utilisation (réglages). Retiré : les demandes en
    /// vol continuent (elles avaient été acceptées), les suivantes sont refusées.
    ///
    /// Écrit sous le verrou de `inflight`, comme [`Self::set_enabled`] : un
    /// retrait est ordonné avec l'insertion d'une demande ([`Self::start`]
    /// revérifie [`Self::gate`] sous ce verrou) ; une demande insérée avant
    /// est « en vol », une demande insérée après est refusée.
    pub fn set_consented(&self, consented: bool) {
        let _map = lock(&self.inflight);
        self.consented
            .store(consented, std::sync::atomic::Ordering::SeqCst);
    }

    /// Refus avant tout lancement : assistant désactivé, puis consentement absent.
    pub fn gate(&self) -> Option<AiError> {
        if !self.enabled() {
            Some(AiError::new(AiErrorCode::Disabled))
        } else if !self.consented() {
            Some(AiError::new(AiErrorCode::ConsentRequired))
        } else {
            None
        }
    }

    /// Active ou désactive l'assistant (réglages). Désactiver annule les
    /// demandes en vol (`disabled`).
    ///
    /// Bascule et annulation sous le verrou de `inflight` : une demande en
    /// cours d'insertion ([`Self::start`], qui revérifie [`Self::gate`] sous
    /// ce verrou) est soit refusée, soit annulée ici, jamais laissée partir.
    pub fn set_enabled(&self, enabled: bool) {
        let map = lock(&self.inflight);
        let was = self
            .enabled
            .swap(enabled, std::sync::atomic::Ordering::SeqCst);
        if was && !enabled {
            for entry in map.values() {
                Self::cancel_entry(entry, AiErrorCode::Disabled);
            }
        }
    }

    fn provider(&self) -> Arc<dyn Provider> {
        read_lock(&self.provider).clone()
    }

    /// Recherche du CLI (en cache ; la première fois, `claude.exe --version`,
    /// 5 s au plus) : à appeler **hors** de tout verrou du workspace.
    pub fn detect(&self) -> Result<locate::CliInfo, Vec<String>> {
        self.provider().detect()
    }

    /// État sur ce poste (aucun appel à l'IA).
    /// Désactivé : `disabled`, sans chercher le CLI (aucun processus lancé).
    ///
    /// Connexion : voir [`Self::auth_view`]. Non connecté : `problem` =
    /// `notLoggedIn` ; clé API (console) : `apiKeyBilling` ; dans les deux cas
    /// `available` est faux. Version plus ancienne que celle vérifiée (ou
    /// illisible) : `cliVersion`, sans bloquer.
    pub fn status(&self) -> AiStatus {
        let models = self.models();
        let setup = *lock(&self.setup);
        let learned = lock(&self.learned).logged_in;
        if !self.enabled() {
            return AiStatus {
                enabled: false,
                available: false,
                cli_found: false,
                version: None,
                version_ok: false,
                logged_in: learned,
                auth_mode: None,
                problem: Some(AiError::new(AiErrorCode::Disabled)),
                setup,
                models,
            };
        }
        match self.detect() {
            Ok(info) => {
                let provider = self.provider();
                let (logged_in, auth) = self.auth_view(provider.as_ref(), &info);
                let auth_mode = auth.and_then(|a| a.mode);
                let problem = if logged_in == Some(false) {
                    Some(AiError::new(AiErrorCode::NotLoggedIn))
                } else if auth.is_some_and(|a| !a.usable()) {
                    Some(AiError::new(AiErrorCode::ApiKeyBilling))
                } else if info.version.is_none() {
                    Some(AiError::with_message(
                        AiErrorCode::CliVersion,
                        "La version de Claude Code n'a pas pu être lue : l'assistant peut mal fonctionner.",
                    ))
                } else if !info.version_ok {
                    Some(AiError::new(AiErrorCode::CliVersion))
                } else {
                    None
                };
                AiStatus {
                    enabled: true,
                    available: !problem
                        .as_ref()
                        .is_some_and(|p| p.code != AiErrorCode::CliVersion),
                    cli_found: true,
                    problem,
                    version: info.version,
                    version_ok: info.version_ok,
                    logged_in,
                    auth_mode,
                    setup,
                    models,
                }
            }
            Err(_) => AiStatus {
                enabled: true,
                available: false,
                cli_found: false,
                version: None,
                version_ok: false,
                logged_in: learned,
                auth_mode: None,
                problem: Some(AiError::new(AiErrorCode::CliMissing)),
                setup,
                models,
            },
        }
    }

    // ------------------------------------------------ installation, connexion

    /// Lance une opération sur Claude Code ([`AiSetupAction`] : le front
    /// n'envoie qu'une intention ; programme et arguments sont des constantes
    /// d'[`account`]). Refus (rien n'est lancé) : assistant désactivé, autre
    /// opération en cours, demande à l'assistant en cours (déconnexion, mise à
    /// jour), console d'une installation précédente encore ouverte, Claude
    /// Code déjà installé (installation) ou absent (le reste), déjà connecté
    /// avec l'abonnement (connexion), lancement impossible. Lancée : un fil attend la fin du processus, relit l'état
    /// (installation : `claude.exe` cherché quelques secondes ; connexion :
    /// `auth status` relu) puis émet `ai-setup-done`. `openHelp` ouvre la page
    /// d'installation officielle, sans événement.
    pub fn setup(&self, action: AiSetupAction) -> AiSetupStart {
        let refuse = |m: &str| AiSetupStart::Refused {
            message: m.to_string(),
        };
        if !self.enabled() {
            return refuse(AiErrorCode::Disabled.default_message());
        }
        let launcher = read_lock(&self.setup_launcher).clone();
        let Some(command) = account::SetupCommand::from_action(action) else {
            return match launcher.open_url(account::INSTALL_HELP_URL) {
                Ok(()) => AiSetupStart::Started,
                Err(_) => refuse(&format!(
                    "Impossible d'ouvrir le navigateur. Page d'installation : {}",
                    account::INSTALL_HELP_URL
                )),
            };
        };
        {
            // Place réservée tout de suite (verrous relâchés avant la recherche
            // du CLI, qui peut durer : `ai_status` n'attend pas), rendue en cas
            // de refus. Sous le verrou de `inflight` (puis `setup`, même ordre
            // que `start`) : aucune demande ne part pendant la réservation.
            let map = lock(&self.inflight);
            let mut slot = lock(&self.setup);
            if slot.is_some() {
                return refuse("Une opération sur Claude Code est déjà en cours.");
            }
            if !map.is_empty() {
                match command {
                    account::SetupCommand::Logout => {
                        return refuse(
                            "Une demande à l'assistant est en cours : attendez sa fin (ou arrêtez-la) avant de vous déconnecter.",
                        );
                    }
                    account::SetupCommand::Update => {
                        return refuse(
                            "Une demande à l'assistant est en cours : attendez sa fin (ou arrêtez-la) avant de mettre à jour Claude Code.",
                        );
                    }
                    _ => {}
                }
            }
            if command == account::SetupCommand::Install
                && self
                    .install_console
                    .load(std::sync::atomic::Ordering::SeqCst)
            {
                return refuse(
                    "La fenêtre de l'installation précédente est encore ouverte : terminez-la ou fermez-la avant de recommencer.",
                );
            }
            *slot = Some(action);
        }
        let release = || *lock(&self.setup) = None;
        let refuse = |m: &str| {
            release();
            refuse(m)
        };
        let provider = self.provider();
        // Défense en profondeur (l'interface ne propose pas ces boutons) :
        // pas d'installation si Claude Code est là, pas de connexion si déjà
        // connecté avec l'abonnement.
        let cli = match (command, provider.detect()) {
            (account::SetupCommand::Install, Ok(_)) => {
                return refuse("Claude Code est déjà installé sur ce poste.");
            }
            (account::SetupCommand::Install, Err(_)) => None,
            (_, Err(_)) => return refuse(AiErrorCode::CliMissing.default_message()),
            (account::SetupCommand::Login { .. }, Ok(info)) => {
                let (logged_in, auth) = self.auth_view(provider.as_ref(), &info);
                if logged_in == Some(true) && auth.is_some_and(|a| a.subscription()) {
                    return refuse("Claude Code est déjà connecté à votre abonnement Claude.");
                }
                Some(info)
            }
            (_, Ok(info)) => Some(info),
        };
        let Ok(cwd) = run::make_work_dir(&run::default_temp_root()) else {
            return refuse("Impossible de préparer le dossier de travail temporaire.");
        };
        let spec = match cli {
            None => account::install_spec(
                std::env::vars_os().collect(),
                std::env::var_os("SystemRoot"),
                cwd.clone(),
            ),
            Some(info) => account::cli_spec(
                command,
                &info.path,
                std::env::vars_os().collect(),
                &provider.extra_env(),
                cwd.clone(),
            ),
        };
        let mut process = match launcher.launch(&spec) {
            Ok(p) => p,
            Err(_) => {
                run::remove_work_dir(&cwd);
                return refuse(&launch_failed_message(command));
            }
        };
        let timing = *lock(&self.setup_timing);
        let sink = self.sink.clone();
        let slot = self.setup.clone();
        let learned = self.learned.clone();
        let install_console = self.install_console.clone();
        let installing = command == account::SetupCommand::Install;
        if installing {
            install_console.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        std::thread::spawn(move || {
            let emit = |ok: bool, message: Option<String>| {
                sink.emit(AppEvent::AiSetupDone(AiSetupDone {
                    action,
                    ok,
                    message,
                }))
            };
            let limit = timing.wait_limit.unwrap_or(command.wait_limit());
            let until = std::time::Instant::now() + limit;
            let mut code = loop {
                if let Some(c) = process.wait(timing.poll) {
                    break Some(c);
                }
                if std::time::Instant::now() >= until {
                    // Installateur : jamais interrompu (seulement signalé).
                    if !installing {
                        process.kill();
                    }
                    break None;
                }
            };
            let mut reported = false;
            let mut released = false;
            if installing && code.is_none() {
                // Délai signalé et opération libérée, mais la console reste
                // suivie : pas de seconde installation tant qu'elle est
                // ouverte ; sa fin est annoncée à son tour.
                let (ok, message) = setup_outcome(command, None, provider.as_ref(), timing);
                *lock(&slot) = None;
                released = true;
                emit(ok, message);
                reported = ok;
                code = loop {
                    if let Some(c) = process.wait(timing.poll) {
                        break Some(c);
                    }
                };
            }
            drop(process);
            run::remove_work_dir(&cwd);
            let (ok, message) = setup_outcome(command, code, provider.as_ref(), timing);
            match command {
                // L'état appris d'une demande ne vaut plus.
                account::SetupCommand::Logout => *lock(&learned) = Learned::default(),
                account::SetupCommand::Login { .. } if ok => *lock(&learned) = Learned::default(),
                _ => {}
            }
            if installing {
                install_console.store(false, std::sync::atomic::Ordering::SeqCst);
            }
            if !released {
                // (Libérée plus tôt : la place est peut-être à une autre opération.)
                *lock(&slot) = None;
            }
            if !(reported && ok) {
                emit(ok, message);
            }
        });
        AiSetupStart::Started
    }

    /// Nombre de demandes en vol.
    pub fn in_flight(&self) -> usize {
        lock(&self.inflight).len()
    }

    /// Lance une demande. `cli` : résultat de [`Self::detect`] ; `context` :
    /// lecture des notes de l'espace, appelée seulement pour une question en
    /// portée « Tout l'espace » une fois la demande validée, précédée de
    /// l'événement `status: reading`. Refus (aucun événement, sauf ce
    /// `reading` déjà parti) : texte trop long, CLI absent, trop de demandes,
    /// lancement impossible. Erreur `invalidInput` : champ requis absent, id déjà en vol.
    pub fn start(
        &self,
        workspace_id: Uuid,
        request: &AiRequest,
        title: &str,
        cli: Result<locate::CliInfo, Vec<String>>,
        context: impl FnOnce() -> Vec<ContextNote>,
    ) -> AppResult<AiStart> {
        let rid = request.request_id;
        let invalid = |m: String| AppError::new(ErrorKind::InvalidInput, m);
        let duplicate = || invalid(format!("demande à l'assistant déjà en cours : {rid}"));
        if let Some(error) = self.gate() {
            return Ok(AiStart::Refused { error });
        }
        let setup_running = || {
            Ok(AiStart::Refused {
                error: AiError::with_message(AiErrorCode::Busy, SETUP_RUNNING_MESSAGE),
            })
        };
        if lock(&self.setup).is_some() {
            return setup_running();
        }
        if lock(&self.inflight).contains_key(&rid) {
            return Err(duplicate());
        }
        let models = self.models();
        let refuse = |e: PrepareError| match e.as_ai_error() {
            Some(error) => Ok(AiStart::Refused { error }),
            None => Err(invalid(format!("demande à l'assistant invalide : {e}"))),
        };
        if let Err(e) = prepare(workspace_id, request, title, &[], models) {
            return refuse(e);
        }
        // Pièces jointes contrôlées une seule fois (décodage, signatures).
        let attachments = match attach::validate(&request.attachments) {
            Ok(a) => a,
            Err(message) => {
                return Ok(AiStart::Refused {
                    error: AiError::with_message(AiErrorCode::AttachmentRefused, message),
                });
            }
        };
        let Ok(info) = cli else {
            return Ok(AiStart::Refused {
                error: AiError::new(AiErrorCode::CliMissing),
            });
        };
        let busy = || {
            Ok(AiStart::Refused {
                error: AiError::new(AiErrorCode::Busy),
            })
        };
        if lock(&self.inflight).len() >= MAX_CONCURRENT {
            return busy();
        }
        let reads_workspace =
            request.action == AiAction::Chat && request.scope == AiScope::Workspace;
        let notes = if reads_workspace {
            // Seul événement avant le lancement : la recherche et la lecture
            // des notes peuvent durer (orbe « recherche »). Un refus ultérieur
            // (lancement impossible, trop de demandes…) clôt la demande côté
            // interface, qui ignore alors ce statut.
            self.sink.emit(AppEvent::AiStream(AiStream {
                workspace_id,
                request_id: rid,
                event: AiStreamEvent::Status {
                    phase: AiPhase::Reading,
                },
            }));
            context()
        } else {
            Vec::new()
        };
        let prepared = match prepare(workspace_id, request, title, &notes, models) {
            Ok(p) => p,
            Err(e) => return refuse(e),
        };
        let provider = self.provider();
        let backend = provider.backend(&info, request.action);

        let reason: CancelReason = Arc::new(Mutex::new(None));
        {
            let mut map = lock(&self.inflight);
            if map.contains_key(&rid) {
                return Err(duplicate());
            }
            if map.len() >= MAX_CONCURRENT {
                return busy();
            }
            // Revérifié sous le verrou : désactivation ou retrait du
            // consentement pendant la préparation (lecture des notes…).
            if let Some(error) = self.gate() {
                return Ok(AiStart::Refused { error });
            }
            // Opération `ai_setup` réservée entre-temps (même ordre des
            // verrous que `setup` : `inflight` puis `setup`).
            if lock(&self.setup).is_some() {
                return setup_running();
            }
            map.insert(
                rid,
                Inflight {
                    reason: reason.clone(),
                    handle: None,
                },
            );
        }

        // Portée « Tout l'espace » : `reading` (déjà émis), `sources`, puis
        // `thinking` une fois le processus lancé ; portée note : `thinking`.
        let mut prelude = Vec::new();
        if prepared.scope == AiScope::Workspace {
            prelude.push(AiStreamEvent::Sources {
                sources: prepared.sources.clone(),
            });
        }
        prelude.push(AiStreamEvent::Status {
            phase: AiPhase::Thinking,
        });
        let stream = Arc::new(Mutex::new(Stream {
            sink: self.sink.clone(),
            workspace_id,
            request_id: rid,
            decoder: protocol::Decoder::new(),
            batcher: run::DeltaBatcher::new(run::TICK),
            prelude: Some(prelude),
            final_event: None,
        }));
        let log = LogInfo {
            page_id: prepared.page_id,
            action: prepared.action,
            scope: prepared.scope,
            model: prepared.model.cli_alias(),
            attachments: attachments.stats,
        };
        let launch = run::Launch {
            model: log.model,
            system_prompt: prepared.system_prompt,
            // `--input-format stream-json` : une ligne `user` (texte + pièces).
            stdin: attach::user_message_line(&prepared.user_prompt, &attachments.items),
            limits: provider.limits(),
        };
        let done: run::Done<Box<dyn run::StreamHandler>> = {
            let stream = stream.clone();
            let reason = reason.clone();
            let inflight = self.inflight.clone();
            let journal = read_lock(&self.journal).clone();
            let learned = self.learned.clone();
            Box::new(move |_handler, report| {
                finish(
                    &stream,
                    &reason,
                    &inflight,
                    journal.as_deref(),
                    &learned,
                    report,
                    log,
                )
            })
        };
        match backend.start_boxed(launch, Box::new(Handler(stream)), done) {
            Ok(handle) => {
                let mut map = lock(&self.inflight);
                if let Some(entry) = map.get_mut(&rid) {
                    if lock(&reason).is_some() {
                        handle.cancel();
                    }
                    entry.handle = Some(handle);
                }
                Ok(AiStart::Started)
            }
            Err(e) => {
                lock(&self.inflight).remove(&rid);
                // Le détail (erreur système : « os error 5 »…) part au journal
                // seulement ; l'utilisateur lit le message fixe, en français.
                if let Some(j) = read_lock(&self.journal).as_deref()
                    && let Err(err) = j.append(&launch_failed_entry(rid, workspace_id, &log, &e))
                {
                    eprintln!("note-app: journal de l'assistant non écrit : {err}");
                }
                Ok(AiStart::Refused {
                    error: AiError::new(AiErrorCode::ProcessFailed),
                })
            }
        }
    }

    /// Annule la demande `request_id` (motif `code`) ; `true` si elle était en vol.
    pub fn cancel(&self, request_id: Uuid, code: AiErrorCode) -> bool {
        let map = lock(&self.inflight);
        let Some(entry) = map.get(&request_id) else {
            return false;
        };
        Self::cancel_entry(entry, code);
        true
    }

    /// Annule toutes les demandes (bascule de workspace : `workspaceChanged` ;
    /// fermeture : `cancelled`), sans attendre ; renvoie leur nombre.
    pub fn cancel_all(&self, code: AiErrorCode) -> usize {
        let map = lock(&self.inflight);
        for entry in map.values() {
            Self::cancel_entry(entry, code);
        }
        map.len()
    }

    fn cancel_entry(entry: &Inflight, code: AiErrorCode) {
        lock(&entry.reason).get_or_insert(code);
        if let Some(h) = &entry.handle {
            h.cancel();
        }
    }

    /// Attend que plus aucune demande ne soit en vol (au plus `timeout`).
    pub fn wait_idle(&self, timeout: std::time::Duration) -> bool {
        let until = std::time::Instant::now() + timeout;
        loop {
            if self.in_flight() == 0 {
                return true;
            }
            if std::time::Instant::now() >= until {
                return false;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
}

/// Message d'un lancement impossible (stratégie de groupe, programme
/// bloqué…) ; le détail système n'est pas montré.
fn launch_failed_message(command: account::SetupCommand) -> String {
    match command {
        account::SetupCommand::Install => format!(
            "Impossible de lancer l'installation (PowerShell est peut-être bloqué sur ce poste géré). Installez Claude Code depuis la page officielle : {}",
            account::INSTALL_HELP_URL
        ),
        _ => "Impossible de lancer Claude Code sur ce poste.".to_string(),
    }
}

/// Bilan d'une opération `ai_setup` une fois le processus fini (`code` :
/// `None` si délai dépassé) : `(réussite, message en cas d'échec)`.
fn setup_outcome(
    command: account::SetupCommand,
    code: Option<i32>,
    provider: &dyn Provider,
    timing: SetupTiming,
) -> (bool, Option<String>) {
    use account::SetupCommand as C;
    let fail = |m: String| (false, Some(m));
    match command {
        C::Install => {
            // `claude.exe` cherché (le fichier peut apparaître un peu après la
            // fin de la console) ; un CLI trouvé vaut réussite.
            let settle = if code == Some(0) {
                timing.install_settle
            } else {
                std::time::Duration::ZERO
            };
            let until = std::time::Instant::now() + settle;
            loop {
                if provider.detect().is_ok() {
                    return (true, None);
                }
                if std::time::Instant::now() >= until {
                    break;
                }
                std::thread::sleep(timing.poll);
            }
            let why = match code {
                None => "L'installation de Claude Code prend trop de temps.".to_string(),
                Some(0) => {
                    "L'installation s'est terminée, mais Claude Code reste introuvable.".to_string()
                }
                Some(c) => format!(
                    "L'installation de Claude Code a échoué (code {c}) : poste géré par votre organisation, réseau ou installation refusée."
                ),
            };
            fail(format!(
                "{why} Installez-le depuis la page officielle : {}",
                account::INSTALL_HELP_URL
            ))
        }
        C::Login { .. } => {
            provider.forget_auth();
            let auth = provider.detect().ok().and_then(|i| provider.auth(&i));
            match auth {
                Some(a) if a.usable() => (true, None),
                Some(a) if a.logged_in => fail(AiErrorCode::ApiKeyBilling.default_message().into()),
                _ if code.is_none() => {
                    fail("La connexion a pris trop de temps : réessayez.".into())
                }
                _ => fail(
                    "La connexion à Claude n'a pas abouti (fenêtre fermée ou connexion refusée) : réessayez."
                        .into(),
                ),
            }
        }
        C::Logout => {
            provider.forget_auth();
            match code {
                Some(0) => (true, None),
                _ => fail("La déconnexion de Claude Code a échoué.".into()),
            }
        }
        C::Update => match code {
            Some(0) => (true, None),
            None => fail("La mise à jour de Claude Code prend trop de temps.".into()),
            Some(c) => fail(format!(
                "La mise à jour de Claude Code a échoué (code {c})."
            )),
        },
    }
}

/// Ligne du journal d'un lancement impossible : code `processFailed-<cause>`
/// (`invalid`, ou le genre de l'erreur système : `permissiondenied`…), sans
/// aucun texte libre.
fn launch_failed_entry(
    request_id: Uuid,
    workspace_id: Uuid,
    log: &LogInfo,
    e: &run::StartError,
) -> journal::AiLogEntry {
    let cause = match e {
        run::StartError::Invalid(_) => "invalid".to_string(),
        run::StartError::Io(io) => format!("{:?}", io.kind()).to_ascii_lowercase(),
    };
    journal::AiLogEntry {
        at: chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false),
        request_id,
        workspace_id,
        page_id: Some(log.page_id),
        action: log.action.id().to_string(),
        scope: match log.scope {
            AiScope::Note => "note",
            AiScope::Workspace => "workspace",
        }
        .to_string(),
        model: log.model.to_string(),
        sent_bytes: 0,
        received_bytes: 0,
        answer_chars: 0,
        duration_ms: 0,
        first_byte_ms: None,
        cost_usd: None,
        input_tokens: None,
        output_tokens: None,
        outcome: "error".to_string(),
        error_code: Some(format!("processFailed-{}", journal::ident(&cause))),
        exit_code: None,
        attachments: log.attachments,
    }
}

/// Fin d'une demande (fil du superviseur) : événement final décidé, journal,
/// retrait de la table, **puis** émission de l'événement final.
fn finish(
    stream: &Mutex<Stream>,
    reason: &CancelReason,
    inflight: &InflightMap,
    journal: Option<&journal::Journal>,
    learned: &Mutex<Learned>,
    report: run::RunReport,
    log: LogInfo,
) {
    let mut s = lock(stream);
    s.send_prelude();
    let events = match &report.outcome {
        // `result` reçu (décodeur déjà fini) ou flux fermé sans `result` : la
        // fin de stderr ne sert qu'à classer l'erreur, jamais affichée.
        run::Outcome::Completed { code } | run::Outcome::Exited { code } => {
            s.decoder.on_exit(*code, &report.stderr_tail)
        }
        run::Outcome::Stopped(r) => {
            let code = match r {
                run::StopReason::Cancelled => lock(reason).unwrap_or(AiErrorCode::Cancelled),
                run::StopReason::Timeout(_) => AiErrorCode::Timeout,
                run::StopReason::TooLarge(_) => AiErrorCode::TooLarge,
                run::StopReason::ToolRefused => AiErrorCode::ToolRefused,
                run::StopReason::Protocol(_) => s
                    .decoder
                    .stop_requested()
                    .unwrap_or(AiErrorCode::ProcessFailed),
            };
            s.decoder.on_stopped(code)
        }
    };
    s.push(events);
    s.flush();
    let final_event = s.final_event.take().unwrap_or(AiStreamEvent::Error {
        error: AiError::new(AiErrorCode::ProcessFailed),
    });
    if let Some(j) = journal {
        let summary = s.decoder.summary();
        let info = journal::RequestInfo {
            request_id: s.request_id,
            workspace_id: s.workspace_id,
            page_id: Some(log.page_id),
            action: log.action.id(),
            scope: match log.scope {
                AiScope::Note => "note",
                AiScope::Workspace => "workspace",
            },
            model: log.model,
        };
        let usage = journal::Usage {
            answer_chars: summary.response_chars,
            cost_usd: summary.cost_usd,
            input_tokens: summary.input_tokens,
            output_tokens: summary.output_tokens,
        };
        let code = match &final_event {
            AiStreamEvent::Error { error } => Some(error.code.id()),
            _ => None,
        };
        let mut entry = journal::AiLogEntry::from_report(&info, &report, usage, code);
        entry.attachments = log.attachments;
        if let Err(e) = j.append(&entry) {
            eprintln!("note-app: journal de l'assistant non écrit : {e}");
        }
    }
    match &final_event {
        AiStreamEvent::Done => {
            *lock(learned) = Learned {
                logged_in: Some(true),
                ..Learned::default()
            }
        }
        AiStreamEvent::Error { error } if error.code == AiErrorCode::NotLoggedIn => {
            *lock(learned) = Learned {
                logged_in: Some(false),
                failed_at: Some(std::time::Instant::now()),
                reread: false,
            }
        }
        _ => {}
    }
    lock(inflight).remove(&s.request_id);
    s.emit(final_event);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(action: AiAction) -> AiRequest {
        AiRequest {
            request_id: Uuid::from_u128(1),
            action,
            page_id: Uuid::from_u128(2),
            scope: AiScope::Workspace,
            note_text: "Texte de la note.".into(),
            cursor: None,
            selection: Some("Bonjour".into()),
            before: None,
            after: None,
            question: Some("Quoi ?".into()),
            instruction: Some("Une liste".into()),
            target_lang: Some(AiLanguage::En),
            history: vec![],
            attachments: vec![],
        }
    }

    #[test]
    fn models_follow_the_surface() {
        let m = AiModels::default();
        assert_eq!(m.for_action(AiAction::Chat), AiModel::Sonnet);
        assert_eq!(m.for_action(AiAction::Explain), AiModel::Sonnet);
        for a in AiAction::ALL.into_iter().filter(|a| !a.in_panel()) {
            assert_eq!(m.for_action(a), AiModel::Haiku, "{a:?}");
        }
        assert_eq!(AiModel::Opus.cli_alias(), "opus");
    }

    #[test]
    fn model_aliases_match_the_launcher_list() {
        for m in [AiModel::Haiku, AiModel::Sonnet, AiModel::Opus] {
            assert!(spawn::MODEL_ALIASES.contains(&m.cli_alias()), "{m:?}");
        }
        assert_eq!(spawn::MODEL_ALIASES.len(), 3);
    }

    #[test]
    fn error_ids_match_serialization_and_journal_codes() {
        use run::{Outcome, StopReason, TimeoutKind, TooLargeKind};
        for c in AiErrorCode::ALL {
            assert_eq!(serde_json::to_value(c).unwrap(), serde_json::json!(c.id()));
        }
        for r in [
            StopReason::Cancelled,
            StopReason::Timeout(TimeoutKind::Total),
            StopReason::TooLarge(TooLargeKind::Output),
            StopReason::ToolRefused,
            StopReason::Protocol("x"),
        ] {
            let code = journal::stop_code(&Outcome::Stopped(r)).unwrap();
            assert!(AiErrorCode::ALL.iter().any(|c| c.id() == code), "{code}");
        }
    }

    #[test]
    fn prepare_uses_constant_system_prompt_and_note_scope_outside_chat() {
        let ctx = [ContextNote {
            n: 1,
            page_id: Uuid::from_u128(9),
            title: "Autre".into(),
            content: "x".into(),
        }];
        let p = prepare(
            Uuid::nil(),
            &request(AiAction::Rewrite),
            "Titre",
            &ctx,
            AiModels::default(),
        )
        .unwrap();
        assert_eq!(p.scope, AiScope::Note);
        assert!(p.sources.is_empty());
        assert_eq!(p.system_prompt, prompt::system_prompt(AiAction::Rewrite));
        assert_eq!(p.model, AiModel::Haiku);
        let p = prepare(
            Uuid::nil(),
            &request(AiAction::Chat),
            "Titre",
            &ctx,
            AiModels::default(),
        )
        .unwrap();
        assert_eq!(p.scope, AiScope::Workspace);
        assert_eq!(
            p.sources,
            vec![AiSource {
                n: 1,
                page_id: Uuid::from_u128(9),
                title: "Autre".into()
            }]
        );
    }

    #[test]
    fn too_large_maps_to_refusal() {
        let mut r = request(AiAction::Rewrite);
        r.selection = Some("a".repeat(prompt::MAX_SELECTION_CHARS + 1));
        let e = prepare(Uuid::nil(), &r, "T", &[], AiModels::default()).unwrap_err();
        assert_eq!(e.as_ai_error().unwrap().code, AiErrorCode::TooLarge);
        r.selection = None;
        let e = prepare(Uuid::nil(), &r, "T", &[], AiModels::default()).unwrap_err();
        assert!(matches!(e, PrepareError::Invalid(_)) && e.as_ai_error().is_none());
    }

    /// Service prêt (activé, consentement donné), sans CLI réel : si la
    /// demande atteint le lancement, elle est refusée en `processFailed`
    /// ([`NoCli`]), jamais lancée.
    fn service() -> AiService {
        let svc = AiService::new(Arc::new(crate::events::NoopSink));
        svc.set_consented(true);
        svc
    }

    fn fake_cli() -> Result<locate::CliInfo, Vec<String>> {
        Ok(locate::CliInfo {
            path: "claude.exe".into(),
            version: None,
            version_ok: false,
        })
    }

    fn refused_code(r: AppResult<AiStart>) -> AiErrorCode {
        match r.unwrap() {
            AiStart::Refused { error } => error.code,
            other => panic!("refus attendu : {other:?}"),
        }
    }

    #[test]
    fn disabling_during_preparation_refuses_the_request() {
        let svc = service();
        // La lecture des notes (portée « Tout l'espace ») tombe entre la
        // vérification initiale et l'insertion.
        let r = svc.start(
            Uuid::nil(),
            &request(AiAction::Chat),
            "T",
            fake_cli(),
            || {
                svc.set_enabled(false);
                Vec::new()
            },
        );
        assert_eq!(refused_code(r), AiErrorCode::Disabled);
        assert_eq!(svc.in_flight(), 0);
    }

    #[test]
    fn consent_withdrawn_during_preparation_refuses_the_request() {
        let svc = service();
        let r = svc.start(
            Uuid::nil(),
            &request(AiAction::Chat),
            "T",
            fake_cli(),
            || {
                svc.set_consented(false);
                Vec::new()
            },
        );
        assert_eq!(refused_code(r), AiErrorCode::ConsentRequired);
        assert_eq!(svc.in_flight(), 0);
    }

    #[test]
    fn untouched_gate_reaches_the_launcher() {
        // Témoin : sans changement de réglage, la demande va jusqu'au
        // lancement (refusé par la doublure sans CLI).
        let svc = service();
        let r = svc.start(
            Uuid::nil(),
            &request(AiAction::Chat),
            "T",
            fake_cli(),
            Vec::new,
        );
        assert_eq!(refused_code(r), AiErrorCode::ProcessFailed);
    }
}
