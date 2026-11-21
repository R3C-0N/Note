//! Tests du watcher, tolérants au timing : on attend jusqu'à un délai max
//! l'événement attendu, et on vérifie l'absence d'événement sur une fenêtre.

use std::fs;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use note_core::{FsPageStore, PageStore, WatchEvent, WatchOptions, init_workspace};

fn options() -> WatchOptions {
    WatchOptions { debounce: Duration::from_millis(150), max_delay: Duration::from_secs(1) }
}

fn wait_for(rx: &Receiver<Vec<WatchEvent>>, timeout: Duration, pred: impl Fn(&WatchEvent) -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while let Some(left) = deadline.checked_duration_since(Instant::now()) {
        match rx.recv_timeout(left) {
            Ok(batch) => {
                if batch.iter().any(&pred) {
                    return true;
                }
            }
            Err(_) => return false,
        }
    }
    false
}

fn drain(rx: &Receiver<Vec<WatchEvent>>, window: Duration) -> Vec<WatchEvent> {
    let deadline = Instant::now() + window;
    let mut all = Vec::new();
    while let Some(left) = deadline.checked_duration_since(Instant::now()) {
        match rx.recv_timeout(left) {
            Ok(batch) => all.extend(batch),
            Err(mpsc::RecvTimeoutError::Timeout) => break,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    all
}

#[test]
fn external_changes_are_reported_and_own_writes_ignored() {
    let dir = tempfile::tempdir().unwrap();
    init_workspace(dir.path(), "W").unwrap();
    let store = Arc::new(FsPageStore::open(dir.path()).unwrap());
    let folder = store.create_page(None, "Dossier", true).unwrap();
    let page = store.create_page(Some(folder.meta.id), "Page", false).unwrap();

    let (tx, rx) = mpsc::channel();
    let watcher = store
        .watch(options(), move |batch| {
            let _ = tx.send(batch);
        })
        .unwrap();
    // Laisse le watcher s'armer et purge d'éventuels restes.
    drain(&rx, Duration::from_millis(400));

    // 1. Écritures internes : aucune notification.
    store.update_content(page.meta.id, "interne").unwrap();
    let other = store.create_page(None, "Interne", false).unwrap();
    store.rename(other.meta.id, "Interne renommée").unwrap();
    store.move_page(other.meta.id, Some(folder.meta.id), 0).unwrap();
    store.toggle_favorite(page.meta.id).unwrap();
    store.rename(folder.meta.id, "Dossier 2").unwrap();
    let noise = drain(&rx, Duration::from_millis(1200));
    assert!(noise.is_empty(), "écritures internes remontées : {noise:?}");

    // 2. Modification externe du contenu d'une page connue : PageChanged avec id.
    let path = dir.path().join("Dossier 2").join("Page.md");
    let text = fs::read_to_string(&path).unwrap();
    fs::write(&path, text + "\nmodif externe").unwrap();
    let got = wait_for(&rx, Duration::from_secs(5), |e| {
        matches!(e, WatchEvent::PageChanged { id: Some(id), path } if *id == page.meta.id && path == "Dossier 2/Page.md")
    });
    assert!(got, "PageChanged non reçu");
    assert_eq!(store.refresh_path("Dossier 2/Page.md").unwrap(), Some(page.meta.id));
    assert!(store.get_page(page.meta.id).unwrap().content.ends_with("modif externe"));

    // 3. Nouveau fichier externe : TreeChanged.
    drain(&rx, Duration::from_millis(300));
    fs::write(dir.path().join("Externe.md"), "salut").unwrap();
    assert!(wait_for(&rx, Duration::from_secs(5), |e| *e == WatchEvent::TreeChanged), "TreeChanged non reçu (création)");

    // 4. Suppression externe : TreeChanged.
    drain(&rx, Duration::from_millis(300));
    fs::remove_file(dir.path().join("Externe.md")).unwrap();
    assert!(wait_for(&rx, Duration::from_secs(5), |e| *e == WatchEvent::TreeChanged), "TreeChanged non reçu (suppression)");

    // 5. Les fichiers de .note sont ignorés (favoris, commentaires, récents).
    drain(&rx, Duration::from_millis(300));
    store.add_comment_thread(page.meta.id, note_core::CommentAnchor::default(), "c", None).unwrap();
    store.mark_opened(page.meta.id).unwrap();
    fs::write(dir.path().join(".note").join("favorites.json"), "[]").unwrap();
    fs::write(dir.path().join(".note").join("comments").join("externe.json"), "[]").unwrap();
    let noise = drain(&rx, Duration::from_millis(800));
    assert!(noise.is_empty(), ".note remonté : {noise:?}");

    drop(watcher);
}

#[test]
fn watch_event_serializes_for_front() {
    let ev = WatchEvent::PageChanged { id: None, path: "a/b.md".into() };
    assert_eq!(serde_json::to_string(&ev).unwrap(), r#"{"type":"pageChanged","id":null,"path":"a/b.md"}"#);
    assert_eq!(serde_json::to_string(&WatchEvent::TreeChanged).unwrap(), r#"{"type":"treeChanged"}"#);
}

/// A3 : une modification externe juste après une écriture du store n'est pas
/// confondue avec elle (empreinte taille + date).
#[test]
fn a3_external_edit_right_after_internal_write_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    init_workspace(dir.path(), "W").unwrap();
    let store = Arc::new(FsPageStore::open(dir.path()).unwrap());
    let page = store.create_page(None, "Page", false).unwrap();
    let (tx, rx) = mpsc::channel();
    let _w = store
        .watch(options(), move |b| {
            let _ = tx.send(b);
        })
        .unwrap();
    drain(&rx, Duration::from_millis(400));
    store.update_content(page.meta.id, "interne").unwrap();
    std::thread::sleep(Duration::from_millis(50));
    let path = dir.path().join("Page.md");
    let text = fs::read_to_string(&path).unwrap();
    fs::write(&path, text + "\nexterne, bien plus longue").unwrap();
    let got = wait_for(&rx, Duration::from_secs(5), |e| {
        matches!(e, WatchEvent::PageChanged { id: Some(id), .. } if *id == page.meta.id)
    });
    assert!(got, "modification externe masquée par l'écriture interne");
}

/// S4 : `drop` ne bloque pas même si le sink attend un verrou tenu par l'appelant ;
/// un panic dans le sink n'arrête pas la surveillance.
#[test]
fn s4_drop_does_not_deadlock_and_sink_panic_is_contained() {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(FsPageStore::open(dir.path()).unwrap());

    // Panic contenu.
    let calls = Arc::new(AtomicUsize::new(0));
    let (tx, rx) = mpsc::channel();
    let c = Arc::clone(&calls);
    let w = store
        .watch(options(), move |b| {
            if c.fetch_add(1, Ordering::SeqCst) == 0 {
                panic!("sink en panique (attendu par le test)");
            }
            let _ = tx.send(b);
        })
        .unwrap();
    std::thread::sleep(Duration::from_millis(300));
    fs::write(dir.path().join("Un.md"), "1").unwrap();
    std::thread::sleep(Duration::from_millis(800));
    fs::write(dir.path().join("Deux.md"), "2").unwrap();
    assert!(wait_for(&rx, Duration::from_secs(5), |e| *e == WatchEvent::TreeChanged), "watcher arrêté par le panic");
    drop(w);

    // Sink bloqué sur un verrou tenu pendant le drop.
    let lock = Arc::new(Mutex::new(()));
    let sink_lock = Arc::clone(&lock);
    let w = store
        .watch(options(), move |_| {
            let _g = sink_lock.lock().unwrap();
        })
        .unwrap();
    std::thread::sleep(Duration::from_millis(300));
    let guard = lock.lock().unwrap();
    fs::write(dir.path().join("Trois.md"), "3").unwrap();
    std::thread::sleep(Duration::from_millis(800)); // le sink attend maintenant le verrou
    let started = Instant::now();
    drop(w);
    assert!(started.elapsed() < Duration::from_secs(1), "drop bloquant");
    drop(guard);
}

fn set_readonly(path: &std::path::Path, ro: bool) {
    let mut perms = fs::metadata(path).unwrap().permissions();
    perms.set_readonly(ro);
    fs::set_permissions(path, perms).unwrap();
}

/// Séquence E2E « Mixeur » : attribut lecture seule, puis écriture, puis suppression
/// externe juste après. La suppression doit produire `TreeChanged` (et le store,
/// rechargé, ne plus connaître la page).
#[test]
fn w1_external_delete_after_readonly_toggle_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    init_workspace(dir.path(), "W").unwrap();
    let store = Arc::new(FsPageStore::open(dir.path()).unwrap());
    let page = store.create_page(None, "Mixeur", false).unwrap();
    let path = dir.path().join("Mixeur.md");

    let (tx, rx) = mpsc::channel();
    let _watcher = store.watch(options(), move |batch| { let _ = tx.send(batch); }).unwrap();
    drain(&rx, Duration::from_millis(3500)); // marques d'auto-écriture expirées

    set_readonly(&path, true);
    std::thread::sleep(Duration::from_millis(50));
    set_readonly(&path, false);
    fs::remove_file(&path).unwrap();

    let got = wait_for(&rx, Duration::from_secs(5), |e| matches!(e, WatchEvent::TreeChanged));
    assert!(got, "TreeChanged non reçu après suppression externe");
    store.reload().unwrap();
    assert!(store.get_page(page.meta.id).is_err());
}

/// Même séquence, mais l'app tente d'écrire pendant que le fichier est en lecture
/// seule (écriture refusée) : l'échec ne doit pas masquer la suppression externe
/// qui suit (elle n'est pas une écriture du store).
#[test]
fn w2_failed_write_does_not_hide_following_external_delete() {
    let dir = tempfile::tempdir().unwrap();
    init_workspace(dir.path(), "W").unwrap();
    let store = Arc::new(FsPageStore::open(dir.path()).unwrap());
    let page = store.create_page(None, "Mixeur", false).unwrap();
    let path = dir.path().join("Mixeur.md");

    let (tx, rx) = mpsc::channel();
    let _watcher = store.watch(options(), move |batch| { let _ = tx.send(batch); }).unwrap();
    drain(&rx, Duration::from_millis(3500));

    set_readonly(&path, true);
    let refused = store.update_content(page.meta.id, "frappe pendant lecture seule");
    set_readonly(&path, false);
    fs::remove_file(&path).unwrap();
    // Sous Unix, renommer sur un fichier en lecture seule est permis : seul Windows
    // refuse l'écriture. Le test reste pertinent dans les deux cas.
    eprintln!("écriture pendant lecture seule : {refused:?}");

    let got = wait_for(&rx, Duration::from_secs(5), |e| matches!(e, WatchEvent::TreeChanged));
    assert!(got, "TreeChanged non reçu : suppression externe filtrée comme auto-écriture");
}
