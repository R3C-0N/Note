//! Surveillance du dossier du workspace (via `notify`), avec débounce simple et
//! filtrage des écritures faites par le store lui-même.
//!
//! Les événements sont livrés par lots à un callback, depuis un thread dédié.
//! Le consommateur (couche Tauri) réagit typiquement ainsi :
//! `TreeChanged` → `store.reload()` puis rafraîchir l'arbre ;
//! `PageChanged` → `store.refresh_path(path)` puis recharger l'éditeur.

use std::collections::BTreeSet;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::attachment::{has_reserved_attributes, is_hidden_dir_name, is_hidden_file_name};
use crate::dotnote::NOTE_DIR;
use crate::error::{CoreError, Result};
use crate::fsutil::SelfWriteTracker;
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
    let Ok(rel) = path.strip_prefix(root) else {
        return true;
    };
    let mut comps = rel.components();
    let Some(first) = comps.next() else {
        return true;
    };
    if first.as_os_str().eq_ignore_ascii_case(NOTE_DIR) {
        return true;
    }
    // Mêmes prédicats que le scanner (décision 26). Composants de **dossier**
    // (tous sauf le dernier) : `is_hidden_dir_name` (cachés, `~$x`, `~x.tmp`,
    // `desktop.ini`…, techniques `node_modules`, `target`, `bin`, `obj`), à tout
    // niveau : non scannés, donc aucun rechargement pour ce qui s'y passe.
    let names: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    let Some((last, dirs)) = names.split_last() else {
        return true;
    };
    if dirs.iter().any(|d| is_hidden_dir_name(d)) {
        return true;
    }
    // Dernier composant, fichier **ou** dossier (inconnu une fois supprimé) :
    // `is_hidden_file_name`, commun aux deux. Un fichier `bin` reste donc une
    // pièce jointe ; un dossier technique existant est reconnu par son type
    // (supprimé, il donne un rechargement sans effet visible).
    if is_hidden_file_name(last) {
        return true;
    }
    if is_hidden_dir_name(last) && std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()) {
        return true;
    }
    // Autre fichier à attribut caché ou système : non affiché. Testable seulement
    // s'il existe encore (sa suppression donne un rechargement sans effet visible).
    if std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && has_reserved_attributes(&m)) {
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

        Ok(Self {
            watcher: Some(watcher),
            stop,
        })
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
    path.extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("md"))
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
            let Some(rel) = rel_string(root, path) else {
                continue;
            };
            let content_change = matches!(
                ev.kind,
                EventKind::Modify(
                    ModifyKind::Data(_)
                        | ModifyKind::Any
                        | ModifyKind::Metadata(_)
                        | ModifyKind::Other
                )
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
                // Pièce jointe (ou dossier supprimé, chemin sans extension) : ajout,
                // suppression ou renommage ⇒ arbre ; modification du contenu ⇒ rien
                // (l'arbre n'en montre rien). Noms réservés filtrés par `is_ignored`.
                if !content_change {
                    out.insert(WatchEvent::TreeChanged);
                }
                continue;
            }
            let id = resolver(&rel);
            let exists = path.is_file();
            let renamed_onto_known =
                matches!(ev.kind, EventKind::Modify(ModifyKind::Name(_))) && exists && id.is_some();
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
            weak.upgrade()
                .and_then(|s| s.id_for_path(rel).ok().flatten())
        });
        WorkspaceWatcher::start(
            self.root().to_path_buf(),
            self.self_write_tracker(),
            resolver,
            options,
            sink,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, DataChange, RemoveKind, RenameMode};

    fn ev(kind: EventKind, path: &Path) -> Event {
        Event::new(kind).add_path(path.to_path_buf())
    }

    fn run(root: &Path, events: &[Event]) -> Vec<WatchEvent> {
        let tracker = SelfWriteTracker::new(Duration::from_secs(3));
        let kept: Vec<Event> = events
            .iter()
            .cloned()
            .filter_map(|mut e| {
                e.paths.retain(|p| !is_ignored(root, p, &tracker));
                (!e.paths.is_empty()).then_some(e)
            })
            .collect();
        let resolver: PathResolver = Box::new(|_| None);
        classify(&kept, root, &resolver)
    }

    #[test]
    fn attachments_change_the_tree_but_not_on_content_edits() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let png = root.join("photo.png");
        std::fs::write(&png, [1u8]).unwrap();
        assert_eq!(
            run(root, &[ev(EventKind::Create(CreateKind::File), &png)]),
            [WatchEvent::TreeChanged]
        );
        assert_eq!(
            run(
                root,
                &[ev(
                    EventKind::Modify(ModifyKind::Name(RenameMode::To)),
                    &png
                )]
            ),
            [WatchEvent::TreeChanged]
        );
        assert!(
            run(
                root,
                &[ev(
                    EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                    &png
                )]
            )
            .is_empty()
        );
        assert!(run(root, &[ev(EventKind::Modify(ModifyKind::Any), &png)]).is_empty());
        std::fs::remove_file(&png).unwrap();
        assert_eq!(
            run(root, &[ev(EventKind::Remove(RemoveKind::File), &png)]),
            [WatchEvent::TreeChanged]
        );
    }

    #[test]
    fn reserved_names_are_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for name in [".~note-abc.tmp", ".cache", "~$Rapport.docx", "~WRD0001.tmp"] {
            let p = root.join(name);
            std::fs::write(&p, [1u8]).unwrap();
            for kind in [
                EventKind::Create(CreateKind::File),
                EventKind::Remove(RemoveKind::File),
            ] {
                assert!(run(root, &[ev(kind, &p)]).is_empty(), "{name} {kind:?}");
            }
        }
    }

    /// Dossiers techniques : rien sous eux (ni eux-mêmes) ne recharge l'arbre.
    #[test]
    fn technical_dirs_are_ignored_at_any_depth() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for d in [
            "node_modules/pkg",
            "Projet/BIN",
            "Projet/obj/Debug",
            "target/release",
        ] {
            std::fs::create_dir_all(root.join(d)).unwrap();
            let f = root.join(d).join("x.png");
            std::fs::write(&f, [1u8]).unwrap();
            for kind in [
                EventKind::Create(CreateKind::File),
                EventKind::Remove(RemoveKind::File),
            ] {
                assert!(run(root, &[ev(kind, &f)]).is_empty(), "{d} {kind:?}");
            }
            assert!(
                run(
                    root,
                    &[ev(EventKind::Create(CreateKind::Folder), &root.join(d))]
                )
                .is_empty(),
                "{d}"
            );
        }
        assert!(
            run(
                root,
                &[ev(
                    EventKind::Remove(RemoveKind::Folder),
                    &root.join("node_modules")
                )]
            )
            .is_empty()
        );
        // Nom voisin : dossier ordinaire.
        let p = root.join("binaires").join("a.png");
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, [1u8]).unwrap();
        assert_eq!(
            run(root, &[ev(EventKind::Create(CreateKind::File), &p)]),
            [WatchEvent::TreeChanged]
        );
    }

    /// Décision 26 : `desktop.ini`, `Thumbs.db`, `ehthumbs.db` ignorés par leur
    /// nom seul (sans attribut, et une fois supprimés ou renommés).
    #[test]
    fn shell_metadata_files_are_ignored_by_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for name in ["desktop.ini", "Thumbs.db", "EHTHUMBS.DB", "~WRD0002.tmp"] {
            let p = root.join(name);
            // Fichier absent : l'attribut n'est pas lisible, seul le nom compte.
            for kind in [
                EventKind::Remove(RemoveKind::File),
                EventKind::Modify(ModifyKind::Name(RenameMode::From)),
                EventKind::Modify(ModifyKind::Name(RenameMode::Any)),
            ] {
                assert!(run(root, &[ev(kind, &p)]).is_empty(), "{name} {kind:?}");
            }
            std::fs::write(&p, [1u8]).unwrap();
            assert!(
                run(root, &[ev(EventKind::Create(CreateKind::File), &p)]).is_empty(),
                "{name} création"
            );
        }
        // Un nom voisin reste une pièce jointe.
        let p = root.join("thumbs.db.png");
        assert_eq!(
            run(root, &[ev(EventKind::Remove(RemoveKind::File), &p)]),
            [WatchEvent::TreeChanged]
        );
    }

    #[cfg(windows)]
    #[test]
    fn hidden_or_system_files_are_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let ini = root.join("desktop.ini");
        std::fs::write(&ini, "[.ShellClassInfo]").unwrap();
        let st = std::process::Command::new("attrib")
            .args(["+h", "+s"])
            .arg(&ini)
            .status()
            .unwrap();
        assert!(st.success());
        assert!(run(root, &[ev(EventKind::Create(CreateKind::File), &ini)]).is_empty());
    }
}
