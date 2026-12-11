use std::path::{Path, PathBuf};

/// Erreurs du moteur de recherche.
#[derive(Debug, thiserror::Error)]
pub enum SearchError {
    /// Un autre processus (ou une autre instance) écrit déjà dans cet index.
    #[error(
        "l'index de recherche « {} » est verrouillé par un autre processus \
         (une autre instance de l'application est peut-être ouverte)",
        path.display()
    )]
    Locked { path: PathBuf },

    /// Erreur d'entrée/sortie sur un fichier de l'index.
    #[error("erreur d'accès à « {} » : {source}", path.display())]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    /// Un document indexé a un identifiant illisible.
    #[error("document d'index invalide (id « {id} »)")]
    CorruptDocument { id: String },

    /// Le verrou interne de l'écrivain a été empoisonné par une panique.
    #[error("l'écrivain de l'index est inutilisable après une panique")]
    Poisoned,

    /// Erreur remontée par tantivy.
    #[error("erreur de l'index de recherche : {0}")]
    Tantivy(#[from] tantivy::TantivyError),
}

impl SearchError {
    pub(crate) fn io(path: &Path, source: std::io::Error) -> Self {
        SearchError::Io {
            path: path.to_path_buf(),
            source,
        }
    }
}
