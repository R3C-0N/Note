//! Mode fichier simple (décisions du 16/12/2026,
//! `docs/decisions-2026-12-16-fichier-simple.md`) : ouverture, fidélité à
//! l'octet, fins de ligne, BOM, lecture seule, refus d'un fichier non ouvert,
//! modifications externes, collage d'image, passerelle vers un espace et
//! assistant (doublure `ScriptedCli`, jamais le vrai CLI).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use note_app_lib::ai::{ScriptedCli, testing};
use note_app_lib::config::Settings;
use note_app_lib::dto::{
    AiAction, AiRequest, AiScope, AiStart, FileKind, FileSaveStatus, FileTransferMode, LineEnding,
};
use note_app_lib::error::ErrorKind;
use note_app_lib::events::{AppEvent, CollectingSink, FileChangeKind};
use note_app_lib::files::FILES_AI_WORKSPACE;
use note_app_lib::state::AppCore;
use uuid::Uuid;

struct Env {
    tmp: tempfile::TempDir,
    sink: Arc<CollectingSink>,
    core: Arc<AppCore>,
}

fn env() -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let sink = Arc::new(CollectingSink::default());
    let core = Arc::new(AppCore::new(tmp.path().join("config"), sink.clone()));
    Env { tmp, sink, core }
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

impl Env {
    /// Fichier `name` dans le dossier « Documents » (hors de tout espace).
    fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let dir = self.tmp.path().join("Documents");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        std::fs::write(&p, bytes).unwrap();
        p
    }

    fn open(&self, p: &Path) -> Uuid {
        self.core.files().open_path(p).unwrap().0.id
    }

    /// Crée un espace `name` (sans l'activer).
    fn workspace(&self, name: &str) -> (Uuid, PathBuf) {
        let root = self.tmp.path().join("espaces").join(name);
        let ws = self.core.create_workspace(&s(&root), name).unwrap();
        (ws.id, root)
    }
}

/// Le texte d'une page tel qu'il est sur le disque, sans l'entête Note.
fn body_of(path: &Path) -> String {
    let text = std::fs::read_to_string(path).unwrap();
    note_core::frontmatter::parse(&text).body
}

fn png(tail: &[u8]) -> Vec<u8> {
    let mut v = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    v.extend_from_slice(tail);
    v
}

fn at(h: u32) -> chrono::NaiveDateTime {
    chrono::NaiveDate::from_ymd_opt(2026, 12, 16)
        .unwrap()
        .and_hms_opt(h, 0, 0)
        .unwrap()
}

#[test]
fn untouched_file_stays_byte_identical() {
    let e = env();
    let bytes = b"\xEF\xBB\xBF# Titre\r\n\r\nTexte\r\n";
    let p = e.file("Note.md", bytes);
    let (view, new) = e.core.files().open_path(&p).unwrap();
    assert!(new);
    assert_eq!(view.kind, FileKind::Markdown);
    assert_eq!(view.text, "# Titre\n\nTexte\n");
    assert!(view.bom);
    assert_eq!(view.line_ending, LineEnding::Crlf);
    assert_eq!(view.read_only, None);
    // Même texte renvoyé : rien n'est écrit.
    assert_eq!(
        e.core.files().save(view.id, &view.text, false).unwrap(),
        FileSaveStatus::Unchanged
    );
    e.core.files().close(view.id);
    assert_eq!(std::fs::read(&p).unwrap(), bytes);
}

#[test]
fn save_restores_crlf_and_bom() {
    let e = env();
    let p = e.file("Note.md", b"\xEF\xBB\xBFa\r\nb\r\n");
    let id = e.open(&p);
    assert_eq!(
        e.core.files().save(id, "a\nb\nc\n", false).unwrap(),
        FileSaveStatus::Saved
    );
    assert_eq!(std::fs::read(&p).unwrap(), b"\xEF\xBB\xBFa\r\nb\r\nc\r\n");
    // Texte reçu avec des CRLF : pas de « \r\r\n ».
    e.core.files().save(id, "a\r\nd\r\n", false).unwrap();
    assert_eq!(std::fs::read(&p).unwrap(), b"\xEF\xBB\xBFa\r\nd\r\n");
}

#[test]
fn lf_file_without_bom_stays_lf() {
    let e = env();
    let p = e.file("notes.txt", b"un\ndeux\n");
    let id = e.open(&p);
    let view = e.core.files().get(id).unwrap();
    assert_eq!(view.kind, FileKind::Text);
    assert!(!view.bom);
    assert_eq!(view.line_ending, LineEnding::Lf);
    e.core.files().save(id, "un\ndeux\ntrois\n", false).unwrap();
    assert_eq!(std::fs::read(&p).unwrap(), b"un\ndeux\ntrois\n");
    // Aucun fichier temporaire laissé à côté.
    let names: Vec<_> = std::fs::read_dir(p.parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names.len(), 1, "{names:?}");
}

#[test]
fn invalid_utf8_opens_read_only_and_is_never_written() {
    let e = env();
    let bytes = b"caf\xE9 cr\xE8me\r\n";
    let p = e.file("latin1.txt", bytes);
    let view = e.core.files().open_path(&p).unwrap().0;
    assert!(view.read_only.is_some());
    let err = e.core.files().save(view.id, "autre", true).unwrap_err();
    assert_eq!(err.kind, ErrorKind::UnsafeWrite);
    assert_eq!(std::fs::read(&p).unwrap(), bytes);
    // UTF-16 : lecture seule aussi.
    let p16 = e.file("u16.txt", b"\xFF\xFEa\0b\0");
    let v16 = e.core.files().open_path(&p16).unwrap().0;
    assert_eq!(v16.text, "ab");
    assert!(v16.read_only.is_some());
}

#[test]
fn only_open_files_are_accepted() {
    let e = env();
    let stranger = Uuid::new_v4();
    assert_eq!(
        e.core.files().save(stranger, "x", true).unwrap_err().kind,
        ErrorKind::NotFound
    );
    assert_eq!(
        e.core.files().get(stranger).unwrap_err().kind,
        ErrorKind::NotFound
    );
    assert_eq!(
        e.core.files().reload(stranger).unwrap_err().kind,
        ErrorKind::NotFound
    );
    assert_eq!(
        e.core
            .files()
            .paste_image(stranger, &png(b"x"), at(9))
            .unwrap_err()
            .kind,
        ErrorKind::NotFound
    );
    assert!(
        e.core
            .files()
            .preview(stranger, &["a.png".into()])
            .is_none()
    );
    // Fermé : refusé aussi.
    let p = e.file("Note.md", b"x");
    let id = e.open(&p);
    e.core.files().close(id);
    assert_eq!(
        e.core.files().save(id, "y", true).unwrap_err().kind,
        ErrorKind::NotFound
    );
    assert_eq!(std::fs::read(&p).unwrap(), b"x");
    // Autre extension : refusée.
    let exe = e.file("outil.exe", b"MZ");
    assert_eq!(
        e.core.files().open_path(&exe).unwrap_err().kind,
        ErrorKind::InvalidInput
    );
}

#[test]
fn same_file_opens_once_and_reactivates_its_tab() {
    let e = env();
    let p = e.file("Note.md", b"x");
    let (a, new_a) = e.core.files().open_path(&p).unwrap();
    let upper = p.with_file_name("NOTE.md");
    let (b, new_b) = e.core.files().open_path(&upper).unwrap();
    assert!(new_a);
    assert!(!new_b);
    assert_eq!(a.id, b.id);
    assert_eq!(e.core.files().list().len(), 1);
    let opened = e
        .sink
        .snapshot()
        .into_iter()
        .filter(|ev| matches!(ev, AppEvent::FileOpened(o) if o.file_id == a.id))
        .count();
    assert_eq!(opened, 2);
}

#[test]
fn refused_launch_paths_become_notices() {
    let e = env();
    let ok = e.file("a.md", b"a");
    let bad = e.file("b.pdf", b"%PDF");
    assert_eq!(e.core.files().open_paths(&[ok, bad]), 1);
    let session = e.core.files().session();
    assert_eq!(session.files.len(), 1);
    assert_eq!(session.notices.len(), 1);
    assert!(e.core.files().session().notices.is_empty());
}

#[test]
fn external_change_is_reported_once_and_blocks_a_plain_save() {
    let e = env();
    let p = e.file("Note.md", b"un\n");
    let id = e.open(&p);
    // Écriture de Note : jamais signalée.
    e.core.files().save(id, "deux\n", false).unwrap();
    assert!(e.core.files().poll().is_empty());
    std::fs::write(&p, b"externe\n").unwrap();
    let changes = e.core.files().poll();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].kind, FileChangeKind::Modified);
    assert!(e.core.files().poll().is_empty(), "signalé une seule fois");
    assert_eq!(
        e.core.files().save(id, "local\n", false).unwrap(),
        FileSaveStatus::Conflict
    );
    assert_eq!(std::fs::read(&p).unwrap(), b"externe\n");
    // « Recharger ».
    assert_eq!(e.core.files().reload(id).unwrap().text, "externe\n");
    // « Garder ma version » après un nouveau changement.
    std::fs::write(&p, b"encore\n").unwrap();
    assert_eq!(
        e.core.files().save(id, "local\n", true).unwrap(),
        FileSaveStatus::Saved
    );
    assert_eq!(std::fs::read(&p).unwrap(), b"local\n");
    assert!(e.core.files().poll().is_empty());
}

#[test]
fn removal_is_reported_and_save_here_recreates_the_file() {
    let e = env();
    let p = e.file("Note.md", b"texte\n");
    let id = e.open(&p);
    std::fs::remove_file(&p).unwrap();
    let changes = e.core.files().poll();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].kind, FileChangeKind::Removed);
    assert!(e.core.files().poll().is_empty());
    assert!(e.core.files().get(id).unwrap().missing);
    assert_eq!(
        e.core.files().save(id, "texte modifié\n", false).unwrap(),
        FileSaveStatus::Missing
    );
    assert!(!p.exists());
    assert_eq!(
        e.core.files().save(id, "texte modifié\n", true).unwrap(),
        FileSaveStatus::Saved
    );
    assert_eq!(std::fs::read(&p).unwrap(), b"texte modifi\xC3\xA9\n");
    assert!(!e.core.files().get(id).unwrap().missing);
    // Dossier disparu : jamais recréé.
    std::fs::remove_dir_all(p.parent().unwrap()).unwrap();
    assert!(e.core.files().save(id, "x\n", true).is_err());
    assert!(!p.parent().unwrap().exists());
}

#[test]
fn pasted_image_goes_to_the_assets_folder_of_a_markdown_file() {
    let e = env();
    let p = e.file("Ma note.md", b"x");
    let id = e.open(&p);
    let assets = p.with_file_name("Ma note.assets");
    assert!(
        !assets.exists(),
        "dossier créé seulement au premier collage"
    );
    let r1 = e.core.files().paste_image(id, &png(b"1"), at(9)).unwrap();
    assert_eq!(r1.name, "Image collée 2026-12-16 09-00-00.png");
    assert_eq!(
        r1.link,
        "![Image collée 2026-12-16 09-00-00.png](<Ma note.assets/Image collée 2026-12-16 09-00-00.png>)"
    );
    assert_eq!(std::fs::read(assets.join(&r1.name)).unwrap(), png(b"1"));
    let r2 = e.core.files().paste_image(id, &png(b"2"), at(9)).unwrap();
    assert_eq!(r2.name, "Image collée 2026-12-16 09-00-00 (2).png");
    // Le texte du fichier n'est pas touché par le collage (le lien est inséré par l'éditeur).
    assert_eq!(std::fs::read(&p).unwrap(), b"x");
    // Aperçu servi depuis le dossier du fichier, rien au-dessus.
    let seg = |a: &str, b: &str| vec![a.to_string(), b.to_string()];
    assert!(
        e.core
            .files()
            .preview(id, &seg("Ma note.assets", &r1.name))
            .is_some()
    );
    assert!(
        e.core
            .files()
            .preview(id, &seg("..", "Documents"))
            .is_none()
    );
    // Pas une image : refusé.
    assert_eq!(
        e.core
            .files()
            .paste_image(id, b"<svg/>", at(9))
            .unwrap_err()
            .kind,
        ErrorKind::InvalidInput
    );
    // `.txt` : refusé, aucun dossier.
    let t = e.file("brut.txt", b"x");
    let tid = e.open(&t);
    assert!(e.core.files().paste_image(tid, &png(b"1"), at(9)).is_err());
    assert!(!t.with_file_name("brut.assets").exists());
}

#[test]
fn copy_to_the_active_workspace_keeps_the_original_intact() {
    let e = env();
    let (ws, root) = e.workspace("Perso");
    e.core.set_active_workspace(ws).unwrap();
    let original = b"# Recette\r\n\r\n![](<Recette.assets/a.png>)\r\n";
    let p = e.file("Recette.md", original);
    std::fs::create_dir_all(p.with_file_name("Recette.assets")).unwrap();
    std::fs::write(p.with_file_name("Recette.assets").join("a.png"), png(b"a")).unwrap();
    let id = e.open(&p);
    let report = e
        .core
        .file_add_to_workspace(id, ws, FileTransferMode::Copy)
        .unwrap();
    assert_eq!(report.workspace_id, ws);
    assert_eq!(report.title, "Recette");
    // Original et images intacts.
    assert_eq!(std::fs::read(&p).unwrap(), original);
    assert!(p.with_file_name("Recette.assets").join("a.png").is_file());
    // Copie dans l'espace : entête Note ajouté, texte et images.
    let copy = root.join("Recette.md");
    let text = std::fs::read_to_string(&copy).unwrap();
    assert!(text.contains(&format!("id: {}", report.page_id)), "{text}");
    assert_eq!(
        body_of(&copy).replace("\r\n", "\n"),
        "# Recette\n\n![](<Recette.assets/a.png>)\n"
    );
    assert_eq!(
        std::fs::read(root.join("Recette.assets").join("a.png")).unwrap(),
        png(b"a")
    );
    // Page connue de l'espace actif, demande d'ouverture gardée, onglet fermé.
    assert_eq!(
        e.core.get_page(ws, report.page_id).unwrap().meta.title,
        "Recette"
    );
    let request = e.core.take_open_request().unwrap();
    assert_eq!(
        (request.workspace_id, request.page_id),
        (ws, report.page_id)
    );
    assert!(e.core.take_open_request().is_none());
    assert!(e.core.files().get(id).is_err());
    assert!(
        e.sink
            .snapshot()
            .iter()
            .any(|ev| matches!(ev, AppEvent::OpenPageRequested(o) if o.page_id == report.page_id))
    );
}

#[test]
fn move_with_a_name_collision_renames_the_assets_and_their_links() {
    let e = env();
    let (ws, root) = e.workspace("Perso");
    e.core.set_active_workspace(ws).unwrap();
    e.core.create_page(ws, None, "Note").unwrap();
    let p = e.file(
        "Note.md",
        b"Voir ![](<Note.assets/a.png>) et ![](Note.assets/b.png)\n",
    );
    let assets = p.with_file_name("Note.assets");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("a.png"), png(b"a")).unwrap();
    std::fs::write(assets.join("b.png"), png(b"b")).unwrap();
    let id = e.open(&p);
    let report = e
        .core
        .file_add_to_workspace(id, ws, FileTransferMode::Move)
        .unwrap();
    assert_eq!(report.title, "Note (2)");
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);
    // Original déplacé : plus rien à côté.
    assert!(!p.exists());
    assert!(!assets.exists());
    let moved = root.join("Note (2).md");
    assert_eq!(
        body_of(&moved),
        "Voir ![](<Note (2).assets/a.png>) et ![](Note%20(2).assets/b.png)\n"
    );
    assert!(root.join("Note (2).assets").join("a.png").is_file());
    assert!(root.join("Note (2).assets").join("b.png").is_file());
    assert_eq!(
        e.core.get_page(ws, report.page_id).unwrap().content,
        "Voir ![](<Note (2).assets/a.png>) et ![](Note%20(2).assets/b.png)\n"
    );
}

#[test]
fn text_file_moved_to_an_inactive_workspace_becomes_a_page() {
    let e = env();
    let (other, other_root) = e.workspace("Travail");
    let (active, _) = e.workspace("Perso");
    e.core.set_active_workspace(active).unwrap();
    let p = e.file("liste.txt", b"lait\r\npain\r\n");
    let id = e.open(&p);
    let report = e
        .core
        .file_add_to_workspace(id, other, FileTransferMode::Move)
        .unwrap();
    assert_eq!(report.title, "liste");
    assert!(!p.exists(), "original .txt supprimé");
    let page = other_root.join("liste.md");
    assert_eq!(body_of(&page), "lait\r\npain\r\n");
    // L'espace actif n'a pas changé ; l'autre espace connaît la page à l'ouverture.
    assert_eq!(e.core.get_active_workspace().unwrap().unwrap().id, active);
    e.core.set_active_workspace(other).unwrap();
    assert_eq!(
        e.core.get_page(other, report.page_id).unwrap().meta.title,
        "liste"
    );
}

#[test]
fn file_ai_request_uses_the_file_and_the_files_workspace() {
    let e = env();
    e.core
        .set_settings(Settings {
            ai_consent: Some(true),
            ..Settings::default()
        })
        .unwrap();
    e.core
        .ai()
        .set_provider(Arc::new(ScriptedCli::text(testing::SUCCESS)));
    let p = e.file("Note.md", b"Le chat dort.");
    let id = e.open(&p);
    let request = |page: Uuid| AiRequest {
        request_id: Uuid::new_v4(),
        action: AiAction::Chat,
        page_id: page,
        scope: AiScope::Workspace,
        note_text: "Le chat dort.".into(),
        cursor: None,
        selection: None,
        before: None,
        after: None,
        question: Some("De quoi parle la note ?".into()),
        instruction: None,
        target_lang: None,
        history: vec![],
        attachments: vec![],
    };
    assert_eq!(
        e.core
            .file_ai_start(request(Uuid::new_v4()))
            .unwrap_err()
            .kind,
        ErrorKind::NotFound
    );
    let req = request(id);
    let rid = req.request_id;
    assert_eq!(e.core.file_ai_start(req).unwrap(), AiStart::Started);
    let start = Instant::now();
    loop {
        let events: Vec<_> = e
            .sink
            .snapshot()
            .into_iter()
            .filter_map(|ev| match ev {
                AppEvent::AiStream(a) if a.request_id == rid => Some(a),
                _ => None,
            })
            .collect();
        if events.iter().any(|a| {
            matches!(
                a.event,
                note_app_lib::events::AiStreamEvent::Done
                    | note_app_lib::events::AiStreamEvent::Error { .. }
            )
        }) {
            assert!(events.iter().all(|a| a.workspace_id == FILES_AI_WORKSPACE));
            // Portée ramenée à la note : aucune lecture d'espace (`sources`).
            assert!(
                !events.iter().any(|a| matches!(
                    a.event,
                    note_app_lib::events::AiStreamEvent::Sources { .. }
                ))
            );
            assert!(matches!(
                events.last().unwrap().event,
                note_app_lib::events::AiStreamEvent::Done
            ));
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(15), "{events:?}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

// ------------------------------------------------- corrections de relecture

/// Avertissements de la passerelle, joints (pour les messages d'échec).
fn joined(w: &[String]) -> String {
    w.join(" | ")
}

#[cfg(windows)]
#[test]
fn move_with_the_original_kept_copies_the_assets() {
    let e = env();
    let (ws, root) = e.workspace("Perso");
    e.core.set_active_workspace(ws).unwrap();
    let p = e.file("Note.md", b"![](<Note.assets/a.png>)\n");
    let assets = p.with_file_name("Note.assets");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("a.png"), png(b"a")).unwrap();
    let id = e.open(&p);
    // Ouvert en écriture ailleurs : l'import le lit en partage et le garde.
    let held = std::fs::OpenOptions::new().write(true).open(&p).unwrap();
    let report = e
        .core
        .file_add_to_workspace(id, ws, FileTransferMode::Move)
        .unwrap();
    drop(held);
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.starts_with("original gardé")),
        "{}",
        joined(&report.warnings)
    );
    assert!(p.is_file(), "original gardé");
    assert!(assets.join("a.png").is_file(), "ses images restent à côté");
    assert!(
        root.join("Note.assets").join("a.png").is_file(),
        "et sont copiées"
    );
}

#[test]
fn a_text_file_never_takes_the_images_of_its_markdown_namesake() {
    let e = env();
    let (ws, root) = e.workspace("Perso");
    e.core.set_active_workspace(ws).unwrap();
    e.file("Note.md", b"![](<Note.assets/a.png>)\n");
    let txt = e.file("Note.txt", b"Note.assets/a.png\n");
    let assets = txt.with_file_name("Note.assets");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("a.png"), png(b"a")).unwrap();
    let id = e.open(&txt);
    e.core
        .file_add_to_workspace(id, ws, FileTransferMode::Move)
        .unwrap();
    assert!(!txt.exists());
    assert!(assets.join("a.png").is_file());
    assert!(!root.join("Note.assets").exists());
}

#[test]
fn a_markdown_file_without_links_to_its_assets_leaves_them() {
    let e = env();
    let (ws, root) = e.workspace("Perso");
    e.core.set_active_workspace(ws).unwrap();
    let p = e.file("Note.md", b"Aucune image.\n");
    let assets = p.with_file_name("Note.assets");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("a.png"), png(b"a")).unwrap();
    let id = e.open(&p);
    e.core
        .file_add_to_workspace(id, ws, FileTransferMode::Move)
        .unwrap();
    assert!(assets.join("a.png").is_file());
    assert!(!root.join("Note.assets").exists());
}

#[test]
fn assets_containing_the_workspace_are_refused_with_a_warning() {
    let e = env();
    let p = e.file("Note.md", b"![](<Note.assets/a.png>)\n");
    let assets = p.with_file_name("Note.assets");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("a.png"), png(b"a")).unwrap();
    // Espace rangé DANS le dossier d'images.
    let root = assets.join("Espace");
    let ws = e.core.create_workspace(&s(&root), "Espace").unwrap().id;
    e.core.set_active_workspace(ws).unwrap();
    let id = e.open(&p);
    let report = e
        .core
        .file_add_to_workspace(id, ws, FileTransferMode::Move)
        .unwrap();
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("non reprises") && w.contains("contient le workspace")),
        "{}",
        joined(&report.warnings)
    );
    assert!(assets.join("a.png").is_file());
    assert!(
        root.join("Note.md").is_file(),
        "la page est créée quand même"
    );
    assert!(
        e.core.files().get(id).is_err(),
        "session fermée normalement"
    );
}

#[cfg(windows)]
#[test]
fn an_assets_junction_is_never_followed() {
    let e = env();
    let (ws, root) = e.workspace("Perso");
    e.core.set_active_workspace(ws).unwrap();
    let p = e.file("Note.md", b"![](<Note.assets/a.png>)\n");
    let target = e.tmp.path().join("ailleurs");
    std::fs::create_dir_all(&target).unwrap();
    std::fs::write(target.join("a.png"), png(b"a")).unwrap();
    let link = p.with_file_name("Note.assets");
    let st = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(&target)
        .output()
        .unwrap();
    assert!(st.status.success(), "{st:?}");
    let id = e.open(&p);
    let report = e
        .core
        .file_add_to_workspace(id, ws, FileTransferMode::Move)
        .unwrap();
    assert!(
        report.warnings.iter().any(|w| w.contains("jonction")),
        "{}",
        joined(&report.warnings)
    );
    assert!(!root.join("Note.assets").exists());
    assert!(target.join("a.png").is_file(), "cible intacte");
}

#[test]
fn a_file_recreated_identical_is_reported_so_the_banner_goes_away() {
    let e = env();
    let p = e.file("Note.md", b"texte\n");
    let id = e.open(&p);
    std::fs::remove_file(&p).unwrap();
    assert_eq!(e.core.files().poll()[0].kind, FileChangeKind::Removed);
    std::fs::write(&p, b"texte\n").unwrap();
    let changes = e.core.files().poll();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].kind, FileChangeKind::Modified);
    assert!(!e.core.files().get(id).unwrap().missing);
    assert!(e.core.files().poll().is_empty());
    // L'enregistrement normal reprend.
    assert_eq!(
        e.core.files().save(id, "suite\n", false).unwrap(),
        FileSaveStatus::Saved
    );
}

#[test]
fn a_plain_save_rereads_the_content_not_only_size_and_date() {
    let e = env();
    let p = e.file("Note.md", b"abc\n");
    let id = e.open(&p);
    let modified = std::fs::metadata(&p).unwrap().modified().unwrap();
    // Même taille, même date : seul le contenu dit le changement.
    std::fs::write(&p, b"xyz\n").unwrap();
    let f = std::fs::OpenOptions::new().write(true).open(&p).unwrap();
    f.set_modified(modified).unwrap();
    drop(f);
    assert_eq!(
        e.core.files().save(id, "local\n", false).unwrap(),
        FileSaveStatus::Conflict
    );
    assert_eq!(std::fs::read(&p).unwrap(), b"xyz\n");
}

#[test]
fn a_file_that_keeps_changing_is_polled_less_often() {
    let e = env();
    let p = e.file("journal.txt", b"0\n");
    e.open(&p);
    // Tailles toutes différentes : `poll` se fie à taille + date, et sur une
    // machine rapide la date peut ne pas avoir bougé entre deux écritures.
    std::fs::write(&p, b"01\n").unwrap();
    assert_eq!(e.core.files().poll().len(), 1);
    std::fs::write(&p, b"012\n").unwrap();
    assert_eq!(e.core.files().poll().len(), 1);
    // 2e changement d'affilée : relectures espacées.
    std::fs::write(&p, b"0123\n").unwrap();
    assert!(e.core.files().poll().is_empty());
}

#[test]
fn transfer_accepts_utf16_markdown_and_refuses_non_text() {
    let e = env();
    let (ws, root) = e.workspace("Perso");
    e.core.set_active_workspace(ws).unwrap();
    // UTF-16 LE avec BOM : lecture seule dans la fenêtre, mais importable.
    let mut utf16 = vec![0xFF, 0xFE];
    for u in "# Titre\r\n".encode_utf16() {
        utf16.extend_from_slice(&u.to_le_bytes());
    }
    let p16 = e.file("Seize.md", &utf16);
    let id16 = e.open(&p16);
    assert!(e.core.files().get(id16).unwrap().read_only.is_some());
    e.core
        .file_add_to_workspace(id16, ws, FileTransferMode::Copy)
        .unwrap();
    let page = std::fs::read(root.join("Seize.md")).unwrap();
    assert_eq!(&page[..2], &[0xFF, 0xFE], "encodage gardé");
    assert_eq!(std::fs::read(&p16).unwrap(), utf16, "original intact");
    // Pas de l'UTF-8 valide : refus clair, rien d'importé.
    let bad = e.file("latin.md", b"caf\xE9\r\n");
    let id = e.open(&bad);
    let err = e
        .core
        .file_add_to_workspace(id, ws, FileTransferMode::Move)
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::UnsafeWrite);
    assert!(bad.is_file());
    assert!(!root.join("latin.md").exists());
    assert!(e.core.files().get(id).is_ok(), "onglet gardé");
}

#[cfg(windows)]
#[test]
fn saving_keeps_attributes_and_alternate_streams_but_detaches_hard_links() {
    use std::os::windows::fs::MetadataExt;
    let e = env();
    let p = e.file("Note.md", b"un\n");
    // Flux de données alternatif et attribut « caché ».
    let ads = format!("{}:note-test", s(&p));
    std::fs::write(&ads, b"flux").unwrap();
    let st = std::process::Command::new("attrib")
        .arg("+H")
        .arg(&p)
        .output()
        .unwrap();
    assert!(st.status.success());
    let link = p.with_file_name("lien physique.md");
    std::fs::hard_link(&p, &link).unwrap();
    let id = e.open(&p);
    e.core.files().save(id, "deux\n", false).unwrap();
    assert_eq!(std::fs::read(&p).unwrap(), b"deux\n");
    assert_eq!(std::fs::read(&ads).unwrap(), b"flux", "flux gardé");
    const HIDDEN: u32 = 0x2;
    assert_ne!(
        std::fs::metadata(&p).unwrap().file_attributes() & HIDDEN,
        0,
        "attribut gardé"
    );
    let left: Vec<_> = std::fs::read_dir(p.parent().unwrap())
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".note-tmp"))
        .collect();
    assert!(left.is_empty(), "{left:?}");
    // Limite connue (§ 6) : `ReplaceFileW` donne au nom enregistré un
    // nouveau fichier ; un autre lien physique garde l'ancien contenu.
    assert_eq!(std::fs::read(&link).unwrap(), b"un\n");
}
