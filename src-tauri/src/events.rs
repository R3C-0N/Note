//! Événements émis vers le front, et puits abstrait (`EventSink`) pour pouvoir
//! tester la logique sans fenêtre.
//!
//! Noms côté front (kebab-case dérivé du nom du type par tauri-specta) :
//! `workspace-changed`, `workspace-updated`, `tree-changed`, `page-changed`,
//! `pages-rewritten`, `store-warning`, `import-progress`, `ai-stream`,
//! `update-progress` (défini dans `updater.rs`) ; mode fichier simple :
//! `file-opened`, `file-changed`, `files-notice`, `open-page-requested`.

use std::sync::Mutex;

use serde::Serialize;
use specta::Type;
use uuid::Uuid;

use crate::dto::{AiError, AiPhase, AiQuota, AiSetupAction, AiSource, WorkspaceInfo};
use crate::updater::UpdateProgress;

/// Le workspace actif a changé (`null` : plus de workspace actif).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChanged {
    pub workspace: Option<WorkspaceInfo>,
}

/// Nom ou icône d'un workspace modifié (actif ou non). Ne change jamais le
/// workspace actif : seul `workspace-changed` le fait. `workspace.active` est
/// indicatif (calculé à l'émission).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceUpdated {
    pub workspace: WorkspaceInfo,
}

/// L'arbre des pages doit être relu (`get_tree`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct TreeChanged {
    pub workspace_id: Uuid,
    /// `true` : changement fait hors de l'app (détecté sur le disque) ;
    /// `false` : conséquence d'une commande de l'app.
    pub external: bool,
}

/// Le fichier d'une page a été modifié hors de l'app : recharger les panneaux
/// qui l'affichent (`get_page`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct PageChanged {
    pub workspace_id: Uuid,
    /// `null` si le fichier n'a pas pu être rattaché à une page.
    pub id: Option<Uuid>,
    /// Chemin relatif, séparateur `/`.
    pub path: String,
}

/// Avertissements non bloquants (l'opération a réussi ; le disque fait foi) :
/// `FsPageStore::take_warnings` (id non persisté, `index.json` non écrit,
/// fichier sauvegardé en `.bak`, liens non réécrits…) et erreurs de l'index de
/// recherche (verrouillé par une autre instance, corrompu, écriture échouée →
/// recherche simplifiée). Émis après l'ouverture d'un workspace, après chaque
/// mutation et après un rechargement provoqué par le disque.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct StoreWarning {
    pub workspace_id: Option<Uuid>,
    pub messages: Vec<String>,
}

/// Le store a réécrit le contenu de ces pages (liens mis à jour après un
/// renommage ou un déplacement) : recharger les onglets/panneaux qui les affichent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct PagesRewritten {
    pub workspace_id: Uuid,
    pub ids: Vec<Uuid>,
}

/// Progression de la copie d'un fichier importé (`import_files` /
/// `attach_files`), en octets. Au plus ~10 par seconde, plus un en fin de
/// fichier (`done == total`). Nombres en `f64` : specta refuse les entiers
/// 64 bits côté TypeScript (exacts jusqu'à 2^53 octets).
#[derive(Debug, Clone, PartialEq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgress {
    pub workspace_id: Uuid,
    pub drop_id: String,
    /// Nom source du fichier (chemin depuis l'élément déposé pour le contenu
    /// d'un dossier, ex. `Photos/a.png`).
    pub file: String,
    pub done: f64,
    pub total: f64,
}

/// Suite d'une demande à l'assistant (`ai_start` ⇒ `started`). Le front
/// filtre par `workspaceId` + `requestId`. Ordre : `status` (et `sources` en
/// portée « Tout l'espace »), puis des `delta`, et **toujours un seul**
/// événement final : `done` ou `error` (`cancelled` compris). `quota` peut
/// arriver à tout moment avant l'événement final.
#[derive(Debug, Clone, PartialEq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct AiStream {
    pub workspace_id: Uuid,
    pub request_id: Uuid,
    pub event: AiStreamEvent,
}

/// Fin d'une opération lancée par `ai_setup` (installation, connexion,
/// déconnexion, mise à jour de Claude Code). `ok` faux : `message` (français)
/// dit pourquoi. L'interface relit `ai_status` pour l'état à jour.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct AiSetupDone {
    pub action: AiSetupAction,
    pub ok: bool,
    pub message: Option<String>,
}

/// Contenu d'un événement `ai-stream` (discriminé par `type`).
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AiStreamEvent {
    /// Étape en cours.
    Status { phase: AiPhase },
    /// Notes lues (portée « Tout l'espace »), numérotées comme les `[n]` de la réponse.
    Sources { sources: Vec<AiSource> },
    /// Morceau de texte à ajouter à la réponse (regroupés par lots).
    Delta { text: String },
    /// Alerte de limite d'utilisation de l'abonnement.
    Quota { quota: AiQuota },
    /// Réponse complète (fin normale).
    Done,
    /// Fin en erreur : le texte déjà reçu est partiel.
    Error { error: AiError },
}

/// Mode fichier simple : un fichier vient d'être ouvert (ou redemandé alors
/// qu'il l'était déjà) ; la fenêtre « Fichiers » active son onglet (§ 2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct FileOpened {
    pub file_id: Uuid,
}

/// Mode fichier simple : changement fait par un autre programme (§ 7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct FileChanged {
    pub file_id: Uuid,
    pub kind: FileChangeKind,
}

/// Nature d'un changement externe.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum FileChangeKind {
    /// Contenu différent du dernier lu ou écrit (fichier revenu compris).
    Modified,
    /// Supprimé ou déplacé.
    Removed,
}

/// Mode fichier simple : messages à montrer (ouverture refusée…).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct FilesNotice {
    pub messages: Vec<String>,
}

/// Une page attend d'être ouverte dans la fenêtre principale
/// (`take_open_request`), après « Ajouter à un espace » (§ 11).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct OpenPageRequested {
    pub workspace_id: Uuid,
    pub page_id: Uuid,
}

/// Événement applicatif, indépendant de Tauri.
#[derive(Debug, Clone, PartialEq)]
pub enum AppEvent {
    WorkspaceChanged(WorkspaceChanged),
    WorkspaceUpdated(WorkspaceUpdated),
    TreeChanged(TreeChanged),
    PageChanged(PageChanged),
    PagesRewritten(PagesRewritten),
    StoreWarning(StoreWarning),
    ImportProgress(ImportProgress),
    AiStream(AiStream),
    AiSetupDone(AiSetupDone),
    UpdateProgress(UpdateProgress),
    FileOpened(FileOpened),
    FileChanged(FileChanged),
    FilesNotice(FilesNotice),
    OpenPageRequested(OpenPageRequested),
}

/// Destination des événements (Tauri en production, collecteur en test).
pub trait EventSink: Send + Sync {
    fn emit(&self, event: AppEvent);
}

/// Ignore tout.
#[derive(Debug, Default)]
pub struct NoopSink;

impl EventSink for NoopSink {
    fn emit(&self, _event: AppEvent) {}
}

/// Mémorise les événements (tests).
#[derive(Debug, Default)]
pub struct CollectingSink {
    events: Mutex<Vec<AppEvent>>,
}

impl CollectingSink {
    pub fn take(&self) -> Vec<AppEvent> {
        std::mem::take(&mut *self.events.lock().unwrap_or_else(|e| e.into_inner()))
    }

    pub fn snapshot(&self) -> Vec<AppEvent> {
        self.events
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

impl EventSink for CollectingSink {
    fn emit(&self, event: AppEvent) {
        self.events
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(event);
    }
}

/// Émet via le système d'événements de Tauri (typé par tauri-specta).
pub struct TauriSink<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
}

impl<R: tauri::Runtime> TauriSink<R> {
    pub fn new(app: tauri::AppHandle<R>) -> Self {
        Self { app }
    }
}

impl<R: tauri::Runtime> EventSink for TauriSink<R> {
    fn emit(&self, event: AppEvent) {
        use tauri_specta::Event;
        let res = match event {
            AppEvent::WorkspaceChanged(e) => e.emit(&self.app),
            AppEvent::WorkspaceUpdated(e) => e.emit(&self.app),
            AppEvent::TreeChanged(e) => e.emit(&self.app),
            AppEvent::PageChanged(e) => e.emit(&self.app),
            AppEvent::PagesRewritten(e) => e.emit(&self.app),
            AppEvent::StoreWarning(e) => e.emit(&self.app),
            AppEvent::ImportProgress(e) => e.emit(&self.app),
            AppEvent::AiStream(e) => e.emit(&self.app),
            AppEvent::AiSetupDone(e) => e.emit(&self.app),
            AppEvent::UpdateProgress(e) => e.emit(&self.app),
            AppEvent::FileOpened(e) => e.emit(&self.app),
            AppEvent::FileChanged(e) => e.emit(&self.app),
            AppEvent::FilesNotice(e) => e.emit(&self.app),
            AppEvent::OpenPageRequested(e) => e.emit(&self.app),
        };
        if let Err(e) = res {
            eprintln!("note-app: émission d'événement impossible : {e}");
        }
    }
}
