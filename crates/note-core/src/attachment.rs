//! Pièces jointes : fichiers non-`.md` d'un workspace, affichés dans l'arbre.
//!
//! Module pur (hors [`has_reserved_attributes`], qui lit des métadonnées déjà
//! obtenues) : identifiants stables, noms réservés, liste blanche d'ouverture et
//! types d'image. Voir « Import de fichiers depuis l'Explorateur » dans
//! `src-tauri/README.md` (décisions 13, 15, 17, 20, 21, 26).

use uuid::Uuid;

use crate::fsutil::TMP_PREFIX;

/// Espace de noms (uuid v5) des ids calculés par l'app : pièces jointes et
/// dossiers synthétiques. Fixe : ne jamais le changer (les ids dépliés,
/// sélectionnés ou mis en favori en dépendent).
pub const NS_NOTE: Uuid = Uuid::from_u128(0x5b0c_6f1e_8d2a_4c3b_9e7f_0a1d_2c3e_4f50);

/// Préfixe des fichiers de verrou d'Office (`~$Rapport.docx`).
pub const OFFICE_LOCK_PREFIX: &str = "~$";

/// Extensions ouvertes avec l'application système (décision 15, liste blanche).
const OPENABLE: [&str; 21] = [
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "pdf", "txt", "csv", "docx", "xlsx",
    "pptx", "odt", "ods", "odp", "mp3", "wav", "m4a", "mp4", "webm",
];

/// `FILE_ATTRIBUTE_HIDDEN` / `FILE_ATTRIBUTE_SYSTEM`.
#[cfg(windows)]
const HIDDEN_OR_SYSTEM: u32 = 0x2 | 0x4;

fn key(rel: &str) -> String {
    rel.replace('\\', "/").trim_matches('/').to_lowercase()
}

/// Id d'une pièce jointe : uuid v5 de `"att:" + chemin relatif en minuscules`.
/// Jamais stocké : recalculé au scan, il change quand le chemin change.
pub fn attachment_id(rel: &str) -> Uuid {
    Uuid::new_v5(&NS_NOTE, format!("att:{}", key(rel)).as_bytes())
}

/// Id d'un dossier synthétique (sans `_index.md`) : uuid v5 de
/// `"dir:" + chemin relatif du dossier en minuscules`. Stable d'un scan à l'autre.
pub fn synthetic_dir_id(rel: &str) -> Uuid {
    Uuid::new_v5(&NS_NOTE, format!("dir:{}", key(rel)).as_bytes())
}

/// Nom réservé (décision 26) : caché (`.xxx`, dont `TMP_PREFIX`), verrou
/// Office (`~$xxx`) ou temporaire Office (`~xxx.tmp`, ex. `~WRD0001.tmp`, que
/// Word crée et supprime à chaque enregistrement). Ces noms ne sont jamais affichés.
pub fn is_reserved(name: &str) -> bool {
    name.starts_with('.')
        || name.starts_with(TMP_PREFIX)
        || name.starts_with(OFFICE_LOCK_PREFIX)
        || is_office_temp(name)
}

/// Temporaire Office : `~` + nom + `.tmp` (casse indifférente).
fn is_office_temp(name: &str) -> bool {
    let n = name.trim_end_matches(['.', ' ']);
    n.len() > 5
        && n.starts_with('~')
        && n.is_char_boundary(n.len() - 4)
        && n[n.len() - 4..].eq_ignore_ascii_case(".tmp")
}

/// Dossiers techniques jamais affichés, à tout niveau (casse indifférente),
/// avec tout leur contenu : dépendances et sorties de compilation. Les dossiers
/// cachés (`.git`…) le sont déjà par leur point.
const TECHNICAL_DIRS: [&str; 5] = ["node_modules", ".git", "target", "bin", "obj"];

/// Dossier technique ([`TECHNICAL_DIRS`]) : ni nœud, ni pièces jointes dessous,
/// et aucun rechargement de l'arbre pour un changement à l'intérieur.
pub fn is_technical_dir(name: &str) -> bool {
    let n = name.trim_end_matches(['.', ' ']);
    TECHNICAL_DIRS.iter().any(|d| d.eq_ignore_ascii_case(n))
}

/// Fichiers que l'Explorateur pose lui-même dans un dossier (`desktop.ini`,
/// `Thumbs.db`, `ehthumbs.db`), reconnus **par leur nom** (casse indifférente).
/// Ils portent normalement l'attribut caché ou système (décision 26), mais
/// celui-ci n'est plus lisible une fois le fichier supprimé ou renommé : le
/// watcher s'appuie donc sur le nom pour ne pas recharger l'arbre pour eux.
pub fn is_shell_metadata_file(name: &str) -> bool {
    ["desktop.ini", "thumbs.db", "ehthumbs.db"]
        .iter()
        .any(|n| n.eq_ignore_ascii_case(name.trim_end_matches(['.', ' '])))
}

/// Nom de **fichier** jamais affiché (décision 26), quelle que soit son
/// extension : nom réservé ([`is_reserved`]) ou fichier de l'Explorateur
/// ([`is_shell_metadata_file`]). Prédicat unique du scanner et du watcher ;
/// les attributs Windows sont testés à part ([`has_reserved_attributes`]).
pub fn is_hidden_file_name(name: &str) -> bool {
    is_reserved(name) || is_shell_metadata_file(name)
}

/// Nom de **dossier** jamais affiché, avec tout son contenu : mêmes noms que
/// [`is_hidden_file_name`] (donc `.note`, `.git`, `~$x`, `~x.tmp`,
/// `desktop.ini`…) plus les dossiers techniques ([`is_technical_dir`]).
/// Prédicat unique du scanner et du watcher (composants de dossier).
pub fn is_hidden_dir_name(name: &str) -> bool {
    is_hidden_file_name(name) || is_technical_dir(name)
}

/// Rend visible un nom **produit par l'app** (page, dossier) qui serait masqué
/// au prochain scan : préfixe `_` (`~$50 budget.md` → `_~$50 budget.md`,
/// `.x.md` → `_.x.md`, `bin` → `_bin`, `desktop.ini` → `_desktop.ini`).
/// Règle stable (un nom préfixé n'est jamais masqué) et sans effet sur les
/// autres noms. `dir` choisit le prédicat ([`is_hidden_dir_name`] ou
/// [`is_hidden_file_name`]).
pub fn unmask_name(name: String, dir: bool) -> String {
    let hidden = if dir {
        is_hidden_dir_name(&name)
    } else {
        is_hidden_file_name(&name)
    };
    if hidden { format!("_{name}") } else { name }
}

/// Attribut Windows caché ou système (`desktop.ini`, `Thumbs.db`…). Toujours
/// `false` hors Windows. À n'appliquer qu'aux **fichiers** : Windows pose
/// lui-même lecture seule / système sur les dossiers personnalisés.
pub fn has_reserved_attributes(md: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        md.file_attributes() & HIDDEN_OR_SYSTEM != 0
    }
    #[cfg(not(windows))]
    {
        let _ = md;
        false
    }
}

/// Nom normalisé comme Windows le lit : points et espaces finaux retirés, en minuscules.
pub fn normalized_name(name: &str) -> String {
    name.trim_end_matches(['.', ' ']).to_lowercase()
}

/// Extension normalisée (sans le point), `None` sans extension.
fn extension(name: &str) -> Option<String> {
    let n = normalized_name(name);
    let (stem, ext) = n.rsplit_once('.')?;
    (!stem.is_empty() && !ext.is_empty()).then(|| ext.to_string())
}

/// `true` si l'extension est dans la liste blanche d'ouverture (décision 15).
/// Tout le reste (`svg`, `html`, macros, scripts, `.lnk`…) : « Afficher dans l'Explorateur » seulement.
pub fn can_open(name: &str) -> bool {
    extension(name).is_some_and(|e| OPENABLE.contains(&e.as_str()))
}

/// `Content-Type` d'une image matricielle affichable (décision 20), hors SVG
/// (servi à part, voir [`is_svg`]).
pub fn image_content_type(name: &str) -> Option<&'static str> {
    Some(match extension(name)?.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        _ => return None,
    })
}

/// `Content-Type` du SVG, servi avec une CSP `sandbox` et seulement via `<img>`.
pub const SVG_CONTENT_TYPE: &str = "image/svg+xml";

/// Image SVG.
pub fn is_svg(name: &str) -> bool {
    extension(name).as_deref() == Some("svg")
}

/// Image affichable en mode « Riche » (matricielle ou SVG).
pub fn is_image(name: &str) -> bool {
    image_content_type(name).is_some() || is_svg(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_stable_case_insensitive_and_distinct() {
        assert_eq!(attachment_id("Images/A.PNG"), attachment_id("images/a.png"));
        assert_eq!(
            attachment_id("images\\a.png"),
            attachment_id("images/a.png")
        );
        assert_ne!(attachment_id("images/a.png"), attachment_id("images/b.png"));
        assert_ne!(attachment_id("images"), synthetic_dir_id("images"));
        assert_eq!(synthetic_dir_id("Images/"), synthetic_dir_id("images"));
        assert_eq!(attachment_id("a.png").get_version_num(), 5);
        assert_eq!(attachment_id("a.png"), Uuid::new_v5(&NS_NOTE, b"att:a.png"));
        assert_eq!(
            synthetic_dir_id("Docs"),
            Uuid::new_v5(&NS_NOTE, b"dir:docs")
        );
    }

    #[test]
    fn reserved_names() {
        for n in [
            ".git",
            ".~note-x.tmp",
            "~$Rapport.docx",
            ".DS_Store",
            "~WRD0001.tmp",
            "~wrl3021.TMP",
            "~DF1234.tmp",
        ] {
            assert!(is_reserved(n), "{n}");
        }
        for n in [
            "a.png",
            "desktop.ini",
            "x~$.docx",
            "Thumbs.db",
            "~.tmp",
            "a~x.tmp",
            "~x.tmp.png",
            "rapport.tmp",
        ] {
            assert!(!is_reserved(n), "{n}");
        }
    }

    #[test]
    fn technical_dirs_by_name() {
        for n in [
            "node_modules",
            "Node_Modules",
            ".git",
            "target",
            "TARGET",
            "bin",
            "Bin",
            "obj",
            "OBJ",
        ] {
            assert!(is_technical_dir(n), "{n}");
        }
        for n in [
            "binaries",
            "objets",
            "targets",
            "node_modules_old",
            "Images",
        ] {
            assert!(!is_technical_dir(n), "{n}");
        }
    }

    #[test]
    fn shell_metadata_files_by_name() {
        for n in [
            "desktop.ini",
            "Desktop.INI",
            "Thumbs.db",
            "THUMBS.DB",
            "ehthumbs.db",
        ] {
            assert!(is_shell_metadata_file(n), "{n}");
        }
        for n in ["desktop.ini.bak", "mythumbs.db", "thumbs.dbx", "a.png"] {
            assert!(!is_shell_metadata_file(n), "{n}");
        }
    }

    #[test]
    fn hidden_file_and_dir_names() {
        for n in [
            ".x",
            "~$x",
            "~x.tmp",
            "desktop.ini",
            "Thumbs.db",
            "ehthumbs.db",
        ] {
            assert!(is_hidden_file_name(n), "{n}");
            assert!(is_hidden_dir_name(n), "{n}");
        }
        // Un fichier nommé comme un dossier technique reste une pièce jointe.
        for n in ["bin", "obj", "target", "node_modules"] {
            assert!(!is_hidden_file_name(n), "{n}");
            assert!(is_hidden_dir_name(n), "{n}");
        }
        for n in ["a.png", "Images", "binaries", "x~$"] {
            assert!(!is_hidden_file_name(n) && !is_hidden_dir_name(n), "{n}");
        }
    }

    #[test]
    fn unmask_prefixes_hidden_names_only() {
        assert_eq!(
            unmask_name("~$50 budget.md".into(), false),
            "_~$50 budget.md"
        );
        assert_eq!(unmask_name(".x.md".into(), false), "_.x.md");
        assert_eq!(unmask_name("~x.tmp".into(), true), "_~x.tmp");
        assert_eq!(unmask_name("desktop.ini".into(), true), "_desktop.ini");
        assert_eq!(unmask_name("node_modules".into(), true), "_node_modules");
        assert_eq!(unmask_name("bin".into(), false), "bin");
        assert_eq!(unmask_name("Ma page.md".into(), false), "Ma page.md");
        for n in ["~$x", ".x", "~x.tmp", "desktop.ini", "bin"] {
            let once = unmask_name(n.into(), true);
            assert!(!is_hidden_dir_name(&once), "{once}");
            assert_eq!(unmask_name(once.clone(), true), once);
        }
    }

    #[test]
    fn open_whitelist_after_normalization() {
        assert!(can_open("Photo.PNG"));
        assert!(can_open("rapport.pdf. . "));
        assert!(can_open("a.b.docx"));
        assert!(can_open("x.PDF "));
        assert!(!can_open("x.exe."));
        assert!(!can_open("x.exe "));
        assert!(!can_open("x.pdf.exe"));
        assert!(!can_open("dessin.svg"));
        assert!(!can_open("page.html"));
        assert!(!can_open("macro.docm"));
        assert!(!can_open("script.ps1"));
        assert!(!can_open("raccourci.lnk"));
        assert!(!can_open("png"));
        assert!(!can_open(".png"));
        assert!(!can_open("sans extension"));
        assert_eq!(normalized_name("Rapport.PDF.. "), "rapport.pdf");
    }

    #[test]
    fn image_types() {
        assert_eq!(image_content_type("a.JPG"), Some("image/jpeg"));
        assert_eq!(image_content_type("a.jpeg"), Some("image/jpeg"));
        assert_eq!(image_content_type("a.avif "), Some("image/avif"));
        assert_eq!(image_content_type("a.svg"), None);
        assert_eq!(image_content_type("a.pdf"), None);
        assert!(is_svg("Logo.SVG"));
        assert!(is_image("logo.svg") && is_image("a.webp") && !is_image("a.txt"));
    }
}
