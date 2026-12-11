//! Assistant IA branché (lot 4), sans fenêtre et **sans aucun processus** :
//! `AppCore` + `ai::ScriptedCli` (scénarios NDJSON rejoués par le même
//! superviseur que le vrai CLI). Jamais de `claude.exe`, jamais d'appel à une IA.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use note_app_lib::ai::journal::{Journal, LOG_FILE};
use note_app_lib::ai::{Provider, ScriptedCli, locate, run, testing};
use note_app_lib::config::Settings;
use note_app_lib::dto::{
    AiAction, AiErrorCode, AiLanguage, AiModel, AiModels, AiPhase, AiRequest, AiScope, AiStart,
};
use note_app_lib::error::ErrorKind;
use note_app_lib::events::{AiStreamEvent, AppEvent, CollectingSink};
use note_app_lib::state::AppCore;
use uuid::Uuid;

struct Env {
    tmp: tempfile::TempDir,
    sink: Arc<CollectingSink>,
    core: Arc<AppCore>,
    ws: Uuid,
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn env_with(name: &str) -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let sink = Arc::new(CollectingSink::default());
    let core = Arc::new(AppCore::new(tmp.path().join("config"), sink.clone()));
    // Consentement de 1re utilisation donné (sinon `consentRequired`).
    core.set_settings(Settings {
        ai_consent: Some(true),
        ..Settings::default()
    })
    .unwrap();
    let root = tmp.path().join(name);
    // Pièces jointes présentes dès l'ouverture (jamais envoyées à l'assistant).
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("rapport.pdf"), [1u8]).unwrap();
    std::fs::write(root.join("plan.pdf"), [1u8]).unwrap();
    let ws = core.create_workspace(&s(&root), name).unwrap().id;
    core.set_active_workspace(ws).unwrap();
    Env {
        tmp,
        sink,
        core,
        ws,
    }
}

fn env(scenario: &str) -> Env {
    let e = env_with("WS");
    e.core
        .ai()
        .set_provider(Arc::new(ScriptedCli::text(scenario)));
    e
}

fn request(action: AiAction, page: Uuid) -> AiRequest {
    AiRequest {
        request_id: Uuid::new_v4(),
        action,
        page_id: page,
        scope: AiScope::Note,
        note_text: "Le chat dort.".into(),
        cursor: None,
        selection: Some("Le chat dort.".into()),
        before: None,
        after: None,
        question: Some("De quoi parle la note ?".into()),
        instruction: None,
        target_lang: Some(AiLanguage::En),
        history: vec![],
        attachments: vec![],
    }
}

/// Événements `ai-stream` de la demande `rid`.
fn stream_of(sink: &CollectingSink, rid: Uuid) -> Vec<AiStreamEvent> {
    sink.snapshot()
        .into_iter()
        .filter_map(|e| match e {
            AppEvent::AiStream(a) if a.request_id == rid => Some(a.event),
            _ => None,
        })
        .collect()
}

fn is_final(e: &AiStreamEvent) -> bool {
    matches!(e, AiStreamEvent::Done | AiStreamEvent::Error { .. })
}

/// Attend l'événement final de `rid`, puis un court délai (aucun autre ne doit suivre).
fn wait_final(sink: &CollectingSink, rid: Uuid) -> Vec<AiStreamEvent> {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(15) {
        if stream_of(sink, rid).iter().any(is_final) {
            std::thread::sleep(Duration::from_millis(100));
            let events = stream_of(sink, rid);
            assert_eq!(
                events.iter().filter(|e| is_final(e)).count(),
                1,
                "{events:?}"
            );
            assert!(is_final(events.last().unwrap()), "{events:?}");
            return events;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("pas d'événement final : {:?}", stream_of(sink, rid));
}

fn text(events: &[AiStreamEvent]) -> String {
    events
        .iter()
        .filter_map(|e| {
            if let AiStreamEvent::Delta { text } = e {
                Some(text.as_str())
            } else {
                None
            }
        })
        .collect()
}

fn error_code(events: &[AiStreamEvent]) -> Option<AiErrorCode> {
    events.iter().find_map(|e| {
        if let AiStreamEvent::Error { error } = e {
            Some(error.code)
        } else {
            None
        }
    })
}

fn started(r: AiStart) {
    assert_eq!(r, AiStart::Started);
}

fn refused(r: AiStart) -> AiErrorCode {
    match r {
        AiStart::Refused { error } => error.code,
        AiStart::Started => panic!("demande lancée"),
    }
}

#[test]
fn rewrite_streams_status_deltas_then_done_and_logs_without_text() {
    let e = env(testing::SUCCESS);
    let log_dir = e.tmp.path().join("logs");
    e.core.ai().set_journal(Some(Journal::new(&log_dir)));
    let page = e.core.create_page(e.ws, None, "Chat").unwrap().meta.id;
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    let events = wait_final(&e.sink, rid);
    assert_eq!(
        events[0],
        AiStreamEvent::Status {
            phase: AiPhase::Thinking
        }
    );
    assert_eq!(
        events[1],
        AiStreamEvent::Status {
            phase: AiPhase::Writing
        }
    );
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, AiStreamEvent::Sources { .. })),
        "portée note : pas de sources"
    );
    assert_eq!(text(&events), "Le chat dort sur le canapé.");
    assert_eq!(events.last(), Some(&AiStreamEvent::Done));
    // Tous les événements portent le workspace.
    assert!(
        e.sink
            .snapshot()
            .iter()
            .all(|ev| !matches!(ev, AppEvent::AiStream(a) if a.workspace_id != e.ws))
    );
    assert_eq!(e.core.ai().in_flight(), 0);
    // Journal : une ligne, aucun texte de la note ni de la réponse.
    let log = std::fs::read_to_string(log_dir.join(LOG_FILE)).unwrap();
    assert_eq!(log.lines().count(), 1);
    assert!(!log.contains("chat") && !log.contains("canap"), "{log}");
    assert!(
        log.contains("\"action\":\"rewrite\"")
            && log.contains("\"model\":\"haiku\"")
            && log.contains("\"outcome\":\"ok\""),
        "{log}"
    );
}

#[test]
fn explain_and_chat_use_the_panel_model() {
    let e = env(testing::SUCCESS);
    let log_dir = e.tmp.path().join("logs");
    e.core.ai().set_journal(Some(Journal::new(&log_dir)));
    let page = e.core.create_page(e.ws, None, "Chat").unwrap().meta.id;
    for action in [AiAction::Explain, AiAction::Chat] {
        let req = request(action, page);
        let rid = req.request_id;
        started(e.core.ai_start(e.ws, req).unwrap());
        wait_final(&e.sink, rid);
    }
    let log = std::fs::read_to_string(log_dir.join(LOG_FILE)).unwrap();
    assert_eq!(log.matches("\"model\":\"sonnet\"").count(), 2, "{log}");
}

#[test]
fn workspace_scope_sends_numbered_sources_from_search_and_links() {
    let e = env_with("WS");
    let cli = ScriptedCli::text(testing::SUCCESS);
    let sent = cli.sent.clone();
    e.core.ai().set_provider(Arc::new(cli));
    // Pièce jointe texte liée (son contenu ne part jamais) et note d'un autre
    // espace qui parle aussi du zèbre (jamais lue).
    std::fs::write(
        e.tmp.path().join("WS").join("zebre.txt"),
        "PJ-SECRETE zèbre",
    )
    .unwrap();
    let other_root = e.tmp.path().join("Autre espace");
    std::fs::create_dir_all(&other_root).unwrap();
    std::fs::write(
        other_root.join("Zèbre.md"),
        "AUTRE-ESPACE-SECRET Le zèbre est rayé.",
    )
    .unwrap();
    e.core
        .create_workspace(&s(&other_root), "Autre espace")
        .unwrap();
    let cur = e.core.create_page(e.ws, None, "Courante").unwrap().meta.id;
    let linked = e.core.create_page(e.ws, None, "Liée").unwrap().meta.id;
    let found = e.core.create_page(e.ws, None, "Savane").unwrap().meta.id;
    let back = e.core.create_page(e.ws, None, "Retour").unwrap().meta.id;
    let other = e.core.create_page(e.ws, None, "Autre").unwrap().meta.id;
    e.core
        .update_content(
            e.ws,
            cur,
            "Voir [[Liée]], [plan](<plan.pdf>) et [z](<zebre.txt>). Le zèbre aussi.",
        )
        .unwrap();
    e.core
        .update_content(e.ws, linked, "Sans rapport.")
        .unwrap();
    e.core
        .update_content(e.ws, found, "Le zèbre vit dans la savane.")
        .unwrap();
    e.core
        .update_content(e.ws, back, "Renvoi vers [[Courante]].")
        .unwrap();
    e.core.update_content(e.ws, other, "Rien à voir.").unwrap();

    let mut req = request(AiAction::Chat, cur);
    req.scope = AiScope::Workspace;
    req.question = Some("Où vit le zèbre ?".into());
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    let events = wait_final(&e.sink, rid);
    // Lecture des notes (orbe « recherche »), sources, processus lancé, texte.
    assert_eq!(
        events[0],
        AiStreamEvent::Status {
            phase: AiPhase::Reading
        }
    );
    let AiStreamEvent::Sources { sources } = &events[1] else {
        panic!("{events:?}")
    };
    assert_eq!(
        events[2],
        AiStreamEvent::Status {
            phase: AiPhase::Thinking
        }
    );
    assert_eq!(
        events[3],
        AiStreamEvent::Status {
            phase: AiPhase::Writing
        }
    );
    let got: Vec<(u32, Uuid, &str)> = sources
        .iter()
        .map(|s| (s.n, s.page_id, s.title.as_str()))
        .collect();
    // Recherche (Savane), lien sortant (Liée), rétrolien (Retour), alternés ; ni la note courante ni « Autre ».
    assert_eq!(
        got,
        [
            (1, found, "Savane"),
            (2, linked, "Liée"),
            (3, back, "Retour")
        ]
    );
    assert_eq!(events.last(), Some(&AiStreamEvent::Done));
    // Texte réellement envoyé au CLI (entrée standard) : les trois sources et
    // la note ouverte ; ni la pièce jointe, ni l'autre espace, ni « Autre ».
    let sent = sent.lock().unwrap().clone();
    assert_eq!(sent.len(), 1);
    let stdin = &sent[0];
    for expected in [
        "Le zèbre vit dans la savane.",
        "Sans rapport.",
        "Renvoi vers [[Courante]].",
        "Où vit le zèbre ?",
        "Savane",
        "Liée",
        "Retour",
    ] {
        assert!(stdin.contains(expected), "« {expected} » absent : {stdin}");
    }
    for absent in ["PJ-SECRETE", "AUTRE-ESPACE-SECRET", "Rien à voir."] {
        assert!(!stdin.contains(absent), "« {absent} » envoyé : {stdin}");
    }

    // Portée « note » : aucune source.
    let mut req = request(AiAction::Chat, cur);
    req.scope = AiScope::Note;
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    let events = wait_final(&e.sink, rid);
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, AiStreamEvent::Sources { .. }))
    );
    // Ni lecture des notes : `thinking` d'abord, comme avant.
    assert_eq!(
        events[0],
        AiStreamEvent::Status {
            phase: AiPhase::Thinking
        }
    );
    assert!(!events.contains(&AiStreamEvent::Status {
        phase: AiPhase::Reading
    }));
}

#[test]
fn refusals_happen_before_any_event() {
    let e = env(testing::SUCCESS);
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let before = e.sink.snapshot().len();

    // Workspace attendu différent, page inconnue, pièce jointe : erreurs de commande.
    assert_eq!(
        e.core
            .ai_start(Uuid::new_v4(), request(AiAction::Rewrite, page))
            .unwrap_err()
            .kind,
        ErrorKind::WorkspaceChanged
    );
    assert_eq!(
        e.core
            .ai_start(e.ws, request(AiAction::Rewrite, Uuid::new_v4()))
            .unwrap_err()
            .kind,
        ErrorKind::NotFound
    );
    let att = e.core.create_page(e.ws, None, "Lien").unwrap().meta.id;
    e.core
        .update_content(e.ws, att, "[r](<rapport.pdf>)")
        .unwrap();
    let att = e
        .core
        .resolve_link(e.ws, att, "rapport.pdf")
        .unwrap()
        .expect("pièce jointe");
    assert_eq!(
        e.core
            .ai_start(e.ws, request(AiAction::Rewrite, att))
            .unwrap_err()
            .kind,
        ErrorKind::NotFound
    );

    // Champ requis absent : `invalidInput` ; texte trop long : refus `tooLarge`.
    let mut bad = request(AiAction::Translate, page);
    bad.target_lang = None;
    assert_eq!(
        e.core.ai_start(e.ws, bad).unwrap_err().kind,
        ErrorKind::InvalidInput
    );
    let mut big = request(AiAction::Rewrite, page);
    big.selection = Some("a".repeat(8_001));
    assert_eq!(
        refused(e.core.ai_start(e.ws, big).unwrap()),
        AiErrorCode::TooLarge
    );

    assert!(
        e.sink.snapshot()[before..]
            .iter()
            .all(|ev| !matches!(ev, AppEvent::AiStream(_)))
    );
    assert_eq!(e.core.ai().in_flight(), 0);
}

#[test]
fn missing_cli_is_refused_and_reported_by_status() {
    // Défaut d'`AppCore::new` : aucun CLI (rien ne se lance en test).
    let e = env_with("WS");
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let st = e.core.ai_status().unwrap();
    assert!(!st.available && !st.cli_found);
    assert_eq!(st.problem.unwrap().code, AiErrorCode::CliMissing);
    assert_eq!(
        refused(
            e.core
                .ai_start(e.ws, request(AiAction::Rewrite, page))
                .unwrap()
        ),
        AiErrorCode::CliMissing
    );

    // Doublure par dossier (`NOTEAPP_FAKE_AI`) : marqueur `cliMissing`.
    let dir = e.tmp.path().join("fake-ai");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("cliMissing"), "").unwrap();
    e.core.ai().set_provider(Arc::new(ScriptedCli::path(&dir)));
    assert_eq!(
        e.core.ai_status().unwrap().problem.unwrap().code,
        AiErrorCode::CliMissing
    );
    std::fs::remove_file(dir.join("cliMissing")).unwrap();
    let st = e.core.ai_status().unwrap();
    assert!(
        st.available && st.version_ok && st.problem.is_none(),
        "{st:?}"
    );
}

#[test]
fn scenario_folder_picks_the_file_of_the_action() {
    let e = env_with("WS");
    let dir: PathBuf = e.tmp.path().join("fake-ai");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("shorten.jsonl"),
        format!(
            "{}\n{}\n",
            testing::text_delta("Court."),
            r#"{"type":"result","subtype":"success","is_error":false}"#
        ),
    )
    .unwrap();
    std::fs::write(dir.join("default.jsonl"), testing::ERROR).unwrap();
    e.core.ai().set_provider(Arc::new(ScriptedCli::path(&dir)));
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let req = request(AiAction::Shorten, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    assert_eq!(text(&wait_final(&e.sink, rid)), "Court.");
    let req = request(AiAction::Expand, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    // Scénario par défaut : résultat en erreur 401 ⇒ « non connecté », texte du CLI jamais montré.
    let events = wait_final(&e.sink, rid);
    assert_eq!(error_code(&events), Some(AiErrorCode::NotLoggedIn));
    assert_eq!(text(&events), "");
}

#[test]
fn cancel_ends_with_a_single_cancelled_event() {
    let e = env(testing::SILENT_AFTER_INIT);
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req.clone()).unwrap());
    // Même id déjà en vol : `invalidInput`.
    assert_eq!(
        e.core.ai_start(e.ws, req).unwrap_err().kind,
        ErrorKind::InvalidInput
    );
    assert!(e.core.ai_cancel(rid).unwrap());
    let events = wait_final(&e.sink, rid);
    assert_eq!(error_code(&events), Some(AiErrorCode::Cancelled));
    assert!(!e.core.ai_cancel(rid).unwrap());
    assert!(!e.core.ai_cancel(Uuid::new_v4()).unwrap());
}

#[test]
fn at_most_two_requests_in_flight() {
    let e = env(testing::SILENT_AFTER_INIT);
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let a = request(AiAction::Rewrite, page);
    let b = request(AiAction::Shorten, page);
    started(e.core.ai_start(e.ws, a.clone()).unwrap());
    started(e.core.ai_start(e.ws, b.clone()).unwrap());
    let c = request(AiAction::Expand, page);
    let crid = c.request_id;
    assert_eq!(
        refused(e.core.ai_start(e.ws, c).unwrap()),
        AiErrorCode::Busy
    );
    assert!(stream_of(&e.sink, crid).is_empty());
    e.core.ai_cancel(a.request_id).unwrap();
    wait_final(&e.sink, a.request_id);
    // Une place libre dès l'événement final.
    started(
        e.core
            .ai_start(e.ws, request(AiAction::Expand, page))
            .unwrap(),
    );
    assert_eq!(e.core.ai().cancel_all(AiErrorCode::Cancelled), 2);
    assert!(e.core.ai().wait_idle(Duration::from_secs(10)));
}

#[test]
fn workspace_switch_stops_generation_with_workspace_changed() {
    let e = env(testing::SILENT_AFTER_INIT);
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let req = request(AiAction::Chat, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    let other = e
        .core
        .create_workspace(&s(&e.tmp.path().join("Autre")), "Autre")
        .unwrap()
        .id;
    e.core.set_active_workspace(other).unwrap();
    let events = wait_final(&e.sink, rid);
    assert_eq!(error_code(&events), Some(AiErrorCode::WorkspaceChanged));
    // Les événements portent l'ancien workspace (le front les ignore).
    assert!(e.sink.snapshot().iter().any(
        |ev| matches!(ev, AppEvent::AiStream(a) if a.request_id == rid && a.workspace_id == e.ws)
    ));
    // Plus rien ne part pour l'ancien workspace.
    assert_eq!(
        e.core
            .ai_start(e.ws, request(AiAction::Chat, page))
            .unwrap_err()
            .kind,
        ErrorKind::WorkspaceChanged
    );
}

#[test]
fn shutdown_cancels_requests_in_flight() {
    let e = env(testing::SILENT_AFTER_INIT);
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    e.core.shutdown();
    assert_eq!(
        e.core.ai().in_flight(),
        0,
        "shutdown attend la fin des demandes"
    );
    assert_eq!(
        error_code(&wait_final(&e.sink, rid)),
        Some(AiErrorCode::Cancelled)
    );
    assert_eq!(
        e.core
            .ai_start(e.ws, request(AiAction::Rewrite, page))
            .unwrap_err()
            .kind,
        ErrorKind::ShuttingDown
    );
}

#[test]
fn tool_use_timeout_and_too_long_answers_stop_the_request() {
    let e = env(testing::TOOL_USE);
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    assert_eq!(
        error_code(&wait_final(&e.sink, rid)),
        Some(AiErrorCode::ToolRefused)
    );

    let mut fast = ScriptedCli::text(testing::HANG);
    fast.limits.first_byte = Duration::from_millis(200);
    e.core.ai().set_provider(Arc::new(fast));
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    assert_eq!(
        error_code(&wait_final(&e.sink, rid)),
        Some(AiErrorCode::Timeout)
    );

    // Réponse au-delà de 200 000 caractères : arrêt `tooLarge`, texte partiel transmis.
    e.core
        .ai()
        .set_provider(Arc::new(ScriptedCli::text("#flood 400000\n#hang\n")));
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    let events = wait_final(&e.sink, rid);
    assert_eq!(error_code(&events), Some(AiErrorCode::TooLarge));
    let n = text(&events).chars().count();
    assert!(n > 0 && n <= 200_000, "{n}");
}

/// Décision Q1 : abonnement seulement. CLI authentifié par une clé API
/// (`apiKeySource` ≠ `none`) ⇒ arrêt `apiKeyBilling` avant tout texte.
#[test]
fn api_key_billing_is_stopped_before_any_text() {
    let scenario = testing::SUCCESS.replacen(
        "\"apiKeySource\":\"none\"",
        "\"apiKeySource\":\"ANTHROPIC_API_KEY\"",
        1,
    );
    assert_ne!(scenario, testing::SUCCESS);
    let e = env(&scenario);
    let log_dir = e.tmp.path().join("logs");
    e.core.ai().set_journal(Some(Journal::new(&log_dir)));
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    let events = wait_final(&e.sink, rid);
    assert_eq!(error_code(&events), Some(AiErrorCode::ApiKeyBilling));
    assert_eq!(text(&events), "");
    let log = std::fs::read_to_string(log_dir.join(LOG_FILE)).unwrap();
    assert!(log.contains("\"errorCode\":\"apiKeyBilling"), "{log}");
}

/// Course : annulation pendant le lancement (le processus n'a pas encore de
/// poignée) ⇒ arrêt dès qu'il démarre, un seul événement final `cancelled`,
/// plus rien en vol.
#[test]
fn cancel_during_launch_ends_with_a_single_cancelled_event() {
    let e = env_with("WS");
    let mut cli = ScriptedCli::text(testing::SILENT_AFTER_INIT);
    cli.start_delay = Duration::from_millis(300);
    e.core.ai().set_provider(Arc::new(cli));
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    let core = e.core.clone();
    let ws = e.ws;
    let starter = std::thread::spawn(move || core.ai_start(ws, req).unwrap());
    let until = Instant::now() + Duration::from_secs(5);
    while e.core.ai().in_flight() == 0 {
        assert!(Instant::now() < until, "demande jamais en vol");
        std::thread::sleep(Duration::from_millis(2));
    }
    assert!(
        e.core.ai_cancel(rid).unwrap(),
        "annulable pendant le lancement"
    );
    started(starter.join().unwrap());
    let events = wait_final(&e.sink, rid);
    assert_eq!(error_code(&events), Some(AiErrorCode::Cancelled));
    assert!(e.core.ai().wait_idle(Duration::from_secs(5)));
    assert_eq!(e.core.ai().in_flight(), 0);
}

/// Lanceur qui échoue toujours (erreur système « accès refusé »).
struct FailingLaunch;

impl run::Backend for FailingLaunch {
    fn start_boxed(
        &self,
        _launch: run::Launch,
        _handler: Box<dyn run::StreamHandler>,
        _done: run::Done<Box<dyn run::StreamHandler>>,
    ) -> Result<run::RunHandle, run::StartError> {
        Err(run::StartError::Io(std::io::Error::from(
            std::io::ErrorKind::PermissionDenied,
        )))
    }
}

struct FailingCli;

impl Provider for FailingCli {
    fn detect(&self) -> Result<locate::CliInfo, Vec<String>> {
        ScriptedCli::text(testing::SUCCESS).detect()
    }
    fn backend(&self, _info: &locate::CliInfo, _action: AiAction) -> Arc<dyn run::Backend> {
        Arc::new(FailingLaunch)
    }
}

/// Lancement impossible : message fixe en français (jamais « os error 5 ») ;
/// la cause part au journal, sous forme d'identifiant.
#[test]
fn launch_failure_shows_a_fixed_message_and_logs_the_cause() {
    let e = env_with("WS");
    e.core.ai().set_provider(Arc::new(FailingCli));
    let log_dir = e.tmp.path().join("logs");
    e.core.ai().set_journal(Some(Journal::new(&log_dir)));
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    let AiStart::Refused { error } = e.core.ai_start(e.ws, req).unwrap() else {
        panic!("lancée")
    };
    assert_eq!(error.code, AiErrorCode::ProcessFailed);
    assert_eq!(error.message, AiErrorCode::ProcessFailed.default_message());
    assert!(!error.message.contains("error"), "{}", error.message);
    assert!(stream_of(&e.sink, rid).is_empty());
    assert_eq!(e.core.ai().in_flight(), 0);
    let log = std::fs::read_to_string(log_dir.join(LOG_FILE)).unwrap();
    assert!(
        log.contains(r#""errorCode":"processFailed-permissiondenied""#),
        "{log}"
    );
    assert!(log.contains(&rid.to_string()), "{log}");
}

/// Réglage « Assistant IA » désactivé (lot 11) : `ai_start` refusé
/// `disabled` sans rien lancer, `ai_status` en `disabled` sans chercher le
/// CLI ; une demande en vol est arrêtée ; réactivé : tout repart.
#[test]
fn disabled_assistant_refuses_everything() {
    let e = env_with("WS");
    let cli = ScriptedCli::text(testing::SILENT_AFTER_INIT);
    let sent = cli.sent.clone();
    e.core.ai().set_provider(Arc::new(cli));
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());

    let mut st = e.core.get_settings().unwrap();
    assert_eq!(st.ai_enabled, Some(true));
    st.ai_enabled = Some(false);
    e.core.set_settings(st.clone()).unwrap();
    assert_eq!(
        error_code(&wait_final(&e.sink, rid)),
        Some(AiErrorCode::Disabled)
    );

    let before = e.sink.snapshot().len();
    assert_eq!(
        refused(
            e.core
                .ai_start(e.ws, request(AiAction::Rewrite, page))
                .unwrap()
        ),
        AiErrorCode::Disabled
    );
    // Même une page inconnue : refus `disabled` avant toute lecture.
    assert_eq!(
        refused(
            e.core
                .ai_start(e.ws, request(AiAction::Rewrite, Uuid::new_v4()))
                .unwrap()
        ),
        AiErrorCode::Disabled
    );
    assert!(
        e.sink.snapshot()[before..]
            .iter()
            .all(|ev| !matches!(ev, AppEvent::AiStream(_)))
    );
    assert_eq!(
        sent.lock().unwrap().len(),
        1,
        "rien de lancé une fois désactivé"
    );
    let status = e.core.ai_status().unwrap();
    assert!(
        !status.enabled && !status.available && !status.cli_found,
        "{status:?}"
    );
    assert_eq!(status.problem.unwrap().code, AiErrorCode::Disabled);

    // Désactivation relue au redémarrage.
    let again = AppCore::new(
        e.tmp.path().join("config"),
        Arc::new(CollectingSink::default()),
    );
    assert!(!again.ai().enabled());

    st.ai_enabled = Some(true);
    e.core.set_settings(st).unwrap();
    let status = e.core.ai_status().unwrap();
    assert!(status.enabled && status.available, "{status:?}");
}

/// Modèles des réglages appliqués au service (et relus au démarrage) ;
/// connexion apprise à la fin d'une demande.
#[test]
fn settings_models_reach_the_service_and_login_is_learnt() {
    let e = env(testing::SUCCESS);
    let log_dir = e.tmp.path().join("logs");
    e.core.ai().set_journal(Some(Journal::new(&log_dir)));
    assert_eq!(
        e.core.ai().models(),
        AiModels {
            panel: AiModel::Sonnet,
            inline: AiModel::Haiku
        }
    );
    let mut st = e.core.get_settings().unwrap();
    st.ai_panel_model = Some(AiModel::Opus);
    st.ai_inline_model = Some(AiModel::Sonnet);
    e.core.set_settings(st).unwrap();
    let models = AiModels {
        panel: AiModel::Opus,
        inline: AiModel::Sonnet,
    };
    assert_eq!(e.core.ai().models(), models);
    assert_eq!(e.core.ai_status().unwrap().models, models);
    let again = AppCore::new(
        e.tmp.path().join("config"),
        Arc::new(CollectingSink::default()),
    );
    assert_eq!(again.ai().models(), models);

    assert_eq!(e.core.ai_status().unwrap().logged_in, None);
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    for action in [AiAction::Chat, AiAction::Rewrite] {
        let req = request(action, page);
        let rid = req.request_id;
        started(e.core.ai_start(e.ws, req).unwrap());
        wait_final(&e.sink, rid);
    }
    let log = std::fs::read_to_string(log_dir.join(LOG_FILE)).unwrap();
    assert!(
        log.contains(r#""action":"chat""#) && log.contains(r#""model":"opus""#),
        "{log}"
    );
    assert!(
        log.contains(r#""action":"rewrite""#) && log.contains(r#""model":"sonnet""#),
        "{log}"
    );
    assert_eq!(e.core.ai_status().unwrap().logged_in, Some(true));

    e.core
        .ai()
        .set_provider(Arc::new(ScriptedCli::text(testing::ERROR)));
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    assert_eq!(
        error_code(&wait_final(&e.sink, rid)),
        Some(AiErrorCode::NotLoggedIn)
    );
    assert_eq!(e.core.ai_status().unwrap().logged_in, Some(false));
}

/// Défense en profondeur (R1b S2) : sans consentement enregistré dans les
/// réglages, `ai_start` refuse `consentRequired` sans rien lancer ni émettre ;
/// retirer l'accord refuse les demandes suivantes.
#[test]
fn consent_is_required_by_rust() {
    let e = env(testing::SUCCESS);
    let page = e.core.create_page(e.ws, None, "Page").unwrap().meta.id;
    let mut st = e.core.get_settings().unwrap();
    st.ai_consent = Some(false);
    e.core.set_settings(st.clone()).unwrap();
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    assert_eq!(
        refused(e.core.ai_start(e.ws, req).unwrap()),
        AiErrorCode::ConsentRequired
    );
    assert!(stream_of(&e.sink, rid).is_empty());
    // Désactivé l'emporte sur le consentement.
    st.ai_enabled = Some(false);
    e.core.set_settings(st.clone()).unwrap();
    assert_eq!(
        refused(
            e.core
                .ai_start(e.ws, request(AiAction::Rewrite, page))
                .unwrap()
        ),
        AiErrorCode::Disabled
    );
    st.ai_enabled = Some(true);
    st.ai_consent = Some(true);
    e.core.set_settings(st).unwrap();
    let req = request(AiAction::Rewrite, page);
    let rid = req.request_id;
    started(e.core.ai_start(e.ws, req).unwrap());
    assert_eq!(wait_final(&e.sink, rid).last(), Some(&AiStreamEvent::Done));
    // Relu au redémarrage.
    let again = AppCore::new(
        e.tmp.path().join("config"),
        Arc::new(CollectingSink::default()),
    );
    assert!(again.ai().consented());
}
