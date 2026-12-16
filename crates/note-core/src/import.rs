//! Import de fichiers déposés depuis l'Explorateur (lot 3) : types du rapport,
//! validation des sources et copie par blocs annulable.
//!
//! L'orchestration (placement dans l'arbre, cache, `index.json`,
//! `attachments.json`) est dans [`crate::store::FsPageStore::import`]. Règles :
//! `src-tauri/README.md`, « Import de fichiers depuis l'Explorateur »
//! (décisions de base, 9, 10, 14, 18, 19, 22, 23, 25, 26).

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::SystemTime;

use uuid::Uuid;

use crate::attachment::{has_reserved_attributes, is_hidden_dir_name, is_hidden_file_name};
use crate::error::{CoreError, IoContext, Result};
use crate::filename::INDEX_FILE;
use crate::fsutil::TMP_PREFIX;

/// Taille d'un bloc de copie : l'annulation est testée entre deux blocs.
pub const CHUNK_SIZE: usize = 1024 * 1024;

/// Avertissement d'un élément importé dont la source n'a pas été supprimée
/// (Maj : source verrouillée, ouverte en écriture ailleurs, modifiée, en
/// lecture seule, copie non vérifiée, import annulé ou arrêté). Texte fixe : le front regroupe les avertissements par texte.
pub const WARN_SOURCE_KEPT: &str = "source non supprimée";

/// Copie (défaut) ou déplacement (Maj enfoncée au relâché).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportMode {
    Copy,
    /// Copie vérifiée puis suppression de la source, fichier par fichier
    /// (`rename` direct sur un même volume). Jamais de `remove_dir_all`.
    Move,
}

/// Où importer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportDest {
    /// Dépôt dans l'arbre : sous `parent` (`None` = racine), à la position
    /// `index` parmi les frères, dans l'ordre du dépôt.
    Tree { parent: Option<Uuid>, index: usize },
    /// Dépôt sur l'éditeur de `page` : fichiers dans le dossier de son `.md`
    /// réel (page-dossier : dans son dossier), en dernier parmi les frères ; le
    /// rapport porte les liens à insérer (ordre du dépôt).
    Beside { page: Uuid },
}

/// Contrôle d'un import : drapeau d'annulation (testé entre deux blocs et
/// entre deux fichiers) et rappel de progression `(fichier, octets copiés, total)`.
pub struct ImportControl<'a> {
    pub cancel: &'a AtomicBool,
    pub progress: &'a dyn Fn(&str, u64, u64),
}

impl ImportControl<'_> {
    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }
}

/// Nature d'un élément importé.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportedKind {
    Page,
    Attachment,
    Folder,
}

/// Élément importé (pages et pièces jointes des dossiers déposés comprises).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportedItem {
    pub id: Uuid,
    /// Nom final (après suffixe de collision), sans le chemin.
    pub name: String,
    pub kind: ImportedKind,
    /// Ex. [`WARN_SOURCE_KEPT`].
    pub warning: Option<String>,
    /// Hachage du contenu écrit ([`crate::paste::ContentHasher`]), calculé
    /// pendant la copie : empreinte d'annulation sans relire le fichier.
    /// `None` : non calculé (page, dossier, déplacement par renommage).
    pub content_hash: Option<u64>,
}

/// Élément non importé. `name` = nom source (chemin depuis l'élément déposé
/// pour le contenu d'un dossier, ex. `Photos/a.png`).
#[derive(Debug)]
pub struct ImportFailure {
    pub name: String,
    pub error: CoreError,
}

/// Rapport d'un import : chaque fichier à part (décision 18), jamais de
/// rollback global. Annulé : `cancelled`, fichiers non traités absents.
#[derive(Debug, Default)]
pub struct ImportReport {
    pub imported: Vec<ImportedItem>,
    pub failed: Vec<ImportFailure>,
    pub cancelled: bool,
    /// [`ImportDest::Beside`] seulement : un lien par élément déposé importé,
    /// dans l'ordre du dépôt (`![nom](<chemin>)` pour une image, `[nom](<chemin>)`
    /// sinon, `[[Titre]]` pour une page).
    pub links: Vec<String>,
    /// Ids des éléments **de premier niveau** qui ont reçu un lien, dans
    /// l'ordre de `links` (même longueur) : jamais le contenu d'un dossier.
    pub linked: Vec<Uuid>,
}

/// Nature d'une source à importer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SourceKind {
    Page,
    Attachment,
    Dir,
}

/// Nom affiché d'une source (dernier composant).
pub(crate) fn source_name(path: &Path) -> String {
    path.file_name().map_or_else(
        || path.to_string_lossy().into_owned(),
        |n| n.to_string_lossy().into_owned(),
    )
}

pub(crate) fn is_md_name(name: &str) -> bool {
    let n = name.trim_end_matches(['.', ' ']);
    n.len() > 3 && n.is_char_boundary(n.len() - 3) && n[n.len() - 3..].eq_ignore_ascii_case(".md")
}

fn refused(msg: impl Into<String>) -> CoreError {
    CoreError::InvalidImport(msg.into())
}

/// Composants comparés sans casse sous Windows (chemins canonisés).
fn comps(p: &Path) -> Vec<String> {
    p.components()
        .map(|c| {
            let s = c.as_os_str().to_string_lossy();
            if cfg!(windows) {
                s.to_lowercase()
            } else {
                s.into_owned()
            }
        })
        .collect()
}

/// `true` si `child` est `parent` ou se trouve dessous (par composants).
pub(crate) fn path_within(child: &Path, parent: &Path) -> bool {
    let (c, p) = (comps(child), comps(parent));
    c.len() >= p.len() && c[..p.len()] == p[..]
}

/// Dossier `path` à recopier dans le workspace de racine `root` (pas
/// forcément canonisée) : mêmes refus que [`check_top_source`] (lien
/// symbolique ou jonction, workspace lui-même, dossier qui le contient ou
/// déjà dedans, nom réservé), et `path` doit être un dossier. Utilisé par le
/// mode fichier simple (dossier `<nom>.assets/` qui suit une page).
pub fn check_source_dir(path: &Path, root: &Path) -> Result<()> {
    let root = fs::canonicalize(root).at(root)?;
    match check_top_source(path, &root)? {
        SourceKind::Dir => Ok(()),
        _ => Err(refused(format!(
            "« {} » n'est pas un dossier",
            source_name(path)
        ))),
    }
}

/// Valide une source **déposée directement** (décisions « Relecture », 25, 26) :
/// lien symbolique ou jonction, workspace lui-même, dossier qui le contient,
/// élément déjà dedans, nom réservé : refusés (`InvalidImport`). `root` est la
/// racine **canonisée** du workspace.
pub(crate) fn check_top_source(path: &Path, root: &Path) -> Result<SourceKind> {
    let name = source_name(path);
    let md = fs::symlink_metadata(path).at(path)?;
    if md.file_type().is_symlink() {
        return Err(refused(format!(
            "« {name} » : lien symbolique ou jonction, jamais suivi"
        )));
    }
    let canon = fs::canonicalize(path).at(path)?;
    if path_within(&canon, root) {
        return Err(refused(if comps(&canon) == comps(root) {
            format!("« {name} » est le workspace lui-même")
        } else {
            format!("« {name} » est déjà dans le workspace : utiliser le glisser de l'arbre")
        }));
    }
    if path_within(root, &canon) {
        return Err(refused(format!("« {name} » contient le workspace")));
    }
    if md.is_dir() {
        if is_hidden_dir_name(&name) {
            return Err(refused(format!(
                "« {name} » : nom réservé, il serait masqué"
            )));
        }
        return Ok(SourceKind::Dir);
    }
    if !md.is_file() {
        return Err(refused(format!(
            "« {name} » n'est ni un fichier ni un dossier"
        )));
    }
    if is_hidden_file_name(&name) || has_reserved_attributes(&md) {
        return Err(refused(format!(
            "« {name} » : nom réservé ou fichier caché / système, il serait masqué"
        )));
    }
    Ok(if is_md_name(&name) {
        SourceKind::Page
    } else {
        SourceKind::Attachment
    })
}

/// Élément d'un dossier déposé : `None` = ignoré sans bruit (noms réservés,
/// dossiers techniques, fichiers cachés ou système, `_index.md` repris par le
/// dossier lui-même) ; lien symbolique ou jonction refusé.
pub(crate) fn classify_child(path: &Path, name: &str) -> Option<Result<SourceKind>> {
    let md = match fs::symlink_metadata(path).at(path) {
        Ok(md) => md,
        Err(e) => return Some(Err(e)),
    };
    if md.file_type().is_symlink() {
        return Some(Err(refused(format!(
            "« {name} » : lien symbolique ou jonction, jamais suivi"
        ))));
    }
    if md.is_dir() {
        return (!is_hidden_dir_name(name)).then_some(Ok(SourceKind::Dir));
    }
    if !md.is_file()
        || is_hidden_file_name(name)
        || has_reserved_attributes(&md)
        || name.eq_ignore_ascii_case(INDEX_FILE)
    {
        return None;
    }
    Some(Ok(if is_md_name(name) {
        SourceKind::Page
    } else {
        SourceKind::Attachment
    }))
}

/// `_index.md` (casse indifférente) d'un dossier source : fichier ordinaire seulement.
pub(crate) fn find_index_file(dir: &Path) -> Option<PathBuf> {
    fs::read_dir(dir).ok()?.flatten().find_map(|e| {
        let name = e.file_name().to_string_lossy().into_owned();
        let md = fs::symlink_metadata(e.path()).ok()?;
        (name.eq_ignore_ascii_case(INDEX_FILE) && md.is_file() && !md.file_type().is_symlink())
            .then(|| e.path())
    })
}

/// Empreinte d'une source : taille et date de modification.
type Stamp = (u64, Option<SystemTime>);

fn stamp(md: &fs::Metadata) -> Stamp {
    (md.len(), md.modified().ok())
}

/// Source ouverte pour l'import, gardée ouverte jusqu'à sa suppression (Maj).
///
/// Windows, Maj : ouverte **sans partage d'écriture** (`FILE_SHARE_READ |
/// FILE_SHARE_DELETE`) et avec le droit `DELETE` : personne ne peut l'écrire
/// entre le début de la copie et la suppression, qui se fait par ce handle
/// (le fichier supprimé est celui qui a été copié, même si un autre a pris sa
/// place sous le même nom). Si elle est déjà ouverte en écriture ailleurs,
/// elle est lue en partage et **jamais supprimée** ([`WARN_SOURCE_KEPT`]).
/// Ailleurs que sous Windows : pas de verrou, seule la revérification de
/// l'empreinte (taille, date, inode) protège la suppression.
pub(crate) struct HeldSource {
    file: fs::File,
    /// `false` : source lue en partage (ouverte en écriture ailleurs), à garder.
    may_remove: bool,
    /// Empreinte à l'ouverture, revérifiée avant la suppression.
    stamp: Stamp,
}

impl HeldSource {
    /// Ouvre `path` ; `for_move` : tente l'ouverture exclusive décrite plus haut.
    pub(crate) fn open(path: &Path, for_move: bool) -> Result<Self> {
        #[cfg(windows)]
        if for_move {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Foundation::GENERIC_READ;
            use windows_sys::Win32::Storage::FileSystem::{
                DELETE, FILE_SHARE_DELETE, FILE_SHARE_READ,
            };
            if let Ok(file) = fs::OpenOptions::new()
                .access_mode(GENERIC_READ | DELETE)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
                .open(path)
            {
                return Self::with(file, true, path);
            }
        }
        let file = fs::File::open(path).at(path)?;
        Self::with(file, cfg!(not(windows)) && for_move, path)
    }

    fn with(file: fs::File, may_remove: bool, path: &Path) -> Result<Self> {
        let md = file.metadata().at(path)?;
        Ok(Self {
            stamp: stamp(&md),
            file,
            may_remove,
        })
    }

    pub(crate) fn len(&self) -> u64 {
        self.stamp.0
    }

    /// Lit toute la source (une page `.md`).
    pub(crate) fn read_all(&self, path: &Path) -> Result<Vec<u8>> {
        let mut out = Vec::with_capacity(usize::try_from(self.len()).unwrap_or(0));
        (&self.file).read_to_end(&mut out).at(path)?;
        Ok(out)
    }

    /// `true` si la source n'a pas changé depuis l'ouverture (taille et date ;
    /// hors Windows : même fichier sous ce nom, même taille, même date).
    pub(crate) fn unchanged(&self, path: &Path) -> bool {
        #[cfg(windows)]
        {
            // Le handle désigne le fichier copié, quel que soit son nom actuel.
            let _ = path;
            self.file.metadata().is_ok_and(|m| stamp(&m) == self.stamp)
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::MetadataExt;
            match (fs::symlink_metadata(path), self.file.metadata()) {
                (Ok(now), Ok(held)) => {
                    now.dev() == held.dev()
                        && now.ino() == held.ino()
                        && stamp(&now) == self.stamp
                        && stamp(&held) == self.stamp
                }
                _ => false,
            }
        }
    }

    /// Supprime la source, seulement si elle peut l'être et n'a pas changé
    /// depuis l'ouverture. `false` : source gardée.
    pub(crate) fn remove(self, path: &Path) -> bool {
        if !self.may_remove || !self.unchanged(path) {
            return false;
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_DISPOSITION_INFO, FileDispositionInfo, SetFileInformationByHandle,
            };
            let info = FILE_DISPOSITION_INFO { DeleteFile: true };
            // SAFETY : handle ouvert (droit `DELETE`) possédé par `self.file`,
            // structure valide pendant l'appel, taille exacte.
            let ok = unsafe {
                SetFileInformationByHandle(
                    self.file.as_raw_handle(),
                    FileDispositionInfo,
                    std::ptr::from_ref(&info).cast(),
                    u32::try_from(std::mem::size_of::<FILE_DISPOSITION_INFO>()).unwrap_or(u32::MAX),
                )
            };
            // Effacé à la fermeture du handle (fin de `self`, ici).
            ok != 0
        }
        #[cfg(not(windows))]
        {
            fs::remove_file(path).is_ok()
        }
    }
}

/// Renomme `from` en `to` **sans jamais remplacer** une cible existante
/// (`fs::rename` remplace sous Windows) ni copier d'un volume à l'autre.
/// Cible existante : `ErrorKind::AlreadyExists` ; autre volume : erreur.
pub(crate) fn rename_no_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
        let wide = |p: &Path| {
            p.as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect::<Vec<u16>>()
        };
        let (f, t) = (wide(from), wide(to));
        // SAFETY : chaînes UTF-16 terminées par 0, vivantes pendant l'appel.
        // Drapeaux 0 : ni MOVEFILE_REPLACE_EXISTING ni MOVEFILE_COPY_ALLOWED.
        if unsafe { MoveFileExW(f.as_ptr(), t.as_ptr(), 0) } != 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        // ERROR_FILE_EXISTS (80) / ERROR_ALREADY_EXISTS (183).
        if matches!(err.raw_os_error(), Some(80 | 183)) {
            return Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, err));
        }
        Err(err)
    }
    #[cfg(not(windows))]
    {
        // `link` échoue si la cible existe : jamais de remplacement.
        fs::hard_link(from, to)?;
        if let Err(e) = fs::remove_file(from) {
            let _ = fs::remove_file(to);
            return Err(e);
        }
        Ok(())
    }
}

/// Fichier importé par `rename` : l'attribut lecture seule venu de la source
/// est retiré de la copie (sinon l'app ne pourrait plus la supprimer). Sans
/// effet hors Windows (droits Unix gardés).
pub(crate) fn clear_readonly(path: &Path) {
    #[cfg(windows)]
    if let Ok(md) = fs::metadata(path)
        && md.permissions().readonly()
    {
        let mut perms = md.permissions();
        // Windows : seul l'attribut lecture seule change (pas de droits Unix).
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        let _ = fs::set_permissions(path, perms);
    }
    #[cfg(not(windows))]
    let _ = path;
}

/// Résultat de [`copy_chunked`].
#[derive(Debug)]
pub(crate) enum Copied {
    /// Temporaire complet (`TMP_PREFIX`, ignoré du scanner et du watcher), à renommer.
    Done { tmp: PathBuf, len: u64, hash: u64 },
    /// Annulé entre deux blocs : le temporaire est déjà supprimé.
    Cancelled,
}

/// Lit jusqu'à remplir `buf` (ou la fin du fichier).
fn read_full(mut input: &fs::File, buf: &mut [u8], path: &Path) -> Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match input.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e).at(path),
        }
    }
    Ok(n)
}

/// Temporaire supprimé s'il n'est pas rendu (erreur, annulation, panique).
struct TmpGuard(Option<PathBuf>);

impl Drop for TmpGuard {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = fs::remove_file(p);
        }
    }
}

/// Écrit `data` (image collée sans chemin) dans un temporaire neuf de `dir`
/// (`TMP_PREFIX`, ignoré du scanner et du watcher), `sync_all`, taille écrite
/// vérifiée. Sur échec ou panique, aucun temporaire ne reste.
pub(crate) fn write_tmp_bytes(dir: &Path, data: &[u8]) -> Result<PathBuf> {
    let tmp = dir.join(format!("{TMP_PREFIX}{}.tmp", Uuid::new_v4().simple()));
    let mut out = fs::File::create_new(&tmp).at(&tmp)?;
    let mut guard = TmpGuard(Some(tmp.clone()));
    out.write_all(data).at(&tmp)?;
    out.sync_all().at(&tmp)?;
    let written = out.metadata().map(|m| m.len()).ok();
    drop(out);
    if written != Some(data.len() as u64) {
        return Err(CoreError::Io {
            path: tmp,
            source: std::io::Error::other("écriture incomplète de l'image collée"),
        });
    }
    guard.0 = None;
    Ok(tmp)
}

/// Copie la source ouverte `src` (chemin `src_path`) dans un temporaire de
/// `dir` par blocs de [`CHUNK_SIZE`] : annulation testée avant chaque bloc,
/// progression après chaque bloc, `sync_all`, puis vérification (écrit = lu =
/// taille à l'ouverture, source inchangée : taille et date). Sur échec,
/// annulation ou panique, aucun temporaire ne reste.
pub(crate) fn copy_chunked(
    src: &HeldSource,
    src_path: &Path,
    dir: &Path,
    label: &str,
    ctl: &ImportControl<'_>,
) -> Result<Copied> {
    let total = src.len();
    let tmp = dir.join(format!("{TMP_PREFIX}{}.tmp", Uuid::new_v4().simple()));
    let mut out = fs::File::create_new(&tmp).at(&tmp)?;
    let mut guard = TmpGuard(Some(tmp.clone()));
    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut done = 0u64;
    let mut hasher = crate::paste::ContentHasher::default();
    (ctl.progress)(label, 0, total);
    loop {
        if ctl.is_cancelled() {
            return Ok(Copied::Cancelled);
        }
        let n = read_full(&src.file, &mut buf, src_path)?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n]).at(&tmp)?;
        hasher.update(&buf[..n]);
        done += n as u64;
        (ctl.progress)(label, done, total.max(done));
    }
    out.sync_all().at(&tmp)?;
    // Par le handle : le temporaire a pu suivre son dossier (renommé) ou
    // disparaître avec lui ; c'est à l'appelant d'en juger.
    let written = out.metadata().map(|m| m.len()).ok();
    drop(out);
    if written == Some(done) && done == total && src.unchanged(src_path) {
        guard.0 = None;
        return Ok(Copied::Done {
            tmp,
            len: done,
            hash: hasher.finish(),
        });
    }
    Err(CoreError::Io {
        path: src_path.to_path_buf(),
        source: std::io::Error::other(
            "source modifiée pendant la copie (taille ou date différente) : copie abandonnée",
        ),
    })
}

/// Lien Markdown inséré pour une pièce jointe posée dans le dossier du `.md` de
/// la page (chemin relatif = son nom) : destination toujours entre `<…>`
/// (`%xx` seulement pour `%` et `#`, ambigus ; jamais `%20`), `!` pour une image. Les crochets
/// du texte deviennent des parenthèses (un `]` fermerait le texte du lien).
pub(crate) fn attachment_link(name: &str) -> String {
    let text = name.replace('[', "(").replace(']', ")");
    // `%` d'abord : le `%` des séquences produites n'est pas ré-encodé.
    let dest = name.replace('%', "%25").replace('#', "%23");
    let bang = if crate::attachment::is_image(name) {
        "!"
    } else {
        ""
    };
    format!("{bang}[{text}](<{dest}>)")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn within_by_components() {
        assert!(path_within(Path::new("/a/b/c"), Path::new("/a/b")));
        assert!(path_within(Path::new("/a/b"), Path::new("/a/b")));
        assert!(!path_within(Path::new("/a/bc"), Path::new("/a/b")));
        assert!(!path_within(Path::new("/a"), Path::new("/a/b")));
    }

    #[test]
    fn md_names() {
        assert!(is_md_name("a.md") && is_md_name("A.MD") && is_md_name("_index.md"));
        assert!(!is_md_name(".md") && !is_md_name("a.mdx") && !is_md_name("md"));
    }

    #[test]
    fn links_for_attachments() {
        assert_eq!(attachment_link("a b.png"), "![a b.png](<a b.png>)");
        assert_eq!(
            attachment_link("rapport.pdf"),
            "[rapport.pdf](<rapport.pdf>)"
        );
        assert_eq!(attachment_link("x [1].txt"), "[x (1).txt](<x [1].txt>)");
        assert_eq!(
            attachment_link("50% #2.txt"),
            "[50% #2.txt](<50%25 %232.txt>)"
        );
        for name in ["a b.png", "x [1].txt", "50% #2.txt", "(p).pdf"] {
            let l = crate::links::parse_links(&attachment_link(name));
            assert_eq!(l.len(), 1, "{name}");
            assert_eq!(l[0].target_text, name);
            assert_eq!(l[0].kind, crate::links::LinkKind::Attachment);
        }
    }
}
