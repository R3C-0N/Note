//! Collage d'images et annulation des collages, couche application
//! (décisions du 27/11/2026, section 8) : commande `paste_image` à corps
//! binaire via l'IPC simulé et le gestionnaire combiné, jetons d'annulation
//! (`undo_paste` / `redo_paste` / `release_pastes`), dépôt en copie sur
//! l'éditeur, purge des fichiers mis de côté (mise au rebut simulée : jamais
//! la vraie corbeille pendant les tests).

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use note_app_lib::commands::{AppState, FolderPicker};
use note_app_lib::dto::{ImportMode, PasteKeptCode};
use note_app_lib::error::ErrorKind;
use note_app_lib::events::{AppEvent, CollectingSink, NoopSink, TreeChanged};
use note_app_lib::paste::{Discard, HEADER_CONFIRMED, HEADER_PAGE, HEADER_WORKSPACE};
use note_app_lib::run::testing::recording_runner;
use note_app_lib::state::AppCore;
use note_core::paste::{CONFIRM_PASTE_BYTES, paste_stash_dir};
use serde_json::{Value, json};
use tauri::Manager;
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, MockRuntime, mock_builder, mock_context, noop_assets};
use tauri::webview::{InvokeRequest, WebviewWindow};
use uuid::Uuid;

fn png(tail: &[u8]) -> Vec<u8> {
    let mut v = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    v.extend_from_slice(tail);
    v
}

/// Mise au rebut simulée : supprime et note le nom.
fn recording_discard() -> (Discard, Arc<Mutex<Vec<String>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let s = Arc::clone(&seen);
    let d: Discard = Arc::new(move |p: &Path| {
        s.lock()
            .unwrap()
            .push(p.file_name().unwrap().to_string_lossy().into_owned());
        std::fs::remove_file(p)
    });
    (d, seen)
}

struct Env {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    sink: Arc<CollectingSink>,
    core: Arc<AppCore>,
    discarded: Arc<Mutex<Vec<String>>>,
}

fn env() -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("workspaces");
    std::fs::create_dir_all(&root).unwrap();
    let sink = Arc::new(CollectingSink::default());
    let core = Arc::new(AppCore::new(tmp.path().join("config"), sink.clone()));
    let (discard, discarded) = recording_discard();
    core.set_discard(discard);
    Env {
        _tmp: tmp,
        root,
        sink,
        core,
        discarded,
    }
}

impl Env {
    fn open(&self, name: &str) -> Uuid {
        let ws = self
            .core
            .create_workspace(&self.root.join(name).to_string_lossy(), name)
            .unwrap();
        self.core.set_active_workspace(ws.id).unwrap();
        ws.id
    }
}

fn at() -> chrono::NaiveDateTime {
    chrono::NaiveDate::from_ymd_opt(2026, 11, 27)
        .unwrap()
        .and_hms_opt(8, 30, 0)
        .unwrap()
}

fn tree_changes(events: &[AppEvent]) -> usize {
    events
        .iter()
        .filter(|e| {
            matches!(
                e,
                AppEvent::TreeChanged(TreeChanged {
                    external: false,
                    ..
                })
            )
        })
        .count()
}

// ------------------------------------------------------------ IPC simulé

fn invoke_raw(
    webview: &WebviewWindow<MockRuntime>,
    body: InvokeBody,
    headers: &[(&'static str, String)],
) -> Result<Value, Value> {
    let mut map = tauri::http::HeaderMap::new();
    for (k, v) in headers {
        map.insert(*k, v.parse().unwrap());
    }
    tauri::test::get_ipc_response(
        webview,
        InvokeRequest {
            cmd: "paste_image".into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "http://tauri.localhost".parse().unwrap(),
            body,
            headers: map,
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
    .map(|b| b.deserialize::<Value>().unwrap())
}

fn invoke_json(
    webview: &WebviewWindow<MockRuntime>,
    cmd: &str,
    args: Value,
) -> Result<Value, Value> {
    tauri::test::get_ipc_response(
        webview,
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "http://tauri.localhost".parse().unwrap(),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
    .map(|b| b.deserialize::<Value>().unwrap())
}

/// Le gestionnaire combiné sert `paste_image` (corps binaire, hors specta) ET
/// les commandes typées ; contrôles d'en-têtes, de corps, de taille, de
/// signature et de workspace.
#[test]
fn paste_image_through_the_combined_handler() {
    let tmp = tempfile::tempdir().unwrap();
    let ws_dir = tmp.path().join("WS");
    let app = mock_builder()
        .invoke_handler(note_app_lib::invoke_handler(
            note_app_lib::specta_builder::<MockRuntime>().invoke_handler(),
        ))
        .build(mock_context(noop_assets()))
        .unwrap();
    let core = Arc::new(AppCore::new(tmp.path().join("config"), Arc::new(NoopSink)));
    let (discard, _) = recording_discard();
    core.set_discard(discard);
    let picker: FolderPicker = Arc::new(|| None);
    app.manage(AppState::new(
        Arc::clone(&core),
        picker,
        Arc::new(NoOpener),
        Arc::new(recording_runner(&tmp.path().join("exec")).0),
    ));
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();

    let ws = core
        .create_workspace(&ws_dir.to_string_lossy(), "WS")
        .unwrap();
    core.set_active_workspace(ws.id).unwrap();
    // Commande typée toujours servie par le gestionnaire combiné.
    let page = invoke_json(
        &webview,
        "create_page",
        json!({ "expectedWorkspaceId": ws.id, "parentId": null, "title": "P" }),
    )
    .unwrap();
    let pid = page["id"].as_str().unwrap().to_string();
    let hdr = |w: &Uuid, p: &str| {
        vec![
            (HEADER_WORKSPACE, w.to_string()),
            (HEADER_PAGE, p.to_string()),
        ]
    };

    let ok = invoke_raw(&webview, InvokeBody::Raw(png(b"img")), &hdr(&ws.id, &pid)).unwrap();
    let name = ok["name"].as_str().unwrap();
    assert!(
        name.starts_with("Image collée ") && name.ends_with(".png"),
        "{ok}"
    );
    assert_eq!(ok["link"], format!("![{name}](<{name}>)"));
    assert!(ok["undoToken"].is_string(), "{ok}");
    assert_eq!(std::fs::read(ws_dir.join(name)).unwrap(), png(b"img"));

    let kind = |r: Result<Value, Value>| r.unwrap_err()["kind"].as_str().unwrap().to_string();
    // Corps JSON au lieu d'octets.
    assert_eq!(
        kind(invoke_raw(
            &webview,
            InvokeBody::Json(json!({ "x": 1 })),
            &hdr(&ws.id, &pid)
        )),
        "invalidInput"
    );
    // En-têtes absents ou invalides.
    assert_eq!(
        kind(invoke_raw(&webview, InvokeBody::Raw(png(b"x")), &[])),
        "invalidInput"
    );
    assert_eq!(
        kind(invoke_raw(
            &webview,
            InvokeBody::Raw(png(b"x")),
            &hdr(&ws.id, "pas-un-uuid")
        )),
        "invalidInput"
    );
    // Signature hors liste (SVG) : refusé, rien d'écrit.
    let svg = b"<svg xmlns='http://www.w3.org/2000/svg'/>".to_vec();
    assert_eq!(
        kind(invoke_raw(
            &webview,
            InvokeBody::Raw(svg),
            &hdr(&ws.id, &pid)
        )),
        "invalidImport"
    );
    // Plus de 50 Mo sans confirmation : refusé avant toute écriture ; confirmé : accepté.
    let mut big = png(&[]);
    big.resize(CONFIRM_PASTE_BYTES as usize + 1, 0);
    assert_eq!(
        kind(invoke_raw(
            &webview,
            InvokeBody::Raw(big.clone()),
            &hdr(&ws.id, &pid)
        )),
        "invalidInput"
    );
    let mut confirmed = hdr(&ws.id, &pid);
    confirmed.push((HEADER_CONFIRMED, "1".into()));
    let r = invoke_raw(&webview, InvokeBody::Raw(big), &confirmed).unwrap();
    assert_ne!(
        r["name"].as_str().unwrap(),
        name,
        "nom unique (horodatage ou « (2) ») : {r}"
    );
    // Workspace attendu périmé.
    assert_eq!(
        kind(invoke_raw(
            &webview,
            InvokeBody::Raw(png(b"x")),
            &hdr(&Uuid::new_v4(), &pid)
        )),
        "workspaceChanged"
    );
    // Page inconnue.
    assert_eq!(
        kind(invoke_raw(
            &webview,
            InvokeBody::Raw(png(b"x")),
            &hdr(&ws.id, &Uuid::new_v4().to_string())
        )),
        "notFound"
    );
    let pngs = std::fs::read_dir(&ws_dir)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".png"))
        .count();
    assert_eq!(pngs, 2, "seuls les deux collages acceptés sont écrits");

    // Annulation par l'IPC : jeton seul, jamais de chemin.
    let token = ok["undoToken"].clone();
    let r = invoke_json(
        &webview,
        "undo_paste",
        json!({ "expectedWorkspaceId": ws.id, "tokens": [token] }),
    )
    .unwrap();
    assert_eq!(r["done"], json!([token]));
    assert!(!ws_dir.join(name).exists());
    let r = invoke_json(
        &webview,
        "redo_paste",
        json!({ "expectedWorkspaceId": ws.id, "tokens": [token] }),
    )
    .unwrap();
    assert_eq!(r["done"], json!([token]));
    assert!(ws_dir.join(name).is_file());
    assert_eq!(
        invoke_json(
            &webview,
            "release_pastes",
            json!({ "expectedWorkspaceId": ws.id, "tokens": [token] })
        )
        .unwrap(),
        Value::Null
    );
}

struct NoOpener;
impl note_app_lib::attachments::Opener for NoOpener {
    fn open(&self, _: &Path) -> Result<(), String> {
        Ok(())
    }
    fn reveal(&self, _: &Path) -> Result<(), String> {
        Ok(())
    }
}

// ------------------------------------------------------------ AppCore

#[test]
fn paste_then_undo_redo_and_tree_events() {
    let e = env();
    let ws = e.open("WS");
    let folder = e.core.create_folder(ws, None, "Projet").unwrap();
    let page = e
        .core
        .create_page(ws, Some(folder.meta.id), "Note")
        .unwrap();
    e.sink.take();
    let r = e
        .core
        .paste_image(ws, page.meta.id, &png(b"a"), at())
        .unwrap();
    assert_eq!(r.name, "Image collée 2026-11-27 08-30-00.png");
    assert_eq!(
        r.link,
        "![Image collée 2026-11-27 08-30-00.png](<Image collée 2026-11-27 08-30-00.png>)"
    );
    let file = e.root.join("WS/Projet").join(&r.name);
    assert!(file.is_file());
    assert_eq!(tree_changes(&e.sink.take()), 1);
    let token = r.undo_token.unwrap();

    let u = e.core.undo_paste(ws, &[token]).unwrap();
    assert_eq!(u.done, [token]);
    assert!(u.kept.is_empty());
    assert!(!file.exists());
    assert!(paste_stash_dir(&e.root.join("WS")).is_dir());
    assert_eq!(tree_changes(&e.sink.take()), 1);
    // Idempotent : déjà mis de côté.
    assert_eq!(e.core.undo_paste(ws, &[token]).unwrap().done, [token]);

    let y = e.core.redo_paste(ws, &[token]).unwrap();
    assert_eq!(y.done, [token]);
    assert_eq!(std::fs::read(&file).unwrap(), png(b"a"));
    assert_eq!(tree_changes(&e.sink.take()), 1);
    assert!(e.discarded.lock().unwrap().is_empty(), "rien de purgé");
}

#[test]
fn undo_keeps_a_modified_file_and_unknown_tokens() {
    let e = env();
    let ws = e.open("WS");
    let page = e.core.create_page(ws, None, "Note").unwrap();
    let r = e
        .core
        .paste_image(ws, page.meta.id, &png(b"a"), at())
        .unwrap();
    let file = e.root.join("WS").join(&r.name);
    std::fs::write(&file, png(b"modifiee")).unwrap();
    let unknown = Uuid::new_v4();
    let u = e
        .core
        .undo_paste(ws, &[r.undo_token.unwrap(), unknown])
        .unwrap();
    assert!(u.done.is_empty());
    assert_eq!(u.kept.len(), 2);
    assert_eq!(u.kept[0].name, r.name);
    assert_eq!(u.kept[0].code, PasteKeptCode::Modified, "{:?}", u.kept);
    assert_eq!(u.kept[1].code, PasteKeptCode::Unknown, "{:?}", u.kept);
    assert!(file.is_file(), "jamais touché");
    // Workspace attendu périmé : rien n'est fait.
    assert_eq!(
        e.core
            .undo_paste(Uuid::new_v4(), &[r.undo_token.unwrap()])
            .unwrap_err()
            .kind,
        ErrorKind::WorkspaceChanged
    );
}

#[test]
fn release_and_close_purge_stashed_files_only() {
    let e = env();
    let ws = e.open("WS");
    let page = e.core.create_page(ws, None, "Note").unwrap();
    let a = e
        .core
        .paste_image(ws, page.meta.id, &png(b"a"), at())
        .unwrap();
    let b = e
        .core
        .paste_image(ws, page.meta.id, &png(b"b"), at())
        .unwrap();
    let c = e
        .core
        .paste_image(ws, page.meta.id, &png(b"c"), at())
        .unwrap();
    let (ta, tb, tc) = (
        a.undo_token.unwrap(),
        b.undo_token.unwrap(),
        c.undo_token.unwrap(),
    );
    e.core.undo_paste(ws, &[ta, tb]).unwrap();
    // Relâcher : `a` (de côté) part au rebut ; `c` (en place) n'est jamais touché.
    e.core.release_pastes(ws, &[ta, tc]).unwrap();
    assert_eq!(*e.discarded.lock().unwrap(), vec![a.name.clone()]);
    assert!(e.root.join("WS").join(&c.name).is_file());
    // Jeton relâché : redo impossible, fichier jamais recréé.
    assert_eq!(
        e.core.redo_paste(ws, &[ta]).unwrap().kept[0].code,
        PasteKeptCode::Unknown
    );
    // Fermeture (bascule) : `b`, encore de côté, part au rebut.
    let other = e.open("Autre");
    assert_ne!(other, ws);
    assert_eq!(
        *e.discarded.lock().unwrap(),
        vec![a.name.clone(), b.name.clone()]
    );
    assert!(!paste_stash_dir(&e.root.join("WS")).exists());
    assert!(e.root.join("WS").join(&c.name).is_file());
}

#[test]
fn leftovers_of_an_interrupted_session_are_purged_at_open() {
    let e = env();
    let ws = e.open("WS");
    let root = e.root.join("WS");
    e.open("Autre");
    // Reliquats d'une session interrompue : l'un confirmé (vérifié, marqueur
    // positif), l'autre non (arrêt entre le renommage et la vérification).
    let (confirmed, unconfirmed) = (Uuid::new_v4(), Uuid::new_v4());
    for t in [confirmed, unconfirmed] {
        let dir = note_core::paste::paste_token_dir(&root, t);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{t}.png")), png(b"v")).unwrap();
    }
    note_core::paste::mark_confirmed(&root, confirmed).unwrap();
    e.discarded.lock().unwrap().clear();
    e.core.set_active_workspace(ws).unwrap();
    assert_eq!(
        *e.discarded.lock().unwrap(),
        vec![format!("{confirmed}.png")]
    );
    assert!(!note_core::paste::paste_token_dir(&root, confirmed).exists());
    assert!(
        note_core::paste::paste_token_dir(&root, unconfirmed)
            .join(format!("{unconfirmed}.png"))
            .is_file(),
        "jamais purgé"
    );
}

#[test]
fn attach_files_copy_gives_tokens_move_gives_none() {
    let e = env();
    let ws = e.open("WS");
    let src = e.root.join("sources");
    std::fs::create_dir_all(&src).unwrap();
    std::fs::write(src.join("vue.png"), [1u8]).unwrap();
    std::fs::write(src.join("Annexe.md"), "annexe").unwrap();
    std::fs::write(src.join("rapport.pdf"), [2u8]).unwrap();
    let page = e.core.create_page(ws, None, "Note").unwrap();
    assert!(
        e.core
            .drops()
            .insert("d", vec![src.join("vue.png"), src.join("Annexe.md")])
    );
    let r = e
        .core
        .attach_files(ws, "d", page.meta.id, ImportMode::Copy)
        .unwrap();
    assert_eq!(r.links.len(), 2);
    assert_eq!(
        r.undo_tokens.len(),
        1,
        "un jeton par pièce jointe, aucun pour la page"
    );
    let u = e.core.undo_paste(ws, &r.undo_tokens).unwrap();
    assert_eq!(u.done, r.undo_tokens);
    assert!(!e.root.join("WS/vue.png").exists());
    assert!(
        src.join("vue.png").is_file(),
        "la source n'est jamais touchée"
    );
    assert!(e.root.join("WS/Annexe.md").is_file(), "la page sœur reste");
    // Maj : aucun jeton (l'annulation ne retirera que le lien).
    assert!(e.core.drops().insert("m", vec![src.join("rapport.pdf")]));
    let r = e
        .core
        .attach_files(ws, "m", page.meta.id, ImportMode::Move)
        .unwrap();
    assert!(r.undo_tokens.is_empty());
}

/// B1 : un dossier déposé sur l'éditeur n'apporte aucun jeton ; seuls les
/// fichiers à plat (premier niveau, avec un lien) en reçoivent, et Ctrl+Z ne
/// touche jamais à un autre fichier.
#[test]
fn attach_files_tokens_only_for_top_level_linked_files() {
    let e = env();
    let ws = e.open("WS");
    let src = e.root.join("sources");
    let folder = src.join("Album");
    std::fs::create_dir_all(&folder).unwrap();
    for i in 0..5 {
        std::fs::write(folder.join(format!("photo{i}.png")), png(&[i])).unwrap();
    }
    std::fs::write(src.join("a.png"), png(b"a")).unwrap();
    std::fs::write(src.join("b.pdf"), b"%PDF").unwrap();
    let page = e.core.create_page(ws, None, "Note").unwrap();
    // L'arbre reçoit le dossier (contenu copié, aucun lien, aucun jeton possible).
    assert!(e.core.drops().insert("t", vec![folder.clone()]));
    let r = e
        .core
        .import_files(ws, "t", None, 0, ImportMode::Copy)
        .unwrap();
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    // Éditeur : dossier refusé, deux fichiers à plat ⇒ deux jetons.
    assert!(e.core.drops().insert(
        "d",
        vec![folder.clone(), src.join("a.png"), src.join("b.pdf")]
    ));
    let r = e
        .core
        .attach_files(ws, "d", page.meta.id, ImportMode::Copy)
        .unwrap();
    assert_eq!(r.links.len(), 2, "{:?}", r.links);
    assert_eq!(r.undo_tokens.len(), 2);
    let u = e.core.undo_paste(ws, &r.undo_tokens).unwrap();
    assert_eq!(u.done.len(), 2);
    assert!(!e.root.join("WS/a.png").exists() && !e.root.join("WS/b.pdf").exists());
    for i in 0..5 {
        assert!(
            e.root.join(format!("WS/Album/photo{i}.png")).is_file(),
            "contenu du dossier jamais touché"
        );
    }
}

/// B2 : corbeille impossible ⇒ le fichier reste dans `.note/paste-undo`, une
/// seule alerte par fichier et par session ; retenté à la fermeture.
#[test]
fn failed_recycling_keeps_the_file_and_warns_once() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("workspaces");
    std::fs::create_dir_all(&root).unwrap();
    let sink = Arc::new(CollectingSink::default());
    let core = Arc::new(AppCore::new(tmp.path().join("config"), sink.clone()));
    let attempts = Arc::new(Mutex::new(0usize));
    let n = Arc::clone(&attempts);
    let refuse: Discard = Arc::new(move |_: &Path| {
        *n.lock().unwrap() += 1;
        Err(std::io::Error::other("corbeille indisponible"))
    });
    core.set_discard(refuse);
    let ws = core
        .create_workspace(&root.join("WS").to_string_lossy(), "WS")
        .unwrap()
        .id;
    core.set_active_workspace(ws).unwrap();
    let page = core.create_page(ws, None, "Note").unwrap();
    let a = core
        .paste_image(ws, page.meta.id, &png(b"a"), at())
        .unwrap();
    let token = a.undo_token.unwrap();
    core.undo_paste(ws, &[token]).unwrap();
    sink.take();
    core.release_pastes(ws, &[token]).unwrap();
    let stashed = note_core::paste::paste_token_dir(&root.join("WS"), token).join(&a.name);
    assert!(stashed.is_file(), "jamais supprimé");
    let warnings = |events: &[AppEvent]| {
        events
            .iter()
            .filter(|e| matches!(e, AppEvent::StoreWarning(_)))
            .count()
    };
    assert_eq!(warnings(&sink.take()), 1);
    // Bascule : nouvel essai à la fermeture, fichier toujours gardé.
    let other = core
        .create_workspace(&root.join("Autre").to_string_lossy(), "Autre")
        .unwrap()
        .id;
    core.set_active_workspace(other).unwrap();
    assert!(stashed.is_file());
    assert_eq!(*attempts.lock().unwrap(), 2);
}

/// S2 : deux Ctrl+Z concurrents sur le même jeton : un seul agit, l'autre
/// répond `busy` ou trouve le travail fait ; jamais deux mises de côté.
#[test]
fn concurrent_undos_are_consistent() {
    let e = env();
    let ws = e.open("WS");
    let page = e.core.create_page(ws, None, "Note").unwrap();
    let a = e
        .core
        .paste_image(ws, page.meta.id, &png(b"a"), at())
        .unwrap();
    let token = a.undo_token.unwrap();
    let handles: Vec<_> = (0..4)
        .map(|_| {
            let core = Arc::clone(&e.core);
            std::thread::spawn(move || core.undo_paste(ws, &[token]).unwrap())
        })
        .collect();
    let reports: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    for r in &reports {
        assert!(
            r.done == [token] || r.kept.iter().all(|k| k.code == PasteKeptCode::Busy),
            "{r:?}"
        );
    }
    assert!(reports.iter().any(|r| r.done == [token]));
    assert!(!e.root.join("WS").join(&a.name).exists());
    assert_eq!(e.core.redo_paste(ws, &[token]).unwrap().done, [token]);
    assert!(e.root.join("WS").join(&a.name).is_file());
}

/// C3 : rétablissement impossible (nom repris) : motif `nameTaken`, fichier
/// gardé de côté, l'autre fichier intact.
#[test]
fn redo_reports_name_taken() {
    let e = env();
    let ws = e.open("WS");
    let page = e.core.create_page(ws, None, "Note").unwrap();
    let a = e
        .core
        .paste_image(ws, page.meta.id, &png(b"a"), at())
        .unwrap();
    let token = a.undo_token.unwrap();
    e.core.undo_paste(ws, &[token]).unwrap();
    std::fs::write(e.root.join("WS").join(&a.name), b"autre").unwrap();
    let y = e.core.redo_paste(ws, &[token]).unwrap();
    assert!(y.done.is_empty());
    assert_eq!(y.kept[0].code, PasteKeptCode::NameTaken);
    assert_eq!(
        std::fs::read(e.root.join("WS").join(&a.name)).unwrap(),
        b"autre"
    );
}
