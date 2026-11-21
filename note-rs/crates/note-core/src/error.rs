//! Erreurs du coeur.

use std::path::{Path, PathBuf};

use uuid::Uuid;

/// Erreur unique de `note-core`.
///
/// Sérialisable (sous forme de chaîne) pour pouvoir être renvoyée telle quelle
/// par une commande Tauri.
#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("erreur d'E/S sur {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("JSON invalide dans {path}: {source}")]
    Json {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error("page introuvable: {0}")]
    NotFound(Uuid),
    #[error("la page {0} n'est pas un dossier")]
    NotAFolder(Uuid),
    #[error("déplacement invalide: {0}")]
    InvalidMove(String),
    #[error("workspace invalide: {0}")]
    InvalidWorkspace(String),
    /// Erreur remontée par un [`crate::SearchIndexer`] (ex. adaptateur tantivy).
    #[error("erreur de recherche: {0}")]
    Search(String),
    #[error("erreur de surveillance du dossier: {0}")]
    Watch(String),
    /// Écriture refusée car elle perdrait des données (encodage non décodable…).
    #[error("écriture refusée (perte de données): {0}")]
    UnsafeWrite(String),
    /// Chemin trop long pour Windows (limite ~250 unités UTF-16).
    #[error("chemin trop long: {0}")]
    PathTooLong(String),
    /// Nom de fichier refusé (vide, réservé, extension interdite…).
    #[error("nom invalide: {0}")]
    InvalidName(String),
    /// Source d'import refusée (le workspace lui-même, un dossier qui le
    /// contient ou déjà dedans, lien symbolique ou jonction, nom réservé…).
    #[error("import refusé: {0}")]
    InvalidImport(String),
}

pub type Result<T, E = CoreError> = std::result::Result<T, E>;

impl serde::Serialize for CoreError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

/// Ajoute le chemin concerné à une erreur d'E/S.
pub(crate) trait IoContext<T> {
    fn at(self, path: &Path) -> Result<T>;
}

impl<T> IoContext<T> for std::result::Result<T, std::io::Error> {
    fn at(self, path: &Path) -> Result<T> {
        self.map_err(|source| CoreError::Io {
            path: path.to_path_buf(),
            source,
        })
    }
}
