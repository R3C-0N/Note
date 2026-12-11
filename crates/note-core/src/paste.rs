//! Collage d'une image sans chemin (capture d'écran, « Copier l'image »…) et
//! annulation d'un collage ou d'un dépôt sur l'éditeur (décisions du
//! 27/11/2026, section 8, `docs/decisions-2026-11-27.md`).
//!
//! - **Format** : jamais pris du nom ni du type MIME annoncé par la page ; la
//!   signature des octets choisit l'extension, dans une **liste fermée**
//!   ([`sniff_image`]). SVG refusé (texte actif).
//! - **Nom** : « Image collée AAAA-MM-JJ HH-MM-SS.<ext> » ([`pasted_image_name`]),
//!   suffixe « (2) » en cas de doublon (règle de l'import).
//! - **Taille** : au plus [`MAX_PASTE_BYTES`].
//! - **Annulation** : le fichier créé n'est jamais supprimé à l'annulation, il
//!   est **mis de côté** dans `.note/paste-undo/<jeton>/` (renommage dans le
//!   même volume, dossier masqué), seulement s'il est inchangé ([`FileStamp`]).
//!   Rétablir le remet en place. La purge ([`purge_paste_stash`]) passe par
//!   une fonction fournie par l'appelant (corbeille Windows dans l'app).

use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::Hasher;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use chrono::NaiveDateTime;
use uuid::Uuid;

use crate::dotnote;

/// Taille maximale d'une image collée sans chemin (256 Mio).
pub const MAX_PASTE_BYTES: u64 = 256 * 1024 * 1024;

/// Au-delà, le front doit avoir demandé confirmation (50 Mio).
pub const CONFIRM_PASTE_BYTES: u64 = 50 * 1024 * 1024;

/// Sous-dossier de `.note/` où sont mis de côté les fichiers d'un collage annulé.
pub const PASTE_UNDO_DIR: &str = "paste-undo";

/// Au-delà de cette taille, l'empreinte d'un fichier se limite à sa taille et
/// sa date (pas de relecture complète d'un gros fichier déposé).
pub const STAMP_HASH_LIMIT: u64 = MAX_PASTE_BYTES;

/// Formats d'image acceptés pour un contenu collé sans chemin.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageKind {
    Png,
    Jpeg,
    Gif,
    Webp,
    Bmp,
    Avif,
}

impl ImageKind {
    /// Extension du fichier écrit (minuscules, sans point).
    pub fn ext(self) -> &'static str {
        match self {
            ImageKind::Png => "png",
            ImageKind::Jpeg => "jpg",
            ImageKind::Gif => "gif",
            ImageKind::Webp => "webp",
            ImageKind::Bmp => "bmp",
            ImageKind::Avif => "avif",
        }
    }
}

/// Format d'après la signature des octets ; `None` si elle n'est pas dans la
/// liste fermée (SVG, HTML, exécutable, texte… compris).
pub fn sniff_image(data: &[u8]) -> Option<ImageKind> {
    if data.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some(ImageKind::Png);
    }
    if data.len() >= 4 && data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some(ImageKind::Jpeg);
    }
    if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        return Some(ImageKind::Gif);
    }
    if data.len() >= 16 && data.starts_with(b"RIFF") && &data[8..12] == b"WEBP" {
        return Some(ImageKind::Webp);
    }
    // BMP : « BM » seul est trop faible ; taille d'en-tête DIB connue en plus.
    if data.len() >= 26 && data.starts_with(b"BM") {
        let dib = u32::from_le_bytes([data[14], data[15], data[16], data[17]]);
        if matches!(dib, 12 | 40 | 52 | 56 | 64 | 108 | 124) {
            return Some(ImageKind::Bmp);
        }
    }
    if is_avif(data) {
        return Some(ImageKind::Avif);
    }
    None
}

/// AVIF : boîte `ftyp` dont la marque majeure **ou** une marque compatible est
/// `avif` / `avis` (encodeurs qui écrivent `mif1` / `msf1` en marque majeure).
fn is_avif(data: &[u8]) -> bool {
    if data.len() < 16 || &data[4..8] != b"ftyp" {
        return false;
    }
    let size = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as usize;
    let end = size.clamp(16, 256).min(data.len());
    let is_brand = |b: &[u8]| b == b"avif" || b == b"avis";
    // Marque majeure (8..12), version mineure (12..16), marques compatibles ensuite.
    is_brand(&data[8..12]) || data[16..end].chunks_exact(4).any(is_brand)
}

/// « Image collée AAAA-MM-JJ HH-MM-SS.<ext> » (heure locale fournie par l'appelant).
pub fn pasted_image_name(at: NaiveDateTime, kind: ImageKind) -> String {
    format!(
        "Image collée {}.{}",
        at.format("%Y-%m-%d %H-%M-%S"),
        kind.ext()
    )
}

/// Hachage du contenu d'un fichier, calculé par morceaux (copie par blocs,
/// relecture, octets collés) : même résultat quel que soit le découpage
/// (SipHash de la bibliothèque standard, clés fixes : détecte une
/// modification, ne prétend pas résister à une falsification volontaire).
#[derive(Debug, Clone, Default)]
pub struct ContentHasher {
    h: DefaultHasher,
    total: u64,
}

impl ContentHasher {
    pub fn update(&mut self, bytes: &[u8]) {
        self.h.write(bytes);
        self.total += bytes.len() as u64;
    }

    pub fn finish(mut self) -> u64 {
        self.h.write_u64(self.total);
        self.h.finish()
    }
}

/// Hachage de `data` (même valeur que [`file_stamp`] sur un fichier de ce contenu).
pub fn hash_bytes(data: &[u8]) -> u64 {
    let mut h = ContentHasher::default();
    h.update(data);
    h.finish()
}

/// Empreinte d'un fichier créé par un collage ou un dépôt : taille, date de
/// modification et, jusqu'à [`STAMP_HASH_LIMIT`], hachage du contenu
/// ([`ContentHasher`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileStamp {
    pub len: u64,
    pub modified: Option<SystemTime>,
    pub hash: Option<u64>,
}

impl FileStamp {
    /// Contrôle rapide (sans relire le contenu) : même taille, même date.
    pub fn quick_eq(&self, other: &FileStamp) -> bool {
        self.len == other.len && self.modified == other.modified
    }
}

/// Taille et date de `path` (fichier ordinaire seulement), sans hachage.
pub fn quick_stamp(path: &Path) -> std::io::Result<FileStamp> {
    let md = fs::metadata(path)?;
    if !md.is_file() {
        return Err(std::io::Error::other("ce n'est pas un fichier"));
    }
    Ok(FileStamp {
        len: md.len(),
        modified: md.modified().ok(),
        hash: None,
    })
}

/// Empreinte de `path` : [`quick_stamp`], plus le hachage du contenu si la
/// taille ne dépasse pas [`STAMP_HASH_LIMIT`].
pub fn file_stamp(path: &Path) -> std::io::Result<FileStamp> {
    let mut stamp = quick_stamp(path)?;
    if stamp.len <= STAMP_HASH_LIMIT {
        let mut f = fs::File::open(path)?;
        let mut h = ContentHasher::default();
        let mut buf = vec![0u8; 1024 * 1024];
        loop {
            let n = match f.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            };
            h.update(&buf[..n]);
        }
        stamp.hash = Some(h.finish());
    }
    Ok(stamp)
}

/// Empreinte complète de `path` comparée à `expected` : taille et date, puis
/// contenu si `expected` porte un hachage (relu seulement dans ce cas).
pub fn stamp_matches(path: &Path, expected: &FileStamp) -> bool {
    match quick_stamp(path) {
        Ok(q) if q.quick_eq(expected) => match expected.hash {
            None => true,
            Some(_) => file_stamp(path).is_ok_and(|s| s.hash == expected.hash),
        },
        _ => false,
    }
}

/// Dossier des fichiers mis de côté : `<racine>/.note/paste-undo`.
pub fn paste_stash_dir(root: &Path) -> PathBuf {
    dotnote::note_dir(root).join(PASTE_UNDO_DIR)
}

/// Dossier d'un collage mis de côté : `<racine>/.note/paste-undo/<jeton>`.
pub fn paste_token_dir(root: &Path, token: Uuid) -> PathBuf {
    paste_stash_dir(root).join(token.simple().to_string())
}

/// Marqueur **positif** d'un dossier de jeton purgeable :
/// `<racine>/.note/paste-undo/<jeton>.ok`, posé **seulement** après la
/// vérification complète d'une mise de côté (contenu identique à celui du
/// collage). Il est placé **à côté** du dossier du jeton, jamais dedans : aucun
/// fichier de l'utilisateur ne peut porter ce nom ni le remplacer.
///
/// Sans lui, un dossier n'est **jamais** purgé : fichier modifié pendant
/// l'annulation et impossible à remettre en place, arrêt brutal entre le
/// renommage et la vérification, ou échec d'écriture du marqueur. Ce choix
/// (purger seulement ce qui est confirmé, plutôt que tout ce qui ne porte pas
/// de marqueur négatif) fait qu'**aucune** défaillance ne mène à une purge.
pub fn paste_confirm_marker(root: &Path, token: Uuid) -> PathBuf {
    paste_stash_dir(root).join(format!("{}.ok", token.simple()))
}

/// Pose le marqueur positif de `token` (voir [`paste_confirm_marker`]).
pub fn mark_confirmed(root: &Path, token: Uuid) -> std::io::Result<()> {
    fs::write(paste_confirm_marker(root, token), b"")
}

/// Explication laissée à côté d'un dossier jamais purgé (au mieux) :
/// `<racine>/.note/paste-undo/<jeton>.A-GARDER.txt`.
pub fn paste_keep_note(root: &Path, token: Uuid) -> PathBuf {
    paste_stash_dir(root).join(format!("{}.A-GARDER.txt", token.simple()))
}

/// Écrit [`paste_keep_note`] (texte explicatif ; sans effet sur la purge).
pub fn write_keep_note(root: &Path, token: Uuid, what: &str) -> std::io::Result<()> {
    fs::write(
        paste_keep_note(root, token),
        format!(
            "NoteApp n'a pas pu remettre « {what} » à sa place après l'annulation d'un collage (fichier modifié pendant l'annulation).\r\nIl se trouve dans le dossier {} à côté de ce fichier. Ce dossier n'est jamais purgé automatiquement : déplacez le fichier où vous voulez, puis supprimez ce dossier et ce fichier.\r\n",
            token.simple()
        ),
    )
}

/// Purge les fichiers mis de côté du jeton `token` (`None` : tous) **dont le
/// dossier porte le marqueur positif** ([`paste_confirm_marker`]) : chaque
/// fichier passe par `discard` (corbeille dans l'app) ; le dossier vide puis le
/// marqueur sont retirés. Tout autre dossier est laissé tel quel. Renvoie les
/// erreurs (fichiers gardés, à retenter plus tard), sans s'arrêter à la première.
pub fn purge_paste_stash(
    root: &Path,
    token: Option<Uuid>,
    discard: &dyn Fn(&Path) -> std::io::Result<()>,
) -> Vec<String> {
    let base = paste_stash_dir(root);
    let tokens: Vec<Uuid> = match token {
        Some(t) => vec![t],
        None => match fs::read_dir(&base) {
            Ok(rd) => rd
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .filter_map(|e| Uuid::try_parse(&e.file_name().to_string_lossy()).ok())
                .collect(),
            Err(_) => return Vec::new(),
        },
    };
    let mut errors = Vec::new();
    for t in tokens {
        let dir = paste_token_dir(root, t);
        let marker = paste_confirm_marker(root, t);
        let Ok(meta) = fs::symlink_metadata(&dir) else {
            continue;
        };
        if !meta.is_dir() || !marker.is_file() {
            // Non confirmé (ou pas un dossier de l'app) : jamais purgé.
            continue;
        }
        if let Ok(rd) = fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                if let Err(err) = discard(&p) {
                    errors.push(format!("{} : {err}", p.display()));
                }
            }
        }
        if fs::remove_dir(&dir).is_ok() {
            let _ = fs::remove_file(&marker);
        }
    }
    if token.is_none() {
        let _ = fs::remove_dir(&base);
    }
    errors
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniff_closed_list() {
        assert_eq!(
            sniff_image(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0]),
            Some(ImageKind::Png)
        );
        assert_eq!(
            sniff_image(&[0xFF, 0xD8, 0xFF, 0xE0, 0]),
            Some(ImageKind::Jpeg)
        );
        assert_eq!(sniff_image(b"GIF89a....."), Some(ImageKind::Gif));
        let mut webp = b"RIFF\0\0\0\0WEBPVP8 ".to_vec();
        webp.extend([0u8; 8]);
        assert_eq!(sniff_image(&webp), Some(ImageKind::Webp));
        let mut bmp = vec![0u8; 30];
        bmp[0] = b'B';
        bmp[1] = b'M';
        bmp[14] = 40;
        assert_eq!(sniff_image(&bmp), Some(ImageKind::Bmp));
        bmp[14] = 41;
        assert_eq!(sniff_image(&bmp), None);
        assert_eq!(
            sniff_image(b"\0\0\0\x1cftypavif\0\0\0\0"),
            Some(ImageKind::Avif)
        );
        assert_eq!(sniff_image(b"\0\0\0\x1cftypmp42\0\0\0\0"), None);
        // Marque majeure `mif1`, `avif` parmi les marques compatibles.
        assert_eq!(
            sniff_image(b"\0\0\0\x1cftypmif1\0\0\0\0mif1avifmiaf"),
            Some(ImageKind::Avif)
        );
        // `avif` hors de la boîte `ftyp` (taille 16) : refusé.
        assert_eq!(sniff_image(b"\0\0\0\x10ftypmif1\0\0\0\0avif"), None);
        assert_eq!(sniff_image(b"\0\0\0\x1cftypmif1\0\0\0\0mif1miafMA1B"), None);
        for bad in [
            &b"<svg xmlns='http://www.w3.org/2000/svg'/>"[..],
            b"MZ\x90\0",
            b"",
            b"\x89PNG",
            b"hello",
        ] {
            assert_eq!(sniff_image(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn pasted_name_is_timestamped() {
        let at = chrono::NaiveDate::from_ymd_opt(2026, 11, 27)
            .unwrap()
            .and_hms_opt(9, 5, 7)
            .unwrap();
        assert_eq!(
            pasted_image_name(at, ImageKind::Png),
            "Image collée 2026-11-27 09-05-07.png"
        );
        assert_eq!(
            pasted_image_name(at, ImageKind::Jpeg),
            "Image collée 2026-11-27 09-05-07.jpg"
        );
    }

    #[test]
    fn stamp_detects_same_size_change() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("a.bin");
        fs::write(&p, b"abcd").unwrap();
        let a = file_stamp(&p).unwrap();
        assert_eq!(a, file_stamp(&p).unwrap());
        let mtime = fs::metadata(&p).unwrap().modified().unwrap();
        fs::write(&p, b"abce").unwrap();
        // Même taille, même date forcée : seul le hachage voit la différence.
        fs::File::options()
            .write(true)
            .open(&p)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        let b = file_stamp(&p).unwrap();
        assert_eq!((a.len, a.modified), (b.len, b.modified));
        assert_ne!(a, b);
        assert!(a.quick_eq(&b));
        assert!(!stamp_matches(&p, &a));
        assert!(stamp_matches(&p, &b));
    }

    #[test]
    fn hash_is_split_invariant_and_matches_file_stamp() {
        let data: Vec<u8> = (0..(3 * 1024 * 1024 + 17))
            .map(|i| (i * 31 % 251) as u8)
            .collect();
        let mut h = ContentHasher::default();
        for chunk in data.chunks(777_777) {
            h.update(chunk);
        }
        assert_eq!(h.finish(), hash_bytes(&data));
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("big.bin");
        fs::write(&p, &data).unwrap();
        assert_eq!(file_stamp(&p).unwrap().hash, Some(hash_bytes(&data)));
    }

    #[test]
    fn purge_only_touches_confirmed_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let (kept, confirmed) = (Uuid::new_v4(), Uuid::new_v4());
        for t in [kept, confirmed] {
            let dir = paste_token_dir(tmp.path(), t);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("x.png"), b"x").unwrap();
            // Fichier de l'utilisateur au nom d'un ancien marqueur : sans effet.
            fs::write(dir.join("A-GARDER.txt"), b"u").unwrap();
        }
        mark_confirmed(tmp.path(), confirmed).unwrap();
        // Dossier inconnu (pas un jeton) : jamais touché non plus.
        fs::create_dir_all(paste_stash_dir(tmp.path()).join("autre")).unwrap();
        let seen = std::sync::Mutex::new(Vec::new());
        let errors = purge_paste_stash(tmp.path(), None, &|p| {
            seen.lock().unwrap().push(p.to_path_buf());
            fs::remove_file(p)
        });
        assert!(errors.is_empty());
        assert_eq!(
            seen.lock().unwrap().len(),
            2,
            "les deux fichiers du dossier confirmé"
        );
        assert!(!paste_token_dir(tmp.path(), confirmed).exists());
        assert!(!paste_confirm_marker(tmp.path(), confirmed).exists());
        assert!(
            paste_token_dir(tmp.path(), kept).join("x.png").is_file(),
            "non confirmé : gardé"
        );
        assert!(purge_paste_stash(tmp.path(), Some(kept), &|_| panic!("jamais appelé")).is_empty());
        assert!(paste_stash_dir(tmp.path()).join("autre").is_dir());
    }
}
