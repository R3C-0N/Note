//! Erreur renvoyée au front sous une forme typée `{ kind, message }`.

use note_core::CoreError;
use serde::{Deserialize, Serialize};
use specta::Type;

/// Catégorie d'erreur, utilisable par le front pour choisir un affichage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ErrorKind {
    /// Page introuvable (supprimée entre-temps, id inconnu).
    NotFound,
    /// La page visée comme parent n'est pas un dossier.
    NotAFolder,
    /// Déplacement impossible (dans un descendant, etc.).
    InvalidMove,
    /// Écriture refusée par le coeur car elle perdrait des données
    /// (fichier dans un encodage non réécrivable, etc.).
    UnsafeWrite,
    /// Chemin trop long pour Windows (titre ou imbrication à raccourcir).
    PathTooLong,
    /// Dossier qui n'est pas un workspace utilisable.
    InvalidWorkspace,
    /// Aucun workspace actif.
    NoActiveWorkspace,
    /// La commande visait un workspace qui n'est plus (ou pas) l'actif :
    /// rien n'a été fait. Le front doit relire l'état du nouveau workspace.
    WorkspaceChanged,
    /// Chemin refusé : vide, relatif, racine de volume, dossier système, profil,
    /// imbriqué dans (ou contenant) un workspace enregistré.
    InvalidPath,
    /// L'application se ferme : plus aucune commande n'est exécutée.
    ShuttingDown,
    /// Workspace inconnu du registre.
    UnknownWorkspace,
    /// Dossier du workspace introuvable sur le disque.
    WorkspaceMissing,
    /// Erreur d'entrée/sortie.
    Io,
    /// Erreur de l'index de recherche.
    Search,
    /// Index de recherche verrouillé par une autre instance.
    IndexLocked,
    /// Surveillance du dossier impossible.
    Watch,
    /// Argument invalide (dont un `dropId` inconnu, expiré ou déjà consommé).
    InvalidInput,
    /// Source d'import refusée (le workspace lui-même, un dossier qui le
    /// contient ou déjà dedans, lien symbolique ou jonction, nom réservé…) :
    /// par fichier, dans `failed` du rapport d'import.
    InvalidImport,
    /// Fonction indisponible sur ce poste : interpréteur ou terminal absent,
    /// système non pris en charge (exécution des blocs de code). Le message
    /// est destiné à l'utilisateur, tel quel.
    Unavailable,
    /// Erreur interne (tâche annulée, panique, ...).
    Internal,
}

/// Erreur d'une commande.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, thiserror::Error)]
#[serde(rename_all = "camelCase")]
#[error("{message}")]
pub struct AppError {
    pub kind: ErrorKind,
    pub message: String,
}

impl AppError {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn no_active() -> Self {
        Self::new(ErrorKind::NoActiveWorkspace, "aucun workspace actif")
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Internal, message)
    }
}

impl From<CoreError> for AppError {
    fn from(e: CoreError) -> Self {
        let kind = match &e {
            CoreError::Io { .. } | CoreError::Json { .. } => ErrorKind::Io,
            CoreError::NotFound(_) => ErrorKind::NotFound,
            CoreError::NotAFolder(_) => ErrorKind::NotAFolder,
            CoreError::InvalidMove(_) => ErrorKind::InvalidMove,
            CoreError::InvalidWorkspace(_) => ErrorKind::InvalidWorkspace,
            CoreError::Search(_) => ErrorKind::Search,
            CoreError::Watch(_) => ErrorKind::Watch,
            CoreError::UnsafeWrite(_) => ErrorKind::UnsafeWrite,
            CoreError::PathTooLong(_) => ErrorKind::PathTooLong,
            CoreError::InvalidName(_) => ErrorKind::InvalidInput,
            CoreError::InvalidImport(_) => ErrorKind::InvalidImport,
        };
        Self::new(kind, e.to_string())
    }
}

impl From<note_search::SearchError> for AppError {
    fn from(e: note_search::SearchError) -> Self {
        let kind = match e {
            note_search::SearchError::Locked { .. } => ErrorKind::IndexLocked,
            _ => ErrorKind::Search,
        };
        Self::new(kind, e.to_string())
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        Self::new(ErrorKind::Io, e.to_string())
    }
}

pub type AppResult<T> = Result<T, AppError>;
