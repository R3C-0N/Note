//! Surveillance du dossier du workspace (via `notify`), avec débounce simple et
//! filtrage des écritures faites par le store lui-même.
//!
//! Les événements sont livrés par lots à un callback, depuis un thread dédié.
//! Le consommateur (couche Tauri) réagit typiquement ainsi :
//! `TreeChanged` → `store.reload()` puis rafraîchir l'arbre ;
//! `PageChanged` → `store.refresh_path(path)` puis recharger l'éditeur.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::dotnote::NOTE_DIR;
use crate::error::{CoreError, Result};
use crate::fsutil::{SelfWriteTracker, TMP_PREFIX};
use crate::store::{FsPageStore, PageStore};

/// Événement typé émis vers le consommateur.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WatchEvent {
    /// Contenu d'une page modifié hors de l'app. `path` relatif, séparateur `/`.
    #[serde(rename_all = "camelCase")]
    PageChanged { id: Option<Uuid>, path: String },
    /// Fichiers/dossiers ajoutés, supprimés ou renommés : l'arbre doit être rechargé.
    TreeChanged,
}

/// Réglages du watcher.
#[derive(Debug, Clone)]
pub struct WatchOptions {
    /// Silence requis avant d'émettre un lot.
    pub debounce: Duration,
    /// Attente maximale avant d'émettre malgré un flux continu.
    pub max_delay: Duration,
}

impl Default for WatchOptions {
    fn default() -> Self {
        Self {
            debounce: Duration::from_millis(250),
            max_delay: Duration::from_secs(2),
        }
    }
}

/// Résout un chemin relatif (`/`) en id de page.
pub type PathResolver = Box<dyn Fn(&str) -> Option<Uuid> + Send>;

/// Poignée du watcher : l'arrêt se fait en la détruisant (`drop`).
///
/// `drop` ne bloque pas : il arrête la surveillance et signale l'arrêt au thread
/// de débounce, qui se termine seul ; aucun lot n'est livré au `sink` après le
/// `drop`. Un `panic` dans le `sink` est rattrapé (le watcher continue).
pub struct WorkspaceWatcher {
    watcher: Option<RecommendedWatcher>,
    stop: Arc<AtomicBool>,
}

impl std::fmt::Debug for WorkspaceWatcher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkspaceWatcher").finish_non_exhaustive()
    }
}

impl Drop for WorkspaceWatcher {
    fn drop(&mut self) {
        // Pas de `join` : un `sink` qui attend un verrou tenu par l'appelant de
        // `drop` provoquerait un interblocage. Le thread détaché s'arrête dès que
        // le canal est fermé (watcher détruit) et ne livre plus rien.
        self.stop.store(true, Ordering::SeqCst);
        self.watcher.take();
    }
}

fn is_ignored(root: &Path, path: &Path, tracker: &SelfWriteTracker) -> bool {
    let Ok(rel) = path.strip_prefix(root) else { return true };
    let mut comps = rel.components();
    let Some(first) = comps.next() else { return true };
    if first.as_os_str().eq_ignore_ascii_case(NOTE_DIR) {
        return true;
    }
    // Fichiers/dossiers cachés (non scannés, cf. scanner::is_page_file) et temporaires.
    if rel.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.')) {
        return true;
    }
    if path.file_name().is_some_and(|n| n.to_string_lossy().starts_with(TMP_PREFIX)) {
        return true;
    }
    tracker.is_self_write(path)
}

impl WorkspaceWatcher {
    /// Démarre la surveillance récursive de `root`.
    pub fn start<F>(
        root: PathBuf,
        tracker: Arc<SelfWriteTracker>,
        resolver: PathResolver,
        options: WatchOptions,
        sink: F,
    ) -> Result<Self>
    where
        F: Fn(Vec<WatchEvent>) + Send + 'static,
    {
        let (tx, rx) = mpsc::channel::<Event>();
        let filter_root = root.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let Ok(mut ev) = res else { return };
            if matches!(ev.kind, EventKind::Access(_)) {
                return;
            }
            ev.paths.retain(|p| !is_ignored(&filter_root, p, &tracker));
            if !ev.paths.is_empty() {
                let _ = tx.send(ev);
            }
        })
        .map_err(|e| CoreError::Watch(e.to_string()))?;
        watcher
            .watch(&root, RecursiveMode::Recursive)
            .map_err(|e| CoreError::Watch(e.to_string()))?;

        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        std::thread::Builder::new()
            .name("note-core-watcher".into())
            .spawn(move || debounce_loop(&rx, &root, &resolver, &options, &sink, &thread_stop))
            .map_err(|e| CoreError::Watch(e.to_string()))?;

        Ok(Self { watcher: Some(watcher), stop })
    }
}

fn debounce_loop<F: Fn(Vec<WatchEvent>)>(
    rx: &mpsc::Receiver<Event>,
    root: &Path,
    resolver: &PathResolver,
    options: &WatchOptions,
    sink: &F,
    stop: &AtomicBool,
) {
    while let Ok(first) = rx.recv() {
        let started = Instant::now();
        let mut batch = vec![first];
        let mut disconnected = false;
        loop {
            match rx.recv_timeout(options.debounce) {
                Ok(ev) => {
                    batch.push(ev);
                    if started.elapsed() >= options.max_delay {
                        break;
                    }
                }
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    disconnected = true;
                    break;
                }
            }
        }
        if stop.load(Ordering::SeqCst) {
            return;
        }
        let events = classify(&batch, root, resolver);
        if !events.is_empty() && catch_unwind(AssertUnwindSafe(|| sink(events))).is_err() {
            // Le sink a paniqué : on continue de surveiller.
        }
        if disconnected || stop.load(Ordering::SeqCst) {
            return;
        }
    }
}

fn is_md(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("md"))
}

fn rel_string(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    Some(
        rel.components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/"),
    )
}

/// Transforme un lot brut en événements typés dédoublonnés.
fn classify(batch: &[Event], root: &Path, resolver: &PathResolver) -> Vec<WatchEvent> {
    let mut out = BTreeSet::new();
    for ev in batch {
        for path in &ev.paths {
            let Some(rel) = rel_string(root, path) else { continue };
            let content_change = matches!(
                ev.kind,
                EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Any | ModifyKind::Metadata(_) | ModifyKind::Other)
            );
            if path.is_dir() {
                // Un dossier "modifié" = son contenu a bougé ; les fichiers concernés
                // émettent leurs propres événements.
                if !content_change {
                    out.insert(WatchEvent::TreeChanged);
                }
                continue;
            }
            if !is_md(path) {
                // Suppression/renommage d'un chemin sans extension : peut-être un dossier.
                if path.extension().is_none() && !content_change {
                    out.insert(WatchEvent::TreeChanged);
                }
                continue;
            }
            let id = resolver(&rel);
            let exists = path.is_file();
            let renamed_onto_known = matches!(ev.kind, EventKind::Modify(ModifyKind::Name(_))) && exists && id.is_some();
            if (content_change && exists && id.is_some()) || renamed_onto_known {
                out.insert(WatchEvent::PageChanged { id, path: rel });
            } else if !content_change || exists {
                out.insert(WatchEvent::TreeChanged);
            }
        }
    }
    out.into_iter().collect()
}

impl FsPageStore {
    /// Surveille le workspace de ce store. Les écritures du store sont ignorées ;
    /// les ids des pages modifiées sont résolus via le cache du store.
    pub fn watch<F>(self: &Arc<Self>, options: WatchOptions, sink: F) -> Result<WorkspaceWatcher>
    where
        F: Fn(Vec<WatchEvent>) + Send + 'static,
    {
        let weak: Weak<FsPageStore> = Arc::downgrade(self);
        let resolver: PathResolver = Box::new(move |rel: &str| {
            weak.upgrade().and_then(|s| s.id_for_path(rel).ok().flatten())
        });
        WorkspaceWatcher::start(self.root().to_path_buf(), self.self_write_tracker(), resolver, options, sink)
    }
}
