//! Transport des fichiers déposés depuis l'Explorateur (décision 9 de
//! l'import), Windows seulement : second handler `WebMessageReceived` sur le
//! `CoreWebView2` de la fenêtre `main` (celui de wry, qui sert l'IPC Tauri,
//! reste en place ; `"dragDropEnabled": false` garde le glisser de texte de
//! CodeMirror).
//!
//! La page (`ui/src/lib/fileDrop.ts`) envoie `note-drop:<dropId>` avec
//! `dataTransfer.files` en objets additionnels. Le handler ignore tout message
//! qui ne vient pas de l'origine de l'application (`is_allowed_source`), qui
//! n'a pas cette forme ou qui ne porte aucun `ICoreWebView2File` ; sinon il
//! range les chemins (ordre du dépôt) dans le [`DropRegistry`] d'[`AppCore`].
//! La commande d'import citera ce `dropId`.

use std::path::PathBuf;
use std::sync::Arc;

use tauri::{Manager, Runtime};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs,
    ICoreWebView2WebMessageReceivedEventArgs2,
};
use webview2_com::{WebMessageReceivedEventHandler, take_pwstr};
use windows_core::{Interface, PWSTR};

use crate::drops::{app_origins, is_allowed_source, parse_drop_message};
use crate::state::AppCore;

/// Installe le handler sur la fenêtre `main` (appelé dans `setup`). Un échec
/// est journalisé : l'app reste utilisable, seul l'import par dépôt manque.
pub(crate) fn install<R: Runtime>(app: &tauri::App<R>, core: Arc<AppCore>) {
    let Some(win) = app.get_webview_window("main") else {
        eprintln!("note-app: fenêtre main introuvable, dépôt de fichiers indisponible");
        return;
    };
    let config = app.config();
    let https = config
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .is_some_and(|w| w.use_https_scheme);
    let dev_url = if tauri::is_dev() {
        config.build.dev_url.as_ref().map(|u| u.to_string())
    } else {
        None
    };
    let allowed = app_origins(https, dev_url.as_deref());
    let res = win.with_webview(move |pw| {
        // SAFETY : appels COM sur le contrôleur WebView2 de la fenêtre, dans le
        // thread de l'interface où `with_webview` exécute ce rappel.
        let core_wv = match unsafe { pw.controller().CoreWebView2() } {
            Ok(c) => c,
            Err(e) => {
                eprintln!(
                    "note-app: CoreWebView2 indisponible, dépôt de fichiers désactivé : {e:?}"
                );
                return;
            }
        };
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                on_message(&core, &allowed, &args);
            }
            Ok(())
        }));
        let mut token = Default::default();
        // SAFETY : enregistrement d'un handler sur un `ICoreWebView2` valide.
        if let Err(e) = unsafe { core_wv.add_WebMessageReceived(&handler, &mut token) } {
            eprintln!("note-app: handler de dépôt non installé : {e:?}");
        }
    });
    if let Err(e) = res {
        eprintln!("note-app: with_webview a échoué, dépôt de fichiers indisponible : {e}");
    }
}

/// Lit une chaîne COM (`PWSTR` alloué par WebView2, libéré par `take_pwstr`).
fn read_pwstr(f: impl FnOnce(*mut PWSTR) -> windows_core::Result<()>) -> Option<String> {
    let mut s = PWSTR::null();
    f(&mut s).ok()?;
    Some(take_pwstr(s))
}

fn on_message(core: &AppCore, allowed: &[String], args: &ICoreWebView2WebMessageReceivedEventArgs) {
    // SAFETY (ensemble de la fonction) : `args` est l'argument valide de
    // l'événement en cours ; chaque appel COM vérifie son `HRESULT`.
    let Some(source) = read_pwstr(|p| unsafe { args.Source(p) }) else {
        return;
    };
    if !is_allowed_source(&source, allowed) {
        return;
    }
    // Les messages IPC de Tauri (JSON) ne sont pas des chaînes `note-drop:` : ignorés.
    let Some(message) = read_pwstr(|p| unsafe { args.TryGetWebMessageAsString(p) }) else {
        return;
    };
    let Some(drop_id) = parse_drop_message(&message) else {
        return;
    };
    let Ok(args2) = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>() else {
        return;
    };
    let Ok(objects) = (unsafe { args2.AdditionalObjects() }) else {
        return;
    };
    let mut count = 0u32;
    if unsafe { objects.Count(&mut count) }.is_err() {
        return;
    }
    let mut paths = Vec::new();
    for i in 0..count {
        // Seuls les `ICoreWebView2File` sont gardés ; le reste est ignoré.
        let Ok(object) = (unsafe { objects.GetValueAtIndex(i) }) else {
            continue;
        };
        let Ok(file) = object.cast::<ICoreWebView2File>() else {
            continue;
        };
        if let Some(path) = read_pwstr(|p| unsafe { file.Path(p) }).filter(|p| !p.is_empty()) {
            paths.push(PathBuf::from(path));
        }
    }
    if !core.drops().insert(drop_id, paths) {
        eprintln!(
            "note-app: dépôt « {drop_id} » ignoré (vide, déjà présent ou trop de dépôts en attente)"
        );
    }
}
