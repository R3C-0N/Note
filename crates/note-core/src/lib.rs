//! `note-core` : coeur de NoteApp (Rust), sans dépendance à Tauri.
//!
//! Stocke les pages comme des fichiers Markdown dans un dossier-workspace, au
//! format **identique** à l'app .NET (`Note.FileSystem`) :
//! - page = `Titre.md` avec un frontmatter `---` / `cle: valeur` / `---`
//!   (`id`, `icon`, `sortOrder`, `createdAt`, `updatedAt`, `isFolder`) ;
//! - page-dossier = sous-dossier contenant `_index.md` ;
//! - `.note/favorites.json`, `.note/index.json`, `.note/workspace.json` ;
//! - pièces jointes = autres fichiers (non réservés), affichés dans l'arbre,
//!   ordre dans `.note/attachments.json` (module [`attachment`]).
//!
//! Le rendu Markdown est fait par le front : le coeur ne manipule que du texte.
//! La recherche plein texte est branchée via [`SearchIndexer`].

pub mod attachment;
pub mod comments;
pub mod dotnote;
pub mod error;
pub mod filename;
pub mod frontmatter;
pub mod fsutil;
pub mod import;
pub mod links;
pub mod model;
pub mod paste;
pub mod recent;
pub mod scanner;
pub mod search;
pub mod store;
pub mod timefmt;
pub mod watcher;
pub mod workspace;

pub use attachment::{
    attachment_id, can_open, image_content_type, is_image, is_reserved, is_svg, synthetic_dir_id,
};
pub use comments::{CommentAnchor, CommentMessage, CommentThread};
pub use error::{CoreError, Result};
pub use fsutil::{SelfWriteTracker, TextEncoding};
pub use import::{
    ImportControl, ImportDest, ImportFailure, ImportMode, ImportReport, ImportedItem, ImportedKind,
    WARN_SOURCE_KEPT,
};
pub use links::{Backlink, LinkKind, PageLink, parse_links};
pub use model::{
    ATTACHMENT_ICON, AttachmentInfo, AttachmentMeta, DEFAULT_FOLDER_ICON, DEFAULT_PAGE_ICON,
    DEFAULT_WORKSPACE_ICON, NEW_FOLDER_ICON, Page, PageMeta, PageTree, TreeNode, Workspace,
};
pub use paste::{FileStamp, ImageKind};
pub use recent::{RecentEntry, RecentPage};
pub use search::{IndexDoc, SearchHit, SearchIndexer};
pub use store::{DeletePreview, FsPageStore, KeptCode, PageStore, PasteUndoOutcome, StoreOptions};
pub use watcher::{PathResolver, WatchEvent, WatchOptions, WorkspaceWatcher};
pub use workspace::{
    init_workspace, is_workspace, load_workspace, read_workspace, update_workspace,
};

pub use uuid::Uuid;
