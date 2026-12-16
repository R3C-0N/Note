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
//! identique au texte connu. Modifications externes (§ 7) : empreinte du
//! fichier relue par [`FileSessions::poll`], sous le même verrou que les
//! écritures.
//!
//! Aucune dépendance à Tauri : la création des fenêtres est dans `lib.rs`.

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use note_core::filename::make_unique;
use note_core::fsutil::{TextEncoding, decode, is_vanished_error, replace_file};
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
/// (`-…`), ni chemin inexistant ; un chemin relatif est résolu depuis `cwd`.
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
        .filter(|p| p.is_file())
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
        let current = disk_state(&f.path, f.disk.as_ref()).map_err(|e| io_error(&f.path, &e))?;
        if !force {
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
        replace_file(&f.path, &bytes).map_err(|e| {
            if is_vanished_error(&e) {
                AppError::new(
                    ErrorKind::NotFound,
                    format!(
                        "dossier de « {} » introuvable : rien n'a été écrit",
                        file_name(&f.path)
                    ),
                )
            } else {
                AppError::from(e)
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
        Ok(FileSaveStatus::Saved)
    }

    /// Relit le fichier sur le disque (« Recharger », rechargement automatique).
    pub fn reload(&self, id: Uuid) -> AppResult<FileView> {
        let path = self.path_of(id)?;
        let loaded = load(&path)?;
        let mut files = lock(&self.files);
        let f = files
            .iter_mut()
            .find(|f| f.id == id)
            .ok_or_else(|| not_open(id))?;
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
    pub fn poll(&self) -> Vec<FileChanged> {
        let mut out = Vec::new();
        {
            let mut files = lock(&self.files);
            for f in files.iter_mut() {
                let Ok(current) = disk_state(&f.path, f.disk.as_ref()) else {
                    continue;
                };
                match current {
                    None => {
                        if f.reported != Reported::Missing {
                            f.reported = Reported::Missing;
                            out.push(FileChanged {
                                file_id: f.id,
                                kind: FileChangeKind::Removed,
                            });
                        }
                    }
                    Some(c) if f.disk.is_some_and(|k| k.hash == c.hash) => {
                        // Même contenu (date touchée, ou retour à l'état connu).
                        f.disk = Some(c);
                        f.reported = Reported::Nothing;
                    }
                    Some(c) => {
                        if f.reported != Reported::Changed(c.hash) {
                            f.reported = Reported::Changed(c.hash);
                            out.push(FileChanged {
                                file_id: f.id,
                                kind: FileChangeKind::Modified,
                            });
                        }
                    }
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

    /// Source d'une passerelle (§ 11) : fichier ouvert, pas en lecture seule
    /// (l'import refuserait un encodage non reconnu).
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
        if let Some(reason) = &f.read_only
            && f.kind == FileKind::Text
        {
            return Err(AppError::new(ErrorKind::UnsafeWrite, reason.clone()));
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

/// Importe `src` à la racine de l'espace de `store` (§ 11), avec son dossier
/// `<nom>.assets/` s'il existe. `.md` : [`FsPageStore::import`] (entête
/// complété, encodage gardé, Déplacer = copie vérifiée puis suppression de
/// la source) ; `.txt` / `.markdown` : copie temporaire `<nom>.md` importée,
/// puis l'original supprimé (Déplacer) s'il n'a pas changé.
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
    // Images `<nom>.assets/`.
    let old_dir = assets_dir_name(&src.path);
    let src_assets = src.path.with_file_name(&old_dir);
    if src_assets.is_dir() {
        let root = store.root().to_path_buf();
        let wanted = format!(
            "{}{ASSETS_SUFFIX}",
            note_core::filename::file_name_to_title(&final_name)
        );
        let new_dir = make_unique(&wanted, &names_in(&root), false);
        let dst = root.join(&new_dir);
        match transfer_dir(&src_assets, &dst, mode) {
            Ok(w) => warnings.extend(w),
            Err(e) => warnings.push(format!("images de « {old_dir} » non reprises : {e}")),
        }
        if new_dir != old_dir && dst.is_dir() {
            let page = store.get_page(page_id)?;
            let rewritten = rewrite_assets_links(&page.content, &old_dir, &new_dir);
            if rewritten != page.content {
                store.update_content(page_id, &rewritten)?;
            }
        }
        store.reload()?;
    }
    warnings.extend(store.take_warnings());
    Ok(Imported {
        page_id,
        title,
        warnings,
    })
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
