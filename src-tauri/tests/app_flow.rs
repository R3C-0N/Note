//! Tests sans fenêtre de la couche application : registre, changement de
//! workspace, flux complet sur un workspace temporaire, liens, commentaires,
//! session, relais du watcher, et non-régressions de la relecture.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use note_app_lib::config::{SessionState, Settings, TabGroupState, TabState, Theme};
use note_app_lib::dto::CommentAnchor;
use note_app_lib::error::ErrorKind;
use note_app_lib::events::{
    AppEvent, CollectingSink, EventSink, PageChanged, StoreWarning, TreeChanged,
};
use note_app_lib::state::AppCore;
use note_core::WatchOptions;
use uuid::Uuid;

struct Env {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    cfg: PathBuf,
    sink: Arc<CollectingSink>,
    core: Arc<AppCore>,
}

fn fast_watch() -> WatchOptions {
    WatchOptions {
        debounce: Duration::from_millis(100),
        max_delay: Duration::from_millis(500),
    }
}

fn env() -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("workspaces");
    let cfg = tmp.path().join("config");
    std::fs::create_dir_all(&root).unwrap();
    let sink = Arc::new(CollectingSink::default());
    let core = Arc::new(AppCore::with_watch_options(
        &cfg,
        sink.clone(),
        fast_watch(),
    ));
    Env {
        _tmp: tmp,
        root,
        cfg,
        sink,
        core,
    }
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

impl Env {
    /// Crée et active un workspace `name` sous `root`.
    fn open(&self, name: &str) -> Uuid {
        let ws = self
            .core
            .create_workspace(&s(&self.root.join(name)), name)
            .unwrap();
        self.core.set_active_workspace(ws.id).unwrap();
        ws.id
    }

    /// Rend `workspaces.json` impossible à écrire (remplacé par un dossier).
    fn break_registry_file(&self) {
        let f = self.cfg.join("workspaces.json");
        let _ = std::fs::remove_file(&f);
        std::fs::create_dir_all(f.join("bloque")).unwrap();
    }
}

/// Attend qu'un événement vérifie `pred` (le watcher livre depuis son thread).
fn wait_for(sink: &CollectingSink, timeout: Duration, pred: impl Fn(&AppEvent) -> bool) -> bool {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if sink.snapshot().iter().any(&pred) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

fn titles(nodes: &[note_app_lib::dto::TreeNode]) -> Vec<String> {
    nodes.iter().map(|n| n.meta.title.clone()).collect()
}

fn warnings(events: &[AppEvent]) -> Vec<StoreWarning> {
    events
        .iter()
        .filter_map(|ev| {
            if let AppEvent::StoreWarning(w) = ev {
                Some(w.clone())
            } else {
                None
            }
        })
        .collect()
}

fn event_workspace(ev: &AppEvent) -> Option<Uuid> {
    match ev {
        AppEvent::WorkspaceChanged(w) => w.workspace.as_ref().map(|w| w.id),
        AppEvent::WorkspaceUpdated(w) => Some(w.workspace.id),
        AppEvent::TreeChanged(t) => Some(t.workspace_id),
        AppEvent::PageChanged(p) => Some(p.workspace_id),
        AppEvent::PagesRewritten(p) => Some(p.workspace_id),
        AppEvent::StoreWarning(w) => w.workspace_id,
        AppEvent::ImportProgress(p) => Some(p.workspace_id),
        AppEvent::AiStream(a) => Some(a.workspace_id),
        AppEvent::UpdateProgress(_)
        | AppEvent::AiSetupDone(_)
        | AppEvent::FileOpened(_)
        | AppEvent::FileChanged(_)
        | AppEvent::FilesNotice(_) => None,
        AppEvent::OpenPageRequested(o) => Some(o.workspace_id),
    }
}

#[test]
fn registry_add_create_rename_remove_and_missing_folder() {
    let e = env();
    // Pas de workspace actif au départ.
    assert_eq!(e.core.get_active_workspace().unwrap(), None);
    assert_eq!(
        e.core.tree(Uuid::new_v4()).unwrap_err().kind,
        ErrorKind::NoActiveWorkspace
    );

    // Dossier existant sans `.note/workspace.json` : id rendu stable.
    let plain = e.root.join("Perso");
    std::fs::create_dir_all(&plain).unwrap();
    std::fs::write(plain.join("Hello.md"), "Bonjour").unwrap();
    let a = e.core.add_existing_workspace(&s(&plain)).unwrap();
    assert_eq!(a.name, "Perso");
    assert!(!a.active && !a.missing);
    assert!(
        !a.root.starts_with(r"\\?\"),
        "chemin stocké sans préfixe verbatim : {}",
        a.root
    );
    assert_eq!(note_core::read_workspace(&plain).unwrap().id, a.id);
    // Ré-ajout (même dossier, casse différente) : même entrée.
    let again = e
        .core
        .add_existing_workspace(&a.root.to_uppercase())
        .unwrap();
    assert_eq!(again.id, a.id);
    assert_eq!(e.core.list_workspaces().unwrap().len(), 1);

    // Ajout d'un dossier inexistant : erreur typée.
    let err = e
        .core
        .add_existing_workspace(&s(&e.root.join("nope")))
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::WorkspaceMissing);

    // Création (dossier créé au besoin).
    let b = e
        .core
        .create_workspace(&s(&e.root.join("Travail/Notes")), "Travail")
        .unwrap();
    assert_eq!(b.name, "Travail");
    assert!(note_core::is_workspace(&e.root.join("Travail/Notes")));

    // Activation + persistance du registre.
    let info = e.core.set_active_workspace(a.id).unwrap();
    assert!(info.active);
    assert!(
        matches!(e.sink.take().as_slice(), [AppEvent::WorkspaceChanged(w)] if w.workspace.as_ref().unwrap().id == a.id)
    );
    let reloaded =
        AppCore::with_watch_options(&e.cfg, Arc::new(CollectingSink::default()), fast_watch());
    assert_eq!(reloaded.list_workspaces().unwrap().len(), 2);
    assert_eq!(
        reloaded.get_active_workspace().unwrap().unwrap().id,
        a.id,
        "workspace actif rouvert paresseusement"
    );
    reloaded.shutdown();
    drop(reloaded);

    // Renommage / icône : registre + workspace.json.
    let r = e.core.rename_workspace(a.id, "  Perso 2 ").unwrap();
    assert_eq!(r.name, "Perso 2");
    assert_eq!(note_core::read_workspace(&plain).unwrap().name, "Perso 2");
    let r = e.core.set_workspace_icon(a.id, "📓").unwrap();
    assert_eq!(note_core::read_workspace(&plain).unwrap().icon, "📓");
    assert_eq!(r.icon, "📓");
    assert_eq!(
        e.core.rename_workspace(a.id, " ").unwrap_err().kind,
        ErrorKind::InvalidInput
    );
    assert_eq!(
        e.core
            .rename_workspace(Uuid::new_v4(), "x")
            .unwrap_err()
            .kind,
        ErrorKind::UnknownWorkspace
    );
    e.sink.take();

    // Dossier disparu : signalé, pas de crash ; l'actif reste en place.
    std::fs::rename(e.root.join("Travail"), e.root.join("Travail-déplacé")).unwrap();
    let list = e.core.list_workspaces().unwrap();
    assert!(list.iter().find(|w| w.id == b.id).unwrap().missing);
    assert_eq!(
        e.core.set_active_workspace(b.id).unwrap_err().kind,
        ErrorKind::WorkspaceMissing
    );
    assert_eq!(e.core.get_active_workspace().unwrap().unwrap().id, a.id);
    // Ré-ajout depuis le nouvel emplacement : l'entrée suit le dossier.
    let moved = e
        .core
        .add_existing_workspace(&s(&e.root.join("Travail-déplacé/Notes")))
        .unwrap();
    assert_eq!(moved.id, b.id);
    assert!(!moved.missing);

    // Retrait de l'actif : plus d'actif, dossier intact.
    e.core.remove_workspace(a.id).unwrap();
    assert!(plain.join("Hello.md").is_file());
    assert_eq!(e.core.get_active_workspace().unwrap(), None);
    assert!(
        e.sink
            .take()
            .iter()
            .any(|ev| matches!(ev, AppEvent::WorkspaceChanged(w) if w.workspace.is_none()))
    );
    assert_eq!(e.core.list_workspaces().unwrap().len(), 1);
}

#[test]
fn switching_workspace_closes_previous_and_isolates_data() {
    let e = env();
    let a = e
        .core
        .create_workspace(&s(&e.root.join("A")), "A")
        .unwrap()
        .id;
    let b = e
        .core
        .create_workspace(&s(&e.root.join("B")), "B")
        .unwrap()
        .id;
    e.core.set_active_workspace(a).unwrap();
    e.core.create_page(a, None, "Seulement dans A").unwrap();
    assert_eq!(e.core.search(a, "seulement", None).unwrap().len(), 1);

    e.core.set_active_workspace(b).unwrap();
    assert!(e.core.tree(b).unwrap().is_empty());
    assert!(e.core.search(b, "seulement", None).unwrap().is_empty());

    // Retour sur A : l'index tantivy a été libéré puis rouvert (pas de verrou résiduel).
    e.core.set_active_workspace(a).unwrap();
    assert_eq!(e.core.search(a, "seulement", None).unwrap().len(), 1);
    let changes: Vec<_> = e
        .sink
        .take()
        .into_iter()
        .filter_map(|ev| match ev {
            AppEvent::WorkspaceChanged(w) => w.workspace.map(|w| w.id),
            _ => None,
        })
        .collect();
    assert_eq!(changes, vec![a, b, a]);
}

/// Non-régression B1 : une commande partie pour A ne s'applique jamais à B.
#[test]
fn commands_for_a_previous_workspace_are_rejected() {
    let e = env();
    let a = e.open("A");
    let b = e
        .core
        .create_workspace(&s(&e.root.join("B")), "B")
        .unwrap()
        .id;
    let pa = e.core.create_page(a, None, "Pa").unwrap().meta.id;
    e.core.set_active_workspace(b).unwrap();

    for err in [
        e.core
            .create_page(a, None, "Fantôme")
            .map(|_| ())
            .unwrap_err(),
        e.core
            .create_folder(a, None, "Fantôme")
            .map(|_| ())
            .unwrap_err(),
        e.core.create_quick_note(a, None).map(|_| ()).unwrap_err(),
        e.core.reorder(a, None, &[]).unwrap_err(),
        e.core.tree(a).map(|_| ()).unwrap_err(),
        e.core.get_page(a, pa).map(|_| ()).unwrap_err(),
        e.core.search(a, "x", None).map(|_| ()).unwrap_err(),
        e.core.get_session(a).map(|_| ()).unwrap_err(),
    ] {
        assert_eq!(err.kind, ErrorKind::WorkspaceChanged, "{err:?}");
    }
    assert!(e.core.tree(b).unwrap().is_empty(), "rien créé dans B");
    assert!(!e.root.join("B/Fantôme.md").exists());

    // set_session(A) pendant que B est actif : écrit la session de A, pas celle de B.
    let session = SessionState {
        last_page_id: Some(pa),
        ..SessionState::default()
    };
    e.core.set_session(a, session).unwrap();
    assert!(e.cfg.join("sessions").join(format!("{a}.json")).is_file());
    assert!(!e.cfg.join("sessions").join(format!("{b}.json")).exists());
    assert_eq!(e.core.get_session(b).unwrap(), SessionState::default());
    assert_eq!(
        e.core
            .set_session(Uuid::new_v4(), SessionState::default())
            .unwrap_err()
            .kind,
        ErrorKind::UnknownWorkspace
    );
    e.core.set_active_workspace(a).unwrap();
    assert_eq!(e.core.get_session(a).unwrap().last_page_id, Some(pa));
}

/// Non-régression B3 : chemins refusés avant toute écriture.
#[test]
fn invalid_workspace_paths_are_rejected() {
    let e = env();
    let cwd_note = std::env::current_dir().unwrap().join(".note");
    let cwd_had_note = cwd_note.exists();
    for bad in [
        "",
        "   ",
        "relatif",
        "relatif/dossier",
        r"C:\",
        r"C:\Windows",
        r"C:\Windows\Notes",
    ] {
        let err = e.core.create_workspace(bad, "x").unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidPath, "{bad:?} : {err:?}");
        let err = e.core.add_existing_workspace(bad).unwrap_err();
        assert!(
            matches!(
                err.kind,
                ErrorKind::InvalidPath | ErrorKind::WorkspaceMissing
            ),
            "{bad:?} : {err:?}"
        );
    }
    assert_eq!(
        cwd_note.exists(),
        cwd_had_note,
        "rien écrit dans le dossier courant"
    );
    if let Ok(profile) = std::env::var("USERPROFILE") {
        assert_eq!(
            e.core.add_existing_workspace(&profile).unwrap_err().kind,
            ErrorKind::InvalidPath
        );
    }
    assert!(!Path::new(r"C:\Windows\Notes").exists());

    // Imbrication : dans un workspace enregistré, ou en contenant un.
    let outer = e
        .core
        .create_workspace(&s(&e.root.join("Outer")), "Outer")
        .unwrap();
    let inner = e.root.join("Outer").join("Inner");
    assert_eq!(
        e.core
            .create_workspace(&s(&inner), "Inner")
            .unwrap_err()
            .kind,
        ErrorKind::InvalidPath
    );
    assert!(!inner.exists(), "validé avant de créer");
    std::fs::create_dir_all(&inner).unwrap();
    assert_eq!(
        e.core.add_existing_workspace(&s(&inner)).unwrap_err().kind,
        ErrorKind::InvalidPath
    );
    assert!(
        !inner.join(".note").exists(),
        "rien écrit dans le dossier refusé"
    );
    assert_eq!(
        e.core.add_existing_workspace(&s(&e.root)).unwrap_err().kind,
        ErrorKind::InvalidPath,
        "contient Outer"
    );
    assert!(!e.root.join(".note").exists());
    assert_eq!(e.core.list_workspaces().unwrap().len(), 1);
    // Un fichier n'est pas un dossier de workspace.
    std::fs::write(e.root.join("fichier.txt"), "x").unwrap();
    assert_eq!(
        e.core
            .create_workspace(&s(&e.root.join("fichier.txt")), "x")
            .unwrap_err()
            .kind,
        ErrorKind::InvalidPath
    );
    // Chemin stocké normalisé (sans `\\?\`).
    assert!(!outer.root.starts_with(r"\\?\"), "{}", outer.root);
}

/// Non-régression A8 : dossier déjà enregistré dont workspace.json a disparu.
#[test]
fn re_adding_registered_folder_keeps_registry_id() {
    let e = env();
    let dir = e.root.join("WS");
    let ws = e.core.create_workspace(&s(&dir), "WS").unwrap();
    std::fs::remove_file(dir.join(".note/workspace.json")).unwrap();
    let again = e.core.add_existing_workspace(&s(&dir)).unwrap();
    assert_eq!(again.id, ws.id);
    assert_eq!(
        note_core::read_workspace(&dir).unwrap().id,
        ws.id,
        "workspace.json réécrit avec l'id du registre"
    );
    assert_eq!(e.core.list_workspaces().unwrap().len(), 1);
}

/// Non-régression A1 : la sauvegarde du registre échoue après l'ouverture de B :
/// la bascule est conservée, `workspace-changed` puis `store-warning`.
#[test]
fn registry_save_failure_on_switch_keeps_memory_state_and_warns() {
    let e = env();
    let a = e.open("A");
    let b = e
        .core
        .create_workspace(&s(&e.root.join("B")), "B")
        .unwrap()
        .id;
    e.sink.take();
    e.break_registry_file();
    let info = e.core.set_active_workspace(b).unwrap();
    assert!(info.active);
    let events = e.sink.take();
    assert!(
        matches!(&events[0], AppEvent::WorkspaceChanged(w) if w.workspace.as_ref().unwrap().id == b),
        "{events:?}"
    );
    let w = warnings(&events);
    assert!(
        w.iter()
            .any(|w| w.messages.iter().any(|m| m.contains("non mémorisé"))),
        "{events:?}"
    );
    assert_eq!(e.core.get_active_workspace().unwrap().unwrap().id, b);
    assert!(e.core.tree(b).is_ok());
    assert_eq!(
        e.core.tree(a).unwrap_err().kind,
        ErrorKind::WorkspaceChanged
    );
}

/// Non-régression A4 : registre en mémoire inchangé si la sauvegarde échoue.
#[test]
fn registry_changes_are_applied_only_after_durable_save() {
    let e = env();
    let a = e.open("A");
    let before = e.core.list_workspaces().unwrap();
    let ws_json = e.root.join("A/.note/workspace.json");
    let ws_json_before = std::fs::read(&ws_json).unwrap();
    e.break_registry_file();
    assert_eq!(
        e.core.rename_workspace(a, "Nouveau").unwrap_err().kind,
        ErrorKind::Io
    );
    assert_eq!(
        e.core.list_workspaces().unwrap(),
        before,
        "renommage non appliqué en mémoire"
    );
    // R6 : workspace.json restauré à l'identique.
    assert_eq!(std::fs::read(&ws_json).unwrap(), ws_json_before);
    assert_eq!(
        note_core::read_workspace(&e.root.join("A")).unwrap().name,
        "A"
    );
    assert!(e.core.set_workspace_icon(a, "🧪").is_err());
    assert_eq!(std::fs::read(&ws_json).unwrap(), ws_json_before);
    assert!(e.core.create_workspace(&s(&e.root.join("C")), "C").is_err());
    assert_eq!(e.core.list_workspaces().unwrap().len(), 1);
    // Retrait impossible à sauver : l'actif reste ouvert et enregistré.
    assert!(e.core.remove_workspace(a).is_err());
    assert_eq!(e.core.list_workspaces().unwrap().len(), 1);
    assert_eq!(e.core.get_active_workspace().unwrap().unwrap().id, a);
    assert!(e.core.create_page(a, None, "Toujours là").is_ok());
}

/// Non-régression A2 : la bascule attend la commande en vol ; aucun événement
/// pour l'ancien workspace ensuite.
#[test]
fn switch_waits_for_in_flight_commands_and_silences_old_workspace() {
    let e = env();
    let a = e.open("A");
    let b = e
        .core
        .create_workspace(&s(&e.root.join("B")), "B")
        .unwrap()
        .id;
    std::thread::sleep(Duration::from_millis(300));
    e.sink.take();

    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let core = e.core.clone();
    let in_flight = std::thread::spawn(move || {
        core.with_active(a, |ws| {
            started_tx.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(400));
            // Toujours ouvert et intact pendant la commande.
            assert!(ws.indexer.as_ref().unwrap().search_hits("x", 1).is_ok());
            Ok(Instant::now())
        })
        .unwrap()
    });
    started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    e.core.set_active_workspace(b).unwrap();
    let switched_at = Instant::now();
    let command_done_at = in_flight.join().unwrap();
    assert!(
        command_done_at <= switched_at,
        "la bascule a attendu la fin de la commande"
    );

    // Modification disque dans l'ancien workspace : aucun événement relayé.
    std::fs::write(e.root.join("A/Externe.md"), "x").unwrap();
    std::thread::sleep(Duration::from_millis(900));
    let events = e.sink.take();
    assert!(
        events.iter().all(|ev| event_workspace(ev) != Some(a)),
        "{events:?}"
    );
    assert!(
        warnings(&events).is_empty(),
        "pas d'« indexeur arrêté » parasite : {events:?}"
    );
}

#[test]
fn full_page_flow_on_temp_workspace() {
    let e = env();
    let ws = e.open("WS");
    e.sink.take();

    let folder = e.core.create_folder(ws, None, "Projets").unwrap();
    assert!(folder.meta.is_folder);
    let page = e
        .core
        .create_page(ws, Some(folder.meta.id), "Idées")
        .unwrap();
    let other = e.core.create_page(ws, None, "Courses").unwrap();
    e.core
        .update_content(ws, page.meta.id, "Une recette de crêpes sucrées")
        .unwrap();
    assert!(
        e.sink
            .take()
            .iter()
            .filter(|ev| matches!(
                ev,
                AppEvent::TreeChanged(TreeChanged {
                    external: false,
                    ..
                })
            ))
            .count()
            >= 3
    );

    let tree = e.core.tree(ws).unwrap();
    assert_eq!(titles(&tree), vec!["Projets", "Courses"]);
    assert_eq!(tree[0].child_count, 1);
    assert_eq!(titles(&tree[0].children), vec!["Idées"]);

    // Recherche tantivy (accents ignorés, préfixe) avec plages UTF-16.
    let hits = e.core.search(ws, "crepe", Some(10)).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, page.meta.id);
    assert!(!hits[0].highlights.is_empty());
    let h = hits[0].highlights[0];
    let utf16: Vec<u16> = hits[0].snippet.encode_utf16().collect();
    let marked = String::from_utf16(&utf16[h.start as usize..h.end as usize]).unwrap();
    assert_eq!(marked.to_lowercase(), "crêpes");

    // Renommage, icône, déplacement, réordonnancement.
    let renamed = e.core.rename_page(ws, page.meta.id, "Idées 2026").unwrap();
    assert_eq!(renamed.title, "Idées 2026");
    assert!(e.root.join("WS/Projets/Idées 2026.md").is_file());
    assert_eq!(
        e.core.update_icon(ws, other.meta.id, "🛒").unwrap().icon,
        "🛒"
    );
    let moved = e
        .core
        .move_page(ws, other.meta.id, Some(folder.meta.id), 0)
        .unwrap();
    assert_eq!(moved.parent_id, Some(folder.meta.id));
    assert!(e.root.join("WS/Projets/Courses.md").is_file());
    e.core
        .reorder(ws, Some(folder.meta.id), &[page.meta.id, other.meta.id])
        .unwrap();
    assert_eq!(
        titles(&e.core.tree(ws).unwrap()[0].children),
        vec!["Idées 2026", "Courses"]
    );
    assert_eq!(
        e.core
            .move_page(ws, folder.meta.id, Some(folder.meta.id), 0)
            .unwrap_err()
            .kind,
        ErrorKind::InvalidMove
    );
    assert_eq!(
        e.core
            .create_page(ws, Some(other.meta.id), "x")
            .unwrap_err()
            .kind,
        ErrorKind::NotAFolder
    );

    // Favoris.
    assert!(e.core.toggle_favorite(ws, other.meta.id).unwrap());
    assert_eq!(
        e.core
            .favorites(ws)
            .unwrap()
            .iter()
            .map(|m| m.id)
            .collect::<Vec<_>>(),
        vec![other.meta.id]
    );
    assert!(e.core.get_page(ws, other.meta.id).unwrap().meta.is_favorite);

    // L'index tantivy vit dans .note/search-index et n'apparaît pas dans l'arbre.
    assert!(e.root.join("WS/.note/search-index").is_dir());
    let all: Vec<String> = e
        .core
        .tree(ws)
        .unwrap()
        .iter()
        .flat_map(|n| {
            std::iter::once(n.meta.relative_path.clone())
                .chain(n.children.iter().map(|c| c.meta.relative_path.clone()))
        })
        .collect();
    assert!(all.iter().all(|p| !p.contains("search-index")), "{all:?}");

    // Recherche après renommage + déplacement : l'index suit.
    assert_eq!(
        e.core.search(ws, "crepe", None).unwrap()[0].relative_path,
        "Projets/Idées 2026.md"
    );

    // Récents.
    e.core.mark_opened(ws, other.meta.id).unwrap();
    assert_eq!(
        e.core.recent(ws, Some(1)).unwrap()[0].meta.id,
        other.meta.id
    );

    // Aperçu de suppression : le dossier, ses 2 pages, et une pièce jointe.
    // Lot 1a : une fois relue par le watcher, photo.png est une pièce jointe
    // affichée (noeud supprimé, `pages` 3 → 4), plus un « autre fichier » (1 → 0).
    std::fs::write(e.root.join("WS/Projets/photo.png"), [0u8; 4]).unwrap();
    let start = Instant::now();
    let photo = loop {
        let tree = e.core.tree(ws).unwrap();
        let found = tree
            .iter()
            .flat_map(|n| n.children.iter())
            .find(|c| c.meta.title == "photo.png")
            .cloned();
        if let Some(n) = found {
            break n;
        }
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "photo.png jamais apparue dans l'arbre"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(photo.attachment.is_some_and(|a| a.is_image && a.can_open));
    let preview = e.core.delete_preview(ws, folder.meta.id).unwrap();
    assert_eq!(preview.pages.len(), 4);
    assert!(preview.pages.contains(&folder.meta.id));
    assert!(preview.pages.contains(&photo.meta.id));
    assert_eq!(preview.other_files, 0);
    assert_eq!(
        e.core
            .delete_preview(ws, other.meta.id)
            .unwrap()
            .other_files,
        0
    );
    assert!(e.root.join("WS/Projets").is_dir(), "l'aperçu n'écrit rien");

    // Suppression récursive.
    let deleted = e.core.delete_page(ws, folder.meta.id).unwrap();
    assert_eq!(deleted.len(), 4);
    assert!(e.core.tree(ws).unwrap().is_empty());
    assert!(e.core.search(ws, "crepe", None).unwrap().is_empty());
    assert_eq!(
        e.core.get_page(ws, page.meta.id).unwrap_err().kind,
        ErrorKind::NotFound
    );
    assert!(
        warnings(&e.sink.snapshot()).is_empty(),
        "{:?}",
        e.sink.snapshot()
    );
}

#[test]
fn tantivy_index_is_rebuilt_when_reopened() {
    let e = env();
    let root = e.root.join("WS");
    let ws = e.core.create_workspace(&s(&root), "WS").unwrap();
    // Pages écrites hors de l'app avant la première ouverture.
    std::fs::write(root.join("Alpha.md"), "contenu zèbre").unwrap();
    e.core.set_active_workspace(ws.id).unwrap();
    assert_eq!(e.core.search(ws.id, "zebre", None).unwrap().len(), 1);
    e.core.remove_workspace(ws.id).unwrap();

    // Index supprimé à la main : recréé et rempli à la réouverture.
    std::fs::remove_dir_all(root.join(".note/search-index")).unwrap();
    std::fs::write(root.join("Beta.md"), "autre zèbre").unwrap();
    let ws = e.core.add_existing_workspace(&s(&root)).unwrap();
    e.core.set_active_workspace(ws.id).unwrap();
    assert_eq!(e.core.search(ws.id, "zebre", None).unwrap().len(), 2);
}

#[test]
fn adapter_upsert_through_store_then_search() {
    use note_app_lib::indexer::{TantivyIndexer, open_index};
    use note_core::{FsPageStore, PageStore, SearchIndexer, StoreOptions};
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("Existante.md"), "page écrite avant l'index").unwrap();
    let opened = open_index(tmp.path());
    assert!(opened.warning.is_none());
    let indexer = Arc::new(TantivyIndexer::spawn(opened.index.unwrap(), None));
    let store = FsPageStore::open_with(
        tmp.path(),
        StoreOptions {
            indexer: Some(indexer.clone() as Arc<dyn SearchIndexer>),
            ..Default::default()
        },
    )
    .unwrap();
    // Index neuf (vide) + workspace non vide : rempli par le rebuild de l'ouverture.
    assert_eq!(indexer.doc_count(), 1);
    let p = store.create_page(None, "Réunion", false).unwrap();
    store
        .update_content(p.meta.id, "ordre du jour budget")
        .unwrap();
    assert_eq!(indexer.doc_count(), 2);
    let hits = indexer.search("budget", 5).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].title, "Réunion");
    assert_eq!(store.search("reunion", 5).unwrap()[0].id, p.meta.id);
    store.delete(p.meta.id).unwrap();
    assert_eq!(indexer.doc_count(), 1);
    assert!(store.take_indexer_error().is_none());
    assert!(indexer.take_error().is_none());

    // Deuxième ouverture du même dossier pendant que le premier écrivain vit : verrou → repli.
    let second = open_index(tmp.path());
    assert!(second.index.is_none());
    assert!(second.warning.unwrap().contains("autre instance"));

    // Arrêt : file appliquée, verrou libéré.
    drop(store);
    indexer.shutdown();
    assert!(open_index(tmp.path()).index.is_some());
}

#[test]
fn locked_index_falls_back_and_warns() {
    let e = env();
    let root = e.root.join("WS");
    let ws = e.core.create_workspace(&s(&root), "WS").unwrap().id;
    std::fs::write(root.join("Note.md"), "un hérisson").unwrap();
    // Une « autre instance » tient l'index.
    let other = note_search::SearchIndex::open(&note_app_lib::indexer::index_dir(&root)).unwrap();
    e.core.set_active_workspace(ws).unwrap();
    let w = warnings(&e.sink.take());
    assert_eq!(w.len(), 1, "{w:?}");
    assert!(w[0].messages[0].contains("autre instance"), "{w:?}");
    // Recherche de repli (sous-chaîne), sans surlignage.
    let hits = e.core.search(ws, "hérisson", None).unwrap();
    assert_eq!(hits.len(), 1);
    assert!(hits[0].highlights.is_empty());
    drop(other);
}

/// Suggestion : un échec de recherche n'est signalé qu'une fois, pas à chaque frappe.
#[test]
fn search_failure_warning_is_deduplicated() {
    let e = env();
    let ws = e.open("WS");
    e.core.create_page(ws, None, "Pomme").unwrap();
    e.core
        .with_active(ws, |a| {
            a.indexer.as_ref().unwrap().shutdown();
            Ok(())
        })
        .unwrap();
    e.sink.take();
    for q in ["p", "po", "pom", "pomme"] {
        assert_eq!(e.core.search(ws, q, None).unwrap().len(), 1, "repli");
    }
    assert_eq!(warnings(&e.sink.take()).len(), 1);
}

#[test]
fn store_warnings_are_relayed() {
    let e = env();
    let root = e.root.join("WS");
    let ws = e.core.create_workspace(&s(&root), "WS").unwrap().id;
    std::fs::write(root.join(".note/favorites.json"), "{ pas du json").unwrap();
    e.core.set_active_workspace(ws).unwrap();
    let msgs: Vec<String> = warnings(&e.sink.take())
        .into_iter()
        .flat_map(|w| w.messages)
        .collect();
    assert!(msgs.iter().any(|m| m.contains("favoris")), "{msgs:?}");
    // Les avertissements sont consommés : une mutation sans problème n'en réémet pas.
    e.core.create_page(ws, None, "P").unwrap();
    assert!(warnings(&e.sink.take()).is_empty());
}

#[test]
fn links_backlinks_rewrite_recent_breadcrumb_quick_note() {
    let e = env();
    let ws = e.open("WS");
    let folder = e.core.create_folder(ws, None, "Docs").unwrap();
    let target = e
        .core
        .create_page(ws, Some(folder.meta.id), "Cible")
        .unwrap();
    let source = e.core.create_page(ws, None, "Source").unwrap();
    e.core
        .update_content(ws, source.meta.id, "Voir [[Cible]] et [[Absente]].")
        .unwrap();

    let links = e.core.outgoing_links(ws, source.meta.id).unwrap();
    assert_eq!(links.len(), 2);
    assert_eq!(links[0].target, Some(target.meta.id));
    assert_eq!(links[1].target, None);
    assert_eq!(
        e.core
            .resolve_link(ws, source.meta.id, "[[Cible]]")
            .unwrap(),
        Some(target.meta.id)
    );
    let back = e.core.backlinks(ws, target.meta.id).unwrap();
    assert_eq!(back.len(), 1);
    assert_eq!(back[0].source.id, source.meta.id);

    // Renommer la cible réécrit le lien dans la source → `pages-rewritten`.
    e.sink.take();
    e.core
        .rename_page(ws, target.meta.id, "Cible renommée")
        .unwrap();
    let rewritten: Vec<_> = e
        .sink
        .take()
        .into_iter()
        .filter_map(|ev| {
            if let AppEvent::PagesRewritten(p) = ev {
                Some(p.ids)
            } else {
                None
            }
        })
        .collect();
    assert_eq!(rewritten, vec![vec![source.meta.id]]);
    assert!(
        e.core
            .get_page(ws, source.meta.id)
            .unwrap()
            .content
            .contains("[[Cible renommée]]")
    );

    // Fil d'Ariane, récents, note rapide.
    assert_eq!(
        e.core
            .breadcrumb(ws, target.meta.id)
            .unwrap()
            .iter()
            .map(|m| m.id)
            .collect::<Vec<_>>(),
        vec![folder.meta.id]
    );
    e.core.mark_opened(ws, target.meta.id).unwrap();
    e.core.mark_opened(ws, source.meta.id).unwrap();
    let recent = e.core.recent(ws, Some(5)).unwrap();
    assert_eq!(recent[0].meta.id, source.meta.id);
    assert!(recent[0].opened_at.is_some());
    let q1 = e.core.create_quick_note(ws, None).unwrap();
    let q2 = e.core.create_quick_note(ws, None).unwrap();
    assert_ne!(q1.meta.title, q2.meta.title);
    assert!(q1.meta.title.starts_with("Untitled"));
}

#[test]
fn comments_crud() {
    let e = env();
    let ws = e.open("WS");
    let p = e.core.create_page(ws, None, "Page").unwrap().meta.id;
    let anchor = CommentAnchor {
        quote: "texte".into(),
        prefix: "un ".into(),
        suffix: " ici".into(),
    };
    let t = e
        .core
        .add_comment_thread(ws, p, anchor.clone(), "Premier", Some("moi"))
        .unwrap();
    assert_eq!(t.anchor, anchor);
    assert_eq!(t.messages.len(), 1);
    let reply = e.core.reply_comment(ws, p, t.id, "Réponse", None).unwrap();
    let edited = e
        .core
        .edit_comment(ws, p, t.id, reply.id, "Réponse modifiée")
        .unwrap();
    assert!(edited.edited_at.is_some());
    assert!(
        e.core
            .set_thread_resolved(ws, p, t.id, true)
            .unwrap()
            .resolved
    );
    assert_eq!(e.core.list_comments(ws, p).unwrap()[0].messages.len(), 2);
    assert_eq!(
        e.core
            .reply_comment(ws, p, t.id, "  ", None)
            .unwrap_err()
            .kind,
        ErrorKind::InvalidInput
    );
    e.core.delete_comment(ws, p, t.id, reply.id).unwrap();
    assert_eq!(e.core.list_comments(ws, p).unwrap()[0].messages.len(), 1);
    e.core.delete_thread(ws, p, t.id).unwrap();
    assert!(e.core.list_comments(ws, p).unwrap().is_empty());
    // Les commentaires (.note/comments) n'apparaissent pas dans l'arbre.
    assert_eq!(e.core.tree(ws).unwrap().len(), 1);
}

#[test]
fn settings_and_session_are_filtered() {
    let e = env();
    assert_eq!(e.core.get_settings().unwrap(), Settings::default());
    let st = e
        .core
        .set_settings(Settings {
            theme: Theme::Dark,
            ..Settings::default()
        })
        .unwrap();
    assert_eq!(e.core.get_settings().unwrap(), st);

    assert_eq!(
        e.core.get_session(Uuid::new_v4()).unwrap_err().kind,
        ErrorKind::NoActiveWorkspace
    );
    let ws = e.open("WS");
    let a = e.core.create_page(ws, None, "A").unwrap().meta.id;
    let b = e.core.create_page(ws, None, "B").unwrap().meta.id;
    e.core
        .set_session(
            ws,
            SessionState {
                open_tabs: vec![
                    TabState {
                        page_id: a,
                        panes: vec![b],
                    },
                    TabState {
                        page_id: b,
                        panes: vec![a],
                    },
                ],
                active_tab: Some(1),
                sidebar_width: Some(280.0),
                expanded_nodes: vec![a],
                last_page_id: Some(b),
                ..Default::default()
            },
        )
        .unwrap();
    e.core.delete_page(ws, b).unwrap();
    let session = e.core.get_session(ws).unwrap();
    assert_eq!(
        session.open_tabs,
        vec![TabState {
            page_id: a,
            panes: vec![]
        }]
    );
    assert_eq!(session.active_tab, Some(0));
    assert_eq!(session.sidebar_width, Some(280.0));
    assert_eq!(session.last_page_id, None);
    assert!(e.cfg.join("sessions").join(format!("{ws}.json")).is_file());

    // Vue scindée : deux zones ; la zone qui ne contenait que la page supprimée
    // est retirée, le miroir hérité suit.
    let c = e.core.create_page(ws, None, "C").unwrap().meta.id;
    let d = e.core.create_page(ws, None, "D").unwrap().meta.id;
    let group = |tabs: Vec<TabState>, active_tab, size| TabGroupState {
        tabs,
        active_tab,
        size,
    };
    let tab = |page_id| TabState {
        page_id,
        panes: vec![],
    };
    let saved = e
        .core
        .set_session(
            ws,
            SessionState {
                groups: vec![
                    group(vec![tab(a), tab(c)], Some(1), Some(0.5)),
                    group(vec![tab(d)], Some(0), Some(0.5)),
                ],
                active_group: Some(1),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(
        saved.open_tabs,
        vec![tab(a), tab(c), tab(d)],
        "miroir : les zones à la suite"
    );
    assert_eq!(saved.active_tab, Some(2));
    assert_eq!(e.core.get_session(ws).unwrap(), saved);
    e.core.delete_page(ws, d).unwrap();
    let session = e.core.get_session(ws).unwrap();
    assert_eq!(
        session.groups,
        vec![group(vec![tab(a), tab(c)], Some(1), Some(0.5))]
    );
    assert_eq!(
        session.active_group,
        Some(0),
        "zone active vidée : repli sur la précédente"
    );
    assert_eq!(session.open_tabs, vec![tab(a), tab(c)]);
    assert_eq!(session.active_tab, Some(1));
}

#[test]
fn watcher_events_are_relayed() {
    let e = env();
    let root = e.root.join("WS");
    let ws = e.open("WS");
    let p = e.core.create_page(ws, None, "Suivie").unwrap();
    // Laisse passer les écritures du store (ignorées par le watcher).
    std::thread::sleep(Duration::from_millis(400));
    e.sink.take();

    // Écritures de l'index tantivy seules : aucun événement.
    e.core.update_content(ws, p.meta.id, "contenu").unwrap();
    std::thread::sleep(Duration::from_millis(700));
    let noise: Vec<_> = e
        .sink
        .take()
        .into_iter()
        .filter(|ev| {
            matches!(
                ev,
                AppEvent::TreeChanged(TreeChanged { external: true, .. })
                    | AppEvent::PageChanged(_)
            )
        })
        .collect();
    assert!(noise.is_empty(), "événements parasites : {noise:?}");

    // Modification externe du fichier ouvert → page-changed avec son id ; contenu relu.
    let file = root.join("Suivie.md");
    let text = std::fs::read_to_string(&file)
        .unwrap()
        .replace("contenu", "modifié dehors");
    std::fs::write(&file, text).unwrap();
    assert!(
        wait_for(
            &e.sink,
            Duration::from_secs(5),
            |ev| matches!(ev, AppEvent::PageChanged(PageChanged { id: Some(id), .. }) if *id == p.meta.id)
        ),
        "{:?}",
        e.sink.snapshot()
    );
    assert_eq!(
        e.core.get_page(ws, p.meta.id).unwrap().content,
        "modifié dehors"
    );

    // Nouveau fichier externe → tree-changed, page visible.
    std::fs::write(root.join("Externe.md"), "salut").unwrap();
    assert!(wait_for(&e.sink, Duration::from_secs(5), |ev| matches!(
        ev,
        AppEvent::TreeChanged(TreeChanged { external: true, .. })
    )));
    assert!(titles(&e.core.tree(ws).unwrap()).contains(&"Externe".to_string()));
    assert_eq!(
        e.core.search(ws, "salut", None).unwrap().len(),
        1,
        "index resynchronisé après rechargement"
    );
}

/// Bascules répétées pendant que le disque bouge (callbacks du watcher) et que
/// d'autres threads lancent des commandes : doit terminer (pas de deadlock).
#[test]
fn switching_under_load_does_not_deadlock() {
    let e = env();
    let a_root = e.root.join("A");
    let a = e.open("A");
    let b = e
        .core
        .create_workspace(&s(&e.root.join("B")), "B")
        .unwrap()
        .id;

    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let writer = {
        let stop = stop.clone();
        std::thread::spawn(move || {
            let mut i = 0;
            while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                let _ = std::fs::write(a_root.join(format!("Ext{}.md", i % 5)), format!("v{i}"));
                i += 1;
                std::thread::sleep(Duration::from_millis(15));
            }
        })
    };
    let readers: Vec<_> = [a, b]
        .into_iter()
        .map(|ws| {
            let (core, stop) = (e.core.clone(), stop.clone());
            std::thread::spawn(move || {
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    let _ = core.tree(ws);
                    let _ = core.search(ws, "v1", None);
                    let _ = core.create_quick_note(ws, None);
                    let _ = core.list_workspaces().unwrap();
                }
            })
        })
        .collect();
    let switcher = {
        let core = e.core.clone();
        std::thread::spawn(move || {
            for i in 0..12 {
                core.set_active_workspace(if i % 2 == 0 { b } else { a })
                    .unwrap();
                let _ = core.rename_workspace(a, &format!("A{i}"));
                std::thread::sleep(Duration::from_millis(60));
            }
            done_tx.send(()).unwrap();
        })
    };
    let finished = done_rx.recv_timeout(Duration::from_secs(60)).is_ok();
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    assert!(finished, "bascules de workspace bloquées (deadlock ?)");
    switcher.join().unwrap();
    for r in readers {
        r.join().unwrap();
    }
    writer.join().unwrap();
    assert_eq!(e.core.get_active_workspace().unwrap().unwrap().id, a);
}

/// Non-régression R1 : renommer / changer l'icône émet `workspace-updated`,
/// jamais `workspace-changed` (qui ne signale que les bascules).
#[test]
fn editing_a_workspace_emits_workspace_updated_only() {
    let e = env();
    let a = e.open("A");
    let b = e
        .core
        .create_workspace(&s(&e.root.join("B")), "B")
        .unwrap()
        .id;
    e.core.set_active_workspace(b).unwrap();
    e.sink.take();
    e.core.rename_workspace(a, "A renommé").unwrap();
    e.core.set_workspace_icon(b, "🧭").unwrap();
    let events = e.sink.take();
    assert!(
        !events
            .iter()
            .any(|ev| matches!(ev, AppEvent::WorkspaceChanged(_))),
        "{events:?}"
    );
    let updated: Vec<(Uuid, String, bool)> = events
        .iter()
        .filter_map(|ev| match ev {
            AppEvent::WorkspaceUpdated(w) => {
                Some((w.workspace.id, w.workspace.name.clone(), w.workspace.active))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        updated,
        vec![
            (a, "A renommé".to_string(), false),
            (b, "B".to_string(), true)
        ]
    );
    assert_eq!(
        e.core.get_active_workspace().unwrap().unwrap().id,
        b,
        "l'actif n'a pas changé"
    );
}

/// Non-régression R9 : après `shutdown`, toute commande échoue et aucun
/// workspace n'est rouvert implicitement.
#[test]
fn commands_after_shutdown_fail_without_reopening() {
    let e = env();
    let a = e.open("A");
    e.core.create_page(a, None, "P").unwrap();
    e.core.shutdown();
    e.sink.take();
    let kinds = [
        e.core.tree(a).map(|_| ()).unwrap_err().kind,
        e.core
            .create_page(a, None, "Après")
            .map(|_| ())
            .unwrap_err()
            .kind,
        e.core.get_active_workspace().map(|_| ()).unwrap_err().kind,
        e.core.set_active_workspace(a).map(|_| ()).unwrap_err().kind,
        e.core.list_workspaces().map(|_| ()).unwrap_err().kind,
        e.core.get_settings().map(|_| ()).unwrap_err().kind,
        e.core
            .set_session(a, SessionState::default())
            .map(|_| ())
            .unwrap_err()
            .kind,
        e.core
            .rename_workspace(a, "x")
            .map(|_| ())
            .unwrap_err()
            .kind,
        e.core.remove_workspace(a).unwrap_err().kind,
    ];
    assert!(
        kinds.iter().all(|k| *k == ErrorKind::ShuttingDown),
        "{kinds:?}"
    );
    assert!(!e.root.join("A/Après.md").exists());
    assert!(
        e.sink.take().is_empty(),
        "aucune réouverture (pas de workspace-changed)"
    );
    e.core.shutdown(); // idempotent
    // Le workspace a été fermé proprement : l'index tantivy est libre.
    assert!(
        note_app_lib::indexer::open_index(&e.root.join("A"))
            .index
            .is_some()
    );
}

/// Écriture sur une page supprimée hors de l'app avant que le watcher ne passe :
/// `notFound`, fichier non recréé, arbre signalé changé (externe).
#[test]
fn w3_update_content_on_vanished_page_is_not_found_and_emits_tree_changed() {
    let e = env();
    let ws = e.open("A");
    let page = e.core.create_page(ws, None, "Mixeur").unwrap();
    let file = e.root.join("A").join("Mixeur.md");
    assert!(file.is_file());
    e.sink.take();
    std::fs::remove_file(&file).unwrap();
    let err = e
        .core
        .update_content(ws, page.meta.id, "frappe tardive")
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::NotFound);
    assert!(!file.exists(), "fichier recréé");
    let evs = e.sink.snapshot();
    assert!(
        evs.iter().any(|ev| matches!(ev, AppEvent::TreeChanged(TreeChanged { workspace_id, external: true }) if *workspace_id == ws)),
        "TreeChanged externe absent : {evs:?}"
    );
    assert!(!titles(&e.core.tree(ws).unwrap()).contains(&"Mixeur".to_string()));
}

#[cfg(windows)]
fn set_readonly(path: &Path, ro: bool) {
    let mut perms = std::fs::metadata(path).unwrap().permissions();
    perms.set_readonly(ro);
    std::fs::set_permissions(path, perms).unwrap();
}

/// W4 : écriture en cours (refusée : lecture seule, l'écriture atomique réessaie),
/// l'attribut repasse en écriture puis le fichier est supprimé hors de l'app entre
/// deux tentatives : le fichier ne doit pas réapparaître (`notFound`), et l'arbre
/// ne doit plus contenir la page. Synchronisation explicite : la suppression est
/// faite par le crochet appelé après la première tentative refusée.
/// Windows : le remplacement d'un fichier en lecture seule y est refusé.
#[cfg(windows)]
#[test]
fn w4_file_deleted_during_refused_write_is_not_recreated() {
    let e = env();
    let ws = e.open("A");
    let page = e.core.create_page(ws, None, "Mixeur").unwrap();
    let file = e.root.join("A").join("Mixeur.md");
    set_readonly(&file, true);
    let tracker = e
        .core
        .with_active(ws, |w| Ok(w.store.self_write_tracker()))
        .unwrap();
    let f = file.clone();
    tracker.set_retry_hook(Some(Arc::new(move |_: &Path, attempt: u32| {
        if attempt == 0 {
            set_readonly(&f, false);
            std::fs::remove_file(&f).unwrap();
        }
    })));
    // Le front renvoie le texte du disque (rechargé) : même contenu que le fichier.
    let res = e
        .core
        .update_content(ws, page.meta.id, "texte rechargé du disque");
    tracker.set_retry_hook(None);
    assert_eq!(res.map(|_| ()).unwrap_err().kind, ErrorKind::NotFound);
    std::thread::sleep(Duration::from_secs(1));
    assert!(!file.exists(), "fichier recréé après suppression externe");
    assert!(
        !titles(&e.core.tree(ws).unwrap()).contains(&"Mixeur".to_string()),
        "page encore dans l'arbre"
    );
}

/// H1 : écriture refusée (lecture seule) puis retour en écriture, watcher et
/// indexeur actifs : l'app ne garde aucun handle sur le fichier (ouverture
/// exclusive possible en continu pendant 1,5 s), et une suppression externe fait
/// disparaître le nom aussitôt (pas de « delete pending »).
#[cfg(windows)]
#[test]
fn h1_app_keeps_no_handle_after_refused_write() {
    use std::os::windows::fs::OpenOptionsExt;
    let e = env();
    let ws = e.open("A");
    let page = e.core.create_page(ws, None, "Mixeur").unwrap();
    let file = e.root.join("A").join("Mixeur.md");
    std::thread::sleep(Duration::from_millis(300));
    set_readonly(&file, true);
    assert!(e.core.update_content(ws, page.meta.id, "refusé").is_err());
    set_readonly(&file, false);
    let start = Instant::now();
    let mut busy = Vec::new();
    while start.elapsed() < Duration::from_millis(1500) {
        if let Err(err) = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&file)
        {
            busy.push((start.elapsed().as_millis(), err.raw_os_error()));
        }
        std::thread::sleep(Duration::from_millis(3));
    }
    eprintln!(
        "ouverture exclusive refusée {} fois : {:?}",
        busy.len(),
        busy.iter().take(10).collect::<Vec<_>>()
    );
    std::fs::remove_file(&file).unwrap();
    let exists_right_after = file.exists();
    assert!(
        !exists_right_after,
        "nom encore présent juste après la suppression (delete pending)"
    );
    assert!(
        busy.is_empty(),
        "handle ouvert par un tiers pendant {} sondes : {busy:?}",
        busy.len()
    );
}

/// Lot 1a : pièces jointes dans l'arbre, renommage (nom complet), déplacement
/// par `move_page`, réordonnancement mêlé et suppression, par la couche application.
#[test]
fn attachments_rename_move_reorder_and_delete() {
    let e = env();
    let root = e.root.join("WS");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("rapport.pdf"), [1u8]).unwrap();
    let ws = e.core.create_workspace(&s(&root), "WS").unwrap().id;
    e.core.set_active_workspace(ws).unwrap();
    let folder = e.core.create_folder(ws, None, "Dossier").unwrap();
    let tree = e.core.tree(ws).unwrap();
    assert_eq!(titles(&tree), ["rapport.pdf", "Dossier"]);
    let pdf = tree[0].clone();
    assert_eq!(
        pdf.attachment.map(|a| (a.can_open, a.is_image)),
        Some((true, false))
    );
    assert_eq!(
        e.core.get_page(ws, pdf.meta.id).unwrap_err().kind,
        ErrorKind::NotFound
    );

    // Renommage : nom complet ; `.md` refusé en `invalidInput`.
    let before = e.sink.snapshot().len();
    let renamed = e
        .core
        .rename_attachment(ws, pdf.meta.id, "Bilan 2026.pdf")
        .unwrap();
    assert_eq!(renamed.name, "Bilan 2026.pdf");
    assert_ne!(renamed.id, pdf.meta.id);
    assert!(root.join("Bilan 2026.pdf").is_file());
    assert!(e.sink.snapshot()[before..].iter().any(|ev| matches!(
        ev,
        AppEvent::TreeChanged(TreeChanged {
            external: false,
            ..
        })
    )));
    assert_eq!(
        e.core
            .rename_attachment(ws, renamed.id, "bilan.md")
            .unwrap_err()
            .kind,
        ErrorKind::InvalidInput
    );

    // Déplacement par `move_page`, puis ordre mêlé dans le dossier.
    let page = e
        .core
        .create_page(ws, Some(folder.meta.id), "Page")
        .unwrap();
    let moved = e
        .core
        .move_page(ws, renamed.id, Some(folder.meta.id), 1)
        .unwrap();
    assert_eq!(moved.relative_path, "Dossier/Bilan 2026.pdf");
    let kids = |e: &Env| {
        e.core.tree(ws).unwrap()[0]
            .children
            .iter()
            .map(|n| n.meta.title.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(kids(&e), ["Page", "Bilan 2026.pdf"]);
    e.core
        .reorder(ws, Some(folder.meta.id), &[moved.id, page.meta.id])
        .unwrap();
    assert_eq!(kids(&e), ["Bilan 2026.pdf", "Page"]);
    assert_eq!(e.core.tree(ws).unwrap()[0].child_count, 2);

    e.core.delete_attachment(ws, moved.id).unwrap();
    assert!(!root.join("Dossier/Bilan 2026.pdf").exists());
    assert_eq!(kids(&e), ["Page"]);
    assert_eq!(
        e.core.delete_attachment(ws, moved.id).unwrap_err().kind,
        ErrorKind::NotFound
    );
    assert!(
        warnings(&e.sink.snapshot()).is_empty(),
        "{:?}",
        e.sink.snapshot()
    );
}

/// Lot 2 : un lien vers une pièce jointe est réécrit à son renommage et à son
/// déplacement ; `pages-rewritten` annonce la page source ; `outgoingLinks`
/// porte le type `attachment` et l'id de la pièce jointe.
#[test]
fn attachment_links_are_rewritten_and_announced() {
    use note_app_lib::dto::LinkKind;
    let e = env();
    let root = e.root.join("WS");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("photo.png"), [1u8]).unwrap();
    let ws = e.core.create_workspace(&s(&root), "WS").unwrap().id;
    e.core.set_active_workspace(ws).unwrap();
    let folder = e.core.create_folder(ws, None, "Dossier").unwrap();
    let source = e.core.create_page(ws, None, "Source").unwrap();
    e.core
        .update_content(ws, source.meta.id, "![photo](<photo.png>)")
        .unwrap();
    let att = e
        .core
        .resolve_link(ws, source.meta.id, "photo.png")
        .unwrap()
        .unwrap();
    let links = e.core.outgoing_links(ws, source.meta.id).unwrap();
    assert_eq!(
        links.iter().map(|l| (l.kind, l.target)).collect::<Vec<_>>(),
        [(LinkKind::Attachment, Some(att))]
    );

    let rewritten = |e: &Env| -> Vec<Vec<Uuid>> {
        e.sink
            .take()
            .into_iter()
            .filter_map(|ev| {
                if let AppEvent::PagesRewritten(p) = ev {
                    Some(p.ids)
                } else {
                    None
                }
            })
            .collect()
    };
    e.sink.take();
    let renamed = e.core.rename_attachment(ws, att, "vacances.png").unwrap();
    assert_eq!(rewritten(&e), [vec![source.meta.id]]);
    assert_eq!(
        e.core.get_page(ws, source.meta.id).unwrap().content,
        "![photo](<vacances.png>)"
    );

    let moved = e
        .core
        .move_page(ws, renamed.id, Some(folder.meta.id), 0)
        .unwrap();
    assert_eq!(rewritten(&e), [vec![source.meta.id]]);
    assert_eq!(
        e.core.get_page(ws, source.meta.id).unwrap().content,
        "![photo](<Dossier/vacances.png>)"
    );
    assert_eq!(
        e.core.outgoing_links(ws, source.meta.id).unwrap()[0].target,
        Some(moved.id)
    );
    assert!(
        warnings(&e.sink.snapshot()).is_empty(),
        "{:?}",
        e.sink.snapshot()
    );
}

// ------------------------------------------------------------------ import (lot 3)

/// Dossier de sources à côté des workspaces (dans le même dossier temporaire).
fn sources(e: &Env) -> PathBuf {
    let dir = e.root.parent().unwrap().join("sources");
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn tree_changes(events: &[AppEvent]) -> Vec<TreeChanged> {
    events
        .iter()
        .filter_map(|ev| {
            if let AppEvent::TreeChanged(t) = ev {
                Some(t.clone())
            } else {
                None
            }
        })
        .collect()
}

/// Lot 3 : import via `AppCore` avec un registre rempli à la main (comme le
/// handler WebView2), dépôt à usage unique, un seul `tree-changed`, progression.
#[test]
fn import_files_consumes_the_drop_and_reports() {
    use note_app_lib::dto::{ImportMode, ImportedKind};
    let e = env();
    let ws = e.open("WS");
    let src = sources(&e);
    std::fs::write(src.join("photo.png"), vec![7u8; 1024 * 1024 + 10]).unwrap();
    std::fs::write(src.join("Notes.md"), "notes").unwrap();
    let ws_root = e.root.join("WS");
    e.sink.take();

    assert!(e.core.drops().insert(
        "drop-1",
        vec![src.join("photo.png"), src.join("Notes.md"), ws_root.clone()]
    ));
    let r = e
        .core
        .import_files(ws, "drop-1", None, 0, ImportMode::Copy)
        .unwrap();
    assert!(!r.cancelled);
    assert_eq!(
        r.imported
            .iter()
            .map(|i| (i.name.as_str(), i.kind))
            .collect::<Vec<_>>(),
        [
            ("photo.png", ImportedKind::Attachment),
            ("Notes.md", ImportedKind::Page)
        ]
    );
    assert_eq!(r.failed.len(), 1);
    assert_eq!(r.failed[0].kind, ErrorKind::InvalidImport, "{:?}", r.failed);
    assert_eq!(titles(&e.core.tree(ws).unwrap()), ["photo.png", "Notes"]);
    let events = e.sink.take();
    assert_eq!(
        tree_changes(&events),
        [TreeChanged {
            workspace_id: ws,
            external: false
        }],
        "{events:?}"
    );
    let progress: Vec<_> = events
        .iter()
        .filter_map(|ev| {
            if let AppEvent::ImportProgress(p) = ev {
                Some(p.clone())
            } else {
                None
            }
        })
        .collect();
    assert!(
        progress
            .iter()
            .all(|p| p.workspace_id == ws && p.drop_id == "drop-1" && p.file == "photo.png"),
        "{progress:?}"
    );
    let last = progress.last().expect("progression émise");
    assert_eq!((last.done, last.total), (1_048_586.0, 1_048_586.0));
    assert!(warnings(&events).is_empty(), "{events:?}");

    // Réutilisé, inconnu : `invalidInput`, rien n'est fait.
    assert_eq!(
        e.core
            .import_files(ws, "drop-1", None, 0, ImportMode::Copy)
            .unwrap_err()
            .kind,
        ErrorKind::InvalidInput
    );
    assert_eq!(
        e.core
            .import_files(ws, "inconnu", None, 0, ImportMode::Copy)
            .unwrap_err()
            .kind,
        ErrorKind::InvalidInput
    );
    assert_eq!(
        e.core
            .import_files(ws, "../x", None, 0, ImportMode::Copy)
            .unwrap_err()
            .kind,
        ErrorKind::InvalidInput
    );

    // Expiré (horloge avancée de 61 s).
    assert!(e.core.drops().insert("drop-2", vec![src.join("photo.png")]));
    let later = Instant::now() + Duration::from_secs(61);
    e.core.drops().set_clock(Arc::new(move || later));
    assert_eq!(
        e.core
            .import_files(ws, "drop-2", None, 0, ImportMode::Copy)
            .unwrap_err()
            .kind,
        ErrorKind::InvalidInput
    );
    e.core.drops().set_clock(Arc::new(Instant::now));

    // Autre workspace attendu : `workspaceChanged`, le dépôt n'est pas consommé.
    assert!(e.core.drops().insert("drop-3", vec![src.join("photo.png")]));
    let other = Uuid::new_v4();
    assert_eq!(
        e.core
            .import_files(other, "drop-3", None, 0, ImportMode::Copy)
            .unwrap_err()
            .kind,
        ErrorKind::WorkspaceChanged
    );
    let r = e
        .core
        .import_files(ws, "drop-3", None, 0, ImportMode::Copy)
        .unwrap();
    assert_eq!(r.imported[0].name, "photo (2).png");
    assert!(
        e.sink
            .take()
            .iter()
            .all(|ev| event_workspace(ev) == Some(ws))
    );

    // Rien d'importé : pas de `tree-changed`.
    assert!(e.core.drops().insert("drop-4", vec![ws_root]));
    let r = e
        .core
        .import_files(ws, "drop-4", None, 0, ImportMode::Copy)
        .unwrap();
    assert!(r.imported.is_empty() && r.failed.len() == 1);
    assert!(tree_changes(&e.sink.take()).is_empty());
}

#[test]
fn attach_files_returns_links_in_drop_order() {
    use note_app_lib::dto::ImportMode;
    let e = env();
    let ws = e.open("WS");
    let src = sources(&e);
    std::fs::write(src.join("vue.png"), [1u8]).unwrap();
    std::fs::write(src.join("rapport.pdf"), [2u8]).unwrap();
    std::fs::write(src.join("Annexe.md"), "annexe").unwrap();
    let folder = e.core.create_folder(ws, None, "Projet").unwrap();
    let page = e
        .core
        .create_page(ws, Some(folder.meta.id), "Compte rendu")
        .unwrap();
    e.sink.take();
    assert!(e.core.drops().insert(
        "d",
        vec![
            src.join("rapport.pdf"),
            src.join("Annexe.md"),
            src.join("vue.png")
        ]
    ));
    let r = e
        .core
        .attach_files(ws, "d", page.meta.id, ImportMode::Move)
        .unwrap();
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(
        r.links,
        [
            "[rapport.pdf](<rapport.pdf>)",
            "[[Annexe]]",
            "![vue.png](<vue.png>)"
        ]
    );
    assert!(e.root.join("WS/Projet/rapport.pdf").is_file());
    assert!(
        !src.join("rapport.pdf").exists() && !src.join("Annexe.md").exists(),
        "Maj : sources déplacées"
    );
    let kids = &e.core.tree(ws).unwrap()[0].children;
    assert_eq!(
        titles(kids),
        ["Compte rendu", "rapport.pdf", "Annexe", "vue.png"]
    );
    assert_eq!(tree_changes(&e.sink.take()).len(), 1);
    // Page inconnue : toute la commande échoue (le dépôt est consommé).
    assert!(e.core.drops().insert("d2", vec![src.join("vue.png")]));
    assert_eq!(
        e.core
            .attach_files(ws, "d2", Uuid::new_v4(), ImportMode::Copy)
            .unwrap_err()
            .kind,
        ErrorKind::NotFound
    );
}

/// Puits qui bloque au premier `import-progress` jusqu'au signal du test :
/// l'import est alors « en vol », verrou du workspace tenu en lecture.
struct BlockingSink {
    inner: CollectingSink,
    started: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    release: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
}

impl EventSink for BlockingSink {
    fn emit(&self, event: AppEvent) {
        let first =
            matches!(event, AppEvent::ImportProgress(_)) && self.started.lock().unwrap().is_some();
        self.inner.emit(event);
        if first {
            if let Some(tx) = self.started.lock().unwrap().take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.release.lock().unwrap().take() {
                let _ = rx.recv_timeout(Duration::from_secs(10));
            }
        }
    }
}

struct Blocking {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    src: PathBuf,
    sink: Arc<BlockingSink>,
    core: Arc<AppCore>,
    started: std::sync::mpsc::Receiver<()>,
    release: std::sync::mpsc::Sender<()>,
}

fn blocking_env() -> Blocking {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("workspaces");
    let src = tmp.path().join("sources");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&src).unwrap();
    let (started_tx, started) = std::sync::mpsc::channel();
    let (release, release_rx) = std::sync::mpsc::channel();
    let sink = Arc::new(BlockingSink {
        inner: CollectingSink::default(),
        started: Mutex::new(Some(started_tx)),
        release: Mutex::new(Some(release_rx)),
    });
    let core = Arc::new(AppCore::with_watch_options(
        tmp.path().join("config"),
        sink.clone(),
        fast_watch(),
    ));
    // 4 Mio : 4 blocs, l'annulation est vue au bloc suivant.
    std::fs::write(src.join("gros.bin"), vec![3u8; 4 * 1024 * 1024]).unwrap();
    std::fs::write(src.join("suivant.txt"), b"s").unwrap();
    Blocking {
        _tmp: tmp,
        root,
        src,
        sink,
        core,
        started,
        release,
    }
}

fn temp_left(dir: &Path) -> bool {
    walk(dir).iter().any(|p| {
        p.file_name()
            .is_some_and(|n| n.to_string_lossy().starts_with(".~note-"))
    })
}

fn walk(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(dir).unwrap().flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(walk(&p));
        }
        out.push(p);
    }
    out
}

#[test]
fn cancel_import_stops_a_running_import_without_the_workspace_lock() {
    use note_app_lib::dto::ImportMode;
    let b = blocking_env();
    let ws = b
        .core
        .create_workspace(&s(&b.root.join("WS")), "WS")
        .unwrap()
        .id;
    b.core.set_active_workspace(ws).unwrap();
    assert!(b.core.drops().insert(
        "long",
        vec![b.src.join("gros.bin"), b.src.join("suivant.txt")]
    ));
    let core = b.core.clone();
    let worker =
        std::thread::spawn(move || core.import_files(ws, "long", None, 0, ImportMode::Copy));
    b.started.recv_timeout(Duration::from_secs(10)).unwrap();
    // L'import tient le verrou en lecture et attend : l'annulation passe quand même.
    assert_eq!(
        b.core
            .cancel_import(Uuid::new_v4(), "long")
            .unwrap_err()
            .kind,
        ErrorKind::WorkspaceChanged
    );
    assert_eq!(b.core.import_cancel_requested("long"), Some(false));
    assert!(b.core.cancel_import(ws, "long").unwrap());
    assert_eq!(b.core.import_cancel_requested("long"), Some(true));
    b.release.send(()).unwrap();
    let r = worker.join().unwrap().unwrap();
    assert!(r.cancelled);
    assert!(r.imported.is_empty() && r.failed.is_empty(), "{r:?}");
    assert!(!temp_left(&b.root.join("WS")), "temporaire supprimé");
    assert!(titles(&b.core.tree(ws).unwrap()).is_empty());
    assert!(tree_changes(&b.sink.inner.take()).is_empty());
    assert_eq!(
        b.core.import_cancel_requested("long"),
        None,
        "import terminé"
    );
    assert!(
        !b.core.cancel_import(ws, "long").unwrap(),
        "plus rien en cours"
    );

    // `cancel_import` arrivé avant l'import : l'import s'arrête d'emblée.
    assert!(!b.core.cancel_import(ws, "avant").unwrap());
    assert!(
        b.core
            .drops()
            .insert("avant", vec![b.src.join("suivant.txt")])
    );
    let r = b
        .core
        .import_files(ws, "avant", None, 0, ImportMode::Copy)
        .unwrap();
    assert!(r.cancelled && r.imported.is_empty());
    assert_eq!(
        b.core.cancel_import(ws, "pas/valide").unwrap_err().kind,
        ErrorKind::InvalidInput
    );
}

/// Une bascule pendant un import l'annule, puis attend proprement la fin de
/// l'import (verrou en lecture rendu) avant d'ouvrir l'autre workspace.
#[test]
fn switching_workspace_during_import_cancels_it() {
    use note_app_lib::dto::ImportMode;
    let b = blocking_env();
    let a = b
        .core
        .create_workspace(&s(&b.root.join("A")), "A")
        .unwrap()
        .id;
    let other = b
        .core
        .create_workspace(&s(&b.root.join("B")), "B")
        .unwrap()
        .id;
    b.core.set_active_workspace(a).unwrap();
    assert!(b.core.drops().insert(
        "long",
        vec![b.src.join("gros.bin"), b.src.join("suivant.txt")]
    ));
    let core = b.core.clone();
    let worker =
        std::thread::spawn(move || core.import_files(a, "long", None, 0, ImportMode::Copy));
    b.started.recv_timeout(Duration::from_secs(10)).unwrap();
    let core = b.core.clone();
    let switch = std::thread::spawn(move || core.set_active_workspace(other));
    // La bascule lève le drapeau avant d'attendre le verrou en écriture.
    let deadline = Instant::now() + Duration::from_secs(10);
    while b.core.import_cancel_requested("long") != Some(true) {
        assert!(
            Instant::now() < deadline,
            "import jamais annulé par la bascule"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        !switch.is_finished(),
        "la bascule attend la fin de l'import"
    );
    b.release.send(()).unwrap();
    let r = worker.join().unwrap().unwrap();
    assert!(r.cancelled, "{r:?}");
    assert!(r.imported.is_empty());
    assert_eq!(switch.join().unwrap().unwrap().id, other);
    assert_eq!(b.core.get_active_workspace().unwrap().unwrap().id, other);
    // Aucune source supprimée, aucun temporaire laissé dans A.
    assert!(b.src.join("gros.bin").exists() && b.src.join("suivant.txt").exists());
    assert!(!temp_left(&b.root.join("A")));
}
