//! Dépôts de fichiers en attente (décision 9 de l'import) : la page envoie
//! `dataTransfer.files` par `chrome.webview.postMessageWithAdditionalObjects`
//! sous un message `note-drop:<id>` ; le handler WebView2 (`webview_drop.rs`)
//! range les chemins ici sous ce `dropId`, puis la commande d'import le cite.
//! **Jamais de chemin venant de la page** : un `dropId` inconnu, expiré ou
//! déjà consommé fait échouer toute la commande (`invalidInput`).
//!
//! Partie pure (testable hors Windows) : registre, forme du message, origine.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Dépôts en attente au plus (décision 27).
pub const MAX_PENDING_DROPS: usize = 16;
/// Durée de vie d'un dépôt non consommé.
pub const DROP_TTL: Duration = Duration::from_secs(60);
/// Préfixe du message WebView2 (`ui/src/lib/fileDrop.ts`, `DROP_MESSAGE_PREFIX`).
pub const DROP_MESSAGE_PREFIX: &str = "note-drop:";

/// Horloge injectable (tests).
pub type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;

struct Pending {
    id: String,
    at: Instant,
    paths: Vec<PathBuf>,
}

/// Registre des dépôts : usage unique, expiration, plafond.
pub struct DropRegistry {
    clock: Mutex<Clock>,
    pending: Mutex<Vec<Pending>>,
}

impl Default for DropRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Debug for DropRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DropRegistry")
            .field("pending", &self.len())
            .finish()
    }
}

/// `dropId` accepté : `[A-Za-z0-9-]{1,64}` (`DROP_ID_RE` côté front).
pub fn is_valid_drop_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// `dropId` d'un message `note-drop:<id>` (forme vérifiée), sinon `None`.
pub fn parse_drop_message(message: &str) -> Option<&str> {
    message
        .strip_prefix(DROP_MESSAGE_PREFIX)
        .filter(|id| is_valid_drop_id(id))
}

/// Origine `schéma://hôte[:port]` (minuscules) d'une URL absolue ; `None` si
/// elle n'en a pas (pas de `://`, hôte vide, identifiants `user@`).
pub fn origin_of(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    if scheme.is_empty()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains(['@', '\\']) {
        return None;
    }
    Some(format!(
        "{}://{}",
        scheme.to_ascii_lowercase(),
        authority.to_ascii_lowercase()
    ))
}

/// `true` si `source` (`ICoreWebView2WebMessageReceivedEventArgs::Source`,
/// URL du document qui a posté le message) a l'une des origines `allowed`.
pub fn is_allowed_source(source: &str, allowed: &[String]) -> bool {
    origin_of(source).is_some_and(|o| {
        allowed
            .iter()
            .any(|a| origin_of(a).as_deref() == Some(o.as_str()))
    })
}

/// Origines de l'application : `http://tauri.localhost` (`https://` si la
/// fenêtre utilise `useHttpsScheme`), plus l'URL de développement si `dev_url`.
pub fn app_origins(use_https_scheme: bool, dev_url: Option<&str>) -> Vec<String> {
    let scheme = if use_https_scheme { "https" } else { "http" };
    let mut out = vec![format!("{scheme}://tauri.localhost")];
    out.extend(dev_url.and_then(origin_of));
    out
}

impl DropRegistry {
    pub fn new() -> Self {
        Self::with_clock(Arc::new(Instant::now))
    }

    pub fn with_clock(clock: Clock) -> Self {
        Self {
            clock: Mutex::new(clock),
            pending: Mutex::new(Vec::new()),
        }
    }

    /// **Tests uniquement** : remplace l'horloge (expiration simulée).
    #[doc(hidden)]
    pub fn set_clock(&self, clock: Clock) {
        *self.clock.lock().unwrap_or_else(|e| e.into_inner()) = clock;
    }

    fn now(&self) -> Instant {
        let clock = Arc::clone(&self.clock.lock().unwrap_or_else(|e| e.into_inner()));
        clock()
    }

    /// Range `paths` sous `id`. Ignoré (renvoie `false`) si l'id est mal formé,
    /// déjà présent (pas d'écrasement), sans chemin, ou si 16 dépôts non
    /// expirés attendent déjà (les expirés sont purgés d'abord).
    pub fn insert(&self, id: &str, paths: Vec<PathBuf>) -> bool {
        if !is_valid_drop_id(id) || paths.is_empty() {
            return false;
        }
        let now = self.now();
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.retain(|p| now.saturating_duration_since(p.at) <= DROP_TTL);
        if pending.len() >= MAX_PENDING_DROPS || pending.iter().any(|p| p.id == id) {
            return false;
        }
        pending.push(Pending {
            id: id.to_string(),
            at: now,
            paths,
        });
        true
    }

    /// Consomme le dépôt `id` (usage unique). `None` si inconnu, expiré ou déjà pris.
    pub fn take(&self, id: &str) -> Option<Vec<PathBuf>> {
        let now = self.now();
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.retain(|p| now.saturating_duration_since(p.at) <= DROP_TTL);
        let i = pending.iter().position(|p| p.id == id)?;
        Some(pending.remove(i).paths)
    }

    /// Dépôts en attente (expirés compris tant qu'ils ne sont pas purgés).
    pub fn len(&self) -> usize {
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_clock() -> (Arc<Mutex<Instant>>, Clock) {
        let t = Arc::new(Mutex::new(Instant::now()));
        let c = Arc::clone(&t);
        (t, Arc::new(move || *c.lock().unwrap()))
    }

    fn p(s: &str) -> Vec<PathBuf> {
        vec![PathBuf::from(s)]
    }

    #[test]
    fn single_use_and_no_overwrite() {
        let reg = DropRegistry::new();
        assert!(reg.insert("abc-1", p("C:\\a.txt")));
        assert!(
            !reg.insert("abc-1", p("C:\\autre.txt")),
            "id déjà présent : ignoré"
        );
        assert_eq!(reg.take("abc-1"), Some(p("C:\\a.txt")));
        assert_eq!(reg.take("abc-1"), None, "usage unique");
        assert_eq!(reg.take("inconnu"), None);
        assert!(reg.is_empty());
    }

    #[test]
    fn ids_and_empty_drops_are_checked() {
        let reg = DropRegistry::new();
        for bad in ["", "a b", "a/b", "é", &"x".repeat(65), "note-drop:x"] {
            assert!(!reg.insert(bad, p("C:\\a")), "{bad:?}");
        }
        assert!(reg.insert(&"x".repeat(64), p("C:\\a")));
        assert!(!reg.insert("vide", Vec::new()));
        assert_eq!(reg.len(), 1);
    }

    #[test]
    fn drops_expire_after_ttl() {
        let (t, clock) = fake_clock();
        let reg = DropRegistry::with_clock(clock);
        assert!(reg.insert("a", p("C:\\a")));
        *t.lock().unwrap() += DROP_TTL;
        assert!(reg.insert("b", p("C:\\b")));
        assert_eq!(
            reg.take("a"),
            Some(p("C:\\a")),
            "60 s pile : encore valable"
        );
        *t.lock().unwrap() += Duration::from_secs(61);
        assert_eq!(reg.take("b"), None, "expiré");
        assert!(reg.is_empty(), "purgé");
    }

    #[test]
    fn cap_of_sixteen_purges_expired_first() {
        let (t, clock) = fake_clock();
        let reg = DropRegistry::with_clock(clock);
        for i in 0..MAX_PENDING_DROPS {
            assert!(reg.insert(&format!("d{i}"), p("C:\\x")));
        }
        assert!(
            !reg.insert("en-trop", p("C:\\x")),
            "plafond atteint : ignoré"
        );
        assert_eq!(reg.take("en-trop"), None);
        // Les 16 expirent : un nouveau dépôt passe, les anciens sont purgés.
        *t.lock().unwrap() += Duration::from_secs(61);
        assert!(reg.insert("neuf", p("C:\\n")));
        assert_eq!(reg.len(), 1);
        assert_eq!(reg.take("d0"), None);
    }

    #[test]
    fn drop_message_format() {
        assert_eq!(parse_drop_message("note-drop:0f8c-AB"), Some("0f8c-AB"));
        assert_eq!(parse_drop_message("note-drop:"), None);
        assert_eq!(parse_drop_message("note-drop:a b"), None);
        assert_eq!(parse_drop_message("autre:abc"), None);
        assert_eq!(parse_drop_message("{\"cmd\":\"x\"}"), None);
    }

    #[test]
    fn source_origin_is_checked() {
        let prod = app_origins(false, None);
        assert_eq!(prod, vec!["http://tauri.localhost".to_string()]);
        assert!(is_allowed_source("http://tauri.localhost/", &prod));
        assert!(is_allowed_source(
            "http://tauri.localhost/index.html?x=1#y",
            &prod
        ));
        assert!(is_allowed_source("HTTP://Tauri.LocalHost/", &prod));
        for bad in [
            "https://tauri.localhost/",
            "http://tauri.localhost.evil.com/",
            "http://evil.com/?http://tauri.localhost",
            "http://user@tauri.localhost/",
            "http://tauri.localhost:8080/",
            "http://localhost:5173/",
            "file:///C:/x.html",
            "about:blank",
            "",
        ] {
            assert!(!is_allowed_source(bad, &prod), "{bad}");
        }
        let https = app_origins(true, None);
        assert!(is_allowed_source("https://tauri.localhost/", &https));
        assert!(!is_allowed_source("http://tauri.localhost/", &https));
        let dev = app_origins(false, Some("http://localhost:5173"));
        assert!(is_allowed_source("http://localhost:5173/", &dev));
        assert!(is_allowed_source("http://tauri.localhost/", &dev));
        assert!(!is_allowed_source("http://localhost:5174/", &dev));
        assert!(!is_allowed_source("http://127.0.0.1:5173/", &dev));
    }
}
