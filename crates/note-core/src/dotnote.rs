//! Fichiers du dossier `.note/` partagés avec l'app .NET :
//! `favorites.json` (liste de GUID en chaînes) et `index.json`
//! (`Note.FileSystem/Models/IndexEntry.cs`).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{CoreError, IoContext, Result};
use crate::fsutil::{SelfWriteTracker, atomic_write, read_text};

pub const NOTE_DIR: &str = ".note";
pub const FAVORITES_FILE: &str = "favorites.json";
pub const INDEX_FILE: &str = "index.json";
pub const WORKSPACE_FILE: &str = "workspace.json";
/// Ordre des pièces jointes : `{ "<chemin relatif en minuscules>": { "sortOrder": n } }`.
pub const ATTACHMENTS_FILE: &str = "attachments.json";

/// Longueur de l'extrait stocké dans `index.json` (FilePageRepository.cs:455).
pub const SNIPPET_CHARS: usize = 200;

pub fn note_dir(root: &Path) -> PathBuf {
    root.join(NOTE_DIR)
}

/// Entrée de `.note/index.json`, mêmes noms de propriétés que le .NET.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexEntry {
    pub id: Uuid,
    /// Séparateur natif (`\` sous Windows), comme `Path.GetRelativePath`.
    pub relative_path: String,
    pub title: String,
    pub content_snippet: String,
}

/// Lit `favorites.json`. Les chaînes non-GUID sont ignorées (WorkspaceScanner.cs:29).
pub fn read_favorites(root: &Path) -> Result<Vec<Uuid>> {
    let path = note_dir(root).join(FAVORITES_FILE);
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let text = read_text(&path)?;
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let raw: Vec<String> = serde_json::from_str(&text).map_err(|source| CoreError::Json {
        path: path.clone(),
        source,
    })?;
    let mut out = Vec::new();
    for s in raw {
        if let Ok(id) = Uuid::parse_str(s.trim())
            && !out.contains(&id)
        {
            out.push(id);
        }
    }
    Ok(out)
}

/// Écrit `favorites.json` (JSON indenté, comme `WriteIndented = true`).
pub fn write_favorites(root: &Path, favorites: &[Uuid], tracker: &SelfWriteTracker) -> Result<()> {
    let path = note_dir(root).join(FAVORITES_FILE);
    let list: Vec<String> = favorites.iter().map(Uuid::to_string).collect();
    let json = serde_json::to_string_pretty(&list).map_err(|source| CoreError::Json {
        path: path.clone(),
        source,
    })?;
    atomic_write(&path, json.as_bytes(), tracker)
}

/// Entrée de `attachments.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentOrder {
    pub sort_order: i32,
}

/// Lit `attachments.json` (clés ramenées en minuscules, séparateur `/`).
/// Absent ou vide : ordre vide ; illisible : erreur (l'appelant ignore le
/// fichier et le sauvegarde en `.bak` avant de le réécrire, comme les favoris).
pub fn read_attachment_order(root: &Path) -> Result<std::collections::BTreeMap<String, i32>> {
    let path = note_dir(root).join(ATTACHMENTS_FILE);
    if !path.exists() {
        return Ok(Default::default());
    }
    let text = read_text(&path)?;
    if text.trim().is_empty() {
        return Ok(Default::default());
    }
    let raw: std::collections::BTreeMap<String, AttachmentOrder> = serde_json::from_str(&text)
        .map_err(|source| CoreError::Json {
            path: path.clone(),
            source,
        })?;
    Ok(raw
        .into_iter()
        .map(|(k, v)| {
            (
                k.replace('\\', "/").trim_matches('/').to_lowercase(),
                v.sort_order,
            )
        })
        .collect())
}

/// Écrit `attachments.json` (atomique, JSON indenté, clés triées).
pub fn write_attachment_order(
    root: &Path,
    order: &std::collections::BTreeMap<String, i32>,
    tracker: &SelfWriteTracker,
) -> Result<()> {
    let path = note_dir(root).join(ATTACHMENTS_FILE);
    let map: std::collections::BTreeMap<&str, AttachmentOrder> = order
        .iter()
        .map(|(k, v)| (k.as_str(), AttachmentOrder { sort_order: *v }))
        .collect();
    let json = serde_json::to_string_pretty(&map).map_err(|source| CoreError::Json {
        path: path.clone(),
        source,
    })?;
    atomic_write(&path, json.as_bytes(), tracker)
}

/// Lit `index.json` ; un fichier absent ou illisible donne une liste vide
/// (comme `ReadIndexAsync`, FilePageRepository.cs:473-485).
pub fn read_index(root: &Path) -> Vec<IndexEntry> {
    let path = note_dir(root).join(INDEX_FILE);
    read_text(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

pub(crate) fn index_json(entries: &[IndexEntry]) -> String {
    serde_json::to_string_pretty(entries).unwrap_or_else(|_| "[]".to_string())
}

/// Écrit `index.json` si son contenu change. Renvoie `true` si écrit.
pub fn write_index(
    root: &Path,
    entries: &[IndexEntry],
    tracker: &SelfWriteTracker,
) -> Result<bool> {
    let path = note_dir(root).join(INDEX_FILE);
    let json = index_json(entries);
    if std::fs::read_to_string(&path).ok().as_deref() == Some(json.as_str()) {
        return Ok(false);
    }
    atomic_write(&path, json.as_bytes(), tracker)?;
    Ok(true)
}

/// Crée `.note/` si besoin.
pub(crate) fn ensure_note_dir(root: &Path) -> Result<PathBuf> {
    let dir = note_dir(root);
    std::fs::create_dir_all(&dir).at(&dir)?;
    Ok(dir)
}

/// Copie `path` en `path.bak` (écrasant une sauvegarde précédente) avant de
/// remplacer un fichier qu'on n'a pas su lire.
pub fn backup_file(path: &Path) -> Result<Option<PathBuf>> {
    if !path.is_file() {
        return Ok(None);
    }
    let mut name = path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();
    name.push(".bak");
    let bak = path.with_file_name(name);
    std::fs::copy(path, &bak).at(&bak)?;
    Ok(Some(bak))
}

/// Convertit un chemin relatif `/` en séparateur natif.
pub fn to_native_separators(rel: &str) -> String {
    rel.replace('/', std::path::MAIN_SEPARATOR_STR)
}

/// Premiers `SNIPPET_CHARS` caractères du contenu.
pub fn snippet(content: &str) -> String {
    content.chars().take(SNIPPET_CHARS).collect()
}
