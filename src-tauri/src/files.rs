//! Mode fichier simple (décisions du 16/12/2026,
//! `docs/decisions-2026-12-16-fichier-simple.md`) : un `.md` ou un `.txt`
//! ouvert depuis l'Explorateur, hors de tout espace de travail.
//!
//! [`FileSessions`] tient la liste des fichiers ouverts (§ 8) : les commandes
//! `file_*` ne reçoivent qu'un identifiant de cette liste, jamais un chemin.
//! Un chemin n'y entre que par [`FileSessions::open_path`], appelé par Rust
//! (argument de lancement, instance unique, boîte de dialogue native).
//!
//! Fidélité (§ 5, 6) : le texte reçu par le front est en LF, sans BOM ; Rust
//! garde l'encodage, le BOM et la fin de ligne, et n'écrit jamais un texte
//! identique au texte connu. Modifications externes (§ 7) : fichier relu par
//! [`FileSessions::poll`] hors du verrou, état comparé sous le verrou des
//! écritures (compteur de génération).
//!
//! Aucune dépendance à Tauri : la création des fenêtres est dans `lib.rs`.

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

use note_core::filename::make_unique;
use note_core::fsutil::{TextEncoding, decode};
use note_core::import::check_source_dir;
use note_core::paste::{hash_bytes, pasted_image_name, sniff_image};
use note_core::{FsPageStore, ImportControl, ImportDest, PageStore};
use uuid::Uuid;

use crate::attachments::{Preview, read_preview};
use crate::dto::{
    FileKind, FilePasteReport, FileSaveStatus, FileSession, FileTransferMode, FileView, LineEnding,
    path_string,
};
use crate::error::{AppError, AppResult, ErrorKind};
use crate::events::{AppEvent, EventSink, FileChangeKind, FileChanged, FileOpened, FilesNotice};

/// Libellé de la fenêtre « Fichiers » (§ 2).
pub const FILES_WINDOW: &str = "files";

/// Espace fictif des demandes à l'assistant faites depuis la fenêtre
/// « Fichiers » (§ 10) : les événements `ai-stream` portent cet id, que la
/// fenêtre principale ignore (jamais l'id d'un vrai espace : UUID v4 aléatoires).
pub const FILES_AI_WORKSPACE: Uuid = Uuid::from_u128(0x6e6f_7465_0000_4000_8000_6669_6c65_7321);

/// Taille maximale d'un fichier ouvert (§ 6).
pub const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;

/// Intervalle de relecture de l'état des fichiers ouverts (§ 7).
pub const POLL_INTERVAL: Duration = Duration::from_millis(700);

/// Nom IPC de la commande binaire de collage d'image (§ 9).
pub const FILE_PASTE_IMAGE_COMMAND: &str = "file_paste_image";
/// En-tête : id du fichier ouvert visé par `file_paste_image`.
pub const HEADER_FILE: &str = "x-note-file";

/// Suffixe du dossier d'images d'un `.md` (§ 9).
pub const ASSETS_SUFFIX: &str = ".assets";

/// Nature d'après l'extension (casse ignorée) ; `None` : refusé (§ 4).
pub fn kind_of(path: &Path) -> Option<FileKind> {
    let ext = path.extension()?.to_string_lossy().to_lowercase();
    match ext.as_str() {
        "md" | "markdown" => Some(FileKind::Markdown),
        "txt" => Some(FileKind::Text),
        _ => None,
    }
}

/// Chemins à ouvrir parmi les arguments de lancement (§ 1) : ni option
/// (`-…`), ni chemin inexistant, ni extension refusée ([`kind_of`]) ; un
/// chemin relatif est résolu depuis `cwd`. Liste vide : démarrage normal.
pub fn launch_paths<I, S>(args: I, cwd: Option<&Path>) -> Vec<PathBuf>
where
    I: IntoIterator<Item = S>,
    S: Into<std::ffi::OsString>,
{
    args.into_iter()
        .map(Into::into)
        .filter(|a| !a.to_string_lossy().starts_with('-') && !a.is_empty())
        .map(PathBuf::from)
        .map(|p| match cwd {
            Some(dir) if p.is_relative() => dir.join(p),
            _ => p,
        })
        .filter(|p| kind_of(p).is_some() && p.is_file())
        .collect()
}

// ------------------------------------------------------------- encodage (§ 6)

/// Texte d'un fichier préparé pour l'éditeur.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decoded {
    /// Fins de ligne en LF, sans BOM.
    pub text: String,
    pub bom: bool,
    pub line_ending: LineEnding,
    /// Raison de la lecture seule (pas de l'UTF-8 valide).
    pub read_only: Option<String>,
    /// Texte décodé sans perte (UTF-8 ou UTF-16) : la passerelle peut
    /// l'importer (§ 11) ; `false` : octets qui ne sont pas du texte reconnu.
    pub lossless: bool,
}

/// Fin de ligne par défaut d'un fichier sans saut de ligne : celle du Bloc-notes.
fn default_line_ending() -> LineEnding {
    if cfg!(windows) {
        LineEnding::Crlf
    } else {
        LineEnding::Lf
    }
}

/// Fin de ligne majoritaire (égalité : LF ; aucune : [`default_line_ending`]).
pub fn detect_line_ending(text: &str) -> LineEnding {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count() - crlf;
    if crlf == 0 && lf == 0 {
        default_line_ending()
    } else if crlf > lf {
        LineEnding::Crlf
    } else {
        LineEnding::Lf
    }
}

/// Décode les octets d'un fichier (§ 6).
pub fn decode_file(bytes: &[u8]) -> Decoded {
    let (text, encoding) = decode(bytes);
    let read_only = match encoding {
        TextEncoding::Utf8 | TextEncoding::Utf8Bom => None,
        TextEncoding::Utf16Le | TextEncoding::Utf16Be => Some(
            "fichier en UTF-16 : ouvert en lecture seule (Note n'écrit que de l'UTF-8)".to_string(),
        ),
        TextEncoding::Lossy => Some(
            "fichier qui n'est pas en UTF-8 valide : ouvert en lecture seule, il ne sera jamais réécrit"
                .to_string(),
        ),
    };
    let line_ending = detect_line_ending(&text);
    Decoded {
        text: text.replace("\r\n", "\n"),
        bom: encoding == TextEncoding::Utf8Bom,
        line_ending,
        read_only,
        lossless: encoding.is_writable(),
    }
}

/// Octets à écrire pour `text` (LF) : fin de ligne et BOM du fichier.
pub fn encode_file(text: &str, line_ending: LineEnding, bom: bool) -> Vec<u8> {
    let lf = text.replace("\r\n", "\n");
    let body = match line_ending {
        LineEnding::Lf => lf,
        LineEnding::Crlf => lf.replace('\n', "\r\n"),
    };
    let mut out = Vec::with_capacity(body.len() + 3);
    if bom {
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    out.extend_from_slice(body.as_bytes());
    out
}

// ------------------------------------------------------------ état disque (§ 7)

/// Empreinte d'un fichier sur le disque.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Disk {
    len: u64,
    modified: Option<SystemTime>,
    hash: u64,
}

/// État actuel de `path` (`None` : absent). Taille et date identiques à
/// `known` : empreinte reprise sans relire le contenu.
fn disk_state(path: &Path, known: Option<&Disk>) -> io::Result<Option<Disk>> {
    let md = match fs::metadata(path) {
        Ok(md) if md.is_file() => md,
        Ok(_) => return Ok(None),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let (len, modified) = (md.len(), md.modified().ok());
    if len > MAX_FILE_BYTES {
        // Trop gros pour être relu : empreinte tirée de la taille et de la date.
        let stamp = modified
            .and_then(|m| m.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos() as u64);
        return Ok(Some(Disk {
            len,
            modified,
            hash: len.rotate_left(32) ^ stamp,
        }));
    }
    if let Some(k) = known
        && k.len == len
        && k.modified == modified
        && modified.is_some()
    {
        return Ok(Some(*k));
    }
    match fs::read(path) {
        Ok(bytes) => Ok(Some(Disk {
            len,
            modified,
            hash: hash_bytes(&bytes),
        })),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Attente maximale entre deux relectures d'un fichier qui change sans cesse.
const QUIET_MAX: Duration = Duration::from_secs(10);

/// Compare l'état relu `current` à l'état connu de `f` et dit quoi signaler.
/// - absent : `Removed`, une fois ;
/// - même contenu que l'état connu : rien, sauf s'il avait disparu (recréé à
///   l'identique) : `Modified`, pour que le front lève le bandeau « supprimé » ;
/// - autre contenu : `Modified`, une fois par contenu ; à partir du 2e
///   changement d'affilée, les relectures suivantes sont espacées.
fn observe(f: &mut OpenFile, current: Option<Disk>, now: Instant) -> Option<FileChangeKind> {
    match current {
        None => {
            f.streak = 0;
            f.quiet_until = None;
            (f.reported != Reported::Missing).then(|| {
                f.reported = Reported::Missing;
                FileChangeKind::Removed
            })
        }
        Some(c) if f.disk.is_some_and(|k| k.hash == c.hash) => {
            f.disk = Some(c);
            f.streak = 0;
            f.quiet_until = None;
            let was_missing = f.reported == Reported::Missing;
            f.reported = Reported::Nothing;
            was_missing.then_some(FileChangeKind::Modified)
        }
        Some(c) => {
            if f.reported == Reported::Changed(c.hash) {
                return None;
            }
            f.reported = Reported::Changed(c.hash);
            f.streak = f.streak.saturating_add(1);
            if f.streak > 1 {
                let wait = POLL_INTERVAL * 2u32.pow((f.streak - 1).min(4));
                f.quiet_until = Some(now + wait.min(QUIET_MAX));
            }
            Some(FileChangeKind::Modified)
        }
    }
}

/// Écrit `data` à la place du fichier de l'utilisateur `path` (§ 6) :
/// fichier temporaire voisin, écrit et vidé sur le disque, puis
/// `ReplaceFileW` sous Windows, qui garde les attributs, les ACL, les liens
/// physiques et les flux de données alternatifs du fichier d'origine. Fichier
/// d'origine disparu (« Enregistrer ici ») : simple renommage du temporaire.
/// Propre au mode fichier : les pages d'espace gardent l'écriture de `note-core`.
fn write_user_file(path: &Path, data: &[u8]) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "dossier introuvable"))?;
    let tmp = dir.join(format!(
        ".{}.{}.note-tmp",
        file_name(path),
        Uuid::new_v4().simple()
    ));
    let res = (|| {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        io::Write::write_all(&mut f, data)?;
        f.sync_all()?;
        drop(f);
        replace_with(path, &tmp)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

#[cfg(windows)]
fn replace_with(target: &Path, replacement: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND};
    use windows_sys::Win32::Storage::FileSystem::{REPLACEFILE_IGNORE_MERGE_ERRORS, ReplaceFileW};
    if fs::symlink_metadata(target).is_err() {
        return fs::rename(replacement, target);
    }
    let wide = |p: &Path| -> Vec<u16> {
        p.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };
    let (t, r) = (wide(target), wide(replacement));
    // SAFETY : chaînes UTF-16 terminées par 0, vivantes pendant l'appel ;
    // pas de copie de sauvegarde ni de paramètres réservés (pointeurs nuls).
    let ok = unsafe {
        ReplaceFileW(
            t.as_ptr(),
            r.as_ptr(),
            std::ptr::null(),
            REPLACEFILE_IGNORE_MERGE_ERRORS,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if ok != 0 {
        return Ok(());
    }
    let e = io::Error::last_os_error();
    // Fichier supprimé entre le contrôle et l'appel.
    let gone = e
        .raw_os_error()
        .is_some_and(|c| c == ERROR_FILE_NOT_FOUND as i32 || c == ERROR_PATH_NOT_FOUND as i32);
    if gone && fs::symlink_metadata(target).is_err() {
        return fs::rename(replacement, target);
    }
    Err(e)
}

#[cfg(not(windows))]
fn replace_with(target: &Path, replacement: &Path) -> io::Result<()> {
    fs::rename(replacement, target)
}

/// Dernier état signalé au front (un seul événement par changement).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reported {
    Nothing,
    Missing,
    Changed(u64),
}

struct OpenFile {
    id: Uuid,
    path: PathBuf,
    /// Clé de comparaison des chemins (minuscules sous Windows).
    key: String,
    kind: FileKind,
    bom: bool,
    line_ending: LineEnding,
    read_only: Option<String>,
    /// Dernier texte lu ou écrit (LF).
    text: String,
    /// Empreinte du dernier contenu lu ou écrit (`None` : absent au départ).
    disk: Option<Disk>,
    reported: Reported,
    /// Texte décodé sans perte (voir [`Decoded::lossless`]).
    lossless: bool,
    /// Incrémenté à chaque écriture ou relecture : une relecture faite hors
    /// verrou n'écrase pas un état plus récent.
    generation: u64,
    /// Relectures espacées tant que le fichier change sans cesse (§ 7).
    streak: u32,
    quiet_until: Option<Instant>,
}

impl OpenFile {
    fn view(&self) -> FileView {
        FileView {
            id: self.id,
            path: path_string(&self.path),
            name: file_name(&self.path),
            dir: self.path.parent().map(path_string).unwrap_or_default(),
            kind: self.kind,
            text: self.text.clone(),
            read_only: self.read_only.clone(),
            line_ending: self.line_ending,
            bom: self.bom,
            missing: self.reported == Reported::Missing,
        }
    }
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path_string(path))
}

fn path_key(path: &Path) -> String {
    let s = path_string(path);
    if cfg!(windows) { s.to_lowercase() } else { s }
}

fn not_open(id: Uuid) -> AppError {
    AppError::new(ErrorKind::NotFound, format!("fichier non ouvert : {id}"))
}

/// Fichier lu sur le disque.
struct Loaded {
    decoded: Decoded,
    disk: Disk,
}

fn load(path: &Path) -> AppResult<Loaded> {
    let md = fs::metadata(path).map_err(|e| io_error(path, &e))?;
    if !md.is_file() {
        return Err(AppError::new(
            ErrorKind::InvalidInput,
            format!("« {} » n'est pas un fichier", path.display()),
        ));
    }
    if md.len() > MAX_FILE_BYTES {
        return Err(AppError::new(
            ErrorKind::InvalidInput,
            format!(
                "« {} » dépasse {} Mio : trop gros pour être ouvert",
                file_name(path),
                MAX_FILE_BYTES / (1024 * 1024)
            ),
        ));
    }
    let bytes = fs::read(path).map_err(|e| io_error(path, &e))?;
    let mut decoded = decode_file(&bytes);
    if decoded.read_only.is_none() && md.permissions().readonly() {
        decoded.read_only =
            Some("fichier en lecture seule sur le disque : modifications impossibles".to_string());
    }
    Ok(Loaded {
        decoded,
        disk: Disk {
            len: bytes.len() as u64,
            modified: md.modified().ok(),
            hash: hash_bytes(&bytes),
        },
    })
}

fn io_error(path: &Path, e: &io::Error) -> AppError {
    let kind = if e.kind() == io::ErrorKind::NotFound {
        ErrorKind::NotFound
    } else {
        ErrorKind::Io
    };
    AppError::new(kind, format!("{} : {e}", path.display()))
}

// ------------------------------------------------------------------ registre

/// Fichiers ouverts dans la fenêtre « Fichiers » (ordre des onglets).
pub struct FileSessions {
    files: Mutex<Vec<OpenFile>>,
    notices: Mutex<Vec<String>>,
    sink: Arc<dyn EventSink>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Source d'une passerelle vers un espace (§ 11).
pub struct TransferSource {
    pub id: Uuid,
    pub path: PathBuf,
    pub kind: FileKind,
    /// Empreinte du contenu au moment de la demande (Déplacer d'un `.txt` :
    /// l'original n'est supprimé que s'il n'a pas changé).
    hash: Option<u64>,
}

impl FileSessions {
    pub fn new(sink: Arc<dyn EventSink>) -> Self {
        Self {
            files: Mutex::new(Vec::new()),
            notices: Mutex::new(Vec::new()),
            sink,
        }
    }

    /// Ouvre `path` (ou retrouve son onglet) ; `bool` : nouvel onglet.
    /// Émet `file-opened` dans les deux cas.
    pub fn open_path(&self, path: &Path) -> AppResult<(FileView, bool)> {
        let canon = dunce::canonicalize(path).map_err(|e| io_error(path, &e))?;
        let kind = kind_of(&canon).ok_or_else(|| {
            AppError::new(
                ErrorKind::InvalidInput,
                format!(
                    "« {} » : seuls les fichiers .md et .txt s'ouvrent dans Note",
                    file_name(&canon)
                ),
            )
        })?;
        let key = path_key(&canon);
        if let Some(view) = self.find_key(&key) {
            self.emit_opened(view.id);
            return Ok((view, false));
        }
        let loaded = load(&canon)?;
        let view = {
            let mut files = lock(&self.files);
            if let Some(f) = files.iter().find(|f| f.key == key) {
                f.view()
            } else {
                let f = OpenFile {
                    id: Uuid::new_v4(),
                    path: canon,
                    key,
                    kind,
                    bom: loaded.decoded.bom,
                    line_ending: loaded.decoded.line_ending,
                    read_only: loaded.decoded.read_only,
                    text: loaded.decoded.text,
                    disk: Some(loaded.disk),
                    reported: Reported::Nothing,
                    lossless: loaded.decoded.lossless,
                    generation: 0,
                    streak: 0,
                    quiet_until: None,
                };
                let view = f.view();
                files.push(f);
                drop(files);
                self.emit_opened(view.id);
                return Ok((view, true));
            }
        };
        self.emit_opened(view.id);
        Ok((view, false))
    }

    /// Ouvre chaque chemin ; les refus deviennent des messages (`files-notice`
    /// et [`FileSession::notices`]). Renvoie le nombre de fichiers ouverts.
    pub fn open_paths(&self, paths: &[PathBuf]) -> usize {
        let mut opened = 0;
        let mut messages = Vec::new();
        for p in paths {
            match self.open_path(p) {
                Ok(_) => opened += 1,
                Err(e) => messages.push(e.message),
            }
        }
        if !messages.is_empty() {
            lock(&self.notices).extend(messages.iter().cloned());
            self.sink
                .emit(AppEvent::FilesNotice(FilesNotice { messages }));
        }
        opened
    }

    fn emit_opened(&self, file_id: Uuid) {
        self.sink.emit(AppEvent::FileOpened(FileOpened { file_id }));
    }

    fn find_key(&self, key: &str) -> Option<FileView> {
        lock(&self.files)
            .iter()
            .find(|f| f.key == key)
            .map(OpenFile::view)
    }

    /// Fichiers ouverts et messages en attente (consommés).
    pub fn session(&self) -> FileSession {
        FileSession {
            files: self.list(),
            notices: std::mem::take(&mut *lock(&self.notices)),
            ai_workspace_id: FILES_AI_WORKSPACE,
        }
    }

    pub fn list(&self) -> Vec<FileView> {
        lock(&self.files).iter().map(OpenFile::view).collect()
    }

    pub fn is_empty(&self) -> bool {
        lock(&self.files).is_empty()
    }

    pub fn get(&self, id: Uuid) -> AppResult<FileView> {
        lock(&self.files)
            .iter()
            .find(|f| f.id == id)
            .map(OpenFile::view)
            .ok_or_else(|| not_open(id))
    }

    /// Chemin du fichier ouvert `id` (usage interne de Rust seulement).
    pub fn path_of(&self, id: Uuid) -> AppResult<PathBuf> {
        lock(&self.files)
            .iter()
            .find(|f| f.id == id)
            .map(|f| f.path.clone())
            .ok_or_else(|| not_open(id))
    }

    /// Enregistre `text` (§ 5, 6, 7). `force` : écrit même si le fichier a
    /// changé ou disparu (« Garder ma version », « Enregistrer ici »).
    pub fn save(&self, id: Uuid, text: &str, force: bool) -> AppResult<FileSaveStatus> {
        let mut files = lock(&self.files);
        let f = files
            .iter_mut()
            .find(|f| f.id == id)
            .ok_or_else(|| not_open(id))?;
        if let Some(reason) = &f.read_only {
            return Err(AppError::new(ErrorKind::UnsafeWrite, reason.clone()));
        }
        let text = text.replace("\r\n", "\n");
        if !force {
            // Contenu relu et haché (pas de raccourci taille + date : une
            // modification externe de même taille dans la même seconde passerait).
            let current = disk_state(&f.path, None).map_err(|e| io_error(&f.path, &e))?;
            match (&f.disk, &current) {
                (_, None) => return Ok(FileSaveStatus::Missing),
                (Some(k), Some(c)) if k.hash == c.hash => {}
                _ => return Ok(FileSaveStatus::Conflict),
            }
            if text == f.text {
                return Ok(FileSaveStatus::Unchanged);
            }
        }
        let bytes = encode_file(&text, f.line_ending, f.bom);
        write_user_file(&f.path, &bytes).map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                AppError::new(
                    ErrorKind::NotFound,
                    format!(
                        "dossier de « {} » introuvable : rien n'a été écrit",
                        file_name(&f.path)
                    ),
                )
            } else {
                io_error(&f.path, &e)
            }
        })?;
        let md = fs::metadata(&f.path).ok();
        f.disk = Some(Disk {
            len: bytes.len() as u64,
            modified: md.and_then(|m| m.modified().ok()),
            hash: hash_bytes(&bytes),
        });
        f.text = text;
        f.reported = Reported::Nothing;
        f.generation += 1;
        f.streak = 0;
        f.quiet_until = None;
        Ok(FileSaveStatus::Saved)
    }

    /// Relit le fichier sur le disque (« Recharger », rechargement automatique).
    /// Lecture hors verrou ; une écriture faite entre-temps (génération
    /// changée) gagne : son état, plus récent, est renvoyé tel quel.
    pub fn reload(&self, id: Uuid) -> AppResult<FileView> {
        let (path, generation) = {
            let files = lock(&self.files);
            let f = files
                .iter()
                .find(|f| f.id == id)
                .ok_or_else(|| not_open(id))?;
            (f.path.clone(), f.generation)
        };
        let loaded = load(&path)?;
        let mut files = lock(&self.files);
        let f = files
            .iter_mut()
            .find(|f| f.id == id)
            .ok_or_else(|| not_open(id))?;
        if f.generation != generation {
            return Ok(f.view());
        }
        f.generation += 1;
        f.lossless = loaded.decoded.lossless;
        f.bom = loaded.decoded.bom;
        f.line_ending = loaded.decoded.line_ending;
        f.read_only = loaded.decoded.read_only;
        f.text = loaded.decoded.text;
        f.disk = Some(loaded.disk);
        f.reported = Reported::Nothing;
        Ok(f.view())
    }

    /// Ferme l'onglet `id` (sans écrire). Id inconnu : sans effet.
    pub fn close(&self, id: Uuid) {
        lock(&self.files).retain(|f| f.id != id);
    }

    /// Ferme tout (fenêtre « Fichiers » fermée).
    pub fn close_all(&self) {
        lock(&self.files).clear();
        lock(&self.notices).clear();
    }

    /// Relit l'état des fichiers ouverts et émet `file-changed` pour chaque
    /// changement externe pas encore signalé. Renvoie les changements émis.
    ///
    /// Les fichiers sont relus hors du verrou commun (jusqu'à 32 Mio), puis
    /// l'état est comparé sous le verrou : un `save` ou un `reload` fait
    /// entre-temps (génération changée) rend la lecture caduque. Un fichier
    /// qui change à chaque passage est relu de moins en moins souvent.
    pub fn poll(&self) -> Vec<FileChanged> {
        let now = Instant::now();
        let due: Vec<(Uuid, PathBuf, Option<Disk>, u64)> = lock(&self.files)
            .iter()
            .filter(|f| f.quiet_until.is_none_or(|t| now >= t))
            .map(|f| (f.id, f.path.clone(), f.disk, f.generation))
            .collect();
        let states: Vec<_> = due
            .into_iter()
            .filter_map(|(id, path, known, generation)| {
                disk_state(&path, known.as_ref())
                    .ok()
                    .map(|c| (id, generation, c))
            })
            .collect();
        let mut out = Vec::new();
        {
            let mut files = lock(&self.files);
            for (id, generation, current) in states {
                let Some(f) = files.iter_mut().find(|f| f.id == id) else {
                    continue;
                };
                if f.generation != generation {
                    continue;
                }
                if let Some(kind) = observe(f, current, now) {
                    out.push(FileChanged { file_id: id, kind });
                }
            }
        }
        for e in &out {
            self.sink.emit(AppEvent::FileChanged(e.clone()));
        }
        out
    }

    /// Image collée dans le `.md` `id` (§ 9) : écrite dans `<nom>.assets/`
    /// (créé au premier collage), lien relatif renvoyé.
    pub fn paste_image(
        &self,
        id: Uuid,
        data: &[u8],
        at: chrono::NaiveDateTime,
    ) -> AppResult<FilePasteReport> {
        let (path, kind, read_only) = {
            let files = lock(&self.files);
            let f = files
                .iter()
                .find(|f| f.id == id)
                .ok_or_else(|| not_open(id))?;
            (f.path.clone(), f.kind, f.read_only.clone())
        };
        if kind != FileKind::Markdown {
            return Err(AppError::new(
                ErrorKind::InvalidInput,
                "collage d'image : fichiers .md seulement",
            ));
        }
        if let Some(reason) = read_only {
            return Err(AppError::new(ErrorKind::UnsafeWrite, reason));
        }
        let image = sniff_image(data).ok_or_else(|| {
            AppError::new(
                ErrorKind::InvalidInput,
                "image collée : format non reconnu (PNG, JPEG, GIF, WebP, BMP ou AVIF)",
            )
        })?;
        let dir_name = assets_dir_name(&path);
        let parent = path.parent().ok_or_else(|| not_open(id))?;
        let dir = parent.join(&dir_name);
        if !dir.is_dir() {
            if dir.exists() {
                return Err(AppError::new(
                    ErrorKind::InvalidInput,
                    format!(
                        "« {dir_name} » existe et n'est pas un dossier : image non enregistrée"
                    ),
                ));
            }
            fs::create_dir(&dir).map_err(|e| io_error(&dir, &e))?;
        }
        let name = make_unique(&pasted_image_name(at, image), &names_in(&dir), true);
        let target = dir.join(&name);
        // Nom libre vérifié juste avant : jamais d'écrasement.
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .and_then(|mut f| io::Write::write_all(&mut f, data).and_then(|()| f.sync_all()))
            .map_err(|e| {
                let _ = fs::remove_file(&target);
                io_error(&target, &e)
            })?;
        Ok(FilePasteReport {
            link: relative_image_link(&dir_name, &name),
            name,
        })
    }

    /// Image servie par le protocole `noteatt` pour le fichier `id` (§ 8) :
    /// racine = dossier du fichier, contrôles de [`read_preview`].
    pub fn preview(&self, id: Uuid, segments: &[String]) -> Option<Preview> {
        let root = {
            let files = lock(&self.files);
            files
                .iter()
                .find(|f| f.id == id)?
                .path
                .parent()?
                .to_path_buf()
        };
        read_preview(&root, segments)
    }

    /// Source d'une passerelle (§ 11) : fichier ouvert et présent, au texte
    /// décodé sans perte (UTF-8 ou UTF-16 ; l'import refuserait le reste).
    /// Une lecture seule due au disque ne gêne pas : Copier lit seulement.
    pub fn transfer_source(&self, id: Uuid) -> AppResult<TransferSource> {
        let files = lock(&self.files);
        let f = files
            .iter()
            .find(|f| f.id == id)
            .ok_or_else(|| not_open(id))?;
        if f.reported == Reported::Missing {
            return Err(AppError::new(
                ErrorKind::NotFound,
                "le fichier a été supprimé ou déplacé : rien à ajouter",
            ));
        }
        if !f.lossless {
            return Err(AppError::new(
                ErrorKind::UnsafeWrite,
                format!(
                    "« {} » n'est pas un texte reconnu (ni UTF-8 ni UTF-16) : la page perdrait des caractères",
                    file_name(&f.path)
                ),
            ));
        }
        Ok(TransferSource {
            id: f.id,
            path: f.path.clone(),
            kind: f.kind,
            hash: f.disk.map(|d| d.hash),
        })
    }
}

/// `<nom sans extension>.assets`.
pub fn assets_dir_name(path: &Path) -> String {
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    format!("{stem}{ASSETS_SUFFIX}")
}

/// Noms (en minuscules) présents dans `dir`.
fn names_in(dir: &Path) -> HashSet<String> {
    fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| e.file_name().to_string_lossy().to_lowercase())
                .collect()
        })
        .unwrap_or_default()
}

/// Échappement d'un segment de destination de lien (`%` puis `#`), comme les
/// liens d'import de `note-core`.
fn link_segment(s: &str) -> String {
    s.replace('%', "%25").replace('#', "%23")
}

/// `![nom](<dossier/nom>)`.
pub fn relative_image_link(dir_name: &str, name: &str) -> String {
    let text = name.replace('[', "(").replace(']', ")");
    format!(
        "![{text}](<{}/{}>)",
        link_segment(dir_name),
        link_segment(name)
    )
}

/// Réécrit les liens vers `old_dir/` en liens vers `new_dir/` (dossier
/// d'images renommé par la passerelle, § 11) : formes `(<dir/…`, `(dir/…`,
/// `(./dir/…` et la forme où les espaces sont écrits `%20`.
pub fn rewrite_assets_links(text: &str, old_dir: &str, new_dir: &str) -> String {
    if old_dir == new_dir {
        return text.to_string();
    }
    let mut out = text.to_string();
    let enc = |s: &str| link_segment(s);
    let pct = |s: &str| link_segment(s).replace(' ', "%20");
    for (from, to) in [
        (
            format!("(<{}/", enc(old_dir)),
            format!("(<{}/", enc(new_dir)),
        ),
        (
            format!("(<./{}/", enc(old_dir)),
            format!("(<./{}/", enc(new_dir)),
        ),
        (format!("({}/", pct(old_dir)), format!("({}/", pct(new_dir))),
        (
            format!("(./{}/", pct(old_dir)),
            format!("(./{}/", pct(new_dir)),
        ),
    ] {
        out = out.replace(&from, &to);
    }
    out
}

// ------------------------------------------------------- passerelle (§ 11)

/// Résultat d'un import dans un espace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Imported {
    pub page_id: Uuid,
    pub title: String,
    pub warnings: Vec<String>,
}

/// Importe `src` à la racine de l'espace de `store` (§ 11). `.md` :
/// [`FsPageStore::import`] (entête complété, encodage gardé, Déplacer = copie
/// vérifiée puis suppression de la source) ; `.txt` / `.markdown` : copie
/// temporaire `<nom>.md` importée, puis l'original supprimé (Déplacer) s'il
/// n'a pas changé.
///
/// Dossier `<nom>.assets/` : repris seulement pour un Markdown dont le texte
/// y renvoie, et jamais s'il est un lien, une jonction, ou s'il contient
/// l'espace ou s'y trouve. Il est déplacé seulement si l'original a bien été
/// supprimé ; sinon (original gardé : verrou, lecture seule, avertissement de
/// l'import) il est copié, pour que le fichier gardé garde ses images.
///
/// Une fois la page créée, plus rien n'échoue : les incidents suivants
/// (images, réécriture des liens, relecture) deviennent des avertissements.
pub fn import_into(
    store: &FsPageStore,
    src: &TransferSource,
    mode: FileTransferMode,
) -> AppResult<Imported> {
    let mut warnings = Vec::new();
    let is_md = src
        .path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("md"));
    // Texte d'origine (avant un éventuel déplacement) : dit si les images suivent.
    let old_dir = assets_dir_name(&src.path);
    let wants_assets = src.kind == FileKind::Markdown
        && fs::read(&src.path).is_ok_and(|b| references_assets(&decode(&b).0, &old_dir));
    let staging = if is_md {
        None
    } else {
        Some(Staging::new(&src.path)?)
    };
    let source = staging
        .as_ref()
        .map_or(src.path.as_path(), |s| s.file.as_path());
    let core_mode = match (mode, is_md) {
        (FileTransferMode::Move, true) => note_core::ImportMode::Move,
        _ => note_core::ImportMode::Copy,
    };
    let cancel = AtomicBool::new(false);
    let ctl = ImportControl {
        cancel: &cancel,
        progress: &|_, _, _| {},
    };
    let report = store.import(
        &[source.to_path_buf()],
        ImportDest::Tree {
            parent: None,
            index: usize::MAX,
        },
        core_mode,
        &ctl,
    )?;
    drop(staging);
    let Some(item) = report.imported.first() else {
        let message = report
            .failed
            .first()
            .map(|f| f.error.to_string())
            .unwrap_or_else(|| "import refusé".to_string());
        return Err(AppError::new(ErrorKind::InvalidImport, message));
    };
    if let Some(w) = &item.warning {
        warnings.push(format!("original gardé : {w}"));
    }
    let page_id = item.id;
    let final_name = item.name.clone();
    let title = note_core::filename::file_name_to_title(&final_name);
    // `.txt` déplacé : original supprimé s'il est resté tel quel.
    if !is_md && mode == FileTransferMode::Move {
        let unchanged = fs::read(&src.path)
            .ok()
            .is_some_and(|b| Some(hash_bytes(&b)) == src.hash);
        if !unchanged || fs::remove_file(&src.path).is_err() {
            warnings.push(format!(
                "« {} » n'a pas été supprimé (modifié entre-temps ou verrouillé)",
                file_name(&src.path)
            ));
        }
    }
    let src_assets = src.path.with_file_name(&old_dir);
    if wants_assets && fs::symlink_metadata(&src_assets).is_ok() {
        // Original encore là : il garde ses images (copie).
        let assets_mode =
            if mode == FileTransferMode::Move && fs::symlink_metadata(&src.path).is_err() {
                FileTransferMode::Move
            } else {
                FileTransferMode::Copy
            };
        transfer_assets(
            store,
            page_id,
            &final_name,
            &src_assets,
            &old_dir,
            assets_mode,
            &mut warnings,
        );
    }
    warnings.extend(store.take_warnings());
    Ok(Imported {
        page_id,
        title,
        warnings,
    })
}

/// `text` renvoie-t-il au dossier `dir/` (formes de [`rewrite_assets_links`],
/// et `%20` pour les espaces) ?
pub fn references_assets(text: &str, dir: &str) -> bool {
    let enc = link_segment(dir);
    let pct = enc.replace(' ', "%20");
    text.contains(&format!("{enc}/")) || text.contains(&format!("{pct}/"))
}

/// Reprend `src_assets` sous `<titre final>.assets` à la racine de l'espace
/// et réécrit les liens si le nom a changé. Erreurs : avertissements.
fn transfer_assets(
    store: &FsPageStore,
    page_id: Uuid,
    final_name: &str,
    src_assets: &Path,
    old_dir: &str,
    mode: FileTransferMode,
    warnings: &mut Vec<String>,
) {
    let root = store.root().to_path_buf();
    if let Err(e) = check_source_dir(src_assets, &root) {
        warnings.push(format!("images de « {old_dir} » non reprises : {e}"));
        return;
    }
    let wanted = format!(
        "{}{ASSETS_SUFFIX}",
        note_core::filename::file_name_to_title(final_name)
    );
    let new_dir = make_unique(&wanted, &names_in(&root), false);
    let dst = root.join(&new_dir);
    match transfer_dir(src_assets, &dst, mode) {
        Ok(w) => warnings.extend(w),
        Err(e) => {
            warnings.push(format!("images de « {old_dir} » non reprises : {e}"));
            return;
        }
    }
    if new_dir != old_dir {
        let rewritten = store.get_page(page_id).and_then(|page| {
            let text = rewrite_assets_links(&page.content, old_dir, &new_dir);
            if text != page.content {
                store.update_content(page_id, &text).map(|_| ())
            } else {
                Ok(())
            }
        });
        if let Err(e) = rewritten {
            warnings.push(format!(
                "liens vers « {old_dir} » non réécrits en « {new_dir} » : {e}"
            ));
        }
    }
    if let Err(e) = store.reload() {
        warnings.push(format!("arbre de l'espace non relu : {e}"));
    }
}

/// Copie temporaire `<nom>.md` d'un `.txt` à importer (supprimée au `Drop`).
struct Staging {
    dir: PathBuf,
    file: PathBuf,
}

impl Staging {
    fn new(src: &Path) -> AppResult<Self> {
        let dir = std::env::temp_dir()
            .join("NoteApp-files")
            .join(Uuid::new_v4().simple().to_string());
        fs::create_dir_all(&dir).map_err(|e| io_error(&dir, &e))?;
        let stem = src
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "Sans titre".to_string());
        let file = dir.join(format!("{stem}.md"));
        if let Err(e) = fs::copy(src, &file) {
            let _ = fs::remove_dir_all(&dir);
            return Err(io_error(src, &e));
        }
        Ok(Self { dir, file })
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Copie (ou déplace) le dossier `src` vers `dst` (qui ne doit pas exister).
/// Déplacer : `rename` direct, sinon copie puis suppression des fichiers
/// copiés et des dossiers vidés (jamais de suppression récursive aveugle).
/// Renvoie des avertissements (sources non supprimées).
fn transfer_dir(src: &Path, dst: &Path, mode: FileTransferMode) -> io::Result<Vec<String>> {
    if mode == FileTransferMode::Move && fs::rename(src, dst).is_ok() {
        return Ok(Vec::new());
    }
    let mut copied = Vec::new();
    copy_tree(src, dst, &mut copied)?;
    let mut warnings = Vec::new();
    if mode == FileTransferMode::Move {
        let mut kept = 0usize;
        for (from, _) in &copied {
            if fs::remove_file(from).is_err() {
                kept += 1;
            }
        }
        remove_empty_dirs(src);
        if kept > 0 {
            warnings.push(format!(
                "{kept} image(s) de « {} » laissée(s) en place",
                file_name(src)
            ));
        }
    }
    Ok(warnings)
}

fn copy_tree(src: &Path, dst: &Path, copied: &mut Vec<(PathBuf, PathBuf)>) -> io::Result<()> {
    fs::create_dir(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let to = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_tree(&entry.path(), &to, copied)?;
        } else if ty.is_file() {
            fs::copy(entry.path(), &to)?;
            copied.push((entry.path(), to));
        }
    }
    Ok(())
}

/// Supprime `dir` et ses sous-dossiers s'ils sont vides (de bas en haut).
fn remove_empty_dirs(dir: &Path) {
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                remove_empty_dirs(&e.path());
            }
        }
    }
    let _ = fs::remove_dir(dir);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_endings_are_detected_and_restored() {
        let d = decode_file(b"a\r\nb\r\nc");
        assert_eq!(d.text, "a\nb\nc");
        assert_eq!(d.line_ending, LineEnding::Crlf);
        assert_eq!(encode_file(&d.text, d.line_ending, d.bom), b"a\r\nb\r\nc");
        let d = decode_file(b"a\nb\n");
        assert_eq!(d.line_ending, LineEnding::Lf);
        assert_eq!(encode_file(&d.text, d.line_ending, d.bom), b"a\nb\n");
        // Majoritaire.
        assert_eq!(detect_line_ending("a\r\nb\r\nc\n"), LineEnding::Crlf);
        assert_eq!(detect_line_ending("a\nb\nc\r\n"), LineEnding::Lf);
    }

    #[test]
    fn bom_is_hidden_then_restored() {
        let d = decode_file(b"\xEF\xBB\xBFtitre\n");
        assert!(d.bom);
        assert_eq!(d.text, "titre\n");
        assert_eq!(
            encode_file(&d.text, d.line_ending, d.bom),
            b"\xEF\xBB\xBFtitre\n"
        );
    }

    #[test]
    fn invalid_utf8_and_utf16_are_read_only() {
        assert!(decode_file(b"caf\xE9").read_only.is_some());
        assert!(decode_file(b"\xFF\xFEa\0").read_only.is_some());
        assert!(decode_file("café".as_bytes()).read_only.is_none());
    }

    #[test]
    fn kinds_follow_the_extension() {
        assert_eq!(kind_of(Path::new("a.MD")), Some(FileKind::Markdown));
        assert_eq!(kind_of(Path::new("a.markdown")), Some(FileKind::Markdown));
        assert_eq!(kind_of(Path::new("a.txt")), Some(FileKind::Text));
        assert_eq!(kind_of(Path::new("a.exe")), None);
        assert_eq!(kind_of(Path::new("md")), None);
    }

    #[test]
    fn launch_paths_skip_options_and_missing_files() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("n.md"), "x").unwrap();
        let got = launch_paths(["--flag", "n.md", "absent.md", ""], Some(dir.path()));
        assert_eq!(got, vec![dir.path().join("n.md")]);
    }

    #[test]
    fn launch_paths_resolve_relative_paths_and_skip_other_kinds() {
        // Instance unique : arguments et dossier de lancement du 2e processus.
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("docs");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("a.txt"), "x").unwrap();
        fs::write(sub.join("note-app.exe"), "MZ").unwrap();
        fs::write(sub.join("b.pdf"), "%PDF").unwrap();
        let got = launch_paths(
            ["docs/a.txt", "docs/note-app.exe", "docs/b.pdf"],
            Some(dir.path()),
        );
        assert_eq!(got, vec![dir.path().join("docs/a.txt")]);
        // Rien d'ouvrable : démarrage normal.
        assert!(launch_paths(["docs/note-app.exe"], Some(dir.path())).is_empty());
    }

    #[test]
    fn assets_references_are_found_in_every_link_form() {
        assert!(references_assets(
            "![](<Ma note.assets/a.png>)",
            "Ma note.assets"
        ));
        assert!(references_assets(
            "![](Ma%20note.assets/a.png)",
            "Ma note.assets"
        ));
        assert!(!references_assets(
            "Ma note.assets sans barre",
            "Ma note.assets"
        ));
        assert!(!references_assets(
            "![](<Autre.assets/a.png>)",
            "Ma note.assets"
        ));
    }

    #[test]
    fn image_links_are_relative_and_escaped() {
        assert_eq!(
            relative_image_link("Ma note.assets", "Image collée 1.png"),
            "![Image collée 1.png](<Ma note.assets/Image collée 1.png>)"
        );
        assert_eq!(
            relative_image_link("50%.assets", "a#[b].png"),
            "![a#(b).png](<50%25.assets/a%23[b].png>)"
        );
    }

    #[test]
    fn asset_links_follow_a_renamed_folder() {
        let text = "![a](<Note.assets/a.png>) ![b](Note.assets/b.png) ![c](<./Note.assets/c.png>) [x](<Autre.assets/x.png>)";
        assert_eq!(
            rewrite_assets_links(text, "Note.assets", "Note (2).assets"),
            "![a](<Note (2).assets/a.png>) ![b](Note%20(2).assets/b.png) ![c](<./Note (2).assets/c.png>) [x](<Autre.assets/x.png>)"
        );
        let spaced = "![a](Ma%20note.assets/a.png)";
        assert_eq!(
            rewrite_assets_links(spaced, "Ma note.assets", "Ma note (2).assets"),
            "![a](Ma%20note%20(2).assets/a.png)"
        );
    }
}
