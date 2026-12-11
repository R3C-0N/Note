//! Mise à jour automatique de l'application.
//!
//! Le front n'appelle jamais le plugin `tauri-plugin-updater` lui-même (aucune
//! permission `updater:*` accordée) : il passe par trois commandes de l'app,
//! `check_update`, `download_update` et `install_update`, qui s'appuient sur
//! une [`UpdateSource`] injectée :
//!
//! - en production ([`PluginSource`]) : manifeste `latest.json` de la dernière
//!   release GitHub (`plugins.updater.endpoints` de `tauri.conf.json`),
//!   installateur téléchargé puis vérifié avec la clé publique minisign
//!   (`plugins.updater.pubkey`) ; la version signée (commentaire de confiance
//!   du `.sig`) doit être celle annoncée par `latest.json`
//!   (`requireSignedVersion`) : un manifeste falsifié ne peut pas faire
//!   réinstaller une ancienne version ; sous Windows, l'installateur NSIS est
//!   lancé en mode passif (`/P /R` : barre de progression, puis relance de
//!   Note) et l'app se ferme ;
//! - en développement (`debug_assertions`) et dans les binaires de test
//!   (feature `test-hooks`, E2E compris) : [`DisabledSource`], **aucun appel
//!   réseau** ; `check_update` répond `disabled` ;
//! - dans les tests : une doublure (`tests/updater.rs`).
//!
//! Deux étapes séparées pour ne perdre aucune frappe : le front rend les
//! éditeurs non modifiables pendant `download_update`, enregistre le texte
//! **après** le téléchargement, puis appelle `install_update` (qui ferme l'app).
//!
//! Le réglage « Rechercher les mises à jour au démarrage » est lu par le front
//! (`Settings::update_check_enabled`) : la vérification au démarrage est
//! silencieuse (aucune erreur affichée), « Rechercher maintenant » affiche le
//! résultat.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use specta::Type;

use crate::error::{AppError, AppResult, ErrorKind};
use crate::events::{AppEvent, EventSink};

/// Future renvoyée par une [`UpdateSource`].
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Progression du téléchargement : `(octets reçus depuis l'appel précédent,
/// taille totale annoncée)`.
pub type ProgressFn = Box<dyn FnMut(usize, Option<u64>) + Send>;

/// Nouvelle version proposée.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    /// Version annoncée (ex. `1.6.0`).
    pub version: String,
    /// Version installée.
    pub current_version: String,
    /// Notes de version de la release (Markdown brut, affiché comme du texte).
    pub notes: Option<String>,
}

/// Réponse de `check_update`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum UpdateCheck {
    /// Vérification impossible dans cette version (développement, tests).
    #[serde(rename_all = "camelCase")]
    Disabled { current_version: String },
    /// Aucune version plus récente.
    #[serde(rename_all = "camelCase")]
    UpToDate { current_version: String },
    /// Version plus récente disponible (gardée pour `download_update`).
    Available { update: UpdateInfo },
}

/// Étape de la mise à jour.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UpdatePhase {
    /// Téléchargement de l'installateur (`download_update`).
    Downloading,
    /// Installateur lancé (`install_update`) : Note va se fermer.
    Installing,
}

/// Progression de `download_update`, en octets. Au plus ~10 par seconde
/// pendant le téléchargement, plus un à la fin (`downloaded == total`) ; un
/// au passage à `installing` (`install_update`). Nombres en `f64` (specta
/// refuse les entiers 64 bits côté TypeScript).
#[derive(Debug, Clone, PartialEq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub phase: UpdatePhase,
    pub downloaded: f64,
    /// `null` : taille inconnue (pas d'en-tête `Content-Length`).
    pub total: Option<f64>,
}

/// Origine des mises à jour.
pub trait UpdateSource: Send + Sync {
    /// `false` : aucune vérification possible (développement, tests).
    fn enabled(&self) -> bool {
        true
    }

    /// Version plus récente, ou `None`. Erreur : message lisible (réseau,
    /// manifeste invalide…).
    fn check(&self) -> BoxFuture<'_, Result<Option<UpdateInfo>, String>>;

    /// Télécharge l'installateur de la version trouvée par le dernier `check`
    /// et vérifie sa signature ; le garde pour `install`.
    fn download(&self, progress: ProgressFn) -> BoxFuture<'_, Result<(), String>>;

    /// Lance l'installateur téléchargé. Sous Windows, en cas de succès,
    /// **ne revient pas** (l'app se ferme pour laisser l'installateur travailler).
    fn install(&self) -> Result<(), String>;
}

/// Aucune mise à jour (développement, tests) : aucun appel réseau.
pub struct DisabledSource;

const DISABLED: &str = "mises à jour désactivées dans cette version";

impl UpdateSource for DisabledSource {
    fn enabled(&self) -> bool {
        false
    }

    fn check(&self) -> BoxFuture<'_, Result<Option<UpdateInfo>, String>> {
        Box::pin(async { Ok(None) })
    }

    fn download(&self, _progress: ProgressFn) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err(DISABLED.into()) })
    }

    fn install(&self) -> Result<(), String> {
        Err(DISABLED.into())
    }
}

/// La vérification des mises à jour est compilée dans ce binaire : ni build de
/// développement (`debug_assertions`), ni binaire de test (`test-hooks`).
pub const fn updates_compiled_in() -> bool {
    !cfg!(debug_assertions) && !cfg!(feature = "test-hooks")
}

/// Intervalle minimal entre deux événements de progression du téléchargement.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// Mises à jour de l'app : source injectée, événements de progression, un
/// seul téléchargement à la fois, installation seulement après un
/// téléchargement vérifié de la version proposée.
pub struct Updater {
    source: Arc<dyn UpdateSource>,
    sink: Arc<dyn EventSink>,
    current_version: String,
    /// Téléchargement en cours (une seconde demande est refusée).
    downloading: AtomicBool,
    /// Version trouvée par le dernier `check` (refus de télécharger sans vérification).
    pending: Mutex<Option<UpdateInfo>>,
    /// Version dont l'installateur est téléchargé et vérifié.
    ready: Mutex<Option<String>>,
}

impl Updater {
    pub fn new(
        source: Arc<dyn UpdateSource>,
        sink: Arc<dyn EventSink>,
        current_version: impl Into<String>,
    ) -> Self {
        Self {
            source,
            sink,
            current_version: current_version.into(),
            downloading: AtomicBool::new(false),
            pending: Mutex::new(None),
            ready: Mutex::new(None),
        }
    }

    /// Mises à jour désactivées (valeur par défaut de [`crate::commands::AppState`]).
    pub fn disabled(current_version: impl Into<String>) -> Self {
        Self::new(
            Arc::new(DisabledSource),
            Arc::new(crate::events::NoopSink),
            current_version,
        )
    }

    fn disabled_error() -> AppError {
        AppError::new(ErrorKind::Unavailable, DISABLED)
    }

    /// Recherche une version plus récente.
    pub async fn check(&self) -> AppResult<UpdateCheck> {
        let current_version = self.current_version.clone();
        if !self.source.enabled() {
            return Ok(UpdateCheck::Disabled { current_version });
        }
        if self.downloading.load(Ordering::SeqCst) {
            return Err(AppError::new(
                ErrorKind::InvalidInput,
                "téléchargement de la mise à jour en cours",
            ));
        }
        let found = self.source.check().await.map_err(|e| {
            AppError::new(
                ErrorKind::Unavailable,
                format!("recherche de mise à jour impossible : {e}"),
            )
        })?;
        *lock(&self.pending) = found.clone();
        *lock(&self.ready) = None;
        Ok(match found {
            Some(update) => UpdateCheck::Available { update },
            None => UpdateCheck::UpToDate { current_version },
        })
    }

    /// Télécharge et vérifie l'installateur de la version trouvée par le
    /// dernier `check` (événements `update-progress`). Rien n'est installé.
    pub async fn download(&self) -> AppResult<()> {
        if !self.source.enabled() {
            return Err(Self::disabled_error());
        }
        let Some(version) = lock(&self.pending).as_ref().map(|u| u.version.clone()) else {
            return Err(AppError::new(
                ErrorKind::InvalidInput,
                "aucune mise à jour à installer (rechercher d'abord)",
            ));
        };
        if self.downloading.swap(true, Ordering::SeqCst) {
            return Err(AppError::new(
                ErrorKind::InvalidInput,
                "téléchargement déjà en cours",
            ));
        }
        *lock(&self.ready) = None;
        let result = self.source.download(self.progress_fn()).await;
        self.downloading.store(false, Ordering::SeqCst);
        result.map_err(|e| {
            AppError::new(
                ErrorKind::Unavailable,
                format!("mise à jour impossible : {e}"),
            )
        })?;
        *lock(&self.ready) = Some(version);
        Ok(())
    }

    /// Lance l'installateur téléchargé par `download`. Sous Windows, ne
    /// revient pas en cas de succès : l'app se ferme et l'installateur la
    /// relance. Le front a enregistré le texte juste avant.
    pub fn install(&self) -> AppResult<()> {
        if !self.source.enabled() {
            return Err(Self::disabled_error());
        }
        if self.downloading.load(Ordering::SeqCst) || lock(&self.ready).is_none() {
            return Err(AppError::new(
                ErrorKind::InvalidInput,
                "mise à jour pas encore téléchargée",
            ));
        }
        self.sink.emit(AppEvent::UpdateProgress(UpdateProgress {
            phase: UpdatePhase::Installing,
            downloaded: 0.0,
            total: None,
        }));
        self.source.install().map_err(|e| {
            AppError::new(
                ErrorKind::Unavailable,
                format!("installation impossible : {e}"),
            )
        })
    }

    /// Progression du téléchargement : événements regroupés (au plus un par
    /// [`PROGRESS_INTERVAL`], plus le dernier morceau).
    fn progress_fn(&self) -> ProgressFn {
        let sink = Arc::clone(&self.sink);
        let mut downloaded: u64 = 0;
        let mut last: Option<Instant> = None;
        Box::new(move |chunk, total| {
            downloaded += chunk as u64;
            let done = total.is_some_and(|t| downloaded >= t);
            if done || last.is_none_or(|t| t.elapsed() >= PROGRESS_INTERVAL) {
                last = Some(Instant::now());
                sink.emit(AppEvent::UpdateProgress(UpdateProgress {
                    phase: UpdatePhase::Downloading,
                    downloaded: downloaded as f64,
                    total: total.map(|t| t as f64),
                }));
            }
        })
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Action exécutée juste avant que l'app se ferme pour laisser travailler
/// l'installateur.
pub type ExitHook = Arc<dyn Fn() + Send + Sync>;

/// Source de production : `tauri-plugin-updater` (le plugin doit être
/// enregistré, avec sa configuration `plugins.updater`).
pub struct PluginSource<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
    /// Appelé par le plugin juste avant de lancer l'installateur et de quitter
    /// (`std::process::exit` : `RunEvent::Exit` n'est pas émis) : arrêt
    /// propre du cœur (watcher, file de l'indexeur, verrou tantivy).
    on_exit: ExitHook,
    /// Mise à jour trouvée par le dernier `check`.
    update: Mutex<Option<tauri_plugin_updater::Update>>,
    /// Installateur téléchargé et vérifié.
    bytes: Mutex<Option<Vec<u8>>>,
}

impl<R: tauri::Runtime> PluginSource<R> {
    pub fn new(app: tauri::AppHandle<R>, on_exit: ExitHook) -> Self {
        Self {
            app,
            on_exit,
            update: Mutex::new(None),
            bytes: Mutex::new(None),
        }
    }
}

impl<R: tauri::Runtime> UpdateSource for PluginSource<R> {
    fn check(&self) -> BoxFuture<'_, Result<Option<UpdateInfo>, String>> {
        use tauri_plugin_updater::UpdaterExt;
        Box::pin(async move {
            let app = self.app.clone();
            let on_exit = Arc::clone(&self.on_exit);
            let updater = self
                .app
                .updater_builder()
                .on_before_exit(move || {
                    on_exit();
                    app.cleanup_before_exit();
                })
                .build()
                .map_err(|e| e.to_string())?;
            let found = updater.check().await.map_err(|e| e.to_string())?;
            let info = found.as_ref().map(|u| UpdateInfo {
                version: u.version.clone(),
                current_version: u.current_version.clone(),
                notes: u.body.clone().filter(|b| !b.trim().is_empty()),
            });
            *lock(&self.update) = found;
            *lock(&self.bytes) = None;
            Ok(info)
        })
    }

    fn download(&self, mut progress: ProgressFn) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let update = lock(&self.update).clone();
            let update = update.ok_or("aucune mise à jour à installer")?;
            // Téléchargement puis vérification de la signature (minisign) et
            // de la version signée (`requireSignedVersion`).
            let bytes = update
                .download(&mut progress, || {})
                .await
                .map_err(|e| e.to_string())?;
            *lock(&self.bytes) = Some(bytes);
            Ok(())
        })
    }

    fn install(&self) -> Result<(), String> {
        let update = lock(&self.update).clone();
        let update = update.ok_or("aucune mise à jour à installer")?;
        let bytes = lock(&self.bytes)
            .take()
            .ok_or("mise à jour pas encore téléchargée")?;
        // Windows : `on_exit`, installateur NSIS lancé (`/P /R`), puis `exit(0)`.
        update.install(bytes).map_err(|e| e.to_string())
    }
}
