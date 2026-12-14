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
use tauri::{Runtime, WebviewWindow, WindowEvent};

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
/// `window.__NOTE_BOOT_THEME__` pour le front.
pub fn boot_script(dark: bool) -> String {
    let theme = if dark { "dark" } else { "light" };
    format!(
        r#"(function () {{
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

/// Suit les changements de thème pour la fenêtre `window` : réglage modifié
/// dans l'app ([`ThemeSync::apply_settings`]) ou thème de Windows changé
/// alors que le réglage est « Système ».
pub struct ThemeSync<R: Runtime> {
    window: WebviewWindow<R>,
    theme: Arc<Mutex<Theme>>,
}

impl<R: Runtime> ThemeSync<R> {
    /// Branche le suivi du thème de Windows ; `theme` : réglage courant.
    pub fn install(window: WebviewWindow<R>, theme: Theme) -> Self {
        let current = Arc::new(Mutex::new(theme));
        let (w, cur) = (window.clone(), Arc::clone(&current));
        window.on_window_event(move |event| {
            if let WindowEvent::ThemeChanged(t) = event {
                let setting = *cur.lock().unwrap_or_else(|e| e.into_inner());
                let dark = is_dark(setting, matches!(t, tauri::Theme::Dark));
                let _ = w.set_background_color(Some(background(dark)));
            }
        });
        Self {
            window,
            theme: current,
        }
    }

    /// Réglages enregistrés : couleur de fond de la fenêtre mise à jour.
    pub fn apply_settings(&self, settings: &Settings) {
        *self.theme.lock().unwrap_or_else(|e| e.into_inner()) = settings.theme;
        let system = self
            .window
            .theme()
            .map(|t| matches!(t, tauri::Theme::Dark))
            .unwrap_or_else(|_| system_dark());
        let dark = is_dark(settings.theme, system);
        let _ = self.window.set_background_color(Some(background(dark)));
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

    /// Les couleurs restent celles de `--bg` dans `app.css` (clair, puis sombre).
    #[test]
    fn colors_match_app_css() {
        let css = include_str!("../../ui/src/app.css");
        let dark_at = css
            .find(r#":root[data-theme="dark"]"#)
            .expect("bloc sombre");
        let (light, dark) = css.split_at(dark_at);
        assert!(
            light.contains(&hex(LIGHT_BG)),
            "{} absent de :root",
            hex(LIGHT_BG)
        );
        let dark_block = &dark[..dark.find('}').expect("fin du bloc sombre")];
        assert!(
            dark_block.contains(&hex(DARK_BG)),
            "{} absent du bloc sombre",
            hex(DARK_BG)
        );
    }

    #[test]
    fn boot_script_sets_theme() {
        assert!(boot_script(true).contains(r#"var t = "dark";"#));
        assert!(boot_script(false).contains(r#"var t = "light";"#));
    }
}
