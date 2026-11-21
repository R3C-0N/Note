//! Port de `Note.FileSystem/Repositories/WorkspaceScanner.cs`.
//!
//! Écarts avec le .NET (documentés) :
//! - fichiers et dossiers cachés (`.xxx`) ignorés, pas seulement `.note` ;
//! - un sous-dossier **sans `_index.md`** n'apparaît comme page-dossier que s'il
//!   contient au moins une page `.md` (récursivement) : un dossier `images/` n'est
//!   pas affiché. Le .NET affichait tout sous-dossier (WorkspaceScanner.cs:65-86,
//!   112-122). Le scanner n'écrit jamais rien.

use std::fs;
use std::path::Path;
use std::time::SystemTime;

use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::dotnote::NOTE_DIR;
use crate::error::{IoContext, Result};
use crate::filename::{INDEX_FILE, file_name_to_title};
use crate::frontmatter::{Frontmatter, parse};
use crate::fsutil::{Fingerprint, TMP_PREFIX, TextEncoding, fingerprint, read_decoded};
use crate::model::{DEFAULT_FOLDER_ICON, DEFAULT_PAGE_ICON, PageMeta};
use crate::timefmt::parse_dotnet;

/// Page lue sur disque.
#[derive(Debug, Clone)]
pub struct ScannedPage {
    /// `is_favorite` est toujours `false` ici (calculé par le store).
    pub meta: PageMeta,
    pub content: String,
    /// Frontmatter tel que lu (lignes inconnues conservées).
    pub frontmatter: Frontmatter,
    /// Id absent ou invalide : un nouvel id a été généré (WorkspaceScanner.cs:133).
    pub generated_id: bool,
    /// Dossier sans `_index.md` (page-dossier synthétique).
    pub synthetic: bool,
    /// Encodage du fichier (réutilisé à l'écriture ; `Lossy` = jamais réécrit).
    pub encoding: TextEncoding,
    /// Empreinte prise *avant* la lecture : un changement survenu pendant ou après
    /// la lecture la rend différente de l'état du disque (jamais pris pour lu).
    pub(crate) disk: Option<Fingerprint>,
}

#[derive(Debug, Clone, Default)]
pub struct ScanResult {
    /// Ordre de parcours .NET : fichiers d'un dossier (triés), puis sous-dossiers.
    pub pages: Vec<ScannedPage>,
}

fn to_utc(t: std::io::Result<SystemTime>) -> Option<DateTime<Utc>> {
    t.ok().map(DateTime::<Utc>::from)
}

fn file_times(path: &Path) -> (DateTime<Utc>, DateTime<Utc>) {
    let md = fs::metadata(path).ok();
    let modified = md.as_ref().and_then(|m| to_utc(m.modified())).unwrap_or_else(Utc::now);
    let created = md.as_ref().and_then(|m| to_utc(m.created())).unwrap_or(modified);
    (created, modified)
}

fn name_key(name: &str) -> (String, String) {
    (name.to_lowercase(), name.to_string())
}

/// Fichier page : `*.md` non caché, hors `_index.md` et temporaires.
pub fn is_page_file(name: &str) -> bool {
    !name.starts_with('.')
        && !name.starts_with(TMP_PREFIX)
        && name.len() > 3
        && name.is_char_boundary(name.len() - 3)
        && name[name.len() - 3..].eq_ignore_ascii_case(".md")
        && !name.eq_ignore_ascii_case(INDEX_FILE)
}

/// Dossier parcouru : non caché (donc ni `.note`, ni `.git`…).
pub fn is_scanned_dir(name: &str) -> bool {
    !name.starts_with('.') && name != NOTE_DIR
}

/// Parcourt le workspace (lecture seule). Fichiers illisibles ignorés comme en .NET.
pub fn scan(root: &Path) -> Result<ScanResult> {
    let mut out = ScanResult::default();
    fs::read_dir(root).at(root)?;
    scan_dir(root, "", None, &mut out);
    Ok(out)
}

fn join_rel(dir_rel: &str, name: &str) -> String {
    if dir_rel.is_empty() { name.to_string() } else { format!("{dir_rel}/{name}") }
}

fn scan_dir(dir: &Path, dir_rel: &str, parent: Option<Uuid>, out: &mut ScanResult) {
    let start = out.pages.len();
    let mut folder_id = None;
    let mut synthetic = false;
    if !dir_rel.is_empty() {
        let dir_name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let index_path = dir.join(INDEX_FILE);
        let index_rel = join_rel(dir_rel, INDEX_FILE);
        if index_path.is_file()
            && let Ok(page) = build_page(&index_path, index_rel.clone(), parent, true, dir_name.clone())
        {
            folder_id = Some(page.meta.id);
            out.pages.push(page);
        } else {
            let (created, updated) = file_times(dir);
            let id = Uuid::new_v4();
            folder_id = Some(id);
            synthetic = true;
            out.pages.push(ScannedPage {
                meta: PageMeta {
                    id,
                    title: dir_name,
                    icon: DEFAULT_FOLDER_ICON.to_string(),
                    parent_id: parent,
                    sort_order: 0,
                    created_at: created,
                    updated_at: updated,
                    is_favorite: false,
                    is_folder: true,
                    relative_path: index_rel,
                },
                content: String::new(),
                frontmatter: Frontmatter::new(),
                generated_id: true,
                synthetic: true,
                encoding: TextEncoding::Utf8,
                disk: None,
            });
        }
    }

    if let Ok(read) = fs::read_dir(dir) {
        let mut files = Vec::new();
        let mut dirs = Vec::new();
        for entry in read.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            let name = entry.file_name().to_string_lossy().into_owned();
            if ft.is_dir() {
                if is_scanned_dir(&name) {
                    dirs.push(name);
                }
            } else if ft.is_file() && is_page_file(&name) {
                files.push(name);
            }
        }
        files.sort_by_key(|n| name_key(n));
        dirs.sort_by_key(|n| name_key(n));

        let child_parent = if dir_rel.is_empty() { None } else { folder_id };
        for name in files {
            let path = dir.join(&name);
            let title = file_name_to_title(&name);
            if let Ok(page) = build_page(&path, join_rel(dir_rel, &name), child_parent, false, title) {
                out.pages.push(page);
            }
        }
        for name in dirs {
            scan_dir(&dir.join(&name), &join_rel(dir_rel, &name), child_parent, out);
        }
    }

    // Dossier synthétique sans aucune page en dessous : non affiché.
    if synthetic && out.pages.len() == start + 1 {
        out.pages.pop();
    }
}

/// `BuildPage` (WorkspaceScanner.cs:125-154).
fn build_page(path: &Path, rel: String, parent: Option<Uuid>, is_folder: bool, title: String) -> Result<ScannedPage> {
    let disk = fingerprint(path);
    let (text, encoding) = read_decoded(path)?;
    let doc = parse(&text);
    let fm = doc.frontmatter;
    let parsed_id = fm.get("id").and_then(|s| Uuid::parse_str(s.trim()).ok()).filter(|u| !u.is_nil());
    let (fs_created, fs_updated) = file_times(path);
    let icon = fm
        .get("icon")
        .map(str::to_string)
        .unwrap_or_else(|| (if is_folder { DEFAULT_FOLDER_ICON } else { DEFAULT_PAGE_ICON }).to_string());
    let sort_order = fm.get("sortOrder").and_then(|s| s.trim().parse::<i32>().ok()).unwrap_or(0);
    let created_at = fm.get("createdAt").and_then(parse_dotnet).unwrap_or(fs_created);
    let updated_at = fm.get("updatedAt").and_then(parse_dotnet).unwrap_or(fs_updated);
    Ok(ScannedPage {
        meta: PageMeta {
            id: parsed_id.unwrap_or_else(Uuid::new_v4),
            title,
            icon,
            parent_id: parent,
            sort_order,
            created_at,
            updated_at,
            is_favorite: false,
            is_folder,
            relative_path: rel,
        },
        content: doc.body,
        frontmatter: fm,
        generated_id: parsed_id.is_none(),
        synthetic: false,
        encoding,
        disk,
    })
}
