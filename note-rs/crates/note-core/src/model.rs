//! Types exposés (sérialisables en camelCase pour le front).

use std::path::PathBuf;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Icône par défaut d'une page (`Note.Data/Models/Page.cs:8`, glyphe Segoe MDL2 U+E8A5).
pub const DEFAULT_PAGE_ICON: &str = "\u{E8A5}";
/// Icône par défaut d'un dossier lu sans `icon` (`WorkspaceScanner.cs:75,134`, U+E8B7).
pub const DEFAULT_FOLDER_ICON: &str = "\u{E8B7}";
/// Icône donnée à un dossier créé (`Note.Core/Services/PageService.cs:77`, 📁).
pub const NEW_FOLDER_ICON: &str = "\u{1F4C1}";
/// Icône par défaut d'un workspace (`Note.Data/Models/Workspace.cs:7`, U+E821).
pub const DEFAULT_WORKSPACE_ICON: &str = "\u{E821}";

/// Métadonnées d'une page (sans le contenu).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageMeta {
    pub id: Uuid,
    /// Titre affiché = nom du fichier sans `.md`, ou nom du dossier.
    pub title: String,
    pub icon: String,
    pub parent_id: Option<Uuid>,
    pub sort_order: i32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub is_favorite: bool,
    pub is_folder: bool,
    /// Chemin relatif au workspace, séparateur `/`, du fichier `.md`
    /// (pour un dossier : `Dossier/_index.md`).
    pub relative_path: String,
}

/// Page complète (métadonnées + Markdown brut).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    #[serde(flatten)]
    pub meta: PageMeta,
    /// Corps Markdown brut (sans frontmatter). Le rendu est fait par le front.
    pub content: String,
}

/// Noeud de l'arbre des pages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    #[serde(flatten)]
    pub meta: PageMeta,
    /// Nombre d'enfants directs (`childCount`).
    pub child_count: usize,
    pub children: Vec<TreeNode>,
}

/// Racines de l'arbre, triées par `sortOrder`.
pub type PageTree = Vec<TreeNode>;

/// Workspace minimal (le registre des workspaces vit côté Tauri).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: Uuid,
    pub name: String,
    pub icon: String,
    pub root: PathBuf,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}
