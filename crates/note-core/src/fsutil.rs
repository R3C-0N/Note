//! Écritures atomiques, encodages et suivi des écritures faites par le store
//! (pour que le watcher les ignore).

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{CoreError, IoContext, Result};

/// Préfixe des fichiers temporaires (ignorés par le scanner et le watcher).
pub const TMP_PREFIX: &str = ".~note-";

// ------------------------------------------------------------------ encodages

/// Encodage détecté d'un fichier texte ; réutilisé à l'écriture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TextEncoding {
    /// UTF-8 sans BOM (ce qu'écrit le .NET).
    #[default]
    Utf8,
    /// UTF-8 avec BOM (le BOM est conservé à l'écriture).
    Utf8Bom,
    /// UTF-16 LE avec BOM (réécrit en UTF-16 LE avec BOM).
    Utf16Le,
    /// UTF-16 BE avec BOM (réécrit en UTF-16 BE avec BOM).
    Utf16Be,
    /// Octets non décodables (Latin-1…) : affichés avec U+FFFD, **jamais réécrits**.
    Lossy,
}

impl TextEncoding {
    pub fn is_writable(self) -> bool {
        self != TextEncoding::Lossy
    }
}

/// Décode sans perte si possible.
pub fn decode(bytes: &[u8]) -> (String, TextEncoding) {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return match std::str::from_utf8(rest) {
            Ok(s) => (s.to_string(), TextEncoding::Utf8Bom),
            Err(_) => (
                String::from_utf8_lossy(rest).into_owned(),
                TextEncoding::Lossy,
            ),
        };
    }
    let utf16 = |rest: &[u8], le: bool, enc: TextEncoding| {
        let units: Vec<u16> = rest
            .chunks(2)
            .map(|c| {
                let pair = [c[0], *c.get(1).unwrap_or(&0)];
                if le {
                    u16::from_le_bytes(pair)
                } else {
                    u16::from_be_bytes(pair)
                }
            })
            .collect();
        match String::from_utf16(&units) {
            Ok(s) if rest.len().is_multiple_of(2) => (s, enc),
            _ => (String::from_utf16_lossy(&units), TextEncoding::Lossy),
        }
    };
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return utf16(rest, true, TextEncoding::Utf16Le);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return utf16(rest, false, TextEncoding::Utf16Be);
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => (s.to_string(), TextEncoding::Utf8),
        Err(_) => (
            String::from_utf8_lossy(bytes).into_owned(),
            TextEncoding::Lossy,
        ),
    }
}

/// Encode `text` ; `None` pour [`TextEncoding::Lossy`] (écriture refusée).
pub fn encode(text: &str, enc: TextEncoding) -> Option<Vec<u8>> {
    match enc {
        TextEncoding::Utf8 => Some(text.as_bytes().to_vec()),
        TextEncoding::Utf8Bom => {
            let mut v = vec![0xEF, 0xBB, 0xBF];
            v.extend_from_slice(text.as_bytes());
            Some(v)
        }
        TextEncoding::Utf16Le => {
            let mut v = vec![0xFF, 0xFE];
            text.encode_utf16()
                .for_each(|u| v.extend_from_slice(&u.to_le_bytes()));
            Some(v)
        }
        TextEncoding::Utf16Be => {
            let mut v = vec![0xFE, 0xFF];
            text.encode_utf16()
                .for_each(|u| v.extend_from_slice(&u.to_be_bytes()));
            Some(v)
        }
        TextEncoding::Lossy => None,
    }
}

/// Lit et décode un fichier texte.
pub fn read_decoded(path: &Path) -> Result<(String, TextEncoding)> {
    Ok(decode(&fs::read(path).at(path)?))
}

/// Lecture tolérante (JSON de `.note/`) : texte décodé, éventuellement avec U+FFFD.
pub(crate) fn read_text(path: &Path) -> Result<String> {
    Ok(read_decoded(path)?.0)
}

// --------------------------------------------------------- suivi des écritures

#[derive(Debug, Clone, PartialEq, Eq)]
enum Mark {
    /// Écriture en cours : attribué au store tant que le chemin existe.
    Pending,
    /// Fichier écrit : seul cet état exact (taille + date) est attribué au store.
    Written {
        len: u64,
        modified: Option<SystemTime>,
    },
    /// Supprimé par le store : attribué au store tant que le chemin n'existe pas.
    Removed,
    /// Renommage / création de dossier : attribué au store pendant le délai.
    Touched,
}

#[derive(Debug)]
struct MarkEntry {
    path: PathBuf,
    mark: Mark,
    recursive: bool,
    at: Instant,
}

/// Chemins récemment écrits / déplacés / supprimés par le store.
///
/// Pour un fichier écrit, une empreinte (taille + date de modification) est gardée :
/// une modification externe juste après une écriture du store n'est donc pas
/// confondue avec elle (elle est signalée par le watcher).
#[derive(Debug)]
pub struct SelfWriteTracker {
    ttl: Duration,
    entries: Mutex<Vec<MarkEntry>>,
    retry_hook: Mutex<Option<RetryHook>>,
}

/// Observateur des tentatives de `rename` refusées (tests uniquement).
type RetryHookFn = dyn Fn(&Path, u32) + Send + Sync;

struct RetryHook(std::sync::Arc<RetryHookFn>);

impl std::fmt::Debug for RetryHook {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RetryHook")
    }
}

/// Empreinte d'un fichier (taille + date de modification).
pub(crate) type Fingerprint = (u64, Option<SystemTime>);

pub(crate) fn fingerprint(path: &Path) -> Option<Fingerprint> {
    fs::metadata(path)
        .ok()
        .filter(fs::Metadata::is_file)
        .map(|m| (m.len(), m.modified().ok()))
}

impl SelfWriteTracker {
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            entries: Mutex::new(Vec::new()),
            retry_hook: Mutex::new(None),
        }
    }

    pub fn ttl(&self) -> Duration {
        self.ttl
    }

    /// **Tests uniquement.** Appelé (dans le thread qui écrit) après chaque tentative
    /// de remplacement refusée, avant la pause et la tentative suivante (`attempt`
    /// commence à 0) : permet de modifier le disque exactement entre deux
    /// tentatives, sans dépendre du minutage.
    #[doc(hidden)]
    pub fn set_retry_hook(&self, hook: Option<std::sync::Arc<RetryHookFn>>) {
        *self.retry_hook.lock().unwrap_or_else(|e| e.into_inner()) = hook.map(RetryHook);
    }

    fn on_retry(&self, path: &Path, attempt: u32) {
        let hook = self
            .retry_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|h| std::sync::Arc::clone(&h.0));
        if let Some(h) = hook {
            h(path, attempt);
        }
    }

    fn push(&self, path: &Path, mark: Mark, recursive: bool) {
        let now = Instant::now();
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.retain(|e| now.duration_since(e.at) < self.ttl);
        entries.push(MarkEntry {
            path: path.to_path_buf(),
            mark,
            recursive,
            at: now,
        });
    }

    /// Marque `path` (chemin exact) comme touché par le store (renommage, dossier).
    pub fn mark(&self, path: &Path) {
        self.push(path, Mark::Touched, false);
    }

    /// Marque `path` et tout son contenu comme supprimés par le store.
    pub fn mark_tree(&self, path: &Path) {
        self.push(path, Mark::Removed, true);
    }

    /// Marque un fichier supprimé par le store.
    pub fn mark_removed(&self, path: &Path) {
        self.push(path, Mark::Removed, false);
    }

    /// Début d'écriture de `path`.
    pub fn begin_write(&self, path: &Path) {
        self.push(path, Mark::Pending, false);
    }

    /// Écriture abandonnée (rien n'a remplacé `path`) : retire la marque `Pending`
    /// posée par [`begin_write`](Self::begin_write), pour que les événements
    /// externes qui suivent (suppression, modification) ne soient pas attribués
    /// au store. Les marques antérieures (écriture réussie précédente) restent.
    pub fn cancel_write(&self, path: &Path) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = entries
            .iter()
            .rposition(|e| e.path == path && e.mark == Mark::Pending)
        {
            entries.remove(i);
        }
    }

    /// Fin d'écriture : mémorise l'empreinte du fichier écrit.
    pub fn end_write(&self, path: &Path) {
        let mark = match fingerprint(path) {
            Some((len, modified)) => Mark::Written { len, modified },
            None => Mark::Touched,
        };
        self.push(path, mark, false);
    }

    /// `true` si l'état actuel de `path` vient du store.
    pub fn is_self_write(&self, path: &Path) -> bool {
        let now = Instant::now();
        let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let live = entries
            .iter()
            .filter(|e| now.duration_since(e.at) < self.ttl);
        // La marque exacte la plus récente fait foi.
        if let Some(e) = live.clone().filter(|e| e.path == path).last() {
            return match &e.mark {
                // Une écriture (remplacement par `rename`) ne laisse jamais la cible
                // absente : une suppression pendant l'écriture vient de l'extérieur.
                Mark::Pending => path.exists(),
                Mark::Touched => true,
                Mark::Written { len, modified } => fingerprint(path) == Some((*len, *modified)),
                Mark::Removed => !path.exists(),
            };
        }
        live.filter(|e| e.recursive && path.starts_with(&e.path))
            .any(|_| !path.exists())
    }
}

impl Default for SelfWriteTracker {
    fn default() -> Self {
        Self::new(Duration::from_secs(3))
    }
}

// ------------------------------------------------------------- opérations

/// Ce qui doit déjà exister pour qu'une écriture soit permise.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Target {
    /// Création explicite (ou fichier interne `.note`) : dossiers créés au besoin.
    Create,
    /// Remplacement : le dossier parent doit exister (jamais recréé) et, si
    /// `file`, le fichier lui-même. Vérifié avant chaque tentative de `rename`.
    Existing { file: bool },
}

impl Target {
    fn allows(self, path: &Path, dir: &Path) -> bool {
        match self {
            Target::Create => true,
            Target::Existing { file } => dir.is_dir() && (!file || path.is_file()),
        }
    }
}

/// Marqueur porté par l'`io::Error` d'une écriture refusée parce que sa *cible* a
/// disparu (seul le contrôle d'existence le produit : un `rename` qui échoue faute
/// de fichier temporaire — antivirus — reste une erreur d'E/S ordinaire).
#[derive(Debug)]
struct Vanished;

impl std::fmt::Display for Vanished {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("fichier disparu du disque : non recréé")
    }
}

impl std::error::Error for Vanished {}

fn vanished(path: &Path) -> CoreError {
    CoreError::Io {
        path: path.to_path_buf(),
        source: std::io::Error::new(std::io::ErrorKind::NotFound, Vanished),
    }
}

/// `true` uniquement pour l'erreur d'une écriture refusée car sa cible a disparu.
pub(crate) fn is_vanished(e: &CoreError) -> bool {
    matches!(e, CoreError::Io { source, .. } if source.get_ref().is_some_and(|inner| inner.is::<Vanished>()))
}

/// Écrit `data` dans `path` via un fichier temporaire voisin puis `rename`
/// (remplacement atomique sous Windows comme sous Unix). Crée les dossiers.
pub(crate) fn atomic_write(path: &Path, data: &[u8], tracker: &SelfWriteTracker) -> Result<()> {
    atomic_write_to(path, data, tracker, Target::Create)
}

/// Comme [`atomic_write`], mais selon `target` : une cible qui a disparu (supprimée
/// hors de l'app, y compris entre deux tentatives) n'est jamais recréée ; l'erreur
/// est alors marquée (voir [`is_vanished`]).
pub(crate) fn atomic_write_to(
    path: &Path,
    data: &[u8],
    tracker: &SelfWriteTracker,
    target: Target,
) -> Result<()> {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    if target == Target::Create {
        fs::create_dir_all(dir).at(dir)?;
    } else if !target.allows(path, dir) {
        return Err(vanished(path));
    }
    let tmp = dir.join(format!("{TMP_PREFIX}{}.tmp", Uuid::new_v4().simple()));
    tracker.begin_write(path);
    let written = (|| {
        let mut f = fs::File::create(&tmp).at(&tmp)?;
        f.write_all(data).at(&tmp)?;
        f.sync_all().at(&tmp)
    })();
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        tracker.cancel_write(path);
        return Err(e);
    }
    // Sous Windows, un antivirus/indexeur peut tenir le fichier cible un court instant.
    let mut last_err = None;
    for attempt in 0..5u32 {
        // La cible peut avoir été supprimée entre deux tentatives (ex. écriture
        // refusée en lecture seule, attribut retiré puis fichier supprimé) : un
        // `rename` la recréerait.
        if !target.allows(path, dir) {
            let _ = fs::remove_file(&tmp);
            tracker.cancel_write(path);
            return Err(vanished(path));
        }
        match fs::rename(&tmp, path) {
            Ok(()) => {
                tracker.end_write(path);
                return Ok(());
            }
            Err(e) => {
                last_err = Some(e);
                tracker.on_retry(path, attempt);
                std::thread::sleep(Duration::from_millis(20 * u64::from(attempt + 1)));
            }
        }
    }
    let _ = fs::remove_file(&tmp);
    // La cible n'a pas été touchée : ce qui lui arrive ensuite vient de l'extérieur
    // (une marque `Removed` ici masquait une suppression externe pendant le TTL).
    tracker.cancel_write(path);
    Err(last_err.expect("au moins une tentative")).at(path)
}

/// Remplace (ou recrée) le fichier `path` d'un coup, hors de tout workspace
/// (mode fichier simple, décisions du 16/12/2026 § 6) : même mécanisme que
/// [`atomic_write`] (temporaire voisin, `rename`, nouvelles tentatives), mais
/// le dossier parent doit exister : il n'est jamais recréé (erreur « disparu »,
/// voir [`is_vanished_error`]).
pub fn replace_file(path: &Path, data: &[u8]) -> Result<()> {
    let tracker = SelfWriteTracker::new(Duration::ZERO);
    atomic_write_to(path, data, &tracker, Target::Existing { file: false })
}

/// `true` pour l'erreur d'une écriture refusée parce que sa cible (ou son
/// dossier) a disparu.
pub fn is_vanished_error(e: &CoreError) -> bool {
    is_vanished(e)
}

/// Renomme un fichier ou dossier en marquant source et destination.
pub(crate) fn rename_path(from: &Path, to: &Path, tracker: &SelfWriteTracker) -> Result<()> {
    tracker.mark(from);
    tracker.mark(to);
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent).at(parent)?;
    }
    fs::rename(from, to).at(from)?;
    if to.is_file() {
        tracker.end_write(to);
    }
    Ok(())
}

pub(crate) fn create_dir(path: &Path, tracker: &SelfWriteTracker) -> Result<()> {
    if !path.is_dir() {
        tracker.mark(path);
    }
    fs::create_dir_all(path).at(path)
}

pub(crate) fn remove_path(path: &Path, is_dir: bool, tracker: &SelfWriteTracker) -> Result<()> {
    if is_dir {
        tracker.mark_tree(path);
    } else {
        tracker.mark_removed(path);
    }
    let res = if is_dir {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
    match res {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other.at(path),
    }
}

/// Supprime les temporaires `.~note-*.tmp` plus vieux que `min_age` sous `dir`
/// (dossiers cachés compris, ex. `.note`). Renvoie les chemins non supprimables.
pub(crate) fn cleanup_temp_files(dir: &Path, min_age: Duration) -> Vec<PathBuf> {
    let mut failed = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            let path = entry.path();
            if ft.is_dir() {
                stack.push(path);
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if !(ft.is_file() && name.starts_with(TMP_PREFIX) && name.ends_with(".tmp")) {
                continue;
            }
            let old = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| SystemTime::now().duration_since(t).ok())
                .is_none_or(|age| age >= min_age);
            if old && fs::remove_file(&path).is_err() {
                failed.push(path);
            }
        }
    }
    failed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracker_marks() {
        let dir = tempfile::tempdir().unwrap();
        let t = SelfWriteTracker::new(Duration::from_millis(300));
        let f = dir.path().join("x.md");
        t.mark(Path::new("/a/x.md"));
        assert!(t.is_self_write(Path::new("/a/x.md")));
        assert!(!t.is_self_write(Path::new("/a/x.md/y")));
        // Arbre supprimé : couvert tant que le chemin n'existe pas.
        t.mark_tree(&dir.path().join("gone"));
        assert!(t.is_self_write(&dir.path().join("gone").join("c.md")));
        // Écriture : seul l'état écrit est attribué au store.
        atomic_write(&f, b"interne", &t).unwrap();
        assert!(t.is_self_write(&f));
        fs::write(&f, b"modification externe").unwrap();
        assert!(!t.is_self_write(&f));
        std::thread::sleep(Duration::from_millis(350));
        assert!(!t.is_self_write(Path::new("/a/x.md")));
    }

    #[test]
    fn vanished_marker_only_for_missing_target() {
        let dir = tempfile::tempdir().unwrap();
        let t = SelfWriteTracker::default();
        let p = dir.path().join("absent.md");
        let err = atomic_write_to(&p, b"x", &t, Target::Existing { file: true }).unwrap_err();
        assert!(is_vanished(&err), "{err:?}");
        assert!(!p.exists());
        // Une E/S « introuvable » ordinaire (ex. temporaire disparu) n'est pas une cible disparue.
        let plain: Result<()> = Err(std::io::Error::from(std::io::ErrorKind::NotFound)).at(&p);
        assert!(!is_vanished(&plain.unwrap_err()));
    }

    #[test]
    fn atomic_write_replaces_and_leaves_no_tmp() {
        let dir = tempfile::tempdir().unwrap();
        let t = SelfWriteTracker::default();
        let p = dir.path().join("sub").join("x.md");
        atomic_write(&p, b"un", &t).unwrap();
        atomic_write(&p, b"deux", &t).unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "deux");
        let names: Vec<_> = fs::read_dir(p.parent().unwrap()).unwrap().collect();
        assert_eq!(names.len(), 1);
    }

    #[test]
    fn encodings_round_trip() {
        for enc in [
            TextEncoding::Utf8,
            TextEncoding::Utf8Bom,
            TextEncoding::Utf16Le,
            TextEncoding::Utf16Be,
        ] {
            let bytes = encode("été 😀", enc).unwrap();
            assert_eq!(decode(&bytes), ("été 😀".to_string(), enc));
        }
        let (s, enc) = decode(b"caf\xe9");
        assert_eq!(enc, TextEncoding::Lossy);
        assert_eq!(s, "caf\u{FFFD}");
        assert!(encode(&s, enc).is_none());
        assert_eq!(decode(&[0xFF, 0xFE, 0x41]).1, TextEncoding::Lossy);
    }

    #[test]
    fn temp_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join(".note")).unwrap();
        fs::write(dir.path().join(".note").join(".~note-abc.tmp"), "x").unwrap();
        fs::write(dir.path().join(".~note-def.tmp"), "x").unwrap();
        fs::write(dir.path().join("garde.md"), "x").unwrap();
        assert!(cleanup_temp_files(dir.path(), Duration::ZERO).is_empty());
        assert!(!dir.path().join(".~note-def.tmp").exists());
        assert!(!dir.path().join(".note").join(".~note-abc.tmp").exists());
        assert!(dir.path().join("garde.md").exists());
    }
}
