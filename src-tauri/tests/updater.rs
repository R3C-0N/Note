//! Mise à jour automatique : commandes `check_update` / `download_update` /
//! `install_update` par
//! l'IPC simulé, avec une source de mises à jour simulée (aucun appel réseau),
//! et désactivation dans les binaires de développement et de test.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use note_app_lib::commands::{AppState, FolderPicker};
use note_app_lib::events::{AppEvent, CollectingSink, NoopSink};
use note_app_lib::run::testing::recording_runner;
use note_app_lib::state::AppCore;
use note_app_lib::updater::{
    BoxFuture, DisabledSource, ProgressFn, UpdateInfo, UpdatePhase, UpdateProgress, UpdateSource,
    Updater, updates_compiled_in,
};
use serde_json::{Value, json};
use tauri::Manager;
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, MockRuntime, mock_builder, mock_context, noop_assets};
use tauri::webview::{InvokeRequest, WebviewWindow};

fn invoke(webview: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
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

/// Réponse simulée de la recherche.
#[derive(Clone)]
enum Answer {
    Found(UpdateInfo),
    UpToDate,
    Offline,
}

/// Source simulée : réponse fixe ; le téléchargement « reçoit » 3 morceaux de
/// 10 octets ; l'installation est comptée (sans quitter le processus).
struct FakeSource {
    answer: Mutex<Answer>,
    checks: AtomicUsize,
    downloads: AtomicUsize,
    installs: AtomicUsize,
    download_error: Option<String>,
}

impl FakeSource {
    fn new(answer: Answer) -> Self {
        Self {
            answer: Mutex::new(answer),
            checks: AtomicUsize::new(0),
            downloads: AtomicUsize::new(0),
            installs: AtomicUsize::new(0),
            download_error: None,
        }
    }
}

impl UpdateSource for FakeSource {
    fn check(&self) -> BoxFuture<'_, Result<Option<UpdateInfo>, String>> {
        self.checks.fetch_add(1, Ordering::SeqCst);
        let answer = self.answer.lock().unwrap().clone();
        Box::pin(async move {
            match answer {
                Answer::Found(info) => Ok(Some(info)),
                Answer::UpToDate => Ok(None),
                Answer::Offline => Err("error sending request: dns error".into()),
            }
        })
    }

    fn download(&self, mut progress: ProgressFn) -> BoxFuture<'_, Result<(), String>> {
        self.downloads.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            if let Some(e) = &self.download_error {
                progress(10, Some(30));
                return Err(e.clone());
            }
            for _ in 0..3 {
                progress(10, Some(30));
            }
            Ok(())
        })
    }

    fn install(&self) -> Result<(), String> {
        self.installs.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

fn info() -> UpdateInfo {
    UpdateInfo {
        version: "1.6.0".into(),
        current_version: "1.5.0".into(),
        notes: Some("## Nouveautés\n- Mise à jour automatique".into()),
    }
}

/// App simulée dont l'état porte `updater`.
fn app_with(
    updater: Updater,
) -> (
    tempfile::TempDir,
    tauri::App<MockRuntime>,
    WebviewWindow<MockRuntime>,
) {
    let tmp = tempfile::tempdir().unwrap();
    let app = mock_builder()
        .invoke_handler(note_app_lib::specta_builder::<MockRuntime>().invoke_handler())
        .build(mock_context(noop_assets()))
        .unwrap();
    let core = Arc::new(AppCore::new(tmp.path().join("config"), Arc::new(NoopSink)));
    let picker: FolderPicker = Arc::new(|| None);
    let (runner, _launcher) = recording_runner(&tmp.path().join("exec"));
    app.manage(
        AppState::new(
            core,
            picker,
            Arc::new(note_app_lib::attachments::SystemOpener),
            Arc::new(runner),
        )
        .with_updater(Arc::new(updater)),
    );
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    (tmp, app, webview)
}

fn progress(events: Vec<AppEvent>) -> Vec<UpdateProgress> {
    events
        .into_iter()
        .filter_map(|e| match e {
            AppEvent::UpdateProgress(p) => Some(p),
            _ => None,
        })
        .collect()
}

fn downloading(downloaded: f64) -> UpdateProgress {
    UpdateProgress {
        phase: UpdatePhase::Downloading,
        downloaded,
        total: Some(30.0),
    }
}

#[test]
fn updates_are_never_checked_in_dev_or_test_builds() {
    // `cargo test` : debug_assertions et feature `test-hooks` ⇒ jamais compilé.
    assert!(!updates_compiled_in());
    // Source désactivée : `disabled`, téléchargement et installation refusés.
    let (_tmp, _app, webview) = app_with(Updater::new(
        Arc::new(DisabledSource),
        Arc::new(NoopSink),
        "1.5.0",
    ));
    assert_eq!(
        invoke(&webview, "check_update", json!({})).unwrap(),
        json!({ "status": "disabled", "currentVersion": "1.5.0" })
    );
    for cmd in ["download_update", "install_update"] {
        let err = invoke(&webview, cmd, json!({})).unwrap_err();
        assert_eq!(err["kind"], "unavailable", "{cmd} : {err}");
    }
}

#[test]
fn default_app_state_has_updates_disabled() {
    let tmp = tempfile::tempdir().unwrap();
    let app = mock_builder()
        .invoke_handler(note_app_lib::specta_builder::<MockRuntime>().invoke_handler())
        .build(mock_context(noop_assets()))
        .unwrap();
    let core = Arc::new(AppCore::new(tmp.path().join("config"), Arc::new(NoopSink)));
    let (runner, _l) = recording_runner(&tmp.path().join("exec"));
    app.manage(AppState::new(
        core,
        Arc::new(|| None),
        Arc::new(note_app_lib::attachments::SystemOpener),
        Arc::new(runner),
    ));
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let r = invoke(&webview, "check_update", json!({})).unwrap();
    assert_eq!(r["status"], "disabled", "{r}");
    assert_eq!(r["currentVersion"], env!("CARGO_PKG_VERSION"));
}

/// C4 : téléchargement et installation séparés. L'installation n'est
/// possible qu'après un téléchargement réussi ; le téléchargement n'installe
/// rien (le front enregistre le texte entre les deux).
#[test]
fn download_then_install_in_two_steps() {
    let source = Arc::new(FakeSource::new(Answer::Found(info())));
    let sink = Arc::new(CollectingSink::default());
    let (_tmp, _app, webview) = app_with(Updater::new(source.clone(), sink.clone(), "1.5.0"));

    // Sans recherche préalable : refusé.
    for cmd in ["download_update", "install_update"] {
        let err = invoke(&webview, cmd, json!({})).unwrap_err();
        assert_eq!(err["kind"], "invalidInput", "{cmd} : {err}");
    }

    let r = invoke(&webview, "check_update", json!({})).unwrap();
    assert_eq!(
        r,
        json!({ "status": "available", "update": { "version": "1.6.0", "currentVersion": "1.5.0", "notes": "## Nouveautés\n- Mise à jour automatique" } })
    );
    // Installer avant d'avoir téléchargé : refusé, rien de lancé.
    let err = invoke(&webview, "install_update", json!({})).unwrap_err();
    assert_eq!(err["kind"], "invalidInput", "{err}");
    assert_eq!(source.installs.load(Ordering::SeqCst), 0);

    // Téléchargement : progression, aucune installation.
    assert_eq!(
        invoke(&webview, "download_update", json!({})).unwrap(),
        Value::Null
    );
    assert_eq!(source.installs.load(Ordering::SeqCst), 0);
    // Premier morceau, morceau final (les intermédiaires rapprochés sont regroupés).
    let p = progress(sink.take());
    assert_eq!(p, vec![downloading(10.0), downloading(30.0)]);
    assert_eq!(
        serde_json::to_value(&p[0]).unwrap(),
        json!({ "phase": "downloading", "downloaded": 10.0, "total": 30.0 })
    );

    // Installation : événement `installing`, installateur lancé.
    assert_eq!(
        invoke(&webview, "install_update", json!({})).unwrap(),
        Value::Null
    );
    assert_eq!(source.installs.load(Ordering::SeqCst), 1);
    assert_eq!(
        progress(sink.take()),
        vec![UpdateProgress {
            phase: UpdatePhase::Installing,
            downloaded: 0.0,
            total: None
        }]
    );

    // Une nouvelle recherche oublie le téléchargement : il faut retélécharger.
    invoke(&webview, "check_update", json!({})).unwrap();
    assert_eq!(
        invoke(&webview, "install_update", json!({})).unwrap_err()["kind"],
        "invalidInput"
    );
}

#[test]
fn up_to_date_offline_and_failed_download() {
    let source = Arc::new(FakeSource::new(Answer::UpToDate));
    let sink = Arc::new(CollectingSink::default());
    let (_tmp, _app, webview) = app_with(Updater::new(source.clone(), sink.clone(), "1.5.0"));
    assert_eq!(
        invoke(&webview, "check_update", json!({})).unwrap(),
        json!({ "status": "upToDate", "currentVersion": "1.5.0" })
    );
    // À jour : rien à télécharger.
    assert_eq!(
        invoke(&webview, "download_update", json!({})).unwrap_err()["kind"],
        "invalidInput"
    );

    // Hors ligne : erreur `unavailable` (le front la tait au démarrage).
    *source.answer.lock().unwrap() = Answer::Offline;
    let err = invoke(&webview, "check_update", json!({})).unwrap_err();
    assert_eq!(err["kind"], "unavailable", "{err}");
    assert!(
        err["message"].as_str().unwrap().contains("dns error"),
        "{err}"
    );
    assert_eq!(source.checks.load(Ordering::SeqCst), 2);

    // Échec du téléchargement ou de la signature : erreur, installation
    // impossible, nouvelle tentative possible.
    let failing = Arc::new(FakeSource {
        download_error: Some("signature invalide".into()),
        ..FakeSource::new(Answer::Found(info()))
    });
    let sink = Arc::new(CollectingSink::default());
    let (_tmp2, _app2, webview) = app_with(Updater::new(failing.clone(), sink.clone(), "1.5.0"));
    invoke(&webview, "check_update", json!({})).unwrap();
    let err = invoke(&webview, "download_update", json!({})).unwrap_err();
    assert_eq!(err["kind"], "unavailable");
    assert!(
        err["message"]
            .as_str()
            .unwrap()
            .contains("signature invalide"),
        "{err}"
    );
    assert_eq!(progress(sink.take()), vec![downloading(10.0)]);
    assert_eq!(
        invoke(&webview, "install_update", json!({})).unwrap_err()["kind"],
        "invalidInput"
    );
    assert_eq!(failing.installs.load(Ordering::SeqCst), 0);
    assert!(invoke(&webview, "download_update", json!({})).is_err());
    assert_eq!(failing.downloads.load(Ordering::SeqCst), 2);
}

/// Configuration du plugin : point d'accès des releases GitHub, clé publique,
/// mode passif, et version signée exigée (S2 : un `latest.json` falsifié ne
/// peut pas associer un numéro récent à l'installateur signé d'une ancienne
/// version). Aucune permission `updater:*` accordée au front.
#[test]
fn updater_plugin_configuration() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let conf: Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("tauri.conf.json")).unwrap())
            .unwrap();
    let u = &conf["plugins"]["updater"];
    assert_eq!(
        u["endpoints"],
        json!(["https://github.com/R3C-0N/Note/releases/latest/download/latest.json"])
    );
    assert_eq!(u["requireSignedVersion"], json!(true));
    assert_eq!(u["windows"]["installMode"], "passive");
    assert!(u.get("dangerousInsecureTransportProtocol").is_none());
    assert!(u.get("allowDowngrades").is_none());
    // Clé publique minisign (fichier `.pub` encodé en base64).
    let key = u["pubkey"].as_str().unwrap();
    assert!(!key.is_empty());
    for entry in std::fs::read_dir(dir.join("capabilities")).unwrap() {
        let text = std::fs::read_to_string(entry.unwrap().path()).unwrap();
        assert!(!text.contains("updater:"), "permission updater accordée");
    }
}
