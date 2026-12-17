//! `note-app` : couche application Tauri 2 de NoteApp.
//!
//! - [`state::AppCore`] : registre des workspaces, workspace actif (store +
//!   index tantivy + watcher), réglages, sessions — testable sans fenêtre ;
//! - [`commands`] : commandes Tauri (async, travail disque hors du thread principal) ;
//! - [`events`] : événements émis vers le front ;
//! - contrat TypeScript généré par tauri-specta dans `bindings/bindings.ts`
//!   (`cargo run -p note-app --features export-bindings --bin export-bindings`).

pub mod ai;
pub mod attachments;
pub mod commands;
pub mod config;
pub mod download;
pub mod drops;
pub mod dto;
pub mod error;
pub mod events;
pub mod files;
pub mod indexer;
pub mod paste;
pub mod paths;
pub mod recycle;
pub mod run;
pub mod state;
pub mod updater;
#[cfg(windows)]
mod webview_drop;
pub mod window_theme;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tauri::{AppHandle, Manager, Runtime};
use tauri_specta::{Builder, ErrorHandlingMode, collect_commands, collect_events};

use crate::commands::AppState;
use crate::events::{
    AiSetupDone, AiStream, FileChanged, FileOpened, FilesNotice, ImportProgress, OpenPageRequested,
    PageChanged, PagesRewritten, StoreWarning, TauriSink, TreeChanged, WorkspaceChanged,
    WorkspaceUpdated,
};
use crate::state::AppCore;

/// Commandes et événements exposés au front.
pub fn specta_builder<R: Runtime>() -> Builder<R> {
    Builder::<R>::new()
        .commands(collect_commands![
            commands::list_workspaces,
            commands::add_existing_workspace,
            commands::create_workspace,
            commands::remove_workspace,
            commands::rename_workspace,
            commands::set_workspace_icon,
            commands::set_active_workspace,
            commands::get_active_workspace,
            commands::pick_folder,
            commands::get_tree,
            commands::get_page,
            commands::create_page,
            commands::create_folder,
            commands::update_content,
            commands::update_icon,
            commands::rename_page,
            commands::move_page,
            commands::reorder,
            commands::delete_preview,
            commands::delete_page,
            commands::rename_attachment,
            commands::delete_attachment,
            commands::open_attachment,
            commands::reveal_attachment,
            commands::run_code_block,
            commands::import_files,
            commands::attach_files,
            commands::cancel_import,
            commands::undo_paste,
            commands::redo_paste,
            commands::release_pastes,
            commands::download_images,
            commands::list_favorites,
            commands::toggle_favorite,
            commands::search,
            commands::outgoing_links,
            commands::backlinks,
            commands::resolve_link,
            commands::mark_opened,
            commands::recent,
            commands::breadcrumb,
            commands::create_quick_note,
            commands::list_comments,
            commands::add_comment_thread,
            commands::reply_comment,
            commands::edit_comment,
            commands::set_thread_resolved,
            commands::delete_comment,
            commands::delete_thread,
            commands::get_settings,
            commands::set_settings,
            commands::check_update,
            commands::download_update,
            commands::install_update,
            commands::get_session,
            commands::set_session,
            commands::ai_status,
            commands::ai_recheck,
            commands::ai_setup,
            commands::ai_start,
            commands::ai_cancel,
            commands::ai_save_chart_svg,
            commands::ai_read_dropped_attachments,
            commands::ai_pick_attachments,
            commands::file_session,
            commands::file_get,
            commands::file_save,
            commands::file_reload,
            commands::file_close,
            commands::file_open_dialog,
            commands::file_reveal,
            commands::file_add_to_workspace,
            commands::take_open_request,
            commands::file_ai_start,
        ])
        .events(collect_events![
            WorkspaceChanged,
            WorkspaceUpdated,
            TreeChanged,
            PageChanged,
            PagesRewritten,
            StoreWarning,
            ImportProgress,
            AiStream,
            AiSetupDone,
            updater::UpdateProgress,
            FileOpened,
            FileChanged,
            FilesNotice,
            OpenPageRequested
        ])
        // Promesses typées `{ status: "ok", data } | { status: "error", error: AppError }`.
        .error_handling(ErrorHandlingMode::Result)
        // Réponse de `paste_image` (commande hors specta) : type exporté seul.
        .typ::<dto::PasteReport>()
        .typ::<dto::FilePasteReport>()
        // Un seul type TS par type Rust (sinon `Foo_Serialize`/`Foo_Deserialize`
        // dès qu'un `Option` ou un `#[serde(default)]` rend un champ omissible en entrée).
        .disable_serde_phases()
}

/// Gestionnaire IPC complet : commandes typées (specta, `typed`) plus
/// `paste_image` et `file_paste_image`, qui prennent un corps binaire
/// (`tauri::ipc::Request`, sans type specta) et passent donc par leur propre
/// `generate_handler!`, aiguillé par nom.
pub fn invoke_handler<R: Runtime>(
    typed: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    let raw: fn(tauri::ipc::Invoke<R>) -> bool =
        tauri::generate_handler![commands::paste_image, commands::file_paste_image];
    move |invoke: tauri::ipc::Invoke<R>| {
        let name = invoke.message.command();
        if name == paste::PASTE_IMAGE_COMMAND || name == files::FILE_PASTE_IMAGE_COMMAND {
            raw(invoke)
        } else {
            typed(invoke)
        }
    }
}

const BINDINGS_HEADER: &str = "// Fichier généré par `cargo run -p note-app --features export-bindings --bin export-bindings` — ne pas modifier à la main.\n";

/// Écrit le contrat TypeScript (commandes, types, événements) dans `path`.
pub fn export_bindings(path: &Path) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    specta_builder::<tauri::Wry>()
        .export(
            specta_typescript::Typescript::default().header(BINDINGS_HEADER),
            path,
        )
        .map_err(|e| e.to_string())
}

/// Emplacement versionné des bindings : `bindings/bindings.ts`.
pub fn default_bindings_path() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("bindings")
        .join("bindings.ts")
}

/// Exécuteur des blocs de code de production. **Tests de bout en bout
/// seulement** (feature `test-hooks`, absente du binaire livré) :
/// `NOTEAPP_FAKE_LAUNCH=<fichier>` remplace le lancement du terminal par une
/// ligne JSON ajoutée à ce fichier ; `NOTEAPP_FAKE_TOOLCHAIN=1` simule tous
/// les interpréteurs (chemins fictifs).
fn code_runner(log_dir: &Path) -> run::Runner {
    #[allow(unused_mut)]
    let mut runner = run::Runner::system(log_dir);
    #[cfg(feature = "test-hooks")]
    {
        if let Some(path) = std::env::var_os("NOTEAPP_FAKE_LAUNCH") {
            runner.launcher = Arc::new(run::testing::FileLauncher::new(path.into()));
        }
        if std::env::var_os("NOTEAPP_FAKE_TOOLCHAIN").is_some_and(|v| v == "1") {
            runner.toolchain = Arc::new(run::testing::FakeToolchain::everything());
        }
    }
    runner
}

/// Fournisseur du CLI de l'assistant en production : le vrai `claude.exe`.
/// **Tests de bout en bout seulement** (feature `test-hooks`, absente du
/// binaire livré) : `NOTEAPP_FAKE_AI=<dossier ou fichier>` rejoue des
/// scénarios sans aucun processus (`ai::ScriptedCli` : `<action>.jsonl`,
/// `default.jsonl`, fichier `cliMissing`) ; `NOTEAPP_CLAUDE_PATH=<exe>`
/// (lu par `ai::locate`) lance un faux CLI à la place de `claude.exe`, les
/// variables `FAKE_CLAUDE_*` lui étant transmises.
fn ai_provider() -> Arc<dyn ai::Provider> {
    #[cfg(feature = "test-hooks")]
    {
        if let Some(path) = std::env::var_os("NOTEAPP_FAKE_AI") {
            return Arc::new(ai::ScriptedCli::path(std::path::PathBuf::from(path)));
        }
        if std::env::var_os("NOTEAPP_CLAUDE_PATH").is_some() {
            let mut cli = ai::SystemCli::new();
            cli.extra_env = std::env::vars_os()
                .filter(|(k, _)| k.to_string_lossy().starts_with("FAKE_CLAUDE_"))
                .collect();
            return Arc::new(cli);
        }
    }
    Arc::new(ai::SystemCli::new())
}

/// Mises à jour de l'app : plugin `updater` dans le binaire livré ;
/// désactivées (aucun appel réseau) en développement et dans les binaires de
/// test (`updater::updates_compiled_in`), E2E compris.
fn app_updater(handle: &tauri::AppHandle, core: &Arc<AppCore>) -> updater::Updater {
    let version = handle.package_info().version.to_string();
    let sink = Arc::new(TauriSink::new(handle.clone()));
    if !updater::updates_compiled_in() {
        return updater::Updater::new(Arc::new(updater::DisabledSource), sink, version);
    }
    // Arrêt propre du cœur avant que l'installateur ferme l'app.
    let core = Arc::clone(core);
    let on_exit: updater::ExitHook = Arc::new(move || core.shutdown());
    updater::Updater::new(
        Arc::new(updater::PluginSource::new(handle.clone(), on_exit)),
        sink,
        version,
    )
}

/// Thème sombre retenu d'après les réglages enregistrés.
fn dark_theme(core: &AppCore) -> bool {
    let theme = core.get_settings().map(|s| s.theme).unwrap_or_default();
    window_theme::is_dark(theme, window_theme::system_dark())
}

/// Fenêtre au premier plan.
fn raise<R: Runtime>(w: &tauri::WebviewWindow<R>) {
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
}

/// Fenêtre principale au premier plan ; absente (Note lancé en mode fichier
/// simple) : créée sur un autre fil, après avoir rendu `workspace` actif
/// (« Ajouter à un espace », fichier simple § 11), sinon en rouvrant le
/// dernier espace comme au lancement.
fn show_main<R: Runtime>(app: &AppHandle<R>, workspace: Option<uuid::Uuid>) {
    if let Some(w) = app.get_webview_window(window_theme::MAIN) {
        raise(&w);
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let Some(state) = app.try_state::<AppState>() else {
            return;
        };
        let core = Arc::clone(&state.core);
        if let Some(ws) = workspace
            && let Err(e) = core.set_active_workspace(ws)
        {
            eprintln!("note-app: espace {ws} non ouvert : {e}");
        }
        if app.get_webview_window(window_theme::MAIN).is_some() {
            return;
        }
        match window_theme::create_main_window(&app, dark_theme(&core)) {
            Ok(w) => {
                if let Some(sync) = app.try_state::<Arc<window_theme::ThemeSync<R>>>() {
                    sync.attach(&w);
                }
                raise(&w);
            }
            Err(e) => eprintln!("note-app: {e}"),
        }
        if workspace.is_none()
            && let Err(e) = core.get_active_workspace()
        {
            eprintln!("note-app: ouverture du workspace actif impossible : {e}");
        }
    });
}

/// Fenêtre « Fichiers » (fichier simple, § 2) au premier plan, créée si
/// besoin. Sa fermeture vide la liste des fichiers ouverts.
fn show_files<R: Runtime>(app: &AppHandle<R>, core: &Arc<AppCore>) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(files::FILES_WINDOW) {
        raise(&w);
        return Ok(());
    }
    let w = window_theme::create_files_window(app, dark_theme(core))?;
    let core = Arc::clone(core);
    w.on_window_event(move |event| {
        if let tauri::WindowEvent::Destroyed = event {
            core.files().close_all();
        }
    });
    raise(&w);
    Ok(())
}

/// Seconde instance lancée avec des fichiers (fichier simple, § 2) : ouverts
/// dans la fenêtre « Fichiers » (hors du fil de l'interface : lecture disque,
/// création de fenêtre).
fn open_files<R: Runtime>(app: &AppHandle<R>, paths: Vec<PathBuf>) {
    let app = app.clone();
    std::thread::spawn(move || {
        let Some(state) = app.try_state::<AppState>() else {
            return;
        };
        let core = Arc::clone(&state.core);
        core.files().open_paths(&paths);
        if let Err(e) = show_files(&app, &core) {
            eprintln!("note-app: {e}");
        }
    });
}

/// Fil qui relit l'état des fichiers ouverts (fichier simple, § 7), jusqu'à
/// l'arrêt du cœur.
fn spawn_files_poll(core: Arc<AppCore>) {
    let started = std::thread::Builder::new()
        .name("files-poll".into())
        .spawn(move || {
            while !core.is_shut_down() {
                std::thread::sleep(files::POLL_INTERVAL);
                if !core.files().is_empty() {
                    core.files().poll();
                }
            }
        });
    if let Err(e) = started {
        eprintln!("note-app: surveillance des fichiers ouverts impossible : {e}");
    }
}

/// Point d'entrée de l'application.
pub fn run() {
    let builder = specta_builder::<tauri::Wry>();
    let app = tauri::Builder::default()
        // En premier : une seconde instance se contente de ramener la fenêtre
        // existante au premier plan (sinon l'index tantivy serait verrouillé).
        // Avec des fichiers en argument (« Ouvrir avec », fichier simple § 2) :
        // ouverts dans la fenêtre « Fichiers ».
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let paths = files::launch_paths(args.into_iter().skip(1), Some(Path::new(&cwd)));
            if paths.is_empty() {
                show_main(app, None);
            } else {
                open_files(app, paths);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        // Mise à jour : configuration `plugins.updater` de `tauri.conf.json`
        // (point d'accès, clé publique, mode passif). Aucune permission
        // `updater:*` dans les capabilities : seul Rust l'appelle (`updater.rs`).
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Aperçu des images des pages (`http://noteatt.localhost/<W>/<chemin>`) :
        // lecture disque hors du fil de l'interface, au plus
        // `MAX_CONCURRENT_PREVIEWS` à la fois (le jeton est obtenu avant
        // d'occuper un fil bloquant) ; GET seulement, tout refus donne un 404.
        .register_asynchronous_uri_scheme_protocol(
            attachments::SCHEME,
            |ctx, request, responder| {
                let app = ctx.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    let _permit = attachments::preview_permit().await;
                    let response = tauri::async_runtime::spawn_blocking(move || {
                        attachments::handle_request(
                            request.method(),
                            request.uri().path(),
                            |path| {
                                app.try_state::<AppState>()
                                    .and_then(|state| state.core.preview_attachment(path))
                            },
                        )
                    })
                    .await
                    .unwrap_or_else(|_| attachments::preview_response(None));
                    responder.respond(response);
                });
            },
        )
        .invoke_handler(invoke_handler(builder.invoke_handler()))
        .setup(move |app| {
            builder.mount_events(app);
            let config_dir = app.path().app_config_dir()?;
            let core = Arc::new(AppCore::new(
                config_dir,
                Arc::new(TauriSink::new(app.handle().clone())),
            ));
            // Lancé avec des fichiers (« Ouvrir avec », fichier simple § 2) :
            // seule la fenêtre « Fichiers » est créée, aucun espace n'est ouvert.
            let cwd = std::env::current_dir().ok();
            let launch = files::launch_paths(std::env::args_os().skip(1), cwd.as_deref());
            let file_mode = !launch.is_empty();
            let theme = core.get_settings().map(|s| s.theme).unwrap_or_default();
            let theme_sync = Arc::new(window_theme::ThemeSync::new(app.handle().clone(), theme));
            if file_mode {
                core.files().open_paths(&launch);
                show_files(app.handle(), &core).unwrap_or_else(|e| window_theme::fatal(&e));
            } else {
                // Fenêtre principale (`create: false` dans tauri.conf.json) créée
                // tout de suite, à la couleur du thème : aucun éclair blanc (ou
                // sombre) pendant le démarrage de WebView2. Échec : un essai sans
                // couleur, puis message natif et sortie (jamais d'arrêt muet).
                let dark = window_theme::is_dark(theme, window_theme::system_dark());
                let window = window_theme::create_main_window(app.handle(), dark)
                    .unwrap_or_else(|e| window_theme::fatal(&e));
                theme_sync.attach(&window);
            }
            app.manage(Arc::clone(&theme_sync));
            let handle = app.handle().clone();
            let picker: commands::FolderPicker = Arc::new(move || {
                use tauri_plugin_dialog::DialogExt;
                handle
                    .dialog()
                    .file()
                    .blocking_pick_folder()
                    .and_then(|p| p.into_path().ok())
            });
            // Ouverture / révélation des pièces jointes : `tauri-plugin-opener`
            // appelé côté Rust seulement (plugin non enregistré, aucune permission front).
            // Exécution des blocs de code : interpréteurs et terminal du système ;
            // journal `run-log.jsonl` dans le dossier de données local.
            let local_data = app.path().app_local_data_dir()?;
            let runner = Arc::new(code_runner(&local_data));
            // Assistant : CLI Claude Code, journal `ai-log.jsonl` (sans texte).
            core.ai().set_provider(ai_provider());
            core.ai()
                .set_journal(Some(ai::journal::Journal::new(&local_data)));
            let temp_root = runner.temp_root.clone();
            // « Joindre » du panneau Assistant : plusieurs fichiers, choisis
            // dans la boîte native ouverte par Rust (aucune permission front).
            let handle = app.handle().clone();
            let files_picker: commands::FilesPicker = Arc::new(move || {
                use tauri_plugin_dialog::DialogExt;
                handle
                    .dialog()
                    .file()
                    .set_title("Joindre à la question")
                    .add_filter(
                        "Images, PDF et textes",
                        &[
                            "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "pdf", "txt", "md",
                            "csv", "json", "log", "xml", "html", "css", "js", "ts", "py", "rs",
                            "cs", "java", "c", "cpp", "h", "sql", "yaml", "yml", "toml", "ini",
                            "ps1", "sh",
                        ],
                    )
                    .add_filter("Tous les fichiers", &["*"])
                    .blocking_pick_files()
                    .map(|v| v.into_iter().filter_map(|p| p.into_path().ok()).collect())
                    .unwrap_or_default()
            });
            let updater = Arc::new(app_updater(app.handle(), &core));
            // « Ouvrir… » de la fenêtre « Fichiers » : boîte native ouverte par Rust.
            let handle = app.handle().clone();
            let open_files_picker: commands::OpenFilesPicker = Arc::new(move || {
                use tauri_plugin_dialog::DialogExt;
                handle
                    .dialog()
                    .file()
                    .set_title("Ouvrir dans Note")
                    .add_filter("Markdown et texte", &["md", "markdown", "txt"])
                    .blocking_pick_files()
                    .map(|v| v.into_iter().filter_map(|p| p.into_path().ok()).collect())
                    .unwrap_or_default()
            });
            let handle = app.handle().clone();
            let window_hook: commands::WindowHook = Arc::new(move |request| match request {
                commands::WindowRequest::ShowMain { workspace } => show_main(&handle, workspace),
            });
            app.manage(
                AppState::new(
                    Arc::clone(&core),
                    picker,
                    Arc::new(attachments::SystemOpener),
                    runner,
                )
                .with_files_picker(files_picker)
                .with_open_files_picker(open_files_picker)
                .with_window_hook(window_hook)
                .with_updater(updater)
                .with_settings_hook(Arc::new(move |s| theme_sync.apply_settings(s))),
            );
            // Dossiers temporaires d'exécution de plus de 24 h : purgés au démarrage (au mieux).
            std::thread::spawn(move || run::purge_old(&temp_root, std::time::SystemTime::now()));
            // Fichiers déposés depuis l'Explorateur : chemins rangés sous un `dropId`.
            #[cfg(windows)]
            webview_drop::install(app, Arc::clone(&core));
            spawn_files_poll(Arc::clone(&core));
            // Ouvre le dernier workspace actif sans bloquer l'affichage de la fenêtre ;
            // les commandes qui arrivent avant attendent la fin de l'ouverture.
            // L'événement `workspace-changed` correspondant peut partir avant que
            // le front écoute : il doit appeler `getActiveWorkspace()` au chargement.
            // Mode fichier simple : rien n'est ouvert (§ 2).
            if !file_mode {
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(e) = core.get_active_workspace() {
                        eprintln!("note-app: ouverture du workspace actif impossible : {e}");
                    }
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("erreur au lancement de l'application Tauri");
    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event
            && let Some(state) = handle.try_state::<AppState>()
        {
            // Watcher arrêté, file de l'indexeur appliquée, verrou tantivy libéré.
            state.core.shutdown();
        }
    });
}
