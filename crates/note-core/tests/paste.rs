//! Collage d'une image sans chemin (`FsPageStore::import_bytes`) et
//! annulation d'un collage (`stash_pasted` / `unstash_pasted`, purge) —
//! décisions du 27/11/2026, section 8.

use std::fs;
use std::path::{Path, PathBuf};

use chrono::{NaiveDate, NaiveDateTime};
use note_core::paste::{
    MAX_PASTE_BYTES, file_stamp, paste_stash_dir, paste_token_dir, purge_paste_stash,
};
use note_core::paste::{hash_bytes, paste_confirm_marker, paste_keep_note};
use note_core::{
    CoreError, FsPageStore, KeptCode, PageStore, PasteUndoOutcome, Uuid, attachment_id,
    init_workspace,
};

struct Env {
    _tmp: tempfile::TempDir,
    ws: PathBuf,
    store: std::sync::Arc<FsPageStore>,
}

fn env() -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("ws");
    fs::create_dir_all(&ws).unwrap();
    init_workspace(&ws, "Test").unwrap();
    let store = std::sync::Arc::new(FsPageStore::open(&ws).unwrap());
    Env {
        _tmp: tmp,
        ws,
        store,
    }
}

fn at(h: u32, m: u32, s: u32) -> NaiveDateTime {
    NaiveDate::from_ymd_opt(2026, 11, 27)
        .unwrap()
        .and_hms_opt(h, m, s)
        .unwrap()
}

/// PNG minimal valide en signature (le contenu n'est pas décodé).
fn png(tail: &[u8]) -> Vec<u8> {
    let mut v = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    v.extend_from_slice(tail);
    v
}

/// Temporaires `.~note-*` restant sous `dir` (dossiers cachés compris).
fn temp_files(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in fs::read_dir(&d).unwrap().flatten() {
            if e.file_type().unwrap().is_dir() {
                stack.push(e.path());
            } else if e.file_name().to_string_lossy().starts_with(".~note-") {
                out.push(e.path());
            }
        }
    }
    out
}

fn kept(o: PasteUndoOutcome) -> String {
    kept_code(o).1
}

fn kept_code(o: PasteUndoOutcome) -> (KeptCode, String) {
    match o {
        PasteUndoOutcome::Kept { code, reason } => (code, reason),
        other => panic!("attendu Kept, obtenu {other:?}"),
    }
}

// ------------------------------------------------------------- L1 : octets

#[test]
fn bytes_png_is_named_by_timestamp_linked_and_byte_exact() {
    let e = env();
    let folder = e.store.create_page(None, "Notes", true).unwrap();
    let page = e
        .store
        .create_page(Some(folder.meta.id), "Ma page", false)
        .unwrap();
    let data = png(b"pixels");
    let r = e
        .store
        .import_bytes(page.meta.id, &data, at(9, 5, 7))
        .unwrap();
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(r.imported.len(), 1);
    assert_eq!(r.imported[0].name, "Image collée 2026-11-27 09-05-07.png");
    assert_eq!(
        r.links,
        vec!["![Image collée 2026-11-27 09-05-07.png](<Image collée 2026-11-27 09-05-07.png>)"]
    );
    let path =
        e.ws.join("Notes")
            .join("Image collée 2026-11-27 09-05-07.png");
    assert_eq!(fs::read(&path).unwrap(), data);
    assert_eq!(
        r.imported[0].id,
        attachment_id("Notes/Image collée 2026-11-27 09-05-07.png")
    );
    // Dernier enfant du dossier de la page ; le lien inséré se résout.
    let tree = e.store.tree().unwrap();
    let notes = tree.iter().find(|n| n.meta.title == "Notes").unwrap();
    assert_eq!(notes.children.last().unwrap().meta.id, r.imported[0].id);
    e.store.update_content(page.meta.id, &r.links[0]).unwrap();
    assert_eq!(
        e.store.outgoing_links(page.meta.id).unwrap()[0].target,
        Some(r.imported[0].id)
    );
    assert!(temp_files(&e.ws).is_empty());
}

#[test]
fn bytes_on_folder_page_go_inside_the_folder() {
    let e = env();
    let folder = e.store.create_page(None, "Projet", true).unwrap();
    let r = e
        .store
        .import_bytes(
            folder.meta.id,
            &[0xFF, 0xD8, 0xFF, 0xE0, 1, 2],
            at(10, 0, 0),
        )
        .unwrap();
    assert_eq!(r.imported[0].name, "Image collée 2026-11-27 10-00-00.jpg");
    assert!(
        e.ws.join("Projet")
            .join("Image collée 2026-11-27 10-00-00.jpg")
            .is_file()
    );
}

#[test]
fn two_pastes_in_the_same_second_get_a_suffix() {
    let e = env();
    let page = e.store.create_page(None, "P", false).unwrap();
    let a = e
        .store
        .import_bytes(page.meta.id, &png(b"a"), at(11, 0, 0))
        .unwrap();
    let b = e
        .store
        .import_bytes(page.meta.id, &png(b"b"), at(11, 0, 0))
        .unwrap();
    assert_eq!(a.imported[0].name, "Image collée 2026-11-27 11-00-00.png");
    assert_eq!(
        b.imported[0].name,
        "Image collée 2026-11-27 11-00-00 (2).png"
    );
    assert_eq!(
        fs::read(e.ws.join("Image collée 2026-11-27 11-00-00.png")).unwrap(),
        png(b"a")
    );
}

#[test]
fn bad_signature_is_refused_and_nothing_is_written() {
    let e = env();
    let page = e.store.create_page(None, "P", false).unwrap();
    let before: Vec<_> = fs::read_dir(&e.ws)
        .unwrap()
        .flatten()
        .map(|d| d.file_name())
        .collect();
    for bad in [
        &b"<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"[..],
        b"MZ\x90\0\x03",
        b"",
        b"plain text",
    ] {
        let err = e
            .store
            .import_bytes(page.meta.id, bad, at(12, 0, 0))
            .unwrap_err();
        assert!(matches!(err, CoreError::InvalidImport(_)), "{err:?}");
    }
    let after: Vec<_> = fs::read_dir(&e.ws)
        .unwrap()
        .flatten()
        .map(|d| d.file_name())
        .collect();
    assert_eq!(before, after);
    assert!(temp_files(&e.ws).is_empty());
}

#[test]
fn over_cap_is_refused_before_any_write() {
    let e = env();
    let page = e.store.create_page(None, "P", false).unwrap();
    let mut big = png(&[]);
    big.resize(MAX_PASTE_BYTES as usize + 1, 0);
    let err = e
        .store
        .import_bytes(page.meta.id, &big, at(12, 0, 0))
        .unwrap_err();
    assert!(
        matches!(&err, CoreError::InvalidImport(m) if m.contains("256")),
        "{err:?}"
    );
    assert!(temp_files(&e.ws).is_empty());
}

#[test]
fn bytes_on_an_attachment_id_or_unknown_page_is_not_found() {
    let e = env();
    fs::write(e.ws.join("a.png"), png(b"x")).unwrap();
    e.store.reload().unwrap();
    for id in [attachment_id("a.png"), Uuid::nil()] {
        let err = e
            .store
            .import_bytes(id, &png(b"y"), at(13, 0, 0))
            .unwrap_err();
        assert!(matches!(err, CoreError::NotFound(_)), "{err:?}");
    }
}

// ------------------------------------------------- L3 : mise de côté

/// Colle une image dans une nouvelle page « P » ; renvoie (page, id, rel, empreinte).
fn pasted(e: &Env) -> (Uuid, Uuid, String, note_core::FileStamp) {
    let page = e.store.create_page(None, "P", false).unwrap();
    let r = e
        .store
        .import_bytes(page.meta.id, &png(b"pixels"), at(14, 0, 0))
        .unwrap();
    let (meta, stamp) = e.store.attachment_stamp(r.imported[0].id, None).unwrap();
    (page.meta.id, meta.id, meta.relative_path, stamp)
}

#[test]
fn undo_stashes_then_redo_restores_identical_bytes() {
    let e = env();
    let (page, id, rel, stamp) = pasted(&e);
    let token = Uuid::new_v4();
    let file = e.ws.join(&rel);
    assert_eq!(
        e.store.stash_pasted(page, id, &rel, &stamp, token).unwrap(),
        PasteUndoOutcome::Stashed
    );
    assert!(!file.exists(), "retiré du dossier de la page");
    let stashed = paste_token_dir(&e.ws, token).join(&rel);
    assert!(stashed.is_file(), "mis de côté, pas supprimé");
    assert!(e.store.get_attachment(id).is_err(), "retiré de l'arbre");
    let tree = e.store.tree().unwrap();
    assert!(tree.iter().all(|n| n.meta.id != id));
    // Rétablir : même chemin, mêmes octets, même id (uuid v5 du chemin).
    let out = e.store.unstash_pasted(page, token, &rel, &stamp).unwrap();
    assert_eq!(
        out,
        PasteUndoOutcome::Restored {
            id,
            rel: rel.clone()
        }
    );
    assert_eq!(fs::read(&file).unwrap(), png(b"pixels"));
    assert!(
        !paste_token_dir(&e.ws, token).exists(),
        "dossier du jeton retiré"
    );
    assert!(e.store.get_attachment(id).is_ok());
}

#[test]
fn undo_keeps_a_modified_file() {
    let e = env();
    let (page, id, rel, stamp) = pasted(&e);
    let file = e.ws.join(&rel);
    // Même taille, même date : seul le contenu change.
    let mtime = fs::metadata(&file).unwrap().modified().unwrap();
    fs::write(&file, png(b"PIXELS")).unwrap();
    fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    let token = Uuid::new_v4();
    let (code, why) = kept_code(e.store.stash_pasted(page, id, &rel, &stamp, token).unwrap());
    assert_eq!(code, KeptCode::Modified, "{why}");
    assert_eq!(
        fs::read(&file).unwrap(),
        png(b"PIXELS"),
        "en place, modification gardée"
    );
    assert!(e.store.get_attachment(id).is_ok());
    assert!(!paste_token_dir(&e.ws, token).exists());
    // Taille changée : refus dès le contrôle rapide, rien ne bouge.
    fs::write(&file, png(b"plus long")).unwrap();
    let (code, _) = kept_code(
        e.store
            .stash_pasted(page, id, &rel, &stamp, Uuid::new_v4())
            .unwrap(),
    );
    assert_eq!(code, KeptCode::Modified);
    assert!(file.is_file());
}

#[test]
fn undo_keeps_a_renamed_or_moved_file() {
    let e = env();
    let (page, id, rel, stamp) = pasted(&e);
    e.store.rename_attachment(id, "Renommée.png").unwrap();
    let why = kept(
        e.store
            .stash_pasted(page, id, &rel, &stamp, Uuid::new_v4())
            .unwrap(),
    );
    assert!(why.contains("renommé"), "{why}");
    assert!(e.ws.join("Renommée.png").is_file());
}

#[test]
fn undo_keeps_a_file_linked_from_another_page() {
    let e = env();
    let (page, id, rel, stamp) = pasted(&e);
    let other = e.store.create_page(None, "Autre", false).unwrap();
    e.store
        .update_content(other.meta.id, &format!("![x](<{rel}>)"))
        .unwrap();
    // La page du collage elle-même peut garder le lien (autosave déjà parti).
    e.store
        .update_content(page, &format!("![x](<{rel}>)"))
        .unwrap();
    let why = kept(
        e.store
            .stash_pasted(page, id, &rel, &stamp, Uuid::new_v4())
            .unwrap(),
    );
    assert!(why.contains("Autre"), "{why}");
    assert!(e.ws.join(&rel).is_file());
    // Lien retiré de l'autre page : l'annulation passe.
    e.store.update_content(other.meta.id, "").unwrap();
    assert_eq!(
        e.store
            .stash_pasted(page, id, &rel, &stamp, Uuid::new_v4())
            .unwrap(),
        PasteUndoOutcome::Stashed
    );
}

#[test]
fn redo_refuses_when_the_name_is_taken() {
    let e = env();
    let (page, id, rel, stamp) = pasted(&e);
    let token = Uuid::new_v4();
    e.store.stash_pasted(page, id, &rel, &stamp, token).unwrap();
    fs::write(e.ws.join(&rel), b"nouveau").unwrap();
    let (code, why) = kept_code(e.store.unstash_pasted(page, token, &rel, &stamp).unwrap());
    assert_eq!(code, KeptCode::NameTaken);
    assert!(why.contains("existe déjà"), "{why}");
    assert_eq!(
        fs::read(e.ws.join(&rel)).unwrap(),
        b"nouveau",
        "jamais écrasé"
    );
    assert!(
        paste_token_dir(&e.ws, token).join(&rel).is_file(),
        "gardé de côté"
    );
}

#[test]
fn redo_follows_the_page_into_its_new_folder() {
    let e = env();
    let (page, id, rel, stamp) = pasted(&e);
    let token = Uuid::new_v4();
    e.store.stash_pasted(page, id, &rel, &stamp, token).unwrap();
    let folder = e.store.create_page(None, "Rangement", true).unwrap();
    e.store.move_page(page, Some(folder.meta.id), 0).unwrap();
    match e.store.unstash_pasted(page, token, &rel, &stamp).unwrap() {
        PasteUndoOutcome::Restored { rel: new_rel, .. } => {
            assert_eq!(new_rel, format!("Rangement/{rel}"))
        }
        other => panic!("{other:?}"),
    }
    assert!(e.ws.join("Rangement").join(&rel).is_file());
}

#[test]
fn stash_is_hidden_from_the_tree_after_a_rescan() {
    let e = env();
    let (page, id, rel, stamp) = pasted(&e);
    e.store
        .stash_pasted(page, id, &rel, &stamp, Uuid::new_v4())
        .unwrap();
    e.store.reload().unwrap();
    let tree = e.store.tree().unwrap();
    assert_eq!(
        tree.len(),
        1,
        "seule la page : {:?}",
        tree.iter().map(|n| &n.meta.title).collect::<Vec<_>>()
    );
}

#[test]
fn purge_discards_every_stashed_file_and_removes_the_folders() {
    let e = env();
    let (page, id, rel, stamp) = pasted(&e);
    let token = Uuid::new_v4();
    e.store.stash_pasted(page, id, &rel, &stamp, token).unwrap();
    let seen = std::sync::Mutex::new(Vec::new());
    let discard = |p: &Path| {
        seen.lock()
            .unwrap()
            .push(p.file_name().unwrap().to_string_lossy().into_owned());
        fs::remove_file(p)
    };
    assert!(purge_paste_stash(&e.ws, None, &discard).is_empty());
    assert_eq!(*seen.lock().unwrap(), vec![rel.clone()]);
    assert!(!paste_stash_dir(&e.ws).exists());
    // Purge d'un seul jeton ; erreur de la corbeille : fichier gardé, erreur rendue.
    let (page2, id2, rel2, stamp2) = {
        let r = e
            .store
            .import_bytes(page, &png(b"2"), at(15, 0, 0))
            .unwrap();
        let (m, s) = e.store.attachment_stamp(r.imported[0].id, None).unwrap();
        (page, m.id, m.relative_path, s)
    };
    let t2 = Uuid::new_v4();
    e.store
        .stash_pasted(page2, id2, &rel2, &stamp2, t2)
        .unwrap();
    let errors = purge_paste_stash(&e.ws, Some(t2), &|_| {
        Err(std::io::Error::other("corbeille indisponible"))
    });
    assert_eq!(errors.len(), 1);
    assert!(paste_token_dir(&e.ws, t2).join(&rel2).is_file());
    let _ = file_stamp(&paste_token_dir(&e.ws, t2).join(&rel2)).unwrap();
}

#[test]
fn paste_undo_and_redo_are_silent_for_the_watcher() {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    let e = env();
    let (tx, rx) = mpsc::channel();
    let options = note_core::WatchOptions {
        debounce: Duration::from_millis(150),
        max_delay: Duration::from_secs(1),
    };
    let _watcher = e
        .store
        .watch(options, move |batch| {
            let _ = tx.send(batch);
        })
        .unwrap();
    let drain = |window: Duration| {
        let deadline = Instant::now() + window;
        let mut all = Vec::new();
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(batch) => all.extend(batch),
                Err(_) => break,
            }
        }
        all
    };
    drain(Duration::from_millis(400));
    let (page, id, rel, stamp) = pasted(&e);
    let token = Uuid::new_v4();
    assert_eq!(
        e.store.stash_pasted(page, id, &rel, &stamp, token).unwrap(),
        PasteUndoOutcome::Stashed
    );
    assert!(matches!(
        e.store.unstash_pasted(page, token, &rel, &stamp).unwrap(),
        PasteUndoOutcome::Restored { .. }
    ));
    let noise = drain(Duration::from_millis(1500));
    assert!(
        noise.is_empty(),
        "écritures du collage remontées : {noise:?}"
    );
}

#[test]
fn known_hash_gives_the_same_stamp_as_a_full_read() {
    let e = env();
    let page = e.store.create_page(None, "P", false).unwrap();
    let data = png(b"pixels");
    let r = e
        .store
        .import_bytes(page.meta.id, &data, at(16, 0, 0))
        .unwrap();
    // `import_bytes` rend le hachage calculé sur les octets collés.
    assert_eq!(r.imported[0].content_hash, Some(hash_bytes(&data)));
    let (_, read) = e.store.attachment_stamp(r.imported[0].id, None).unwrap();
    let (_, known) = e
        .store
        .attachment_stamp(r.imported[0].id, r.imported[0].content_hash)
        .unwrap();
    assert_eq!(read, known);
    assert_eq!(r.linked, vec![r.imported[0].id]);
}

/// C1 : écriture glissée pendant l'annulation (après le contrôle rapide, avant
/// la relecture complète) : le fichier est remis en place, `Modified`.
#[test]
fn undo_puts_back_a_file_modified_during_the_stash() {
    let e = env();
    let (page, id, rel, stamp) = pasted(&e);
    let hook: std::sync::Arc<dyn Fn(&Path) + Send + Sync> = std::sync::Arc::new(|p: &Path| {
        // Même taille, même date : seul le contenu change.
        let mtime = fs::metadata(p).unwrap().modified().unwrap();
        fs::write(p, png(b"PIXELS")).unwrap();
        fs::File::options()
            .write(true)
            .open(p)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
    });
    e.store.set_stash_hook(Some(hook));
    let token = Uuid::new_v4();
    let (code, _) = kept_code(e.store.stash_pasted(page, id, &rel, &stamp, token).unwrap());
    assert_eq!(code, KeptCode::Modified);
    assert_eq!(
        fs::read(e.ws.join(&rel)).unwrap(),
        png(b"PIXELS"),
        "remis en place, modification gardée"
    );
    assert!(e.store.get_attachment(id).is_ok(), "de retour dans l'arbre");
    assert!(!paste_token_dir(&e.ws, token).exists());
}

/// C4 : modifié pendant l'annulation ET impossible à remettre en place (nom
/// repris entre-temps) : gardé de côté avec le marqueur, jamais purgé.
#[test]
fn undo_pins_a_modified_file_that_cannot_be_put_back() {
    let e = env();
    let (page, id, rel, stamp) = pasted(&e);
    let original = e.ws.join(&rel);
    let hook: std::sync::Arc<dyn Fn(&Path) + Send + Sync> = std::sync::Arc::new(move |p: &Path| {
        fs::write(p, png(b"modifie pendant")).unwrap();
        fs::write(&original, b"nouveau venu").unwrap();
    });
    e.store.set_stash_hook(Some(hook));
    let token = Uuid::new_v4();
    let (code, why) = kept_code(e.store.stash_pasted(page, id, &rel, &stamp, token).unwrap());
    assert_eq!(code, KeptCode::Pinned);
    assert!(why.contains("paste-undo"), "{why}");
    let dir = paste_token_dir(&e.ws, token);
    assert_eq!(fs::read(dir.join(&rel)).unwrap(), png(b"modifie pendant"));
    assert!(
        !paste_confirm_marker(&e.ws, token).exists(),
        "jamais confirmé, donc jamais purgeable"
    );
    assert!(paste_keep_note(&e.ws, token).is_file());
    assert_eq!(
        fs::read(e.ws.join(&rel)).unwrap(),
        b"nouveau venu",
        "jamais écrasé"
    );
    // Ni purge globale ni purge du jeton ne le touchent ; le rétablissement non plus.
    assert!(purge_paste_stash(&e.ws, None, &|_| panic!("purgé")).is_empty());
    assert!(purge_paste_stash(&e.ws, Some(token), &|_| panic!("purgé")).is_empty());
    assert!(dir.join(&rel).is_file());
    assert_eq!(
        kept_code(e.store.unstash_pasted(page, token, &rel, &stamp).unwrap()).0,
        KeptCode::Modified
    );
}

#[test]
fn links_are_reported_for_top_level_items_only() {
    use note_core::{ImportControl, ImportDest, ImportMode, ImportedKind};
    let e = env();
    let page = e.store.create_page(None, "P", false).unwrap();
    let src = e._tmp.path().join("src");
    fs::create_dir_all(src.join("Dossier")).unwrap();
    fs::write(src.join("Dossier").join("dedans.png"), png(b"d")).unwrap();
    fs::write(src.join("seul.png"), png(b"s")).unwrap();
    let cancel = std::sync::atomic::AtomicBool::new(false);
    let progress = |_: &str, _: u64, _: u64| {};
    let ctl = ImportControl {
        cancel: &cancel,
        progress: &progress,
    };
    // Arbre : dossier importé avec son contenu, aucun lien.
    let r = e
        .store
        .import(
            &[src.join("Dossier")],
            ImportDest::Tree {
                parent: None,
                index: 0,
            },
            ImportMode::Copy,
            &ctl,
        )
        .unwrap();
    assert!(
        r.imported
            .iter()
            .any(|i| i.kind == ImportedKind::Attachment),
        "{:?}",
        r.imported
    );
    assert!(r.linked.is_empty() && r.links.is_empty());
    // Éditeur : le dossier est refusé, seul le fichier à plat a un lien.
    let r = e
        .store
        .import(
            &[src.join("Dossier"), src.join("seul.png")],
            ImportDest::Beside { page: page.meta.id },
            ImportMode::Copy,
            &ctl,
        )
        .unwrap();
    assert_eq!(r.links.len(), 1);
    assert_eq!(r.linked.len(), 1);
    let seul = r.imported.iter().find(|i| i.name == "seul.png").unwrap();
    assert_eq!(r.linked[0], seul.id);
    assert!(
        seul.content_hash.is_some(),
        "hachage calculé pendant la copie"
    );
}

// ------------------------------------------------- octets nommés par l'app

#[test]
fn named_bytes_are_written_beside_the_note_like_a_paste() {
    let e = env();
    let folder = e.store.create_page(None, "Projets 2026 é", true).unwrap();
    let page = e
        .store
        .create_page(Some(folder.meta.id), "Note", false)
        .unwrap();
    let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>";
    let r = e
        .store
        .import_named_bytes(page.meta.id, svg, "Graphique 2026-12-09 14-03-22.svg")
        .unwrap();
    assert_eq!(r.imported.len(), 1);
    assert_eq!(r.imported[0].name, "Graphique 2026-12-09 14-03-22.svg");
    assert_eq!(r.imported[0].content_hash, Some(hash_bytes(svg)));
    assert_eq!(
        r.links,
        ["![Graphique 2026-12-09 14-03-22.svg](<Graphique 2026-12-09 14-03-22.svg>)"]
    );
    let file =
        e.ws.join("Projets 2026 é/Graphique 2026-12-09 14-03-22.svg");
    assert_eq!(fs::read(&file).unwrap(), svg);
    // Doublon : « (2) », jamais d'écrasement.
    let r2 = e
        .store
        .import_named_bytes(page.meta.id, b"<svg/>", "Graphique 2026-12-09 14-03-22.svg")
        .unwrap();
    assert_eq!(r2.imported[0].name, "Graphique 2026-12-09 14-03-22 (2).svg");
    assert_eq!(fs::read(&file).unwrap(), svg);
    // Cache et index à jour : la pièce jointe est connue du store.
    let id = r.imported[0].id;
    assert_eq!(
        e.store.attachment_stamp(id, None).unwrap().0.relative_path,
        "Projets 2026 é/Graphique 2026-12-09 14-03-22.svg"
    );
    let atts = fs::read_to_string(e.ws.join(".note/attachments.json"))
        .unwrap()
        .to_lowercase();
    assert!(
        atts.contains("projets 2026 é/graphique 2026-12-09 14-03-22.svg"),
        "{atts}"
    );
    assert!(temp_files(&e.ws).is_empty());
}

#[test]
fn named_bytes_refuse_bad_names_and_unknown_pages() {
    let e = env();
    let page = e.store.create_page(None, "Note", false).unwrap();
    for bad in [
        "",
        "a/b.svg",
        r"..\x.svg",
        "x:y.svg",
        "con.svg",
        "desktop.ini",
        "page.md",
        ".note",
        "a.svg.",
    ] {
        let err = e
            .store
            .import_named_bytes(page.meta.id, b"<svg/>", bad)
            .unwrap_err();
        assert!(
            matches!(err, CoreError::InvalidImport(_)),
            "{bad} : {err:?}"
        );
    }
    assert!(matches!(
        e.store
            .import_named_bytes(Uuid::new_v4(), b"<svg/>", "a.svg")
            .unwrap_err(),
        CoreError::NotFound(_)
    ));
    let att = e
        .store
        .import_named_bytes(page.meta.id, b"<svg/>", "a.svg")
        .unwrap()
        .imported[0]
        .id;
    assert!(matches!(
        e.store
            .import_named_bytes(att, b"<svg/>", "b.svg")
            .unwrap_err(),
        CoreError::NotFound(_)
    ));
    let mut names: Vec<String> = fs::read_dir(&e.ws)
        .unwrap()
        .flatten()
        .map(|d| d.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(names, [".note", "Note.md", "a.svg"]);
}
