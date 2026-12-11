//! Lecture / initialisation d'un dossier-workspace (`.note/workspace.json`).
//!
//! Port de `FileWorkspaceRepository` (AddAsync, UpdateAsync, ReadWorkspaceJsonAsync)
//! et de la détection "Load / Create" de `WorkspacePickerDialog.EvaluateFolder`.
//! Le registre des workspaces (lequel est actif, etc.) n'est PAS ici.

use std::path::Path;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::dotnote::{FAVORITES_FILE, INDEX_FILE, WORKSPACE_FILE, ensure_note_dir, note_dir};
use crate::error::{CoreError, Result};
use crate::fsutil::{SelfWriteTracker, atomic_write, read_text};
use crate::model::{DEFAULT_WORKSPACE_ICON, Workspace};
use crate::timefmt::serde_dotnet;

/// Format de `.note/workspace.json` (`Note.FileSystem/Models/WorkspaceJson.cs`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceJson {
    #[serde(default = "Uuid::nil")]
    id: Uuid,
    #[serde(default)]
    name: String,
    #[serde(default = "default_icon")]
    icon: String,
    #[serde(with = "serde_dotnet", default = "epoch")]
    created_at: DateTime<Utc>,
    #[serde(with = "serde_dotnet", default = "epoch")]
    updated_at: DateTime<Utc>,
}

fn default_icon() -> String {
    DEFAULT_WORKSPACE_ICON.to_string()
}

fn epoch() -> DateTime<Utc> {
    DateTime::<Utc>::UNIX_EPOCH
}

fn folder_name(root: &Path) -> String {
    root.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| root.to_string_lossy().into_owned())
}

/// Lit `.note/workspace.json`. `None` si absent, illisible ou d'id vide
/// (même critère que `WorkspacePickerDialog.EvaluateFolder` pour passer en mode "Load").
pub fn read_workspace(root: &Path) -> Option<Workspace> {
    let path = note_dir(root).join(WORKSPACE_FILE);
    let text = read_text(&path).ok()?;
    let json: WorkspaceJson = serde_json::from_str(&text).ok()?;
    if json.id.is_nil() {
        return None;
    }
    Some(Workspace {
        id: json.id,
        name: json.name,
        icon: json.icon,
        root: root.to_path_buf(),
        created_at: json.created_at,
        updated_at: json.updated_at,
    })
}

/// `true` si le dossier est déjà un workspace NoteApp.
pub fn is_workspace(root: &Path) -> bool {
    read_workspace(root).is_some()
}

/// Comme `ReadWorkspaceJsonAsync` (FileWorkspaceRepository.cs:102-115) : sans
/// `workspace.json`, workspace synthétique nommé d'après le dossier (non écrit).
pub fn load_workspace(root: &Path) -> Workspace {
    read_workspace(root).unwrap_or_else(|| {
        let now = Utc::now();
        Workspace {
            id: Uuid::new_v4(),
            name: folder_name(root),
            icon: DEFAULT_WORKSPACE_ICON.to_string(),
            root: root.to_path_buf(),
            created_at: now,
            updated_at: now,
        }
    })
}

/// Initialise `root` en workspace (comme `FileWorkspaceRepository.AddAsync`,
/// FileWorkspaceRepository.cs:46-75) : crée `.note/`, écrit `workspace.json`,
/// et `favorites.json` / `index.json` = `[]` s'ils n'existent pas.
/// Si le dossier est déjà un workspace valide, il est renvoyé tel quel
/// (mode "Load" du sélecteur .NET). Nom vide donne `My Notes` (ShellPage.xaml.cs).
pub fn init_workspace(root: &Path, name: &str) -> Result<Workspace> {
    if let Some(existing) = read_workspace(root) {
        return Ok(existing);
    }
    if root.exists() && !root.is_dir() {
        return Err(CoreError::InvalidWorkspace(format!(
            "{} n'est pas un dossier",
            root.display()
        )));
    }
    let tracker = SelfWriteTracker::default();
    let dir = ensure_note_dir(root)?;
    let now = Utc::now();
    let ws = Workspace {
        id: Uuid::new_v4(),
        name: if name.trim().is_empty() {
            "My Notes".to_string()
        } else {
            name.trim().to_string()
        },
        icon: DEFAULT_WORKSPACE_ICON.to_string(),
        root: root.to_path_buf(),
        created_at: now,
        updated_at: now,
    };
    write_workspace_json(&ws, &tracker)?;
    for file in [FAVORITES_FILE, INDEX_FILE] {
        let p = dir.join(file);
        if !p.exists() {
            atomic_write(&p, b"[]", &tracker)?;
        }
    }
    Ok(ws)
}

/// Met à jour nom/icône (`UpdateAsync`, FileWorkspaceRepository.cs:77-94) ;
/// `updatedAt` est rafraîchi.
pub fn update_workspace(ws: &mut Workspace) -> Result<()> {
    ws.updated_at = Utc::now();
    ensure_note_dir(&ws.root)?;
    write_workspace_json(ws, &SelfWriteTracker::default())
}

fn write_workspace_json(ws: &Workspace, tracker: &SelfWriteTracker) -> Result<()> {
    let path = note_dir(&ws.root).join(WORKSPACE_FILE);
    let json = WorkspaceJson {
        id: ws.id,
        name: ws.name.clone(),
        icon: ws.icon.clone(),
        created_at: ws.created_at,
        updated_at: ws.updated_at,
    };
    let text = serde_json::to_string_pretty(&json).map_err(|source| CoreError::Json {
        path: path.clone(),
        source,
    })?;
    atomic_write(&path, text.as_bytes(), tracker)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_then_read_and_dotnet_json() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!is_workspace(dir.path()));
        let ws = init_workspace(dir.path(), "").unwrap();
        assert_eq!(ws.name, "My Notes");
        let note = dir.path().join(".note");
        assert_eq!(
            std::fs::read_to_string(note.join("favorites.json")).unwrap(),
            "[]"
        );
        assert_eq!(
            std::fs::read_to_string(note.join("index.json")).unwrap(),
            "[]"
        );
        let again = init_workspace(dir.path(), "Autre").unwrap();
        assert_eq!(again.id, ws.id);
        assert_eq!(again.name, "My Notes");

        // workspace.json écrit par .NET (System.Text.Json, \u échappés).
        std::fs::write(
            note.join("workspace.json"),
            "{\n  \"id\": \"0b6c7f0e-1111-4222-8333-444455556666\",\n  \"name\": \"Notes \\u00E9t\\u00E9\",\n  \"icon\": \"\\uE821\",\n  \"createdAt\": \"2026-03-01T08:00:00.1234567Z\",\n  \"updatedAt\": \"2026-03-02T08:00:00Z\"\n}",
        )
        .unwrap();
        let mut ws = read_workspace(dir.path()).unwrap();
        assert_eq!(ws.name, "Notes été");
        assert_eq!(ws.icon, "\u{E821}");
        ws.name = "Renommé".into();
        update_workspace(&mut ws).unwrap();
        assert_eq!(read_workspace(dir.path()).unwrap().name, "Renommé");
    }

    #[test]
    fn load_without_json_uses_folder_name() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("Mes notes");
        std::fs::create_dir(&sub).unwrap();
        assert_eq!(load_workspace(&sub).name, "Mes notes");
        std::fs::create_dir(sub.join(".note")).unwrap();
        std::fs::write(
            sub.join(".note/workspace.json"),
            "{\"id\":\"00000000-0000-0000-0000-000000000000\"}",
        )
        .unwrap();
        assert!(read_workspace(&sub).is_none());
    }
}
