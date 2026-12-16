//! Recherche de `claude.exe` et lecture de sa version.
//!
//! Ordre : (`test-hooks` seulement) `NOTEAPP_CLAUDE_PATH`, puis
//! `%USERPROFILE%\.local\bin\claude.exe` (installation officielle), puis les
//! dossiers **absolus et locaux** du `PATH` (jamais un partage réseau UNC),
//! en cherchant **`claude.exe` seulement** : jamais `claude.cmd`, `.bat` ou
//! `.ps1` (un script trouvé dans le `PATH` lancerait un interpréteur).
//!
//! Version : `claude.exe --version` (sans fenêtre, environnement en liste
//! blanche, dossier de travail temporaire vide dédié, délai 5 s), mise en
//! cache tant que le fichier ne change pas (chemin, taille, date).

use std::ffi::OsString;
use std::io::Read as _;
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime};

use super::{run, spawn};

/// Version de `claude.exe` validée avec Note. Une version égale ou plus
/// récente est acceptée sans avertissement (`claude update` ne fait
/// qu'avancer) ; une version plus ancienne, ou illisible, donne un
/// avertissement et la mise à jour est proposée, sans bloquer.
pub const EXPECTED_CLAUDE_VERSION: &str = "2.1.339";

/// Délai de `claude.exe --version`.
pub const VERSION_TIMEOUT: Duration = Duration::from_secs(5);

/// Nom de l'exécutable cherché.
pub const EXE_NAME: &str = "claude.exe";

/// Chemin UNC (`\\serveur\partage\…` ou `\\?\UNC\…`) : partage réseau.
pub fn is_unc(p: &Path) -> bool {
    let prefix_unc = matches!(
        p.components().next(),
        Some(Component::Prefix(pre)) if matches!(pre.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..))
    );
    let s = p.as_os_str().to_string_lossy();
    prefix_unc
        || ((s.starts_with(r"\\") || s.starts_with("//"))
            && !s.starts_with(r"\\?\")
            && !s.starts_with(r"\\.\"))
        || s.to_ascii_uppercase().starts_with(r"\\?\UNC\")
}

/// Dossier de recherche acceptable : absolu et local.
fn usable_dir(p: &Path) -> bool {
    p.is_absolute() && !is_unc(p)
}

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
            if usable_dir(&p) && is_exe_file(&p) {
                return Ok(p);
            }
            tried.push(format!("NOTEAPP_CLAUDE_PATH={}", p.display()));
        }
    }

    if let Some(home) = var("USERPROFILE")
        .map(PathBuf::from)
        .filter(|h| usable_dir(h))
    {
        let p = home.join(".local").join("bin").join(EXE_NAME);
        if is_exe_file(&p) {
            return Ok(p);
        }
        tried.push(p.display().to_string());
    }

    if let Some(path) = var("PATH") {
        // Dossiers relatifs (résolus contre le dossier courant) et partages
        // réseau ignorés.
        for dir in std::env::split_paths(&path).filter(|d| usable_dir(d)) {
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
            parts.len() >= 2
                && parts
                    .iter()
                    .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        })
        .map(str::to_string)
}

/// `version` ≥ `min`, numéro par numéro (`2.1.345` ≥ `2.1.339`, `2.10.0` ≥
/// `2.9.9`, `2.1` = `2.1.0`). Faux si l'un des deux n'est pas une suite de
/// nombres séparés par des points.
pub fn version_at_least(version: &str, min: &str) -> bool {
    fn nums(v: &str) -> Option<Vec<u64>> {
        v.split('.').map(|p| p.parse::<u64>().ok()).collect()
    }
    let (Some(mut a), Some(mut b)) = (nums(version), nums(min)) else {
        return false;
    };
    let n = a.len().max(b.len());
    a.resize(n, 0);
    b.resize(n, 0);
    a >= b
}

/// Lance `exe --version` (dossier courant : dossier temporaire vide dédié
/// `%TEMP%\NoteApp-ai\<uuid>`, supprimé après ; environnement filtré ; dans
/// un Job) ; `None` si échec ou délai dépassé.
pub fn read_version(exe: &Path, timeout: Duration) -> Option<String> {
    let cwd = run::make_work_dir(&run::default_temp_root()).ok()?;
    let version = probe_version(exe, &cwd, timeout);
    run::remove_work_dir(&cwd);
    version
}

fn probe_version(exe: &Path, cwd: &Path, timeout: Duration) -> Option<String> {
    let env = spawn::child_env(std::env::vars_os(), &[]);
    let mut s = spawn::spawn_in_job(exe, &["--version".to_string()], cwd, &env, false).ok()?;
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
    let left = deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(200));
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
    /// Version lue et au moins égale à [`EXPECTED_CLAUDE_VERSION`].
    pub version_ok: bool,
}

/// Taille et date de modification d'un fichier.
pub type FileStamp = (u64, SystemTime);

/// Empreinte d'un fichier pour le cache : taille et date de modification.
pub fn file_stamp(p: &Path) -> Option<FileStamp> {
    let m = std::fs::metadata(p).ok()?;
    Some((m.len(), m.modified().ok()?))
}

/// Cache de la détection : la version n'est relue que si le fichier change
/// (chemin, taille ou date de modification : mise à jour du CLI en place).
///
/// - Le verrou n'est **jamais** tenu pendant la sonde `--version` (jusqu'à
///   5 s) : une seule sonde à la fois ; les appels concurrents attendent son
///   résultat sur une variable de condition, au plus [`PROBE_WAIT`], puis
///   repartent avec « version inconnue » (détection en cours), sans bloquer.
/// - Ne sont mis en cache que les succès : un CLI absent (l'utilisateur peut
///   l'installer) ou une sonde en échec / hors délai (relancée au prochain
///   appel) ne le sont pas.
#[derive(Debug, Default)]
pub struct CliCache {
    state: Mutex<CacheState>,
    done: Condvar,
}

#[derive(Debug, Default)]
struct CacheState {
    info: Option<(CliInfo, Option<FileStamp>)>,
    probing: bool,
}

/// Attente maximale d'un appel pendant la sonde d'un autre.
pub const PROBE_WAIT: Duration = Duration::from_secs(6);

/// Remet `probing` à faux et réveille les appels en attente, même si la sonde
/// panique.
struct ProbeGuard<'a>(&'a CliCache);

impl Drop for ProbeGuard<'_> {
    fn drop(&mut self) {
        self.0.lock().probing = false;
        self.0.done.notify_all();
    }
}

impl CliCache {
    fn lock(&self) -> std::sync::MutexGuard<'_, CacheState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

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
        self.detect_waiting(locate, version, PROBE_WAIT)
    }

    fn detect_waiting(
        &self,
        locate: impl FnOnce() -> Result<PathBuf, Vec<String>>,
        version: impl FnOnce(&Path) -> Option<String>,
        wait: Duration,
    ) -> Result<CliInfo, Vec<String>> {
        let path = match locate() {
            Ok(p) => p,
            Err(tried) => {
                self.lock().info = None;
                return Err(tried);
            }
        };
        let stamp = file_stamp(&path);
        let cached = |st: &CacheState| {
            st.info
                .as_ref()
                .filter(|(i, s)| i.path == path && *s == stamp)
                .map(|(i, _)| i.clone())
        };
        let unknown = || CliInfo {
            path: path.clone(),
            version: None,
            version_ok: false,
        };

        let mut st = self.lock();
        if let Some(info) = cached(&st) {
            return Ok(info);
        }
        if st.probing {
            // Une autre sonde est en cours : attendre son résultat, borné.
            let until = Instant::now() + wait;
            while st.probing {
                let left = until.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Ok(unknown());
                }
                st = self
                    .done
                    .wait_timeout(st, left)
                    .unwrap_or_else(|e| e.into_inner())
                    .0;
            }
            if let Some(info) = cached(&st) {
                return Ok(info);
            }
            // Sonde de l'autre appel en échec : pas de nouvelle sonde tout de
            // suite (le prochain appel réessaiera).
            return Ok(unknown());
        }
        st.probing = true;
        drop(st);

        let guard = ProbeGuard(self);
        let v = version(&path);
        let info = CliInfo {
            version_ok: v
                .as_deref()
                .is_some_and(|v| version_at_least(v, EXPECTED_CLAUDE_VERSION)),
            version: v,
            path: path.clone(),
        };
        if info.version.is_some() {
            self.lock().info = Some((info.clone(), stamp));
        }
        drop(guard);
        Ok(info)
    }

    /// Oublie la détection (bouton « Réessayer »).
    pub fn clear(&self) {
        self.lock().info = None;
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn env(pairs: &[(&str, OsString)]) -> impl Fn(&str) -> Option<OsString> + use<> {
        let m: HashMap<String, OsString> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect();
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
        let path =
            std::env::join_paths(["relatif", p1.to_str().unwrap(), p2.to_str().unwrap()]).unwrap();
        let e = env(&[("USERPROFILE", home.clone().into()), ("PATH", path.clone())]);
        assert_eq!(locate_with(&e).unwrap(), p2.join("claude.exe"));

        std::fs::write(bin.join("claude.exe"), "").unwrap();
        assert_eq!(locate_with(&e).unwrap(), bin.join("claude.exe"));

        // Surcharge de test : absolue et `.exe` seulement.
        let fake = d.path().join("fake.exe");
        std::fs::write(&fake, "").unwrap();
        let e2 = env(&[
            ("NOTEAPP_CLAUDE_PATH", fake.clone().into()),
            ("USERPROFILE", home.into()),
        ]);
        assert_eq!(locate_with(&e2).unwrap(), fake);
        let e3 = env(&[("NOTEAPP_CLAUDE_PATH", p1.join("claude.cmd").into())]);
        assert!(locate_with(&e3).is_err());

        let none = env(&[("PATH", std::env::join_paths([p1]).unwrap())]);
        let tried = locate_with(&none).unwrap_err();
        assert_eq!(tried, vec!["PATH (claude.exe)".to_string()]);
    }

    #[test]
    fn network_shares_are_never_searched() {
        assert!(is_unc(Path::new(r"\\srv\share\bin")));
        assert!(is_unc(Path::new(r"\\?\UNC\srv\share\bin")));
        assert!(is_unc(Path::new("//srv/share/bin")));
        assert!(!is_unc(Path::new(r"C:\Users\x\.local\bin")));
        assert!(!is_unc(Path::new(r"\\?\C:\Users\x")));
        let unc = env(&[
            ("USERPROFILE", OsString::from(r"\\srv\home\x")),
            ("PATH", OsString::from(r"\\srv\bin;\\?\UNC\srv\bin")),
            (
                "NOTEAPP_CLAUDE_PATH",
                OsString::from(r"\\srv\bin\claude.exe"),
            ),
        ]);
        let tried = locate_with(&unc).unwrap_err();
        // Profil UNC non essayé ; surcharge UNC refusée ; PATH sans dossier utilisable.
        assert_eq!(
            tried,
            vec![
                r"NOTEAPP_CLAUDE_PATH=\\srv\bin\claude.exe".to_string(),
                "PATH (claude.exe)".to_string()
            ]
        );
    }

    #[test]
    fn failed_or_timed_out_probe_is_not_cached() {
        let c = CliCache::default();
        let p = || Ok(PathBuf::from("C:\\a\\claude.exe"));
        assert_eq!(c.detect_with(p, |_| None).unwrap().version, None);
        // Le prochain appel sonde de nouveau (et réussit).
        let ok = c
            .detect_with(p, |_| Some(EXPECTED_CLAUDE_VERSION.into()))
            .unwrap();
        assert!(ok.version_ok);
        assert!(
            c.detect_with(p, |_| panic!("succès en cache"))
                .unwrap()
                .version_ok
        );
    }

    #[test]
    fn probe_runs_without_the_lock_and_only_once() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};
        let c = Arc::new(CliCache::default());
        let probes = Arc::new(AtomicUsize::new(0));
        let p = || Ok(PathBuf::from("C:\\a\\claude.exe"));
        let slow = {
            let probes = probes.clone();
            move |_: &Path| {
                probes.fetch_add(1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(600));
                Some(EXPECTED_CLAUDE_VERSION.to_string())
            }
        };
        let first = {
            let c = c.clone();
            std::thread::spawn(move || c.detect_with(p, slow).unwrap())
        };
        std::thread::sleep(Duration::from_millis(150));
        // Pendant la sonde : le verrou est libre.
        let t = Instant::now();
        let _ = c.lock().info.is_some();
        assert!(
            t.elapsed() < Duration::from_millis(100),
            "verrou tenu pendant la sonde"
        );
        // Appels concurrents : pas de seconde sonde ; ils lisent le résultat.
        let waiters: Vec<_> = (0..3)
            .map(|_| {
                let c = c.clone();
                std::thread::spawn(move || c.detect_with(p, |_| panic!("seconde sonde")).unwrap())
            })
            .collect();
        for w in waiters {
            assert!(w.join().unwrap().version_ok);
        }
        assert!(first.join().unwrap().version_ok);
        assert_eq!(probes.load(Ordering::SeqCst), 1);
        // Attente bornée : « version inconnue » sans bloquer au-delà.
        let c2 = Arc::new(CliCache::default());
        let long = {
            let c2 = c2.clone();
            std::thread::spawn(move || {
                c2.detect_with(p, |_| {
                    std::thread::sleep(Duration::from_millis(800));
                    Some("2.1.339".into())
                })
            })
        };
        std::thread::sleep(Duration::from_millis(100));
        let t = Instant::now();
        let early = c2
            .detect_waiting(p, |_| panic!("seconde sonde"), Duration::from_millis(100))
            .unwrap();
        assert_eq!(early.version, None);
        assert!(t.elapsed() < Duration::from_millis(500));
        assert!(long.join().unwrap().unwrap().version_ok);
    }

    #[test]
    fn cache_reprobes_when_the_file_changes() {
        let d = tempfile::tempdir().unwrap();
        let exe = d.path().join("claude.exe");
        std::fs::write(&exe, "v1").unwrap();
        let c = CliCache::default();
        let a = c
            .detect_with(|| Ok(exe.clone()), |_| Some(EXPECTED_CLAUDE_VERSION.into()))
            .unwrap();
        assert!(a.version_ok);
        assert!(
            c.detect_with(
                || Ok(exe.clone()),
                |_| panic!("fichier inchangé : pas de sonde")
            )
            .is_ok()
        );
        // Mise à jour en place : autre taille (et date).
        std::fs::write(&exe, "version 2").unwrap();
        let b = c
            .detect_with(|| Ok(exe.clone()), |_| Some("2.2.0".into()))
            .unwrap();
        assert_eq!(b.version.as_deref(), Some("2.2.0"));
        assert!(
            b.version_ok,
            "plus récente que la version vérifiée : acceptée"
        );
        std::fs::write(&exe, "version 1 bis").unwrap();
        let old = c
            .detect_with(|| Ok(exe.clone()), |_| Some("2.1.300".into()))
            .unwrap();
        assert!(!old.version_ok, "plus ancienne : avertissement");
    }

    #[test]
    fn versions_compare_by_number() {
        let min = EXPECTED_CLAUDE_VERSION;
        assert!(version_at_least(min, min));
        assert!(version_at_least("2.1.345", min));
        assert!(version_at_least("2.2.0", min));
        assert!(version_at_least("3.0", min));
        assert!(
            version_at_least("2.10.0", "2.9.9"),
            "numérique, pas lexical"
        );
        assert!(version_at_least("2.1", "2.1.0"));
        assert!(!version_at_least("2.1.338", min));
        assert!(!version_at_least("2.1.34", min), "34 < 339");
        assert!(!version_at_least("2.0.999", min));
        assert!(!version_at_least("1.9", min));
        assert!(!version_at_least("2.x.1", min));
        assert!(!version_at_least("", min));
    }

    #[test]
    fn version_parsing() {
        assert_eq!(
            parse_version("2.1.339 (Claude Code)\n").as_deref(),
            Some("2.1.339")
        );
        assert_eq!(parse_version("claude v2.2.0").as_deref(), Some("2.2.0"));
        assert_eq!(parse_version("Claude Code"), None);
        assert_eq!(parse_version("1."), None);
    }

    #[test]
    fn cache_keeps_version_per_path_and_forgets_missing_cli() {
        let c = CliCache::default();
        let mut probes = 0;
        let info = c
            .detect_with(
                || Ok("C:\\a\\claude.exe".into()),
                |_| {
                    probes += 1;
                    Some(EXPECTED_CLAUDE_VERSION.into())
                },
            )
            .unwrap();
        assert!(info.version_ok);
        let again = c
            .detect_with(
                || Ok("C:\\a\\claude.exe".into()),
                |_| panic!("pas de nouvelle sonde"),
            )
            .unwrap();
        assert_eq!(again, info);
        assert_eq!(probes, 1);
        let other = c
            .detect_with(|| Ok("C:\\b\\claude.exe".into()), |_| Some("2.0.9".into()))
            .unwrap();
        assert!(!other.version_ok);
        assert!(c.detect_with(|| Err(vec!["x".into()]), |_| None).is_err());
        let fresh = c
            .detect_with(|| Ok("C:\\b\\claude.exe".into()), |_| None)
            .unwrap();
        assert_eq!(fresh.version, None);
    }
}
