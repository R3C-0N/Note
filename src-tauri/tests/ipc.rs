//! Bout en bout via l'IPC Tauri simulé (`tauri::test::mock_builder`) : la
//! commande est invoquée comme le ferait le front (nom snake_case, arguments
//! camelCase, erreur `{ kind, message }`), puis contrôle des bindings TypeScript.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use note_app_lib::attachments::Opener;
use note_app_lib::commands::{AppState, FolderPicker};
use note_app_lib::events::{AppEvent, EventSink, NoopSink, TauriSink, TreeChanged};
use note_app_lib::run::testing::recording_runner;
use note_app_lib::state::AppCore;
use serde_json::{Value, json};
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, MockRuntime, mock_builder, mock_context, noop_assets};
use tauri::webview::{InvokeRequest, WebviewWindow};
use tauri::{Listener, Manager};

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

/// Opener simulé : enregistre les appels, n'ouvre rien.
#[derive(Default)]
struct RecordingOpener(Mutex<Vec<(&'static str, PathBuf)>>);

impl Opener for RecordingOpener {
    fn open(&self, path: &Path) -> Result<(), String> {
        self.0.lock().unwrap().push(("open", path.to_path_buf()));
        Ok(())
    }
    fn reveal(&self, path: &Path) -> Result<(), String> {
        self.0.lock().unwrap().push(("reveal", path.to_path_buf()));
        Ok(())
    }
}

#[test]
fn commands_end_to_end_through_mock_ipc() {
    let tmp = tempfile::tempdir().unwrap();
    let cfg = tmp.path().join("config");
    let ws_dir = tmp.path().join("Mes notes");
    let picked = ws_dir.clone();
    let picker: FolderPicker = Arc::new(move || Some(picked.clone()));

    let app = mock_builder()
        .invoke_handler(note_app_lib::specta_builder::<MockRuntime>().invoke_handler())
        .build(mock_context(noop_assets()))
        .unwrap();
    // `setup` ne s'exécute qu'au `run` avec le runtime simulé : état géré directement.
    let core = Arc::new(AppCore::new(cfg, Arc::new(NoopSink)));
    let opener = Arc::new(RecordingOpener::default());
    let (runner, launcher) = recording_runner(&tmp.path().join("exec"));
    app.manage(AppState::new(
        Arc::clone(&core),
        picker,
        opener.clone(),
        Arc::new(runner),
    ));
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();

    assert_eq!(
        invoke(&webview, "list_workspaces", json!({})).unwrap(),
        json!([])
    );
    assert_eq!(
        invoke(&webview, "get_active_workspace", json!({})).unwrap(),
        Value::Null
    );

    // Erreur typée.
    let nobody = "00000000-0000-0000-0000-000000000001";
    let err = invoke(
        &webview,
        "get_tree",
        json!({ "expectedWorkspaceId": nobody }),
    )
    .unwrap_err();
    assert_eq!(err["kind"], "noActiveWorkspace", "{err}");
    assert!(err["message"].is_string());

    let folder = invoke(&webview, "pick_folder", json!({})).unwrap();
    assert_eq!(PathBuf::from(folder.as_str().unwrap()), ws_dir);

    let ws = invoke(
        &webview,
        "create_workspace",
        json!({ "path": folder, "name": "Mes notes" }),
    )
    .unwrap();
    let id = ws["id"].clone();
    let active = invoke(&webview, "set_active_workspace", json!({ "id": id })).unwrap();
    assert_eq!(active["active"], true);

    // Chemin refusé : kind dédié.
    let err = invoke(
        &webview,
        "create_workspace",
        json!({ "path": "relatif", "name": "x" }),
    )
    .unwrap_err();
    assert_eq!(err["kind"], "invalidPath", "{err}");

    let page = invoke(
        &webview,
        "create_page",
        json!({ "expectedWorkspaceId": id, "parentId": null, "title": "Bonjour" }),
    )
    .unwrap();
    assert_eq!(page["title"], "Bonjour");
    assert_eq!(page["content"], "");
    let pid = page["id"].clone();
    let meta = invoke(
        &webview,
        "update_content",
        json!({ "expectedWorkspaceId": id, "id": pid, "content": "Salut [[Bonjour]]" }),
    )
    .unwrap();
    assert!(meta["updatedAt"].is_string());

    let tree = invoke(&webview, "get_tree", json!({ "expectedWorkspaceId": id })).unwrap();
    assert_eq!(tree[0]["id"], pid);
    assert_eq!(tree[0]["childCount"], 0);
    assert_eq!(tree[0]["children"], json!([]));

    let hits = invoke(
        &webview,
        "search",
        json!({ "expectedWorkspaceId": id, "query": "salut", "limit": null }),
    )
    .unwrap();
    assert_eq!(hits[0]["id"], pid);
    assert!(hits[0]["highlights"].is_array());

    let links = invoke(
        &webview,
        "outgoing_links",
        json!({ "expectedWorkspaceId": id, "id": pid }),
    )
    .unwrap();
    assert_eq!(links[0]["kind"], "wiki");
    assert_eq!(links[0]["target"], pid);

    let preview = invoke(
        &webview,
        "delete_preview",
        json!({ "expectedWorkspaceId": id, "id": pid }),
    )
    .unwrap();
    assert_eq!(
        preview,
        json!({ "pages": [pid], "attachments": [], "otherFiles": 0 })
    );
    let err = invoke(
        &webview,
        "get_page",
        json!({ "expectedWorkspaceId": id, "id": "00000000-0000-0000-0000-000000000000" }),
    )
    .unwrap_err();
    assert_eq!(err["kind"], "notFound", "{err}");

    let session = json!({
        "openTabs": [{ "pageId": pid, "panes": [] }],
        "activeTab": 0,
        "sidebarCollapsed": null,
        "sidebarWidth": 300.0,
        "expandedNodes": [],
        "lastPageId": pid
    });
    invoke(
        &webview,
        "set_session",
        json!({ "workspaceId": id, "session": session }),
    )
    .unwrap();
    assert_eq!(
        invoke(&webview, "get_session", json!({ "workspaceId": id })).unwrap(),
        session
    );

    let settings = invoke(&webview, "get_settings", json!({})).unwrap();
    assert_eq!(settings["theme"], "system");
    assert_eq!(settings["spellcheckEnabled"], true);

    // Commande pour un autre workspace que l'actif : refusée, rien de fait.
    let err = invoke(
        &webview,
        "create_page",
        json!({ "expectedWorkspaceId": nobody, "parentId": null, "title": "X" }),
    )
    .unwrap_err();
    assert_eq!(err["kind"], "workspaceChanged", "{err}");
    assert_eq!(
        invoke(&webview, "get_tree", json!({ "expectedWorkspaceId": id }))
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // Argument manquant : erreur de Tauri (pas une AppError).
    assert!(invoke(&webview, "get_page", json!({ "expectedWorkspaceId": id })).is_err());

    // Import (lot 3) : dépôt rangé à la main comme le ferait le handler WebView2.
    let src = tmp.path().join("sources");
    std::fs::create_dir_all(&src).unwrap();
    std::fs::write(src.join("photo.png"), [1u8, 2, 3]).unwrap();
    std::fs::write(src.join("Annexe.md"), "annexe").unwrap();
    let err = invoke(
        &webview,
        "import_files",
        json!({ "expectedWorkspaceId": id, "dropId": "inconnu", "parentId": null, "index": 0, "mode": "copy" }),
    )
    .unwrap_err();
    assert_eq!(err["kind"], "invalidInput", "{err}");
    assert!(
        core.drops()
            .insert("d1", vec![src.join("photo.png"), ws_dir.clone()])
    );
    let report = invoke(
        &webview,
        "import_files",
        json!({ "expectedWorkspaceId": id, "dropId": "d1", "parentId": null, "index": 0, "mode": "copy" }),
    )
    .unwrap();
    assert_eq!(report["cancelled"], false);
    assert_eq!(report["imported"][0]["name"], "photo.png");
    assert_eq!(report["imported"][0]["kind"], "attachment");
    assert_eq!(report["imported"][0]["warning"], Value::Null);
    assert_eq!(report["failed"][0]["name"], "Mes notes");
    assert_eq!(report["failed"][0]["kind"], "invalidImport", "{report}");
    assert!(core.drops().insert("d2", vec![src.join("Annexe.md")]));
    let report = invoke(
        &webview,
        "attach_files",
        json!({ "expectedWorkspaceId": id, "dropId": "d2", "pageId": pid, "mode": "move" }),
    )
    .unwrap();
    assert_eq!(report["links"], json!(["[[Annexe]]"]), "{report}");
    assert_eq!(report["imported"][0]["kind"], "page");
    assert!(!src.join("Annexe.md").exists());
    assert_eq!(
        invoke(
            &webview,
            "cancel_import",
            json!({ "expectedWorkspaceId": id, "dropId": "d2" })
        )
        .unwrap(),
        false
    );

    // Ouverture / révélation (lot 5a) : par id, jamais par chemin.
    let att = report_id(
        &invoke(&webview, "get_tree", json!({ "expectedWorkspaceId": id })).unwrap(),
        "photo.png",
    );
    assert_eq!(
        invoke(
            &webview,
            "open_attachment",
            json!({ "expectedWorkspaceId": id, "id": att })
        )
        .unwrap(),
        Value::Null
    );
    assert_eq!(
        invoke(
            &webview,
            "reveal_attachment",
            json!({ "expectedWorkspaceId": id, "id": att })
        )
        .unwrap(),
        Value::Null
    );
    {
        let calls = opener.0.lock().unwrap();
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert_eq!((calls[0].0, calls[1].0), ("open", "reveal"));
        assert!(
            calls[0].1.ends_with("photo.png") && calls[0].1 == calls[1].1,
            "{calls:?}"
        );
    }
    let err = invoke(
        &webview,
        "open_attachment",
        json!({ "expectedWorkspaceId": id, "id": pid }),
    )
    .unwrap_err();
    assert_eq!(err["kind"], "notFound", "{err}");
    let err = invoke(
        &webview,
        "reveal_attachment",
        json!({ "expectedWorkspaceId": nobody, "id": att }),
    )
    .unwrap_err();
    assert_eq!(err["kind"], "workspaceChanged", "{err}");
    assert_eq!(opener.0.lock().unwrap().len(), 2);

    // Exécution d'un bloc (1.3.0) : langage en forme longue minuscule, rapport
    // camelCase ; code absent de la note enregistrée ou langage inconnu : refus.
    invoke(
        &webview,
        "update_content",
        json!({ "expectedWorkspaceId": id, "id": pid, "content": "```py
print(1)
```
" }),
    )
    .unwrap();
    let args = |language: &str, code: &str| json!({ "expectedWorkspaceId": id, "pageId": pid, "language": language, "code": code });
    let report = invoke(&webview, "run_code_block", args("python", "print(1)")).unwrap();
    if cfg!(windows) {
        assert_eq!(
            report,
            json!({ "terminal": "windowsTerminal", "interpreter": "Python 3.13.1 (py.exe)" })
        );
        assert_eq!(launcher.calls().len(), 1);
    }
    let err = invoke(&webview, "run_code_block", args("python", "print(2)")).unwrap_err();
    assert_eq!(
        err["kind"],
        if cfg!(windows) {
            "invalidInput"
        } else {
            "unavailable"
        },
        "{err}"
    );
    assert!(invoke(&webview, "run_code_block", args("sql", "print(1)")).is_err());
    assert!(invoke(&webview, "run_code_block", args("Python", "print(1)")).is_err());
    assert!(launcher.calls().len() <= 1);

    // Assistant IA (contrat, lot 1 : bouchon) : statut sans appel à l'IA,
    // demande vérifiée (workspace, page) puis refusée `cliMissing`.
    let status = invoke(&webview, "ai_status", json!({})).unwrap();
    assert_eq!(status["available"], false, "{status}");
    assert_eq!(status["problem"]["code"], "cliMissing", "{status}");
    assert_eq!(
        status["models"],
        json!({ "panel": "sonnet", "inline": "haiku" })
    );
    let request = |page: &Value| {
        json!({
            "requestId": "11111111-2222-4333-8444-555555555555",
            "action": "translate",
            "pageId": page,
            "scope": "note",
            "noteText": "Bonjour",
            "cursor": 0,
            "selection": "Bonjour",
            "before": null,
            "after": null,
            "question": null,
            "instruction": null,
            "targetLang": "en",
            "history": [{ "role": "user", "text": "?" }]
        })
    };
    // Lot 11 : sans consentement enregistré, refus `consentRequired` ; le
    // consentement passe par `set_settings` (champs `ai*` facultatifs en entrée).
    let start = invoke(
        &webview,
        "ai_start",
        json!({ "expectedWorkspaceId": id, "request": request(&pid) }),
    )
    .unwrap();
    assert_eq!(start["error"]["code"], "consentRequired", "{start}");
    let settings = invoke(&webview, "get_settings", json!({})).unwrap();
    assert_eq!(
        (settings["aiEnabled"].clone(), settings["aiConsent"].clone()),
        (json!(true), json!(false)),
        "{settings}"
    );
    let partial = json!({ "theme": "dark", "spellcheckEnabled": true, "spellcheckLanguage": "fr-FR", "sidebarCollapsed": false, "aiConsent": true });
    let saved = invoke(&webview, "set_settings", json!({ "settings": partial })).unwrap();
    assert_eq!(
        (saved["aiConsent"].clone(), saved["aiPanelModel"].clone()),
        (json!(true), json!("sonnet")),
        "{saved}"
    );
    let start = invoke(
        &webview,
        "ai_start",
        json!({ "expectedWorkspaceId": id, "request": request(&pid) }),
    )
    .unwrap();
    assert_eq!(start["status"], "refused", "{start}");
    assert_eq!(start["error"]["code"], "cliMissing", "{start}");
    assert!(
        start["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Claude Code")
    );
    // Champs facultatifs omis : acceptés (défauts).
    let minimal = json!({ "requestId": "11111111-2222-4333-8444-555555555556", "action": "chat", "pageId": pid, "noteText": "", "question": "?" });
    assert_eq!(
        invoke(
            &webview,
            "ai_start",
            json!({ "expectedWorkspaceId": id, "request": minimal })
        )
        .unwrap()["status"],
        "refused"
    );
    let err = invoke(
        &webview,
        "ai_start",
        json!({ "expectedWorkspaceId": nobody, "request": request(&pid) }),
    )
    .unwrap_err();
    assert_eq!(err["kind"], "workspaceChanged", "{err}");
    let unknown = json!("00000000-0000-0000-0000-000000000000");
    let err = invoke(
        &webview,
        "ai_start",
        json!({ "expectedWorkspaceId": id, "request": request(&unknown) }),
    )
    .unwrap_err();
    assert_eq!(err["kind"], "notFound", "{err}");
    // Champ requis absent : `invalidInput` ; sélection trop longue : refus `tooLarge`.
    let mut bad = request(&pid);
    bad["targetLang"] = Value::Null;
    let err = invoke(
        &webview,
        "ai_start",
        json!({ "expectedWorkspaceId": id, "request": bad }),
    )
    .unwrap_err();
    assert_eq!(err["kind"], "invalidInput", "{err}");
    let mut big = request(&pid);
    big["selection"] = json!("a".repeat(8_001));
    let start = invoke(
        &webview,
        "ai_start",
        json!({ "expectedWorkspaceId": id, "request": big }),
    )
    .unwrap();
    assert_eq!(start["error"]["code"], "tooLarge", "{start}");
    // Action ou langue hors liste : refus de Tauri (désérialisation).
    let mut bad = request(&pid);
    bad["action"] = json!("hack");
    assert!(
        invoke(
            &webview,
            "ai_start",
            json!({ "expectedWorkspaceId": id, "request": bad })
        )
        .is_err()
    );
    let mut bad = request(&pid);
    bad["targetLang"] = json!("klingon");
    assert!(
        invoke(
            &webview,
            "ai_start",
            json!({ "expectedWorkspaceId": id, "request": bad })
        )
        .is_err()
    );
    assert_eq!(
        invoke(
            &webview,
            "ai_cancel",
            json!({ "requestId": "11111111-2222-4333-8444-555555555555" })
        )
        .unwrap(),
        false
    );
    core.shutdown();
}

/// Id du noeud nommé `title` dans l'arbre (racine seulement).
fn report_id(tree: &Value, title: &str) -> Value {
    tree.as_array()
        .unwrap()
        .iter()
        .find(|n| n["title"] == title)
        .unwrap_or_else(|| panic!("{title} absent : {tree}"))["id"]
        .clone()
}

/// Les bindings versionnés doivent correspondre au code.
/// En cas d'échec : `cargo run -p note-app --features export-bindings --bin export-bindings`.
#[test]
fn bindings_are_up_to_date() {
    let tmp = tempfile::tempdir().unwrap();
    let fresh = tmp.path().join("bindings.ts");
    note_app_lib::export_bindings(&fresh).unwrap();
    let fresh = std::fs::read_to_string(fresh).unwrap();
    for needle in [
        "listWorkspaces",
        "getTree",
        "backlinks",
        "deletePreview",
        "listFavorites",
        "addCommentThread",
        "workspaceChanged",
        "\"workspace-changed\"",
        "\"tree-changed\"",
        "\"page-changed\"",
        "\"pages-rewritten\"",
        "\"store-warning\"",
        "storeWarning",
        "\"unsafeWrite\"",
        "\"pathTooLong\"",
        "\"workspaceChanged\"",
        "\"workspace-updated\"",
        "\"shuttingDown\"",
        "\"invalidPath\"",
        "importFiles",
        "attachFiles",
        "cancelImport",
        "dropId: string",
        "\"import-progress\"",
        "importProgress",
        "\"invalidImport\"",
        "export type ImportReport",
        "export type AttachReport",
        "undoTokens: string[]",
        "undoPaste",
        "redoPaste",
        "releasePastes",
        "downloadImages",
        "export type DownloadedImage",
        "export type DownloadFailCode",
        "\"tooManyRedirects\"",
        "export type PasteReport",
        "export type PasteUndoReport",
        "export type ImportMode",
        "expectedWorkspaceId: string",
        "export type AppError",
        "runCodeBlock",
        "export type RunLanguage = \"powershell\" | \"python\" | \"javascript\" | \"typescript\" | \"bash\" | \"csharp\"",
        "export type RunReport",
        "export type RunTerminal = \"windowsTerminal\" | \"console\"",
        "\"unavailable\"",
        "aiStatus",
        "aiStart",
        "aiCancel",
        "export type AiRequest",
        "export type AiAction",
        "export type AiScope = ",
        "export type AiLanguage",
        "export type AiModel",
        "export type AiStatus",
        "export type AiStart",
        "export type AiErrorCode",
        "\"cliMissing\"",
        "\"notLoggedIn\"",
        "\"rateLimited\"",
        "\"suggestEmoji\"",
        "\"ai-stream\"",
        "aiStream",
        "export type AiStreamEvent",
        "export type AiQuota",
    ] {
        assert!(
            fresh.contains(needle),
            "{needle} absent des bindings générés"
        );
    }
    let committed =
        std::fs::read_to_string(note_app_lib::default_bindings_path()).unwrap_or_default();
    assert!(
        committed.replace("\r\n", "\n") == fresh.replace("\r\n", "\n"),
        "bindings/bindings.ts est périmé : lancer `cargo run -p note-app --features export-bindings --bin export-bindings`"
    );
}

/// `TauriSink` émet réellement l'événement typé (nom kebab-case, charge camelCase).
#[test]
fn tauri_sink_emits_typed_events() {
    let builder = note_app_lib::specta_builder::<MockRuntime>();
    let app = mock_builder()
        .invoke_handler(builder.invoke_handler())
        .build(mock_context(noop_assets()))
        .unwrap();
    builder.mount_events(&app);
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    app.listen_any("tree-changed", move |event| {
        let _ = tx.send(event.payload().to_string());
    });
    let sink = TauriSink::new(app.handle().clone());
    let ws = uuid::Uuid::new_v4();
    sink.emit(AppEvent::TreeChanged(TreeChanged {
        workspace_id: ws,
        external: true,
    }));
    let payload: Value =
        serde_json::from_str(&rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap()).unwrap();
    assert_eq!(payload, json!({ "workspaceId": ws, "external": true }));
}

/// Forme JSON de `ai-stream` (charge camelCase, contenu discriminé par `type`).
#[test]
fn ai_stream_payload_shape() {
    use note_app_lib::dto::{AiError, AiErrorCode, AiPhase, AiQuota, AiQuotaWindow, AiSource};
    use note_app_lib::events::{AiStream, AiStreamEvent};
    let ws = uuid::Uuid::nil();
    let rid = uuid::Uuid::max();
    let page = uuid::Uuid::from_u128(7);
    let ser = |event: AiStreamEvent| {
        serde_json::to_value(AiStream {
            workspace_id: ws,
            request_id: rid,
            event,
        })
        .unwrap()
    };
    let v = ser(AiStreamEvent::Status {
        phase: AiPhase::Thinking,
    });
    assert_eq!(
        v,
        json!({ "workspaceId": ws, "requestId": rid, "event": { "type": "status", "phase": "thinking" } })
    );
    assert_eq!(
        ser(AiStreamEvent::Delta { text: "a".into() })["event"],
        json!({ "type": "delta", "text": "a" })
    );
    assert_eq!(ser(AiStreamEvent::Done)["event"], json!({ "type": "done" }));
    assert_eq!(
        ser(AiStreamEvent::Sources {
            sources: vec![AiSource {
                n: 1,
                page_id: page,
                title: "T".into()
            }]
        })["event"],
        json!({ "type": "sources", "sources": [{ "n": 1, "pageId": page, "title": "T" }] })
    );
    assert_eq!(
        ser(AiStreamEvent::Quota {
            quota: AiQuota {
                window: AiQuotaWindow::FiveHour,
                utilization: 0.9,
                resets_at: Some(1.0),
                blocked: false
            }
        })["event"],
        json!({ "type": "quota", "quota": { "window": "fiveHour", "utilization": 0.9, "resetsAt": 1.0, "blocked": false } })
    );
    assert_eq!(
        ser(AiStreamEvent::Error {
            error: AiError::new(AiErrorCode::Cancelled)
        })["event"],
        json!({ "type": "error", "error": { "code": "cancelled", "message": "Demande annulée." } })
    );
}

/// Lot 4 : `ai_start` réel par l'IPC simulé, doublure sans processus
/// (`ScriptedCli`) ; la suite arrive par l'événement `ai-stream` émis par `TauriSink`.
#[test]
fn ai_start_streams_ai_stream_events_through_ipc() {
    use note_app_lib::ai::{ScriptedCli, testing};
    let tmp = tempfile::tempdir().unwrap();
    let ws_dir = tmp.path().join("WS");
    let builder = note_app_lib::specta_builder::<MockRuntime>();
    let app = mock_builder()
        .invoke_handler(builder.invoke_handler())
        .build(mock_context(noop_assets()))
        .unwrap();
    builder.mount_events(&app);
    let core = Arc::new(AppCore::new(
        tmp.path().join("config"),
        Arc::new(TauriSink::new(app.handle().clone())),
    ));
    core.ai()
        .set_provider(Arc::new(ScriptedCli::text(testing::SUCCESS)));
    core.set_settings(note_app_lib::config::Settings {
        ai_consent: Some(true),
        ..Default::default()
    })
    .unwrap();
    let picker: FolderPicker = Arc::new(|| None);
    let (runner, _) = recording_runner(&tmp.path().join("exec"));
    app.manage(AppState::new(
        Arc::clone(&core),
        picker,
        Arc::new(RecordingOpener::default()),
        Arc::new(runner),
    ));
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let (tx, rx) = std::sync::mpsc::channel::<Value>();
    app.listen_any("ai-stream", move |event| {
        let _ = tx.send(serde_json::from_str(event.payload()).unwrap());
    });

    let ws = core
        .create_workspace(&ws_dir.to_string_lossy(), "WS")
        .unwrap()
        .id;
    core.set_active_workspace(ws).unwrap();
    let page = core.create_page(ws, None, "Chat").unwrap().meta.id;
    let status = invoke(&webview, "ai_status", json!({})).unwrap();
    assert_eq!(
        (status["available"].clone(), status["problem"].clone()),
        (json!(true), Value::Null),
        "{status}"
    );
    let rid = "11111111-2222-4333-8444-555555555555";
    let request = json!({ "requestId": rid, "action": "rewrite", "pageId": page, "noteText": "Le chat.", "selection": "Le chat." });
    let start = invoke(
        &webview,
        "ai_start",
        json!({ "expectedWorkspaceId": ws, "request": request }),
    )
    .unwrap();
    assert_eq!(start, json!({ "status": "started" }));
    let mut events = Vec::new();
    while let Ok(v) = rx.recv_timeout(std::time::Duration::from_secs(10)) {
        assert_eq!(
            (v["workspaceId"].clone(), v["requestId"].clone()),
            (json!(ws), json!(rid)),
            "{v}"
        );
        let kind = v["event"]["type"].as_str().unwrap().to_string();
        events.push(v["event"].clone());
        if kind == "done" || kind == "error" {
            break;
        }
    }
    assert_eq!(
        events.first(),
        Some(&json!({ "type": "status", "phase": "thinking" }))
    );
    assert_eq!(
        events.last(),
        Some(&json!({ "type": "done" })),
        "{events:?}"
    );
    let text: String = events.iter().filter_map(|e| e["text"].as_str()).collect();
    assert_eq!(text, "Le chat dort sur le canapé.");
    assert_eq!(
        invoke(&webview, "ai_cancel", json!({ "requestId": rid })).unwrap(),
        false
    );
    core.shutdown();
}

/// `set_settings` passe les réglages **enregistrés** (normalisés) au crochet
/// installé par `with_settings_hook` (couleur de la fenêtre, `window_theme.rs`) ;
/// un enregistrement refusé ne l'appelle pas.
#[test]
fn set_settings_calls_settings_hook_with_saved_settings() {
    use note_app_lib::config::{Settings, Theme};

    let tmp = tempfile::tempdir().unwrap();
    let app = mock_builder()
        .invoke_handler(note_app_lib::specta_builder::<MockRuntime>().invoke_handler())
        .build(mock_context(noop_assets()))
        .unwrap();
    let core = Arc::new(AppCore::new(tmp.path().join("config"), Arc::new(NoopSink)));
    let (runner, _) = recording_runner(&tmp.path().join("exec"));
    let (tx, rx) = std::sync::mpsc::channel::<Settings>();
    let tx = Mutex::new(tx);
    app.manage(
        AppState::new(
            Arc::clone(&core),
            Arc::new(|| None),
            Arc::new(RecordingOpener::default()),
            Arc::new(runner),
        )
        .with_settings_hook(Arc::new(move |s| {
            tx.lock().unwrap().send(s.clone()).unwrap()
        })),
    );
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();

    // Langue vide : normalisée par Rust ; le crochet reçoit la valeur enregistrée.
    let sent = json!({
        "theme": "dark",
        "spellcheckEnabled": true,
        "spellcheckLanguage": "  ",
        "sidebarCollapsed": false
    });
    let saved = invoke(&webview, "set_settings", json!({ "settings": sent })).unwrap();
    let hooked = rx.try_recv().expect("crochet appelé");
    assert_eq!(hooked.theme, Theme::Dark);
    assert_eq!(hooked.spellcheck_language, "en-US");
    assert_eq!(serde_json::to_value(&hooked).unwrap(), saved);
    assert!(rx.try_recv().is_err(), "un seul appel");

    // Réglages invalides : refus de désérialisation, crochet non appelé.
    assert!(
        invoke(
            &webview,
            "set_settings",
            json!({ "settings": { "theme": 3 } })
        )
        .is_err()
    );
    assert!(rx.try_recv().is_err(), "aucun appel sur refus");
}
