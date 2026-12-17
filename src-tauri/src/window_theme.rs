//! Couleur de fond de la fenêtre principale, réglée sur le thème de l'app.
//!
//! WebView2 met ~0,7 à 1,3 s à démarrer : pendant ce temps, la fenêtre et la
//! vue n'affichent que leur couleur de fond (blanche par défaut). La fenêtre
//! est donc créée par code (`create: false` dans `tauri.conf.json`) avec la
//! couleur `--bg` du thème retenu (réglage `theme` ; « Système » : thème des
//! applications de Windows), pour la fenêtre native comme pour la vue. Un
//! script d'initialisation pose aussi `data-theme` sur `<html>` avant tout
//! rendu, et le front le garde tant que ses réglages ne sont pas chargés.
//!
//! Le thème natif de la fenêtre (`set_theme`) n'est pas forcé : la barre de
//! titre est dessinée par l'app (`decorations: false`), et le forcer fixerait
//! aussi `prefers-color-scheme` de la vue, dont le front tire le thème
//! « Système ».

use std::sync::{Arc, Mutex};

use tauri::window::Color;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow, WindowEvent};

use crate::config::{Settings, Theme};

/// `--bg` du thème clair (`ui/src/app.css`, `:root`).
pub const LIGHT_BG: Color = Color(0xe9, 0xec, 0xef, 0xff);
/// `--bg` du thème sombre (`ui/src/app.css`, `:root[data-theme="dark"]`).
pub const DARK_BG: Color = Color(0x0e, 0x10, 0x12, 0xff);

/// Thème sombre retenu pour `theme` (`system_dark` : Windows en sombre).
pub fn is_dark(theme: Theme, system_dark: bool) -> bool {
    match theme {
        Theme::System => system_dark,
        Theme::Light => false,
        Theme::Dark => true,
    }
}

/// Couleur de fond de la fenêtre pour un thème sombre ou clair.
pub fn background(dark: bool) -> Color {
    if dark { DARK_BG } else { LIGHT_BG }
}

/// Script d'initialisation : `data-theme` posé sur `<html>` dès sa création
/// (avant la feuille de style et le script du front) et retenu dans
/// `window.__NOTE_BOOT_THEME__` pour le front. Cadre principal seulement
/// (sous Windows, Tauri injecte aussi ces scripts dans les sous-cadres).
pub fn boot_script(dark: bool) -> String {
    let theme = if dark { "dark" } else { "light" };
    format!(
        r#"(function () {{
  if (window.top !== window) return;
  var t = "{theme}";
  window.__NOTE_BOOT_THEME__ = t;
  function apply() {{
    var d = document.documentElement;
    if (!d) return false;
    if (!d.dataset.theme) d.dataset.theme = t;
    return true;
  }}
  if (!apply()) {{
    new MutationObserver(function (_, o) {{ if (apply()) o.disconnect(); }})
      .observe(document, {{ childList: true }});
  }}
}})();"#
    )
}

/// Windows est-il en thème sombre pour les applications ?
/// (`HKCU\…\Themes\Personalize`, `AppsUseLightTheme` = 0 ; absent : clair.)
#[cfg(windows)]
pub fn system_dark() -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }
    let key = wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
    let value = wide("AppsUseLightTheme");
    let mut data = 1u32;
    let mut size = std::mem::size_of::<u32>() as u32;
    // SAFETY : chaînes terminées par zéro ; tampon de sortie de 4 octets
    // annoncé par `size` ; aucun type renvoyé demandé.
    let rc = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut data as *mut u32).cast(),
            &mut size,
        )
    };
    rc == 0 && data == 0
}

#[cfg(not(windows))]
pub fn system_dark() -> bool {
    false
}

/// Essaie `styled` (fenêtre au thème), puis une fois `plain` (fenêtre nue)
/// s'il échoue ; `Err` : les deux erreurs.
pub fn with_fallback<T, E>(
    styled: impl FnOnce() -> Result<T, E>,
    plain: impl FnOnce() -> Result<T, E>,
) -> Result<T, (E, E)> {
    match styled() {
        Ok(v) => Ok(v),
        Err(first) => plain().map_err(|second| (first, second)),
    }
}

/// Arguments WebView2 par défaut de wry, à garder quand on en ajoute.
#[cfg(feature = "test-hooks")]
const DEFAULT_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

/// Builds de test seulement (feature `test-hooks`) : ajoute aux arguments
/// WebView2 ceux de `NOTEAPP_E2E_BROWSER_ARGS` (port de débogage des E2E,
/// `--disable-webgl`…). La variable `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`
/// n'est pas prise en compte sur les runners GitHub (WebView2 158) : l'app
/// passe donc elle-même les arguments. Sans effet dans un build livré.
fn with_test_browser_args<'a, R: Runtime, M: tauri::Manager<R>>(
    b: tauri::WebviewWindowBuilder<'a, R, M>,
) -> tauri::WebviewWindowBuilder<'a, R, M> {
    #[cfg(feature = "test-hooks")]
    if let Ok(extra) = std::env::var("NOTEAPP_E2E_BROWSER_ARGS")
        && !extra.trim().is_empty()
    {
        return b.additional_browser_args(&format!("{DEFAULT_BROWSER_ARGS} {extra}"));
    }
    b
}

/// Crée la fenêtre principale (configuration `main` de `tauri.conf.json`)
/// à la couleur du thème ; en cas d'échec, la recrée une fois sans couleur
/// ni script (démarrage intact, éclair blanc compris).
pub fn create_main_window<R: Runtime>(
    app: &AppHandle<R>,
    dark: bool,
) -> Result<WebviewWindow<R>, String> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == MAIN)
        .cloned()
        .ok_or_else(|| "fenêtre « main » absente de tauri.conf.json".to_string())?;
    with_fallback(
        || {
            with_test_browser_args(tauri::WebviewWindowBuilder::from_config(app, &config)?)
                .background_color(background(dark))
                .initialization_script(boot_script(dark))
                .build()
        },
        || {
            // Une fenêtre à moitié créée par le premier essai garderait le libellé.
            if let Some(w) = app.get_webview_window(MAIN) {
                let _ = w.destroy();
            }
            with_test_browser_args(tauri::WebviewWindowBuilder::from_config(app, &config)?).build()
        },
    )
    .map_err(|(first, second)| {
        format!(
            "création de la fenêtre impossible : {first} ; nouvel essai sans couleur : {second}"
        )
    })
}

/// Script d'initialisation de la fenêtre « Fichiers » (mode fichier simple,
/// décisions du 16/12/2026 § 2) : `main.ts` y monte `FilesApp`.
pub const FILES_WINDOW_SCRIPT: &str = r#"(function () {
  if (window.top !== window) return;
  window.__NOTE_WINDOW__ = "files";
})();"#;

/// Crée la fenêtre « Fichiers » (§ 2 et 3) à la couleur du thème, avec la
/// même barre de titre dessinée par l'app que la fenêtre principale.
pub fn create_files_window<R: Runtime>(
    app: &AppHandle<R>,
    dark: bool,
) -> Result<WebviewWindow<R>, String> {
    let label = crate::files::FILES_WINDOW;
    let build = |styled: bool| {
        let mut b = with_test_browser_args(tauri::WebviewWindowBuilder::new(
            app,
            label,
            tauri::WebviewUrl::App("index.html".into()),
        ))
        .title("Note — Fichiers")
        .inner_size(1040.0, 760.0)
        .min_inner_size(480.0, 320.0)
        .resizable(true)
        .decorations(false)
        .shadow(true)
        .disable_drag_drop_handler()
        .initialization_script(FILES_WINDOW_SCRIPT);
        if styled {
            b = b
                .background_color(background(dark))
                .initialization_script(boot_script(dark));
        }
        b.build()
    };
    with_fallback(
        || build(true),
        || {
            if let Some(w) = app.get_webview_window(label) {
                let _ = w.destroy();
            }
            build(false)
        },
    )
    .map_err(|(first, second)| {
        format!(
            "création de la fenêtre « Fichiers » impossible : {first} ; nouvel essai sans couleur : {second}"
        )
    })
}

/// Fenêtre impossible à créer : message natif (et sur stderr), puis sortie.
pub fn fatal(message: &str) -> ! {
    eprintln!("note-app: {message}");
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
        let wide = |s: &str| {
            s.encode_utf16()
                .chain(std::iter::once(0))
                .collect::<Vec<u16>>()
        };
        let text = wide(&format!(
            "Note n'a pas pu ouvrir sa fenêtre.\n\n{message}\n\nVérifiez que Microsoft Edge WebView2 est installé, puis relancez Note."
        ));
        let title = wide("Note");
        // SAFETY : chaînes UTF-16 terminées par zéro, vivantes pendant l'appel ;
        // aucune fenêtre parente.
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                title.as_ptr(),
                MB_OK | MB_ICONERROR,
            )
        };
    }
    std::process::exit(1)
}

/// Libellé de la fenêtre principale.
pub const MAIN: &str = "main";

/// Suit les changements de thème de la fenêtre principale : réglage modifié
/// dans l'app ([`ThemeSync::apply_settings`]) ou thème de Windows changé
/// alors que le réglage est « Système ». Retrouve la fenêtre par son libellé
/// (aucune référence de la fenêtre vers elle-même dans ses écouteurs).
pub struct ThemeSync<R: Runtime> {
    app: AppHandle<R>,
    theme: Arc<Mutex<Theme>>,
}

impl<R: Runtime> ThemeSync<R> {
    /// Branche le suivi du thème de Windows ; `theme` : réglage courant.
    pub fn install(window: &WebviewWindow<R>, theme: Theme) -> Self {
        let sync = Self::new(window.app_handle().clone(), theme);
        sync.attach(window);
        sync
    }

    /// Suivi sans fenêtre principale (Note lancé en mode fichier simple) :
    /// [`Self::attach`] quand elle est créée.
    pub fn new(app: AppHandle<R>, theme: Theme) -> Self {
        Self {
            app,
            theme: Arc::new(Mutex::new(theme)),
        }
    }

    /// Branche le suivi du thème de Windows sur la fenêtre principale.
    pub fn attach(&self, window: &WebviewWindow<R>) {
        let (app, cur) = (window.app_handle().clone(), Arc::clone(&self.theme));
        window.on_window_event(move |event| {
            if let WindowEvent::ThemeChanged(t) = event {
                let setting = *cur.lock().unwrap_or_else(|e| e.into_inner());
                let dark = is_dark(setting, matches!(t, tauri::Theme::Dark));
                if let Some(w) = app.get_webview_window(MAIN) {
                    let _ = w.set_background_color(Some(background(dark)));
                }
            }
        });
    }

    /// Réglage de thème courant.
    pub fn theme(&self) -> Theme {
        *self.theme.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Réglages enregistrés : couleur de fond de la fenêtre mise à jour.
    pub fn apply_settings(&self, settings: &Settings) {
        *self.theme.lock().unwrap_or_else(|e| e.into_inner()) = settings.theme;
        let Some(window) = self.app.get_webview_window(MAIN) else {
            return;
        };
        let system = window
            .theme()
            .map(|t| matches!(t, tauri::Theme::Dark))
            .unwrap_or_else(|_| system_dark());
        let dark = is_dark(settings.theme, system);
        let _ = window.set_background_color(Some(background(dark)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_resolution() {
        assert!(!is_dark(Theme::Light, true));
        assert!(is_dark(Theme::Dark, false));
        assert!(is_dark(Theme::System, true));
        assert!(!is_dark(Theme::System, false));
        assert_eq!(background(true), DARK_BG);
        assert_eq!(background(false), LIGHT_BG);
    }

    fn hex(c: Color) -> String {
        format!("--bg: #{:02x}{:02x}{:02x};", c.0, c.1, c.2)
    }

    /// Bloc `selector {…}` de `css` (de l'accolade ouvrante à la fermante).
    fn block<'a>(css: &'a str, selector: &str) -> &'a str {
        let start = css
            .find(&format!("{selector} {{"))
            .unwrap_or_else(|| panic!("bloc {selector} absent"));
        let body = &css[start..];
        &body[..body.find('}').expect("fin de bloc")]
    }

    /// Les couleurs restent celles de `--bg` dans `app.css`, chacune dans son bloc.
    #[test]
    fn colors_match_app_css() {
        let css = include_str!("../../ui/src/app.css");
        let light = block(css, ":root");
        let dark = block(css, r#":root[data-theme="dark"]"#);
        assert!(light.starts_with(":root {"), "bloc clair mal isolé");
        assert!(
            light.contains(&hex(LIGHT_BG)),
            "{} absent de :root",
            hex(LIGHT_BG)
        );
        assert!(!light.contains(&hex(DARK_BG)));
        assert!(
            dark.contains(&hex(DARK_BG)),
            "{} absent du bloc sombre",
            hex(DARK_BG)
        );
        assert!(!dark.contains(&hex(LIGHT_BG)));
    }

    #[test]
    fn boot_script_sets_theme_in_main_frame_only() {
        assert!(boot_script(true).contains(r#"var t = "dark";"#));
        assert!(boot_script(false).contains(r#"var t = "light";"#));
        assert!(boot_script(true).contains("window.top !== window"));
    }

    #[test]
    fn fallback_retries_once_then_reports_both_errors() {
        let calls = std::cell::Cell::new(0);
        let ok: Result<u8, (&str, &str)> = with_fallback(|| Ok(1), || unreachable!());
        assert_eq!(ok, Ok(1));
        let retried = with_fallback(
            || Err("couleur"),
            || {
                calls.set(calls.get() + 1);
                Ok::<u8, &str>(2)
            },
        );
        assert_eq!((retried, calls.get()), (Ok(2), 1));
        let failed = with_fallback(|| Err::<u8, _>("couleur"), || Err("nue"));
        assert_eq!(failed, Err(("couleur", "nue")));
    }
}
