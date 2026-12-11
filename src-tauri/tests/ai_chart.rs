//! Graphique SVG de l'assistant (lot 10c) : `ai_save_chart_svg` assainit le
//! SVG puis l'écrit à côté de la note, comme un dépôt en copie sur l'éditeur
//! (nom horodaté, « (2) », lien relatif, jeton d'annulation), ou refuse.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use note_app_lib::error::ErrorKind;
use note_app_lib::events::{AppEvent, CollectingSink, TreeChanged};
use note_app_lib::paste::Discard;
use note_app_lib::state::AppCore;
use uuid::Uuid;

struct Env {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    sink: Arc<CollectingSink>,
    core: Arc<AppCore>,
}

fn env() -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("workspaces");
    std::fs::create_dir_all(&root).unwrap();
    let sink = Arc::new(CollectingSink::default());
    let core = Arc::new(AppCore::new(tmp.path().join("config"), sink.clone()));
    let discard: Discard = Arc::new(|p: &Path| std::fs::remove_file(p));
    core.set_discard(discard);
    Env {
        _tmp: tmp,
        root,
        sink,
        core,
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
    chrono::NaiveDate::from_ymd_opt(2026, 12, 9)
        .unwrap()
        .and_hms_opt(14, 3, 22)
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

const CHART: &str = r##"```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" onload="alert(1)">
  <script>alert(1)</script>
  <rect x="10" y="10" width="20" height="40" fill="#4a90d9"/>
  <text x="20" y="48">Été</text>
</svg>
```"##;

/// Fichiers ordinaires d'un dossier (noms).
fn files(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.path().is_file())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

#[test]
fn chart_is_sanitized_and_written_beside_the_note() {
    let e = env();
    let ws = e.open("WS");
    let folder = e.core.create_folder(ws, None, "Projets 2026 é").unwrap();
    let page = e
        .core
        .create_page(ws, Some(folder.meta.id), "Note accentuée")
        .unwrap();
    e.sink.take();

    let r = e
        .core
        .ai_save_chart_svg(ws, page.meta.id, CHART, at())
        .unwrap();
    assert_eq!(r.name, "Graphique 2026-12-09 14-03-22.svg");
    assert_eq!(
        r.rel_path,
        "Projets 2026 é/Graphique 2026-12-09 14-03-22.svg"
    );
    assert_eq!(
        r.markdown_link,
        "![Graphique 2026-12-09 14-03-22.svg](<Graphique 2026-12-09 14-03-22.svg>)"
    );
    assert_eq!(r.removed, 2, "script et onload");
    assert!(r.undo_token.is_some());
    assert_eq!(tree_changes(&e.sink.take()), 1);

    let file = e.root.join("WS/Projets 2026 é").join(&r.name);
    let written = std::fs::read_to_string(&file).unwrap();
    assert!(
        written.starts_with(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50">"#),
        "{written}"
    );
    assert!(written.contains("<text x=\"20\" y=\"48\">Été</text>"));
    assert!(!written.contains("script") && !written.contains("alert") && !written.contains("```"));

    // Même seconde : « (2) », jamais d'écrasement.
    let r2 = e
        .core
        .ai_save_chart_svg(ws, page.meta.id, CHART, at())
        .unwrap();
    assert_eq!(r2.name, "Graphique 2026-12-09 14-03-22 (2).svg");
    assert_eq!(
        r2.markdown_link,
        "![Graphique 2026-12-09 14-03-22 (2).svg](<Graphique 2026-12-09 14-03-22 (2).svg>)"
    );
    assert_ne!(r2.id, r.id);

    // Annulation comme un collage.
    let u = e.core.undo_paste(ws, &[r2.undo_token.unwrap()]).unwrap();
    assert_eq!(u.done.len(), 1, "{:?}", u.kept);
    assert!(!e.root.join("WS/Projets 2026 é").join(&r2.name).exists());
    assert!(file.is_file());
}

#[test]
fn chart_of_a_root_page_and_of_a_folder_page() {
    let e = env();
    let ws = e.open("WS");
    let page = e.core.create_page(ws, None, "Bilan").unwrap();
    let r = e
        .core
        .ai_save_chart_svg(ws, page.meta.id, "<svg viewBox=\"0 0 1 1\"/>", at())
        .unwrap();
    assert_eq!(r.rel_path, r.name);
    assert_eq!(
        std::fs::read_to_string(e.root.join("WS").join(&r.name)).unwrap(),
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>"#
    );

    // Page-dossier : dans son propre dossier (à côté de son `_index.md`).
    let folder = e.core.create_folder(ws, None, "Dossier & co").unwrap();
    let r = e
        .core
        .ai_save_chart_svg(ws, folder.meta.id, "<svg/>", at())
        .unwrap();
    assert_eq!(r.rel_path, format!("Dossier & co/{}", r.name));
    assert!(e.root.join("WS/Dossier & co").join(&r.name).is_file());
}

#[test]
fn refusals_write_nothing() {
    let e = env();
    let ws = e.open("WS");
    let page = e.core.create_page(ws, None, "Note").unwrap();
    let dir = e.root.join("WS");
    let before = files(&dir);

    for bad in [
        "",
        "pas un svg",
        "<html><script>alert(1)</script></html>",
        r#"<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///c:/windows/win.ini">]><svg><text>&x;</text></svg>"#,
        "<svg><text>&x;</text></svg>",
        r#"<?xml-stylesheet href="https://evil.example/x.css"?><svg/>"#,
        "<svg><g></svg>",
    ] {
        let err = e
            .core
            .ai_save_chart_svg(ws, page.meta.id, bad, at())
            .unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput, "{bad} : {err:?}");
    }
    let big = format!(
        "<svg><desc>{}</desc></svg>",
        "x".repeat(note_app_lib::ai::svg::MAX_CHART_SVG_BYTES)
    );
    assert_eq!(
        e.core
            .ai_save_chart_svg(ws, page.meta.id, &big, at())
            .unwrap_err()
            .kind,
        ErrorKind::InvalidInput
    );

    // Workspace changé, page inconnue, pièce jointe.
    assert_eq!(
        e.core
            .ai_save_chart_svg(Uuid::new_v4(), page.meta.id, "<svg/>", at())
            .unwrap_err()
            .kind,
        ErrorKind::WorkspaceChanged
    );
    assert_eq!(
        e.core
            .ai_save_chart_svg(ws, Uuid::new_v4(), "<svg/>", at())
            .unwrap_err()
            .kind,
        ErrorKind::NotFound
    );
    let att = e
        .core
        .ai_save_chart_svg(ws, page.meta.id, "<svg/>", at())
        .unwrap();
    let after_one = files(&dir);
    assert_eq!(
        e.core
            .ai_save_chart_svg(ws, att.id, "<svg/>", at())
            .unwrap_err()
            .kind,
        ErrorKind::NotFound
    );
    assert_eq!(files(&dir), after_one);
    assert_eq!(
        after_one.len(),
        before.len() + 1,
        "{before:?} → {after_one:?}"
    );
}
