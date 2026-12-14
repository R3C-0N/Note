//! Installation, connexion, déconnexion et mise à jour de Claude Code
//! (`ai_setup`, `ai_status`) avec le **faux CLI** (`fake-claude`, feature
//! `test-hooks`) et un lanceur doublure : jamais de vrai installateur, jamais
//! de vraie connexion, aucun téléchargement.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use note_app_lib::ai::account::testing::{RecordingLauncher, ScriptedStep};
use note_app_lib::ai::account::{self, AuthCache, AuthState, SetupCommand};
use note_app_lib::ai::{
    AiAction, AiAuthMode, AiErrorCode, AiService, AiSetupAction, Provider, ScriptedCli,
    SetupTiming, locate, run, testing,
};
use note_app_lib::dto::AiSetupStart;
use note_app_lib::events::{AiSetupDone, AppEvent, CollectingSink};

const FAKE: &str = env!("CARGO_BIN_EXE_fake-claude");

/// Fournisseur branché sur le faux CLI : `auth status` réellement lancé
/// (processus caché, environnement filtré), état gardé dans un fichier.
struct FakeCli {
    extra: Vec<(OsString, OsString)>,
    cache: AuthCache,
}

impl FakeCli {
    fn new(auth_file: &Path, more: &[(&str, &str)]) -> Self {
        let mut extra = vec![(
            OsString::from("FAKE_CLAUDE_AUTH_FILE"),
            OsString::from(auth_file),
        )];
        for (k, v) in more {
            extra.push(((*k).into(), (*v).into()));
        }
        FakeCli {
            extra,
            cache: AuthCache::default(),
        }
    }
}

impl Provider for FakeCli {
    fn detect(&self) -> Result<locate::CliInfo, Vec<String>> {
        Ok(locate::CliInfo {
            path: PathBuf::from(FAKE),
            version: Some(locate::EXPECTED_CLAUDE_VERSION.into()),
            version_ok: true,
        })
    }
    fn backend(&self, info: &locate::CliInfo, action: AiAction) -> Arc<dyn run::Backend> {
        ScriptedCli::text(testing::SUCCESS).backend(info, action)
    }
    fn auth(&self, info: &locate::CliInfo) -> Option<AuthState> {
        self.cache.get_with(&info.path, |exe| {
            account::read_auth_status(exe, &self.extra, account::AUTH_TIMEOUT)
        })
    }
    fn forget_auth(&self) {
        self.cache.forget();
    }
    fn extra_env(&self) -> Vec<(OsString, OsString)> {
        self.extra.clone()
    }
}

fn fast() -> SetupTiming {
    SetupTiming {
        poll: Duration::from_millis(20),
        install_settle: Duration::from_millis(200),
        wait_limit: Some(Duration::from_secs(20)),
    }
}

struct Env {
    _dir: tempfile::TempDir,
    auth_file: PathBuf,
    sink: Arc<CollectingSink>,
    ai: AiService,
    launcher: RecordingLauncher,
}

fn env_with(initial: &str, step: ScriptedStep, more: &[(&str, &str)]) -> Env {
    let d = tempfile::tempdir().unwrap();
    let auth_file = d.path().join("auth.txt");
    std::fs::write(&auth_file, initial).unwrap();
    let sink = Arc::new(CollectingSink::default());
    let ai = AiService::new(sink.clone());
    ai.set_provider(Arc::new(FakeCli::new(&auth_file, more)));
    let launcher = RecordingLauncher::new(step);
    ai.set_setup_launcher(Arc::new(launcher.clone()));
    ai.set_setup_timing(fast());
    Env {
        _dir: d,
        auth_file,
        sink,
        ai,
        launcher,
    }
}

fn wait_done(sink: &CollectingSink) -> AiSetupDone {
    let until = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(d) = sink.take().into_iter().find_map(|e| match e {
            AppEvent::AiSetupDone(d) => Some(d),
            _ => None,
        }) {
            return d;
        }
        assert!(Instant::now() < until, "pas d'événement ai-setup-done");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn started(s: AiSetupStart) {
    assert_eq!(s, AiSetupStart::Started);
}

fn refused(s: AiSetupStart) -> String {
    match s {
        AiSetupStart::Refused { message } => message,
        other => panic!("refus attendu : {other:?}"),
    }
}

// ------------------------------------------------------------ auth status

#[test]
fn auth_status_is_read_by_a_hidden_filtered_process() {
    let d = tempfile::tempdir().unwrap();
    let report = d.path().join("report.json");
    let read = |state: &str| {
        let extra = vec![
            (OsString::from("FAKE_CLAUDE_AUTH"), OsString::from(state)),
            (OsString::from("FAKE_CLAUDE_REPORT"), report.clone().into()),
        ];
        account::read_auth_status(Path::new(FAKE), &extra, Duration::from_secs(10))
    };
    assert_eq!(read("subscription"), Some(AuthState::SUBSCRIPTION));
    assert_eq!(read("loggedOut"), Some(AuthState::LOGGED_OUT));
    assert_eq!(read("console"), Some(AuthState::CONSOLE));
    assert_eq!(read("fail"), None);
    assert_eq!(read("garbage"), None);

    // Arguments constants, environnement filtré, dossier courant temporaire.
    let r: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&report).unwrap()).unwrap();
    assert_eq!(r["args"], serde_json::json!(["auth", "status", "--json"]));
    let env = r["env"].as_object().unwrap();
    assert!(
        !env.keys()
            .any(|k| k.to_ascii_uppercase().starts_with("ANTHROPIC_"))
    );
    assert_eq!(env["DISABLE_TELEMETRY"], "1");
    let cwd = PathBuf::from(r["cwd"].as_str().unwrap());
    assert!(cwd.to_string_lossy().contains("NoteApp-ai"), "{cwd:?}");
    assert!(!cwd.exists(), "dossier temporaire supprimé");

    // Délai dépassé : processus tué, pas de résultat.
    let t = Instant::now();
    let hang = account::read_auth_status(
        Path::new(FAKE),
        &[("FAKE_CLAUDE_AUTH".into(), "hang".into())],
        Duration::from_millis(500),
    );
    assert_eq!(hang, None);
    assert!(t.elapsed() < Duration::from_secs(5));
}

#[test]
fn status_reports_login_state_and_api_key_billing() {
    let e = env_with("loggedOut", ScriptedStep::Hidden, &[]);
    let st = e.ai.status();
    assert!(st.cli_found && !st.available);
    assert_eq!(st.logged_in, Some(false));
    assert_eq!(st.problem.unwrap().code, AiErrorCode::NotLoggedIn);

    // Connecté hors de Note pendant que « non connecté » est en cache : la
    // relecture se fait après LOGGED_OUT_TTL ; une connexion par Note, tout
    // de suite (voir login_* ci-dessous).
    std::fs::write(&e.auth_file, "console").unwrap();
    e.ai.forget_auth();
    let st = e.ai.status();
    assert_eq!(st.auth_mode, Some(AiAuthMode::Console));
    assert!(!st.available);
    assert_eq!(st.problem.unwrap().code, AiErrorCode::ApiKeyBilling);

    std::fs::write(&e.auth_file, "subscription").unwrap();
    e.ai.forget_auth();
    let st = e.ai.status();
    assert!(st.available);
    assert_eq!(st.logged_in, Some(true));
    assert_eq!(st.auth_mode, Some(AiAuthMode::Subscription));
    assert_eq!(st.problem, None);
    // En cache : le fichier changé n'est pas relu.
    std::fs::write(&e.auth_file, "loggedOut").unwrap();
    assert_eq!(e.ai.status().logged_in, Some(true));
}

// --------------------------------------------------------------- connexion

#[test]
fn login_runs_constant_command_in_console_then_rereads_status() {
    let e = env_with("loggedOut", ScriptedStep::Hidden, &[]);
    assert_eq!(e.ai.status().logged_in, Some(false));
    started(e.ai.setup(AiSetupAction::Login));
    let done = wait_done(&e.sink);
    assert_eq!(
        (done.action, done.ok, done.message.as_deref()),
        (AiSetupAction::Login, true, None)
    );
    let specs = e.launcher.specs();
    assert_eq!(specs.len(), 1);
    let s = &specs[0];
    assert_eq!(s.command, SetupCommand::Login { sso: false });
    assert_eq!(s.program, PathBuf::from(FAKE));
    assert_eq!(s.args, ["auth", "login", "--claudeai"]);
    assert!(s.console, "la connexion peut demander de coller un code");
    assert!(!s.env.iter().any(|(k, _)| {
        k.to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("ANTHROPIC_")
    }));
    // Dossier de travail temporaire supprimé après.
    assert!(!s.cwd.exists());
    let st = e.ai.status();
    assert!(st.available);
    assert_eq!(st.setup, None);
    assert_eq!(
        std::fs::read_to_string(&e.auth_file).unwrap(),
        "subscription"
    );
}

#[test]
fn sso_login_uses_sso_flag() {
    let e = env_with("loggedOut", ScriptedStep::Hidden, &[]);
    started(e.ai.setup(AiSetupAction::LoginSso));
    assert!(wait_done(&e.sink).ok);
    assert_eq!(e.launcher.specs()[0].args, ["auth", "login", "--sso"]);
}

#[test]
fn failed_login_is_reported_and_state_unchanged() {
    let e = env_with(
        "loggedOut",
        ScriptedStep::Hidden,
        &[("FAKE_CLAUDE_LOGIN", "fail")],
    );
    started(e.ai.setup(AiSetupAction::Login));
    let done = wait_done(&e.sink);
    assert!(!done.ok);
    assert!(done.message.unwrap().contains("n'a pas abouti"));
    assert_eq!(
        e.ai.status().problem.unwrap().code,
        AiErrorCode::NotLoggedIn
    );
}

#[test]
fn login_ending_in_console_mode_is_refused() {
    let e = env_with("loggedOut", ScriptedStep::Exit(0), &[]);
    let file = e.auth_file.clone();
    let launcher = RecordingLauncher::new(ScriptedStep::Exit(0))
        .with_effect(move |_| std::fs::write(&file, "console").unwrap());
    e.ai.set_setup_launcher(Arc::new(launcher));
    started(e.ai.setup(AiSetupAction::Login));
    let done = wait_done(&e.sink);
    assert!(!done.ok);
    assert_eq!(
        done.message.as_deref(),
        Some(AiErrorCode::ApiKeyBilling.default_message())
    );
}

#[test]
fn login_that_never_ends_is_killed() {
    let e = env_with("loggedOut", ScriptedStep::Hang, &[]);
    e.ai.set_setup_timing(SetupTiming {
        wait_limit: Some(Duration::from_millis(200)),
        ..fast()
    });
    started(e.ai.setup(AiSetupAction::Login));
    let done = wait_done(&e.sink);
    assert!(!done.ok);
    assert!(done.message.unwrap().contains("trop de temps"));
    assert_eq!(*e.launcher.killed.lock().unwrap(), 1);
}

#[test]
fn logout_is_hidden_and_forgets_cached_state() {
    let e = env_with("subscription", ScriptedStep::Hidden, &[]);
    assert_eq!(e.ai.status().logged_in, Some(true));
    started(e.ai.setup(AiSetupAction::Logout));
    assert!(wait_done(&e.sink).ok);
    let s = &e.launcher.specs()[0];
    assert_eq!(s.args, ["auth", "logout"]);
    assert!(!s.console);
    assert_eq!(e.ai.status().logged_in, Some(false));
}

#[test]
fn update_runs_in_a_console() {
    let e = env_with("subscription", ScriptedStep::Hidden, &[]);
    started(e.ai.setup(AiSetupAction::Update));
    assert!(wait_done(&e.sink).ok);
    let s = &e.launcher.specs()[0];
    assert_eq!(s.args, ["update"]);
    assert!(s.console);
}

#[test]
fn one_operation_at_a_time_and_refusals() {
    let e = env_with("loggedOut", ScriptedStep::Hang, &[]);
    e.ai.set_setup_timing(SetupTiming {
        wait_limit: Some(Duration::from_millis(400)),
        ..fast()
    });
    started(e.ai.setup(AiSetupAction::Login));
    assert_eq!(e.ai.status().setup, Some(AiSetupAction::Login));
    assert!(refused(e.ai.setup(AiSetupAction::Update)).contains("déjà en cours"));
    wait_done(&e.sink);
    assert_eq!(e.ai.status().setup, None);

    // Lancement impossible (poste géré…) : refus immédiat, rien en cours.
    e.ai.set_setup_launcher(Arc::new(RecordingLauncher::new(ScriptedStep::Refuse(
        "accès refusé".into(),
    ))));
    let m = refused(e.ai.setup(AiSetupAction::Install));
    assert!(m.contains(account::INSTALL_HELP_URL), "{m}");
    assert!(!m.contains("accès refusé"), "détail système non montré");
    assert_eq!(e.ai.status().setup, None);

    // Assistant désactivé : rien n'est lancé.
    e.ai.set_enabled(false);
    refused(e.ai.setup(AiSetupAction::Login));
}

#[test]
fn login_without_cli_is_refused() {
    let d = tempfile::tempdir().unwrap();
    std::fs::write(d.path().join("cliMissing"), "").unwrap();
    let ai = AiService::new(Arc::new(CollectingSink::default()));
    ai.set_provider(Arc::new(ScriptedCli::path(d.path())));
    let launcher = RecordingLauncher::new(ScriptedStep::Exit(0));
    ai.set_setup_launcher(Arc::new(launcher.clone()));
    let m = refused(ai.setup(AiSetupAction::Login));
    assert_eq!(m, AiErrorCode::CliMissing.default_message());
    assert!(launcher.specs().is_empty());
}

#[test]
fn open_help_opens_the_official_page_only() {
    let e = env_with("loggedOut", ScriptedStep::Exit(0), &[]);
    started(e.ai.setup(AiSetupAction::OpenHelp));
    assert_eq!(
        *e.launcher.urls.lock().unwrap(),
        vec![account::INSTALL_HELP_URL]
    );
    assert!(e.launcher.specs().is_empty());
}

// ------------------------------------------------------------ installation

fn install_env(
    step: ScriptedStep,
    installs: bool,
) -> (
    tempfile::TempDir,
    Arc<CollectingSink>,
    AiService,
    RecordingLauncher,
) {
    let d = tempfile::tempdir().unwrap();
    let missing = d.path().join("cliMissing");
    std::fs::write(&missing, "").unwrap();
    std::fs::write(d.path().join("notLoggedIn"), "").unwrap();
    let sink = Arc::new(CollectingSink::default());
    let ai = AiService::new(sink.clone());
    ai.set_provider(Arc::new(ScriptedCli::path(d.path())));
    let mut launcher = RecordingLauncher::new(step);
    if installs {
        // L'« installateur » fait apparaître le CLI.
        launcher = launcher.with_effect(move |_| std::fs::remove_file(&missing).unwrap());
    }
    ai.set_setup_launcher(Arc::new(launcher.clone()));
    ai.set_setup_timing(fast());
    (d, sink, ai, launcher)
}

#[test]
fn install_runs_official_installer_in_visible_powershell_then_detects_cli() {
    let (_d, sink, ai, launcher) = install_env(ScriptedStep::Exit(0), true);
    let st = ai.status();
    assert_eq!(st.problem.unwrap().code, AiErrorCode::CliMissing);
    started(ai.setup(AiSetupAction::Install));
    let done = wait_done(&sink);
    assert_eq!((done.action, done.ok), (AiSetupAction::Install, true));
    let s = &launcher.specs()[0];
    assert_eq!(s.command, SetupCommand::Install);
    assert!(s.console);
    assert!(
        s.program
            .to_string_lossy()
            .to_ascii_lowercase()
            .ends_with(r"windowspowershell\v1.0\powershell.exe")
    );
    assert_eq!(
        s.args,
        ["-NoLogo", "-NoProfile", "-Command", account::INSTALL_SCRIPT]
    );
    assert!(account::INSTALL_SCRIPT.contains("irm https://claude.ai/install.ps1 | iex"));
    // Étape suivante : la connexion.
    let st = ai.status();
    assert!(st.cli_found);
    assert_eq!(st.problem.unwrap().code, AiErrorCode::NotLoggedIn);
}

#[test]
fn failed_install_gives_the_official_page() {
    let (_d, sink, ai, _launcher) = install_env(ScriptedStep::Exit(1), false);
    started(ai.setup(AiSetupAction::Install));
    let done = wait_done(&sink);
    assert!(!done.ok);
    let m = done.message.unwrap();
    assert!(
        m.contains("code 1") && m.contains(account::INSTALL_HELP_URL),
        "{m}"
    );

    // Fin normale mais CLI toujours absent : signalé aussi.
    let (_d, sink, ai, _launcher) = install_env(ScriptedStep::Exit(0), false);
    started(ai.setup(AiSetupAction::Install));
    let done = wait_done(&sink);
    assert!(!done.ok && done.message.unwrap().contains("introuvable"));
}

#[test]
fn slow_installer_is_reported_but_never_killed() {
    let (_d, sink, ai, launcher) = install_env(ScriptedStep::Hang, false);
    ai.set_setup_timing(SetupTiming {
        wait_limit: Some(Duration::from_millis(200)),
        ..fast()
    });
    started(ai.setup(AiSetupAction::Install));
    let done = wait_done(&sink);
    assert!(!done.ok && done.message.unwrap().contains("trop de temps"));
    assert_eq!(*launcher.killed.lock().unwrap(), 0);
}
