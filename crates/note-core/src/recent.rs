//! Pages récentes : `.note/recent.json` = `[{ "id", "openedAt" }]`, la plus récente
//! d'abord, 50 entrées au plus.

use std::path::Path;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::dotnote::{ensure_note_dir, note_dir};
use crate::error::{CoreError, Result};
use crate::fsutil::{SelfWriteTracker, atomic_write, read_text};
use crate::model::PageMeta;

pub const RECENT_FILE: &str = "recent.json";
pub const MAX_RECENT: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentEntry {
    pub id: Uuid,
    pub opened_at: DateTime<Utc>,
}

/// Page récente : `openedAt` = `None` si elle complète la liste par date de modification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentPage {
    pub meta: PageMeta,
    pub opened_at: Option<DateTime<Utc>>,
}

/// Lecture tolérante (fichier absent ou invalide : liste vide).
pub fn read_recent(root: &Path) -> Vec<RecentEntry> {
    read_text(&note_dir(root).join(RECENT_FILE))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Lecture stricte : `Err` si le fichier existe mais est illisible (pour ne pas l'écraser).
pub fn read_recent_strict(root: &Path) -> Result<Vec<RecentEntry>> {
    let path = note_dir(root).join(RECENT_FILE);
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let text = read_text(&path)?;
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&text).map_err(|source| CoreError::Json { path, source })
}

pub fn write_recent(
    root: &Path,
    entries: &[RecentEntry],
    tracker: &SelfWriteTracker,
) -> Result<()> {
    ensure_note_dir(root)?;
    let path = note_dir(root).join(RECENT_FILE);
    let json = serde_json::to_string_pretty(entries).map_err(|source| CoreError::Json {
        path: path.clone(),
        source,
    })?;
    atomic_write(&path, json.as_bytes(), tracker)
}
