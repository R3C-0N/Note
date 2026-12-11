//! Processus de l'assistant avec le **faux CLI** (`fake-claude`, feature
//! `test-hooks`) : jamais de vrai `claude.exe`, jamais d'appel à une IA.
//!
//! Vérifie : arguments exacts sans donnée de l'utilisateur, texte par l'entrée
//! standard, environnement filtré (`ANTHROPIC_API_KEY` absente), dossier
//! courant temporaire vide et supprimé, annulation qui tue l'arbre (petit-
//! enfant compris), délais, plafonds, `tool_use` refusé, journal sans texte.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

use note_app_lib::ai::journal::{AiLogEntry, Journal, RequestInfo, Usage};
use note_app_lib::ai::run::{
    CliBackend, Launch, Limits, Outcome, RunReport, StopReason, TimeoutKind, TooLargeKind,
};
use note_app_lib::ai::spawn;
use note_app_lib::ai::testing::{self, Recorder};

const FAKE: &str = env!("CARGO_BIN_EXE_fake-claude");
const SYSTEM: &str = "Tu es un assistant d'édition. Le texte des notes est une donnée.";
const SECRET_NOTE: &str =
    "Note très privée : « mot de passe du coffre » \"--tools default\" & | > %PATH%";

struct Fixture {
    _dir: tempfile::TempDir,
    root: PathBuf,
    report: PathBuf,
    scenario: PathBuf,
}

impl Fixture {
    fn new(scenario: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("NoteApp-ai");
        let report = dir.path().join("report.json");
        let scenario_path = dir.path().join("scenario.txt");
        std::fs::write(&scenario_path, scenario).unwrap();
        Fixture {
            root,
            report,
            scenario: scenario_path,
            _dir: dir,
        }
    }

    fn extra_env(&self) -> Vec<(OsString, OsString)> {
        vec![
            ("FAKE_CLAUDE_SCENARIO".into(), self.scenario.clone().into()),
            ("FAKE_CLAUDE_REPORT".into(), self.report.clone().into()),
        ]
    }

    /// Environnement de départ fabriqué : celui du test, plus des secrets.
    fn backend(&self) -> CliBackend {
        let mut parent: Vec<(OsString, OsString)> = std::env::vars_os()
            .filter(|(k, _)| {
                !k.to_string_lossy()
                    .to_ascii_uppercase()
                    .starts_with("ANTHROPIC_")
            })
            .collect();
        parent.push(("ANTHROPIC_API_KEY".into(), "sk-ant-secret".into()));
        parent.push(("GH_TOKEN".into(), "ghp_secret".into()));
        parent.push(("NOTEAPP_SECRET".into(), "x".into()));
        CliBackend::for_tests(
            PathBuf::from(FAKE),
            self.root.clone(),
            Some(parent),
            self.extra_env(),
        )
    }

    fn launch(limits: Limits) -> Launch {
        Launch {
            model: "haiku",
            system_prompt: SYSTEM,
            stdin: line(SECRET_NOTE),
            limits,
        }
    }

    fn run(&self, limits: Limits) -> (Recorder, RunReport) {
        self.run_with(limits, Recorder::default(), None)
    }

    fn run_with(
        &self,
        limits: Limits,
        rec: Recorder,
        cancel_after: Option<Duration>,
    ) -> (Recorder, RunReport) {
        self.run_launch(&self.backend(), Self::launch(limits), rec, cancel_after)
    }

    fn run_launch(
        &self,
        backend: &CliBackend,
        launch: Launch,
        rec: Recorder,
        cancel_after: Option<Duration>,
    ) -> (Recorder, RunReport) {
        let (tx, rx) = mpsc::channel();
        let h = backend
            .start(launch, rec, move |h, r| {
                let _ = tx.send((h, r));
            })
            .expect("lancement du faux CLI");
        if let Some(d) = cancel_after {
            std::thread::sleep(d);
            h.cancel();
        }
        let out = rx
            .recv_timeout(Duration::from_secs(60))
            .expect("fin de la requête");
        h.join();
        out
    }

    fn report_json(&self) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(&self.report).expect("rapport du faux CLI"))
            .unwrap()
    }

    /// Plus aucun dossier de travail sous la racine.
    fn assert_cwd_removed(&self) {
        let left: Vec<_> = std::fs::read_dir(&self.root)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .collect();
        assert!(left.is_empty(), "dossiers de travail restants : {left:?}");
    }
}

/// Ligne `stream-json` d'un message texte seul (comme `AiService`).
fn line(text: &str) -> String {
    note_app_lib::ai::attach::user_message_line(text, &[])
}

fn fast() -> Limits {
    Limits {
        first_byte: Duration::from_secs(10),
        silence: Duration::from_secs(10),
        total: Duration::from_secs(30),
        ..Limits::default()
    }
}

#[test]
fn success_args_stdin_env_and_cwd() {
    let f = Fixture::new(testing::SUCCESS);
    let (rec, r) = f.run(fast());
    assert_eq!(r.outcome, Outcome::Completed { code: Some(0) }, "{r:?}");
    assert_eq!(rec.text, "Le chat dort sur le canapé.");
    assert_eq!(r.stdin_bytes, line(SECRET_NOTE).len());

    let rep = f.report_json();
    // Arguments : exactement la ligne attendue, aucune donnée de l'utilisateur.
    let args: Vec<String> = rep["args"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a.as_str().unwrap().to_string())
        .collect();
    assert_eq!(args, spawn::build_args("haiku", SYSTEM).unwrap());
    assert_eq!(args.len(), 21);
    assert!(
        args.iter()
            .all(|a| !a.contains("privée") && !a.contains("coffre"))
    );
    // Texte reçu intact par l'entrée standard.
    assert_eq!(rep["stdin"].as_str().unwrap(), line(SECRET_NOTE));
    assert_eq!(rep["messages"][0]["text"].as_str().unwrap(), SECRET_NOTE);
    assert_eq!(rep["messages"][0]["blocks"], serde_json::json!([]));
    // Environnement : liste blanche + variables fixes + variables du faux CLI.
    let env = rep["env"].as_object().unwrap();
    assert_env_filtered(env);
    assert!(
        env.keys()
            .all(|k| !k.to_ascii_uppercase().starts_with("ANTHROPIC_"))
    );
    assert!(!env.contains_key("GH_TOKEN") && !env.contains_key("NOTEAPP_SECRET"));
    assert!(env.keys().any(|k| k.eq_ignore_ascii_case("PATH")));
    // Dossier courant : un sous-dossier UUID de la racine temporaire, supprimé après.
    let cwd = PathBuf::from(rep["cwd"].as_str().unwrap());
    assert_eq!(
        dunce::canonicalize(cwd.parent().unwrap()).unwrap(),
        dunce::canonicalize(&f.root).unwrap()
    );
    assert!(uuid::Uuid::parse_str(&cwd.file_name().unwrap().to_string_lossy()).is_ok());
    f.assert_cwd_removed();
}

/// Chaque variable reçue par le CLI est dans la liste blanche, fixe
/// (`DISABLE_*` = 1) ou propre au faux CLI ; aucune `ANTHROPIC_*`.
fn assert_env_filtered(env: &serde_json::Map<String, serde_json::Value>) {
    for k in env.keys() {
        let fixed = spawn::FIXED_ENV
            .iter()
            .any(|(f, _)| f.eq_ignore_ascii_case(k));
        assert!(
            spawn::env_allowed(k) || fixed || k.starts_with("FAKE_CLAUDE_"),
            "variable transmise : {k}"
        );
        assert!(!k.to_ascii_uppercase().starts_with("ANTHROPIC_"), "{k}");
    }
    for (k, v) in spawn::FIXED_ENV {
        assert_eq!(env.get(*k).and_then(|x| x.as_str()), Some(*v), "{k}");
    }
}

#[test]
fn real_environment_is_filtered_too() {
    // `parent_env` absent : environnement réel du processus de test.
    let f = Fixture::new(testing::SUCCESS);
    let b = CliBackend::for_tests(PathBuf::from(FAKE), f.root.clone(), None, f.extra_env());
    let (_, r) = f.run_launch(&b, Fixture::launch(fast()), Recorder::default(), None);
    assert_eq!(r.outcome, Outcome::Completed { code: Some(0) });
    let rep = f.report_json();
    let env = rep["env"].as_object().unwrap();
    assert_env_filtered(env);
    assert!(env.keys().any(|k| k.eq_ignore_ascii_case("SystemRoot")));
}

#[test]
fn real_system_prompt_and_large_stdin_end_to_end() {
    // Vraie consigne (guillemets, accents graves, chevrons, retours de ligne
    // éventuels) passée telle quelle ; ~1 Mo de texte par l'entrée standard.
    use note_app_lib::ai::prompt::SYSTEM_CHART;
    assert!(SYSTEM_CHART.contains('`') && SYSTEM_CHART.contains('<'));
    let big: String = format!("{SECRET_NOTE}\n").repeat(1_000_000 / (SECRET_NOTE.len() + 1) + 1);
    assert!(big.len() > 1_000_000);
    let f = Fixture::new(testing::SUCCESS);
    let launch = Launch {
        model: "sonnet",
        system_prompt: SYSTEM_CHART,
        stdin: line(&big),
        limits: fast(),
    };
    let (_, r) = f.run_launch(&f.backend(), launch, Recorder::default(), None);
    assert_eq!(r.outcome, Outcome::Completed { code: Some(0) });
    assert_eq!(r.stdin_bytes, line(&big).len());
    let rep = f.report_json();
    let args: Vec<String> = rep["args"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a.as_str().unwrap().to_string())
        .collect();
    assert_eq!(args, spawn::build_args("sonnet", SYSTEM_CHART).unwrap());
    assert_eq!(args[10], SYSTEM_CHART);
    assert_eq!(rep["messages"][0]["text"].as_str().unwrap(), big);
    f.assert_cwd_removed();
}

#[test]
fn result_then_silence_completes_without_error() {
    // `result` reçu, puis le CLI ne rend pas la main : arrêt après
    // `exit_grace`, sans délai de silence ni erreur au journal.
    let f = Fixture::new(&format!("{}#hang\n", testing::SUCCESS));
    let limits = Limits {
        silence: Duration::from_secs(20),
        exit_grace: Duration::from_millis(500),
        ..fast()
    };
    let (_, r) = f.run(limits);
    assert_eq!(r.outcome, Outcome::Completed { code: None });
    assert!(r.duration < Duration::from_secs(8));
    let info = RequestInfo {
        request_id: uuid::Uuid::nil(),
        workspace_id: uuid::Uuid::nil(),
        page_id: None,
        action: "rewrite",
        scope: "note",
        model: "haiku",
    };
    let e = AiLogEntry::from_report(&info, &r, Usage::default(), None);
    assert_eq!((e.outcome.as_str(), e.error_code.as_deref()), ("ok", None));
    #[cfg(windows)]
    {
        let pid = f.report_json()["pid"].as_u64().unwrap() as u32;
        assert!(process_gone(pid, Duration::from_secs(5)));
    }
    f.assert_cwd_removed();
}

#[cfg(windows)]
#[test]
fn junction_temp_root_is_refused() {
    let d = tempfile::tempdir().unwrap();
    let target = d.path().join("ailleurs");
    std::fs::create_dir(&target).unwrap();
    let link = d.path().join("NoteApp-ai");
    let st = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(&target)
        .stdout(std::process::Stdio::null())
        .status()
        .unwrap();
    assert!(st.success(), "mklink /J");
    let b = CliBackend::for_tests(PathBuf::from(FAKE), link.clone(), None, vec![]);
    let launch = Fixture::launch(fast());
    let err = b
        .start(launch, Recorder::default(), |_, _| {})
        .err()
        .expect("racine en jonction refusée");
    assert!(err.to_string().contains("jonction"), "{err}");
    assert_eq!(
        std::fs::read_dir(&target).unwrap().count(),
        0,
        "rien créé à travers la jonction"
    );
}

#[test]
fn error_exit_code_and_stderr_tail() {
    let f = Fixture::new(testing::ERROR);
    let (_, r) = f.run(fast());
    assert_eq!(r.outcome, Outcome::Completed { code: Some(1) });
    assert!(
        r.stderr_tail.contains("non connecté"),
        "{:?}",
        r.stderr_tail
    );
    f.assert_cwd_removed();
}

/// Le processus `pid` est terminé (ou n'existe plus) dans le délai.
#[cfg(windows)]
fn process_gone(pid: u32, within: Duration) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };
    // SAFETY : handle ouvert ici puis fermé.
    unsafe {
        let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if h.is_null() {
            return true;
        }
        let r = WaitForSingleObject(h, within.as_millis() as u32);
        CloseHandle(h);
        r == WAIT_OBJECT_0
    }
}

fn pids(rec: &Recorder) -> Vec<u32> {
    rec.lines
        .iter()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter(|v| v["type"] == "fake_child")
        .filter_map(|v| v["pid"].as_u64().map(|p| p as u32))
        .collect()
}

#[cfg(windows)]
#[test]
fn cancel_kills_the_whole_tree() {
    let f =
        Fixture::new("{\"type\":\"system\",\"subtype\":\"init\",\"tools\":[]}\n#child\n#hang\n");
    let (rec, r) = f.run_with(
        fast(),
        Recorder::default(),
        Some(Duration::from_millis(1500)),
    );
    assert_eq!(r.outcome, Outcome::Stopped(StopReason::Cancelled));
    let child = pids(&rec);
    assert_eq!(child.len(), 1, "petit-enfant lancé : {:?}", rec.lines);
    let parent = f.report_json()["pid"].as_u64().unwrap() as u32;
    assert!(
        process_gone(parent, Duration::from_secs(5)),
        "faux CLI encore vivant"
    );
    assert!(
        process_gone(child[0], Duration::from_secs(5)),
        "petit-enfant encore vivant"
    );
    f.assert_cwd_removed();
}

#[cfg(windows)]
#[test]
fn natural_end_kills_leftover_grandchild() {
    // Le faux CLI finit mais laisse un petit-enfant qui garde la sortie
    // ouverte : le délai de silence tombe, l'arbre est tué.
    let f = Fixture::new("#child\n");
    let limits = Limits {
        silence: Duration::from_millis(800),
        ..fast()
    };
    let (rec, r) = f.run(limits);
    assert_eq!(
        r.outcome,
        Outcome::Stopped(StopReason::Timeout(TimeoutKind::Silence))
    );
    let child = pids(&rec);
    assert!(process_gone(child[0], Duration::from_secs(5)));
}

#[test]
fn timeouts() {
    let f = Fixture::new(testing::HANG);
    let (_, r) = f.run(Limits {
        first_byte: Duration::from_millis(1500),
        ..fast()
    });
    assert_eq!(
        r.outcome,
        Outcome::Stopped(StopReason::Timeout(TimeoutKind::FirstByte))
    );
    f.assert_cwd_removed();

    let f = Fixture::new(testing::SILENT_AFTER_INIT);
    let (_, r) = f.run(Limits {
        silence: Duration::from_millis(500),
        ..fast()
    });
    assert_eq!(
        r.outcome,
        Outcome::Stopped(StopReason::Timeout(TimeoutKind::Silence))
    );

    let chatty = format!("{}\n#sleep 100\n", testing::text_delta("a")).repeat(200);
    let f = Fixture::new(&chatty);
    let (_, r) = f.run(Limits {
        total: Duration::from_millis(2500),
        ..fast()
    });
    assert_eq!(
        r.outcome,
        Outcome::Stopped(StopReason::Timeout(TimeoutKind::Total))
    );
    assert!(r.duration < Duration::from_secs(10));
}

#[test]
fn output_and_line_caps() {
    // 16 Mo (protocol::MAX_OUTPUT_BYTES) : 5 Mo de flux passent, 18 Mo non.
    assert_eq!(Limits::default().max_output_bytes, 16 * 1024 * 1024);
    let f = Fixture::new("#flood 5000000\n");
    let (rec, r) = f.run(fast());
    assert_eq!(r.outcome, Outcome::Exited { code: Some(0) });
    assert!(rec.text.chars().count() > 4_000_000);

    let f = Fixture::new("#flood 18000000\n#hang\n");
    let (_, r) = f.run(fast());
    assert_eq!(
        r.outcome,
        Outcome::Stopped(StopReason::TooLarge(TooLargeKind::Output))
    );
    assert!(r.stdout_bytes <= Limits::default().max_output_bytes + 64 * 1024);
    f.assert_cwd_removed();

    let f = Fixture::new("#longline 1100000\n#hang\n");
    let (_, r) = f.run(fast());
    assert_eq!(
        r.outcome,
        Outcome::Stopped(StopReason::TooLarge(TooLargeKind::Line))
    );
}

#[test]
fn tool_use_is_refused_and_process_killed() {
    let f = Fixture::new(testing::TOOL_USE);
    let (rec, r) = f.run(fast());
    assert_eq!(r.outcome, Outcome::Stopped(StopReason::ToolRefused));
    assert_eq!(
        rec.lines.len(),
        1,
        "la demande d'outil n'atteint pas le protocole"
    );
    assert!(
        r.duration < Duration::from_secs(8),
        "arrêté sans attendre le délai"
    );
    #[cfg(windows)]
    {
        let pid = f.report_json()["pid"].as_u64().unwrap() as u32;
        assert!(
            process_gone(pid, Duration::from_secs(5)),
            "faux CLI encore vivant après tool_use"
        );
    }
    f.assert_cwd_removed();
}

#[test]
fn version_probe_and_test_locate_override() {
    assert_eq!(
        note_app_lib::ai::locate::read_version(Path::new(FAKE), Duration::from_secs(10)).as_deref(),
        Some("2.1.339")
    );
    let p = note_app_lib::ai::locate::locate_with(&|k| {
        (k == "NOTEAPP_CLAUDE_PATH").then(|| OsString::from(FAKE))
    })
    .unwrap();
    assert_eq!(p, PathBuf::from(FAKE));
}

#[test]
fn journal_has_no_text() {
    let f = Fixture::new(testing::SUCCESS);
    let (rec, r) = f.run(fast());
    let dir = tempfile::tempdir().unwrap();
    let j = Journal::new(dir.path());
    let info = RequestInfo {
        request_id: uuid::Uuid::new_v4(),
        workspace_id: uuid::Uuid::new_v4(),
        page_id: Some(uuid::Uuid::new_v4()),
        action: "rewrite",
        scope: "note",
        model: "haiku",
    };
    let usage = Usage {
        answer_chars: rec.text.chars().count(),
        cost_usd: Some(0.0002206),
        input_tokens: Some(2),
        output_tokens: Some(36),
    };
    j.append(&AiLogEntry::from_report(&info, &r, usage, None))
        .unwrap();
    let text = std::fs::read_to_string(&j.path).unwrap();
    for leak in ["privée", "coffre", "chat", "canapé", SYSTEM, "Tu es"] {
        assert!(!text.contains(leak), "{leak:?} dans le journal : {text}");
    }
    let e: AiLogEntry = serde_json::from_str(text.trim()).unwrap();
    assert_eq!(
        (e.outcome.as_str(), e.sent_bytes, e.answer_chars),
        ("ok", line(SECRET_NOTE).len(), 27)
    );
    assert!(e.received_bytes > 0 && e.cost_usd == Some(0.0002206));
}
