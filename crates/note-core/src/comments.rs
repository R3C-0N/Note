//! Commentaires ancrés, stockés hors du `.md` : `.note/comments/<pageId>.json`
//! (tableau JSON de fils). Indexés par id de page : un renommage ou un
//! déplacement ne les touche pas ; la suppression de la page les supprime.

use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::dotnote::note_dir;
use crate::error::{CoreError, Result};
use crate::fsutil::{SelfWriteTracker, atomic_write, read_text, remove_path};

pub const COMMENTS_DIR: &str = "comments";

/// Ancre textuelle (type W3C TextQuoteSelector) : passage cité + contexte.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentAnchor {
    #[serde(default)]
    pub quote: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentMessage {
    pub id: Uuid,
    #[serde(default)]
    pub author: Option<String>,
    pub body: String,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentThread {
    pub id: Uuid,
    pub anchor: CommentAnchor,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    pub resolved: bool,
    #[serde(default)]
    pub messages: Vec<CommentMessage>,
}

pub fn comments_path(root: &Path, page: Uuid) -> PathBuf {
    note_dir(root)
        .join(COMMENTS_DIR)
        .join(format!("{page}.json"))
}

/// Fils d'une page (fichier absent ou vide : aucun).
pub fn read_threads(root: &Path, page: Uuid) -> Result<Vec<CommentThread>> {
    let path = comments_path(root, page);
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let text = read_text(&path)?;
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&text).map_err(|source| CoreError::Json { path, source })
}

/// Écrit les fils ; supprime le fichier s'il n'en reste aucun.
pub fn write_threads(
    root: &Path,
    page: Uuid,
    threads: &[CommentThread],
    tracker: &SelfWriteTracker,
) -> Result<()> {
    let path = comments_path(root, page);
    if threads.is_empty() {
        return remove_path(&path, false, tracker);
    }
    let json = serde_json::to_string_pretty(threads).map_err(|source| CoreError::Json {
        path: path.clone(),
        source,
    })?;
    atomic_write(&path, json.as_bytes(), tracker)
}

pub fn delete_threads(root: &Path, page: Uuid, tracker: &SelfWriteTracker) -> Result<()> {
    remove_path(&comments_path(root, page), false, tracker)
}
