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

/// Icône d'une pièce jointe dans `PageMeta.icon` (📎 ; le front choisit la
/// sienne d'après l'extension).
pub const ATTACHMENT_ICON: &str = "\u{1F4CE}";

/// Pièce jointe : fichier non-`.md` affiché dans l'arbre (sans frontmatter).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentMeta {
    /// uuid v5 du chemin relatif en minuscules ([`crate::attachment::attachment_id`]) :
    /// change quand la pièce jointe est déplacée ou renommée.
    pub id: Uuid,
    /// Nom complet du fichier, extension comprise.
    pub name: String,
    pub parent_id: Option<Uuid>,
    /// Lu dans `.note/attachments.json` (0 si absent).
    pub sort_order: i32,
    /// Chemin relatif au workspace, séparateur `/`.
    pub relative_path: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl AttachmentMeta {
    /// Vue « noeud » commune avec les pages (`title` = nom complet).
    pub fn to_page_meta(&self) -> PageMeta {
        PageMeta {
            id: self.id,
            title: self.name.clone(),
            icon: ATTACHMENT_ICON.to_string(),
            parent_id: self.parent_id,
            sort_order: self.sort_order,
            created_at: self.created_at,
            updated_at: self.updated_at,
            is_favorite: false,
            is_folder: false,
            relative_path: self.relative_path.clone(),
        }
    }

    /// Propriétés d'affichage / d'ouverture.
    pub fn info(&self) -> AttachmentInfo {
        AttachmentInfo {
            can_open: crate::attachment::can_open(&self.name),
            is_image: crate::attachment::is_image(&self.name),
        }
    }
}

/// Propriétés d'un noeud « pièce jointe » de l'arbre.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentInfo {
    /// Extension dans la liste blanche d'ouverture (décision 15).
    pub can_open: bool,
    /// Image affichable (png, jpg, gif, webp, bmp, avif, svg).
    pub is_image: bool,
}

/// Noeud de l'arbre : page, dossier-page ou pièce jointe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    #[serde(flatten)]
    pub meta: PageMeta,
    /// Nombre d'enfants directs affichés, pages et pièces jointes (`childCount`).
    pub child_count: usize,
    pub children: Vec<TreeNode>,
    /// `Some` pour une pièce jointe (alors `meta.title` = nom complet, sans enfant).
    pub attachment: Option<AttachmentInfo>,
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
