//! Exécution des blocs de code (`AppCore::run_code_block`) avec les doublures
//! de `note_app_lib::run::testing` : rien n'est lancé, aucun interpréteur réel
//! n'est sondé.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use note_app_lib::error::ErrorKind;
use note_app_lib::events::NoopSink;
use note_app_lib::run::testing::{FakeToolchain, RecordingLauncher, recording_runner};
use note_app_lib::run::{Job, LOG_FILE, RunLanguage, RunTerminal, Runner};
use note_app_lib::state::AppCore;
use uuid::Uuid;

struct Env {
    tmp: tempfile::TempDir,
    core: AppCore,
    ws: Uuid,
    root: PathBuf,
}

fn env() -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let core = AppCore::new(tmp.path().join("config"), Arc::new(NoopSink));
    let info = core
        .create_workspace(&tmp.path().join("WS").to_string_lossy(), "WS")
        .unwrap();
    core.set_active_workspace(info.id).unwrap();
    let root = core
        .with_active(info.id, |a| {
            Ok(note_core::PageStore::root(a.store.as_ref()).to_path_buf())
        })
        .unwrap();
    Env {
        tmp,
        core,
        ws: info.id,
        root,
    }
}

impl Env {
    fn page(&self, parent: Option<Uuid>, title: &str, content: &str) -> Uuid {
        let p = self.core.create_page(self.ws, parent, title).unwrap();
        self.core
            .update_content(self.ws, p.meta.id, content)
            .unwrap();
        p.meta.id
    }

    fn runner(&self) -> (Runner, Arc<RecordingLauncher>) {
        recording_runner(&self.tmp.path().join("exec"))
    }

    fn log_lines(&self) -> Vec<serde_json::Value> {
        std::fs::read_to_string(self.tmp.path().join("exec").join(LOG_FILE))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }
}

fn job_of(cwd: &Path) -> Job {
    serde_json::from_slice(&std::fs::read(cwd.join("job.json")).unwrap()).unwrap()
}

const PY: &str = "# Script\n\n```python\nprint('é')\n```\n";

#[cfg(windows)]
#[test]
fn success_launches_once_in_the_page_folder_and_logs() {
    let e = env();
    let (runner, launcher) = e.runner();
    let page = e.page(None, "Script", PY);
    let report = e
        .core
        .run_code_block(e.ws, page, RunLanguage::Python, "print('é')", &runner)
        .unwrap();
    assert_eq!(report.terminal, RunTerminal::WindowsTerminal);
    assert_eq!(report.interpreter, "Python 3.13.1 (py.exe)");
    let calls = launcher.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    let dir = &calls[0].cwd;
    assert!(
        dir.starts_with(e.tmp.path().join("exec").join("run")),
        "{dir:?}"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("snippet.py")).unwrap(),
        "print('é')"
    );
    assert!(dir.join("run.ps1").is_file());
    let job = job_of(dir);
    assert_eq!(Path::new(&job.cwd), e.root);
    assert_eq!(job.env.get("PYTHONUTF8").map(String::as_str), Some("1"));
    // Le dossier de la note n'apparaît que dans job.json.
    let root = e.root.to_string_lossy();
    assert!(
        calls[0].args.iter().all(|a| !a.contains(root.as_ref())),
        "{calls:?}"
    );
    let log = e.log_lines();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0]["ok"], true);
    assert_eq!(log[0]["pageId"], page.to_string());
    assert_eq!(log[0]["workspaceId"], e.ws.to_string());
    assert_eq!(log[0]["codeBytes"], "print('é')".len());
    assert!(!serde_json::to_string(&log[0]).unwrap().contains("print"));
    e.core.shutdown();
}

#[cfg(windows)]
#[test]
fn working_directory_is_the_folder_of_the_page() {
    let e = env();
    let (runner, launcher) = e.runner();
    let folder = e.core.create_folder(e.ws, None, "Projet").unwrap().meta.id;
    e.core
        .update_content(e.ws, folder, "```sh\nls\n```")
        .unwrap();
    let child = e.page(Some(folder), "Enfant", "```ps1\nGet-Date\n```");
    e.core
        .run_code_block(e.ws, folder, RunLanguage::Bash, "ls", &runner)
        .unwrap();
    e.core
        .run_code_block(e.ws, child, RunLanguage::Powershell, "Get-Date", &runner)
        .unwrap();
    let calls = launcher.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(Path::new(&job_of(&calls[0].cwd).cwd), e.root.join("Projet"));
    assert_eq!(Path::new(&job_of(&calls[1].cwd).cwd), e.root.join("Projet"));
    // PowerShell : snippet avec BOM.
    assert!(
        std::fs::read(calls[1].cwd.join("snippet.ps1"))
            .unwrap()
            .starts_with(b"\xEF\xBB\xBF")
    );
    e.core.shutdown();
}

#[cfg(windows)]
#[test]
fn refusals_launch_nothing() {
    let e = env();
    let (runner, launcher) = e.runner();
    let page = e.page(None, "Script", PY);
    let run = |ws: Uuid, page: Uuid, lang: RunLanguage, code: &str| {
        e.core
            .run_code_block(ws, page, lang, code, &runner)
            .unwrap_err()
    };

    // Workspace changé.
    let err = run(Uuid::new_v4(), page, RunLanguage::Python, "print('é')");
    assert_eq!(err.kind, ErrorKind::WorkspaceChanged, "{err:?}");
    // Page inconnue.
    assert_eq!(
        run(e.ws, Uuid::new_v4(), RunLanguage::Python, "print('é')").kind,
        ErrorKind::NotFound
    );
    // Code absent de la note enregistrée (modifié, mauvais langage).
    let err = run(e.ws, page, RunLanguage::Python, "print('x')");
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(
        err.message
            .starts_with("Le code à exécuter ne correspond à aucun bloc enregistré"),
        "{}",
        err.message
    );
    assert_eq!(
        run(e.ws, page, RunLanguage::Javascript, "print('é')").kind,
        ErrorKind::InvalidInput
    );
    // Caractère bidi, même présent dans la note.
    let bidi = "print('a\u{202E}b')";
    let tricky = e.page(None, "Piège", &format!("```py\n{bidi}\n```"));
    let err = run(e.ws, tricky, RunLanguage::Python, bidi);
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(err.message.contains("direction"), "{}", err.message);
    // Pièce jointe.
    std::fs::write(e.root.join("doc.ps1"), "Get-Date").unwrap();
    e.core
        .with_active(e.ws, |a| {
            Ok(note_core::PageStore::reload(a.store.as_ref())?)
        })
        .unwrap();
    let att = note_core::attachment_id("doc.ps1");
    let err = run(e.ws, att, RunLanguage::Powershell, "Get-Date");
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert_eq!(err.message, "Une pièce jointe ne s'exécute pas.");

    assert!(launcher.calls().is_empty());
    // Refus journalisés (taille et empreinte, jamais le code), aucun dossier temporaire.
    let log = e.log_lines();
    assert_eq!(log.len(), 6, "{log:?}");
    assert!(
        log.iter()
            .all(|l| l["ok"] == false && l["error"].is_string() && l["interpreter"].is_null())
    );
    assert_ne!(
        log[0]["workspaceId"],
        e.ws.to_string(),
        "workspace demandé, pas l'actif"
    );
    assert_eq!(log[4]["codeBytes"], bidi.len());
    assert_eq!(log[4]["codeHash"], note_app_lib::run::code_hash(bidi));
    let text = std::fs::read_to_string(e.tmp.path().join("exec").join(LOG_FILE)).unwrap();
    assert!(
        !text.contains("print(") && !text.contains("Get-Date"),
        "{text}"
    );
    assert!(!e.tmp.path().join("exec").join("run").exists());
    e.core.shutdown();
}

#[cfg(windows)]
#[test]
fn missing_interpreter_is_unavailable_and_logged() {
    let e = env();
    let launcher = Arc::new(RecordingLauncher::default());
    let runner = Runner::new(
        Arc::new(FakeToolchain::windows()),
        launcher.clone(),
        e.tmp.path().join("exec").join("run"),
        e.tmp.path().join("exec").join(LOG_FILE),
    );
    let page = e.page(None, "Script", PY);
    let err = e
        .core
        .run_code_block(e.ws, page, RunLanguage::Python, "print('é')", &runner)
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable);
    assert_eq!(
        err.message,
        "Python est introuvable. Installez-le depuis python.org (ou `winget install Python.Python.3.13`), puis relancez NoteApp."
    );
    assert!(launcher.calls().is_empty());
    let log = e.log_lines();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0]["ok"], false);
    e.core.shutdown();
}

#[cfg(not(windows))]
#[test]
fn other_systems_are_unavailable() {
    let e = env();
    let (runner, launcher) = e.runner();
    let page = e.page(None, "Script", PY);
    let err = e
        .core
        .run_code_block(e.ws, page, RunLanguage::Python, "print('é')", &runner)
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable);
    assert!(launcher.calls().is_empty());
    e.core.shutdown();
}
