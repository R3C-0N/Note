//! Recherche de `claude.exe` et lecture de sa version.
//!
//! Ordre : (`test-hooks` seulement) `NOTEAPP_CLAUDE_PATH`, puis
//! `%USERPROFILE%\.local\bin\claude.exe` (installation officielle), puis les
//! dossiers **absolus** du `PATH`, en cherchant **`claude.exe` seulement** :
//! jamais `claude.cmd`, `.bat` ou `.ps1` (un script trouvé dans le `PATH`
//! lancerait un interpréteur).
//!
//! Version : `claude.exe --version` (sans fenêtre, environnement en liste
//! blanche, délai 5 s), mise en cache tant que le chemin ne change pas.

use std::ffi::OsString;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::spawn;

/// Version de `claude.exe` validée au lot 0. Une autre version donne un
/// avertissement (format NDJSON susceptible d'avoir changé), sans bloquer.
pub const EXPECTED_CLAUDE_VERSION: &str = "2.1.339";

/// Délai de `claude.exe --version`.
pub const VERSION_TIMEOUT: Duration = Duration::from_secs(5);

/// Nom de l'exécutable cherché.
pub const EXE_NAME: &str = "claude.exe";

/// Fichier ordinaire (ou lien vers un fichier) d'extension `.exe`.
fn is_exe_file(p: &Path) -> bool {
    p.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")) && p.is_file()
}

/// Cherche `claude.exe`. `var` lit une variable d'environnement (injectée par
/// les tests). Renvoie le chemin, ou les emplacements essayés.
pub fn locate_with(var: &dyn Fn(&str) -> Option<OsString>) -> Result<PathBuf, Vec<String>> {
    let mut tried = Vec::new();

    #[cfg(any(test, feature = "test-hooks"))]
    {
        if let Some(p) = var("NOTEAPP_CLAUDE_PATH") {
            let p = PathBuf::from(p);
            if p.is_absolute() && is_exe_file(&p) {
                return Ok(p);
            }
            tried.push(format!("NOTEAPP_CLAUDE_PATH={}", p.display()));
        }
    }

    if let Some(home) = var("USERPROFILE").map(PathBuf::from).filter(|h| h.is_absolute()) {
        let p = home.join(".local").join("bin").join(EXE_NAME);
        if is_exe_file(&p) {
            return Ok(p);
        }
        tried.push(p.display().to_string());
    }

    if let Some(path) = var("PATH") {
        // Dossiers relatifs ignorés (ils seraient résolus contre le dossier courant).
        for dir in std::env::split_paths(&path).filter(|d| d.is_absolute()) {
            let p = dir.join(EXE_NAME);
            if is_exe_file(&p) {
                return Ok(p);
            }
        }
        tried.push(format!("PATH ({EXE_NAME})"));
    }

    Err(tried)
}

/// [`locate_with`] sur l'environnement de l'application.
pub fn locate_claude() -> Result<PathBuf, Vec<String>> {
    locate_with(&|k| std::env::var_os(k))
}

/// Numéro de version dans la sortie de `--version` (`2.1.339 (Claude Code)`).
pub fn parse_version(out: &str) -> Option<String> {
    out.split_whitespace()
        .map(|w| w.trim_start_matches('v'))
        .find(|w| {
            let parts: Vec<&str> = w.split('.').collect();
            parts.len() >= 2 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        })
        .map(str::to_string)
}

/// Lance `exe --version` (dossier courant : dossier temporaire du système,
/// environnement filtré, dans un Job) ; `None` si échec ou délai dépassé.
pub fn read_version(exe: &Path, timeout: Duration) -> Option<String> {
    let env = spawn::child_env(std::env::vars_os(), &[]);
    let cwd = std::env::temp_dir();
    let mut s = spawn::spawn_in_job(exe, &["--version".to_string()], &cwd, &env, false).ok()?;
    let mut out = s.child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out.by_ref().take(64 * 1024).read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match s.child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => break None,
        }
    };
    if !status.is_some_and(|st| st.success()) {
        s.job.terminate();
        let _ = s.child.kill();
        let _ = s.child.wait();
        return None;
    }
    let left = deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(200));
    let bytes = rx.recv_timeout(left).ok();
    s.job.terminate();
    parse_version(&String::from_utf8_lossy(&bytes?))
}

/// CLI trouvé.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CliInfo {
    pub path: PathBuf,
    /// Version lue (`None` : illisible).
    pub version: Option<String>,
    /// Version égale à [`EXPECTED_CLAUDE_VERSION`].
    pub version_ok: bool,
}

/// Cache de la détection : la version n'est relue que si le chemin change.
/// Un CLI absent n'est pas mis en cache (l'utilisateur peut l'installer).
#[derive(Debug, Default)]
pub struct CliCache {
    info: Mutex<Option<CliInfo>>,
}

impl CliCache {
    /// Détecte (ou reprend du cache) le CLI.
    pub fn detect(&self) -> Result<CliInfo, Vec<String>> {
        self.detect_with(locate_claude, |p| read_version(p, VERSION_TIMEOUT))
    }

    /// [`Self::detect`] avec recherche et sonde injectées (tests).
    pub fn detect_with(
        &self,
        locate: impl FnOnce() -> Result<PathBuf, Vec<String>>,
        version: impl FnOnce(&Path) -> Option<String>,
    ) -> Result<CliInfo, Vec<String>> {
        let path = match locate() {
            Ok(p) => p,
            Err(tried) => {
                *self.info.lock().unwrap_or_else(|e| e.into_inner()) = None;
                return Err(tried);
            }
        };
        let mut guard = self.info.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(info) = guard.as_ref().filter(|i| i.path == path) {
            return Ok(info.clone());
        }
        let v = version(&path);
        let info = CliInfo { version_ok: v.as_deref() == Some(EXPECTED_CLAUDE_VERSION), version: v, path };
        *guard = Some(info.clone());
        Ok(info)
    }

    /// Oublie la détection (bouton « Réessayer »).
    pub fn clear(&self) {
        *self.info.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn env(pairs: &[(&str, OsString)]) -> impl Fn(&str) -> Option<OsString> + use<> {
        let m: HashMap<String, OsString> = pairs.iter().map(|(k, v)| (k.to_string(), v.clone())).collect();
        move |k| m.get(k).cloned()
    }

    #[test]
    fn order_profile_then_path_exe_only() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().join("home");
        let bin = home.join(".local").join("bin");
        let p1 = d.path().join("p1");
        let p2 = d.path().join("p2");
        for dir in [&bin, &p1, &p2] {
            std::fs::create_dir_all(dir).unwrap();
        }
        // Dans le PATH : un script d'abord (ignoré), puis l'exécutable.
        std::fs::write(p1.join("claude.cmd"), "@echo off").unwrap();
        std::fs::write(p2.join("claude.exe"), "").unwrap();
        let path = std::env::join_paths(["relatif", p1.to_str().unwrap(), p2.to_str().unwrap()]).unwrap();
        let e = env(&[("USERPROFILE", home.clone().into()), ("PATH", path.clone())]);
        assert_eq!(locate_with(&e).unwrap(), p2.join("claude.exe"));

        std::fs::write(bin.join("claude.exe"), "").unwrap();
        assert_eq!(locate_with(&e).unwrap(), bin.join("claude.exe"));

        // Surcharge de test : absolue et `.exe` seulement.
        let fake = d.path().join("fake.exe");
        std::fs::write(&fake, "").unwrap();
        let e2 = env(&[("NOTEAPP_CLAUDE_PATH", fake.clone().into()), ("USERPROFILE", home.into())]);
        assert_eq!(locate_with(&e2).unwrap(), fake);
        let e3 = env(&[("NOTEAPP_CLAUDE_PATH", p1.join("claude.cmd").into())]);
        assert!(locate_with(&e3).is_err());

        let none = env(&[("PATH", std::env::join_paths([p1]).unwrap())]);
        let tried = locate_with(&none).unwrap_err();
        assert_eq!(tried, vec!["PATH (claude.exe)".to_string()]);
    }

    #[test]
    fn version_parsing() {
        assert_eq!(parse_version("2.1.339 (Claude Code)\n").as_deref(), Some("2.1.339"));
        assert_eq!(parse_version("claude v2.2.0").as_deref(), Some("2.2.0"));
        assert_eq!(parse_version("Claude Code"), None);
        assert_eq!(parse_version("1."), None);
    }

    #[test]
    fn cache_keeps_version_per_path_and_forgets_missing_cli() {
        let c = CliCache::default();
        let mut probes = 0;
        let info = c.detect_with(|| Ok("C:\\a\\claude.exe".into()), |_| { probes += 1; Some(EXPECTED_CLAUDE_VERSION.into()) }).unwrap();
        assert!(info.version_ok);
        let again = c.detect_with(|| Ok("C:\\a\\claude.exe".into()), |_| panic!("pas de nouvelle sonde")).unwrap();
        assert_eq!(again, info);
        assert_eq!(probes, 1);
        let other = c.detect_with(|| Ok("C:\\b\\claude.exe".into()), |_| Some("9.9.9".into())).unwrap();
        assert!(!other.version_ok);
        assert!(c.detect_with(|| Err(vec!["x".into()]), |_| None).is_err());
        let fresh = c.detect_with(|| Ok("C:\\b\\claude.exe".into()), |_| None).unwrap();
        assert_eq!(fresh.version, None);
    }
}
