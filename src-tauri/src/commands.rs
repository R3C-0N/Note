//! Commandes Tauri : enveloppes minces autour de [`AppCore`], exécutées hors du
//! thread principal (`spawn_blocking`) car elles touchent le disque.
//!
//! Les commandes qui agissent sur le workspace actif prennent en premier
//! argument `expectedWorkspaceId` : l'id du workspace que le front croit actif.
//! S'il ne l'est plus (bascule entre-temps), rien n'est fait et l'erreur
//! `workspaceChanged` est renvoyée.

use std::path::PathBuf;
use std::sync::Arc;

use tauri::State;
use uuid::Uuid;

use crate::attachments::Opener;
use crate::config::{SessionState, Settings};
use crate::dto::{
    AiAttachmentPick, AiRequest, AiSetupAction, AiSetupStart, AiStart, AiStatus, AttachReport,
    AttachmentMeta, Backlink, ChartSvgReport, CommentAnchor, CommentMessage, CommentThread,
    DeletePreview, DownloadedImage, FilePasteReport, FileSaveStatus, FileSession, FileTransferMode,
    FileTransferReport, FileView, ImportMode, ImportReport, OpenPageRequest, Page, PageLink,
    PageMeta, PasteReport, PasteUndoReport, RecentPage, SearchHit, TreeNode, WorkspaceInfo,
};
use crate::error::{AppError, AppResult, ErrorKind};
use crate::paste::{
    HEADER_PAGE, HEADER_WORKSPACE, check_paste_size, header_confirmed, header_uuid,
};
use crate::run::{RunLanguage, RunReport, Runner};
use crate::state::AppCore;
use crate::updater::{UpdateCheck, Updater};

/// Boîte de dialogue de choix de dossier (injectée : plugin dialog en production,
/// réponse fixe en test). `None` = annulée.
pub type FolderPicker = Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>;

/// Boîte de dialogue de choix de fichiers à joindre à une question de
/// l'assistant (injectée : plugin dialog en production, réponse fixe en
/// test). Vide = annulée.
pub type FilesPicker = Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>;

/// Boîte de dialogue « Ouvrir… » de la fenêtre « Fichiers » (`.md`, `.txt` ;
/// injectée : plugin dialog en production, réponse fixe en test). Vide = annulée.
pub type OpenFilesPicker = Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>;

/// Fenêtre à montrer (mode fichier simple, décisions du 16/12/2026 § 2 et 11).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowRequest {
    /// Fenêtre principale au premier plan, créée si besoin ; `workspace` :
    /// espace à rendre actif avant de la créer.
    ShowMain { workspace: Option<Uuid> },
}

/// Création et mise au premier plan des fenêtres (injectée par `lib.rs` ;
/// aucune en test).
pub type WindowHook = Arc<dyn Fn(WindowRequest) + Send + Sync>;

/// Appelé avec les réglages enregistrés par `set_settings` (en production :
/// couleur de fond de la fenêtre suivant le thème, voir `window_theme.rs`).
pub type SettingsHook = Arc<dyn Fn(&Settings) + Send + Sync>;

/// État géré par Tauri.
#[derive(Clone)]
pub struct AppState {
    pub core: Arc<AppCore>,
    pub folder_picker: FolderPicker,
    /// Ouverture avec l'application système / révélation dans l'Explorateur
    /// (injectée : `tauri-plugin-opener` en production, enregistreur en test).
    pub opener: Arc<dyn Opener>,
    /// Exécution des blocs de code (injectée : interpréteurs et terminal du
    /// système en production, doublures en test).
    pub runner: Arc<Runner>,
    /// Choix des fichiers à joindre (« Joindre » du panneau Assistant) ;
    /// par défaut aucun (voir [`AppState::with_files_picker`]).
    pub files_picker: FilesPicker,
    /// Mises à jour de l'app ; par défaut désactivées (voir
    /// [`AppState::with_updater`]).
    pub updater: Arc<Updater>,
    /// Action après chaque enregistrement des réglages ; par défaut aucune
    /// (voir [`AppState::with_settings_hook`]).
    pub settings_hook: SettingsHook,
    /// « Ouvrir… » de la fenêtre « Fichiers » ; par défaut aucun fichier.
    pub open_files_picker: OpenFilesPicker,
    /// Fenêtres à montrer ; par défaut rien.
    pub window_hook: WindowHook,
}

impl AppState {
    pub fn new(
        core: Arc<AppCore>,
        folder_picker: FolderPicker,
        opener: Arc<dyn Opener>,
        runner: Arc<Runner>,
    ) -> Self {
        Self {
            core,
            folder_picker,
            opener,
            runner,
            files_picker: Arc::new(Vec::new),
            updater: Arc::new(Updater::disabled(env!("CARGO_PKG_VERSION"))),
            settings_hook: Arc::new(|_| {}),
            open_files_picker: Arc::new(Vec::new),
            window_hook: Arc::new(|_| {}),
        }
    }

    /// Installe la boîte « Ouvrir… » de la fenêtre « Fichiers ».
    pub fn with_open_files_picker(mut self, picker: OpenFilesPicker) -> Self {
        self.open_files_picker = picker;
        self
    }

    /// Installe la création des fenêtres.
    pub fn with_window_hook(mut self, hook: WindowHook) -> Self {
        self.window_hook = hook;
        self
    }

    /// Installe la boîte de dialogue de choix des fichiers à joindre.
    pub fn with_files_picker(mut self, files_picker: FilesPicker) -> Self {
        self.files_picker = files_picker;
        self
    }

    /// Installe le gestionnaire des mises à jour.
    pub fn with_updater(mut self, updater: Arc<Updater>) -> Self {
        self.updater = updater;
        self
    }

    /// Installe l'action lancée après chaque enregistrement des réglages.
    pub fn with_settings_hook(mut self, hook: SettingsHook) -> Self {
        self.settings_hook = hook;
        self
    }
}

async fn blocking<T, F>(state: &AppState, f: F) -> AppResult<T>
where
    T: Send + 'static,
    F: FnOnce(&AppCore) -> AppResult<T> + Send + 'static,
{
    let core = Arc::clone(&state.core);
    tauri::async_runtime::spawn_blocking(move || f(&core))
        .await
        .map_err(|e| AppError::internal(format!("tâche interrompue : {e}")))?
}

// ------------------------------------------------------------------ workspaces

/// Workspaces enregistrés sur cette machine.
#[tauri::command]
#[specta::specta]
pub async fn list_workspaces(state: State<'_, AppState>) -> AppResult<Vec<WorkspaceInfo>> {
    blocking(&state, |c| c.list_workspaces()).await
}

/// Ajoute un dossier existant au registre (ne change pas le workspace actif).
#[tauri::command]
#[specta::specta]
pub async fn add_existing_workspace(
    state: State<'_, AppState>,
    path: String,
) -> AppResult<WorkspaceInfo> {
    blocking(&state, move |c| c.add_existing_workspace(&path)).await
}

/// Crée (si besoin) le dossier, l'initialise en workspace et l'ajoute au registre.
#[tauri::command]
#[specta::specta]
pub async fn create_workspace(
    state: State<'_, AppState>,
    path: String,
    name: String,
) -> AppResult<WorkspaceInfo> {
    blocking(&state, move |c| c.create_workspace(&path, &name)).await
}

/// Retire un workspace du registre, sans toucher au disque.
#[tauri::command]
#[specta::specta]
pub async fn remove_workspace(state: State<'_, AppState>, id: Uuid) -> AppResult<()> {
    blocking(&state, move |c| c.remove_workspace(id)).await
}

#[tauri::command]
#[specta::specta]
pub async fn rename_workspace(
    state: State<'_, AppState>,
    id: Uuid,
    name: String,
) -> AppResult<WorkspaceInfo> {
    blocking(&state, move |c| c.rename_workspace(id, &name)).await
}

#[tauri::command]
#[specta::specta]
pub async fn set_workspace_icon(
    state: State<'_, AppState>,
    id: Uuid,
    icon: String,
) -> AppResult<WorkspaceInfo> {
    blocking(&state, move |c| c.set_workspace_icon(id, &icon)).await
}

/// Ferme le workspace actif et ouvre `id` (émet `workspace-changed`).
#[tauri::command]
#[specta::specta]
pub async fn set_active_workspace(
    state: State<'_, AppState>,
    id: Uuid,
) -> AppResult<WorkspaceInfo> {
    blocking(&state, move |c| c.set_active_workspace(id)).await
}

/// Workspace actif (`null` si aucun) ; l'ouvre s'il ne l'est pas encore.
#[tauri::command]
#[specta::specta]
pub async fn get_active_workspace(state: State<'_, AppState>) -> AppResult<Option<WorkspaceInfo>> {
    blocking(&state, |c| c.get_active_workspace()).await
}

/// Boîte de dialogue native de choix de dossier (`null` si annulée).
#[tauri::command]
#[specta::specta]
pub async fn pick_folder(state: State<'_, AppState>) -> AppResult<Option<String>> {
    let picker = Arc::clone(&state.folder_picker);
    let picked = tauri::async_runtime::spawn_blocking(move || picker())
        .await
        .map_err(|e| AppError::internal(format!("tâche interrompue : {e}")))?;
    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

// ----------------------------------------------------------------------- pages

#[tauri::command]
#[specta::specta]
pub async fn get_tree(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
) -> AppResult<Vec<TreeNode>> {
    blocking(&state, move |c| c.tree(expected_workspace_id)).await
}

#[tauri::command]
#[specta::specta]
pub async fn get_page(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
) -> AppResult<Page> {
    blocking(&state, move |c| c.get_page(expected_workspace_id, id)).await
}

/// Crée une page en dernière position sous `parentId` (`null` = racine).
#[tauri::command]
#[specta::specta]
pub async fn create_page(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    parent_id: Option<Uuid>,
    title: String,
) -> AppResult<Page> {
    blocking(&state, move |c| {
        c.create_page(expected_workspace_id, parent_id, &title)
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn create_folder(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    parent_id: Option<Uuid>,
    title: String,
) -> AppResult<Page> {
    blocking(&state, move |c| {
        c.create_folder(expected_workspace_id, parent_id, &title)
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn update_content(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
    content: String,
) -> AppResult<PageMeta> {
    blocking(&state, move |c| {
        c.update_content(expected_workspace_id, id, &content)
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn update_icon(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
    icon: String,
) -> AppResult<PageMeta> {
    blocking(&state, move |c| {
        c.update_icon(expected_workspace_id, id, &icon)
    })
    .await
}

/// Renomme le fichier/dossier ; le titre effectif (rendu unique) est renvoyé.
#[tauri::command]
#[specta::specta]
pub async fn rename_page(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
    title: String,
) -> AppResult<PageMeta> {
    blocking(&state, move |c| {
        c.rename_page(expected_workspace_id, id, &title)
    })
    .await
}

/// Déplace sous `newParentId` (`null` = racine) à la position `index`.
/// Accepte aussi l'id d'une pièce jointe : renvoie alors sa vue « noeud », sous
/// son nouvel id si elle a changé de dossier (l'id suit le chemin).
#[tauri::command]
#[specta::specta]
pub async fn move_page(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
    new_parent_id: Option<Uuid>,
    index: u32,
) -> AppResult<PageMeta> {
    blocking(&state, move |c| {
        c.move_page(expected_workspace_id, id, new_parent_id, index)
    })
    .await
}

/// Réordonne les enfants de `parentId`, pages et pièces jointes mêlées (les
/// absents de `orderedIds` suivent).
#[tauri::command]
#[specta::specta]
pub async fn reorder(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    parent_id: Option<Uuid>,
    ordered_ids: Vec<Uuid>,
) -> AppResult<()> {
    blocking(&state, move |c| {
        c.reorder(expected_workspace_id, parent_id, &ordered_ids)
    })
    .await
}

/// Ce que supprimerait `delete_page` : à confirmer quand `otherFiles > 0`.
#[tauri::command]
#[specta::specta]
pub async fn delete_preview(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
) -> AppResult<DeletePreview> {
    blocking(&state, move |c| c.delete_preview(expected_workspace_id, id)).await
}

/// Supprime (récursivement pour un dossier) ; renvoie les ids supprimés.
#[tauri::command]
#[specta::specta]
pub async fn delete_page(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
) -> AppResult<Vec<Uuid>> {
    blocking(&state, move |c| c.delete_page(expected_workspace_id, id)).await
}

/// Renomme une pièce jointe : `name` = nom **complet**, extension comprise (rendu
/// unique dans le dossier). Renvoie la pièce jointe sous son **nouvel id**.
/// Nom vide, réservé (`.xxx`, `~$xxx`, `~xxx.tmp`) ou en `.md` : `invalidInput`.
/// Noms Windows réservés : `_` ajouté au radical, extension gardée (`con.png` → `con_.png`).
#[tauri::command]
#[specta::specta]
pub async fn rename_attachment(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
    name: String,
) -> AppResult<AttachmentMeta> {
    blocking(&state, move |c| {
        c.rename_attachment(expected_workspace_id, id, &name)
    })
    .await
}

/// Supprime le fichier d'une pièce jointe. Pour la déplacer ou la réordonner :
/// `movePage` / `reorder`, qui acceptent son id.
#[tauri::command]
#[specta::specta]
pub async fn delete_attachment(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
) -> AppResult<()> {
    blocking(&state, move |c| {
        c.delete_attachment(expected_workspace_id, id)
    })
    .await
}

/// Ouvre la pièce jointe `id` avec l'application système. Seulement si son
/// extension (nom normalisé : points et espaces finaux retirés, minuscules) est
/// dans la liste blanche de Rust, sinon `invalidInput` : le front propose alors
/// `revealAttachment`. Id inconnu ou fichier disparu : `notFound`.
#[tauri::command]
#[specta::specta]
pub async fn open_attachment(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
) -> AppResult<()> {
    let opener = Arc::clone(&state.opener);
    blocking(&state, move |c| {
        c.open_attachment(expected_workspace_id, id, opener.as_ref())
    })
    .await
}

/// Ouvre l'Explorateur sur le dossier de la pièce jointe `id`, fichier
/// sélectionné (toute extension). Id inconnu ou fichier disparu : `notFound`.
#[tauri::command]
#[specta::specta]
pub async fn reveal_attachment(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
) -> AppResult<()> {
    let opener = Arc::clone(&state.opener);
    blocking(&state, move |c| {
        c.reveal_attachment(expected_workspace_id, id, opener.as_ref())
    })
    .await
}

/// Exécute le bloc de code `code` (langage `language`) de la page `pageId`
/// dans un terminal externe (nouvel onglet de Windows Terminal, sinon une
/// console), dans le dossier de la page ; ne l'attend pas. Le front doit avoir
/// **enregistré** la page : `code` doit figurer dans un bloc de ce langage du
/// contenu enregistré, sinon `invalidInput` (rien n'est lancé). Refus
/// `invalidInput` aussi pour une pièce jointe, un code de plus de 1 Mo ou
/// contenant des caractères invisibles (contrôles et marques de direction,
/// espace sans largeur…) ; `notFound` si le dossier de la page a disparu ;
/// `unavailable` si l'interpréteur ou le terminal manque, ou hors de Windows
/// (message à afficher tel quel). Chaque demande, refusée ou lancée, est
/// notée dans le journal local (`run-log.jsonl` : taille et empreinte du
/// code, jamais le code).
#[tauri::command]
#[specta::specta]
pub async fn run_code_block(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    page_id: Uuid,
    language: RunLanguage,
    code: String,
) -> AppResult<RunReport> {
    let runner = Arc::clone(&state.runner);
    blocking(&state, move |c| {
        c.run_code_block(expected_workspace_id, page_id, language, &code, &runner)
    })
    .await
}

/// Importe un dépôt de fichiers dans l'arbre (`dropId` rangé par le handler
/// WebView2 ; jamais de chemin venant de la page) : `.md` ⇒ pages, autres
/// fichiers ⇒ pièces jointes, dossiers ⇒ import récursif, sous `parentId` à la
/// position `index`, dans l'ordre du dépôt. `mode` : `copy` (défaut) ou `move`
/// (Maj). Chaque élément à part : `imported` / `failed` (`invalidImport` =
/// source refusée), `cancelled` après `cancelImport`. `dropId` inconnu, expiré
/// ou déjà consommé : `invalidInput` (rien n'est fait). Progression :
/// `import-progress` ; un seul `tree-changed` à la fin.
#[tauri::command]
#[specta::specta]
pub async fn import_files(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    drop_id: String,
    parent_id: Option<Uuid>,
    index: u32,
    mode: ImportMode,
) -> AppResult<ImportReport> {
    blocking(&state, move |c| {
        c.import_files(expected_workspace_id, &drop_id, parent_id, index, mode)
    })
    .await
}

/// Dépôt sur l'éditeur de la page `pageId` : pièces jointes copiées dans le
/// dossier de son `.md` réel (page-dossier : dans son dossier), `.md` ⇒ pages
/// sœurs en dernier ; `links` = liens à insérer au point de dépôt, un par
/// élément importé, dans l'ordre du dépôt. Mêmes règles que `importFiles`.
#[tauri::command]
#[specta::specta]
pub async fn attach_files(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    drop_id: String,
    page_id: Uuid,
    mode: ImportMode,
) -> AppResult<AttachReport> {
    blocking(&state, move |c| {
        c.attach_files(expected_workspace_id, &drop_id, page_id, mode)
    })
    .await
}

/// Annule l'import `dropId` (fichier en cours abandonné, éléments déjà importés
/// gardés ; en Maj, plus aucune source supprimée) : la commande d'import renvoie
/// un rapport partiel. `true` si un import était en cours.
#[tauri::command]
#[specta::specta]
pub async fn cancel_import(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    drop_id: String,
) -> AppResult<bool> {
    blocking(&state, move |c| {
        c.cancel_import(expected_workspace_id, &drop_id)
    })
    .await
}

/// Image collée sans chemin (capture d'écran…) sur l'éditeur de la page :
/// **corps binaire** (`InvokeBody::Raw`), en-têtes `x-note-workspace` (id du
/// workspace attendu), `x-note-page` (id de la page) et, au-delà de 50 Mo,
/// `x-note-confirmed-large: 1`. Aucun nom transmis : format lu dans la
/// signature (PNG, JPEG, GIF, WebP, BMP, AVIF), nom horodaté (heure locale),
/// au plus 256 Mo. **Hors specta** (`tauri::ipc::Request` n'a pas de type
/// TypeScript) : servie par [`crate::invoke_handler`], enveloppe TS écrite à
/// la main (`ui/src/lib/pasteTransport.ts`).
#[tauri::command]
pub async fn paste_image(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> AppResult<PasteReport> {
    let headers = request.headers();
    let ws = header_uuid(headers, HEADER_WORKSPACE)?;
    let page = header_uuid(headers, HEADER_PAGE)?;
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err(AppError::new(
            ErrorKind::InvalidInput,
            "image collée : corps binaire attendu",
        ));
    };
    // Taille contrôlée avant toute copie ou écriture.
    check_paste_size(data.len() as u64, header_confirmed(headers))?;
    // Copie volontaire (pic mémoire = 2 × la taille, 512 Mo au plus) :
    // `Request::body()` ne rend qu'un emprunt du message IPC, qui ne peut pas
    // franchir `spawn_blocking` ; écrire ici, sur un fil du runtime async,
    // bloquerait ce fil pendant toute l'écriture (et le hachage).
    let data = data.clone();
    let at = chrono::Local::now().naive_local();
    blocking(&state, move |c| c.paste_image(ws, page, &data, at)).await
}

/// Ctrl+Z d'un collage (ou d'un dépôt en copie sur l'éditeur) : fichier de
/// chaque jeton mis de côté s'il est inchangé, au même chemin, et sans autre
/// page qui y renvoie ; sinon laissé en place (`kept`, avec la raison).
#[tauri::command]
#[specta::specta]
pub async fn undo_paste(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    tokens: Vec<Uuid>,
) -> AppResult<PasteUndoReport> {
    blocking(&state, move |c| {
        c.undo_paste(expected_workspace_id, &tokens)
    })
    .await
}

/// Ctrl+Y d'un collage annulé : fichier remis dans le dossier actuel de la
/// page si le nom est libre ; sinon gardé de côté (`kept`, avec la raison).
#[tauri::command]
#[specta::specta]
pub async fn redo_paste(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    tokens: Vec<Uuid>,
) -> AppResult<PasteUndoReport> {
    blocking(&state, move |c| {
        c.redo_paste(expected_workspace_id, &tokens)
    })
    .await
}

/// Images web d'un collage (`<img src="https://…">` d'une sélection web),
/// après confirmation par l'utilisateur : téléchargées par Rust (http/https,
/// adresses publiques seulement, 3 redirections, 10 s de connexion, 30 s en
/// tout, 256 Mo au plus, signature d'image vérifiée), puis écrites comme une
/// image collée sur la page. Un résultat par adresse, dans l'ordre : `pasted`
/// (lien et jeton d'annulation, comme `paste_image`) ou `failure` (le lien
/// n'est pas inséré). Au plus 50 adresses.
#[tauri::command]
#[specta::specta]
pub async fn download_images(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    page_id: Uuid,
    urls: Vec<String>,
) -> AppResult<Vec<DownloadedImage>> {
    blocking(&state, move |c| {
        c.download_images(expected_workspace_id, page_id, &urls)
    })
    .await
}

/// Jetons dont l'historique a disparu : oubliés ; fichier mis de côté envoyé
/// à la corbeille.
#[tauri::command]
#[specta::specta]
pub async fn release_pastes(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    tokens: Vec<Uuid>,
) -> AppResult<()> {
    blocking(&state, move |c| {
        c.release_pastes(expected_workspace_id, &tokens)
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn list_favorites(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
) -> AppResult<Vec<PageMeta>> {
    blocking(&state, move |c| c.favorites(expected_workspace_id)).await
}

/// Bascule l'épingle ; renvoie le nouvel état.
#[tauri::command]
#[specta::specta]
pub async fn toggle_favorite(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
) -> AppResult<bool> {
    blocking(&state, move |c| {
        c.toggle_favorite(expected_workspace_id, id)
    })
    .await
}

/// Recherche plein texte (limite par défaut 50, max 500).
#[tauri::command]
#[specta::specta]
pub async fn search(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    query: String,
    limit: Option<u32>,
) -> AppResult<Vec<SearchHit>> {
    blocking(&state, move |c| {
        c.search(expected_workspace_id, &query, limit)
    })
    .await
}

// ------------------------------------------- liens, récents, navigation

/// Liens sortants de la page (ordre du texte), cibles résolues.
#[tauri::command]
#[specta::specta]
pub async fn outgoing_links(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
) -> AppResult<Vec<PageLink>> {
    blocking(&state, move |c| c.outgoing_links(expected_workspace_id, id)).await
}

/// Liens entrants (« Linked from »).
#[tauri::command]
#[specta::specta]
pub async fn backlinks(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
) -> AppResult<Vec<Backlink>> {
    blocking(&state, move |c| c.backlinks(expected_workspace_id, id)).await
}

/// Résout un lien cliqué dans la page `fromId` (`[[Titre]]`, `Titre`, `chemin.md`...) ;
/// `null` = lien cassé. Peut renvoyer l'id d'une **pièce jointe** (`image.png`,
/// `[t](<a b.pdf>)`) : ce n'est pas une page (`getPage` la refuse).
#[tauri::command]
#[specta::specta]
pub async fn resolve_link(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    from_id: Uuid,
    raw: String,
) -> AppResult<Option<Uuid>> {
    blocking(&state, move |c| {
        c.resolve_link(expected_workspace_id, from_id, &raw)
    })
    .await
}

/// Note l'ouverture d'une page (section « Recent »).
#[tauri::command]
#[specta::specta]
pub async fn mark_opened(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
) -> AppResult<()> {
    blocking(&state, move |c| c.mark_opened(expected_workspace_id, id)).await
}

/// Pages récentes, plus récente d'abord (limite par défaut 10).
#[tauri::command]
#[specta::specta]
pub async fn recent(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    limit: Option<u32>,
) -> AppResult<Vec<RecentPage>> {
    blocking(&state, move |c| c.recent(expected_workspace_id, limit)).await
}

/// Ancêtres de la page, racine d'abord (page exclue).
#[tauri::command]
#[specta::specta]
pub async fn breadcrumb(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    id: Uuid,
) -> AppResult<Vec<PageMeta>> {
    blocking(&state, move |c| c.breadcrumb(expected_workspace_id, id)).await
}

/// « New note » : page « Untitled » (numérotée si besoin) en dernière position.
#[tauri::command]
#[specta::specta]
pub async fn create_quick_note(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    parent_id: Option<Uuid>,
) -> AppResult<Page> {
    blocking(&state, move |c| {
        c.create_quick_note(expected_workspace_id, parent_id)
    })
    .await
}

// -------------------------------------------------------------- commentaires

#[tauri::command]
#[specta::specta]
pub async fn list_comments(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    page_id: Uuid,
) -> AppResult<Vec<CommentThread>> {
    blocking(&state, move |c| {
        c.list_comments(expected_workspace_id, page_id)
    })
    .await
}

/// Ouvre un fil ancré sur `anchor` avec un premier message.
#[tauri::command]
#[specta::specta]
pub async fn add_comment_thread(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    page_id: Uuid,
    anchor: CommentAnchor,
    body: String,
    author: Option<String>,
) -> AppResult<CommentThread> {
    blocking(&state, move |c| {
        c.add_comment_thread(
            expected_workspace_id,
            page_id,
            anchor,
            &body,
            author.as_deref(),
        )
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn reply_comment(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    page_id: Uuid,
    thread_id: Uuid,
    body: String,
    author: Option<String>,
) -> AppResult<CommentMessage> {
    blocking(&state, move |c| {
        c.reply_comment(
            expected_workspace_id,
            page_id,
            thread_id,
            &body,
            author.as_deref(),
        )
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn edit_comment(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    page_id: Uuid,
    thread_id: Uuid,
    message_id: Uuid,
    body: String,
) -> AppResult<CommentMessage> {
    blocking(&state, move |c| {
        c.edit_comment(expected_workspace_id, page_id, thread_id, message_id, &body)
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn set_thread_resolved(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    page_id: Uuid,
    thread_id: Uuid,
    resolved: bool,
) -> AppResult<CommentThread> {
    blocking(&state, move |c| {
        c.set_thread_resolved(expected_workspace_id, page_id, thread_id, resolved)
    })
    .await
}

/// Supprime un message (le fil disparaît s'il devient vide).
#[tauri::command]
#[specta::specta]
pub async fn delete_comment(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    page_id: Uuid,
    thread_id: Uuid,
    message_id: Uuid,
) -> AppResult<()> {
    blocking(&state, move |c| {
        c.delete_comment(expected_workspace_id, page_id, thread_id, message_id)
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn delete_thread(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    page_id: Uuid,
    thread_id: Uuid,
) -> AppResult<()> {
    blocking(&state, move |c| {
        c.delete_thread(expected_workspace_id, page_id, thread_id)
    })
    .await
}

// -------------------------------------------------------- réglages / session

#[tauri::command]
#[specta::specta]
pub async fn get_settings(state: State<'_, AppState>) -> AppResult<Settings> {
    blocking(&state, |c| c.get_settings()).await
}

/// Enregistre les réglages ; renvoie la valeur normalisée.
#[tauri::command]
#[specta::specta]
pub async fn set_settings(state: State<'_, AppState>, settings: Settings) -> AppResult<Settings> {
    let saved = blocking(&state, move |c| c.set_settings(settings)).await?;
    (state.settings_hook)(&saved);
    Ok(saved)
}

// ------------------------------------------------------------------ mises à jour

/// Recherche une version plus récente de Note (manifeste `latest.json` de la
/// dernière release). `disabled` en développement et dans les binaires de
/// test (aucun appel réseau). Erreur `unavailable` : hors ligne, serveur ou
/// manifeste invalide (le front reste silencieux au démarrage).
#[tauri::command]
#[specta::specta]
pub async fn check_update(state: State<'_, AppState>) -> AppResult<UpdateCheck> {
    let updater = Arc::clone(&state.updater);
    updater.check().await
}

/// Télécharge l'installateur de la version trouvée par le dernier
/// `check_update` (événements `update-progress`) et vérifie sa signature.
/// Rien n'est installé : le front enregistre ensuite le texte en cours (les
/// éditeurs sont non modifiables pendant le téléchargement), puis appelle
/// `install_update`.
#[tauri::command]
#[specta::specta]
pub async fn download_update(state: State<'_, AppState>) -> AppResult<()> {
    let updater = Arc::clone(&state.updater);
    updater.download().await
}

/// Lance l'installateur téléchargé par `download_update`. Sous Windows, en
/// cas de succès, Note se ferme et l'installateur (mode passif) la relance :
/// la promesse ne se résout pas.
#[tauri::command]
#[specta::specta]
pub async fn install_update(state: State<'_, AppState>) -> AppResult<()> {
    let updater = Arc::clone(&state.updater);
    updater.install()
}

/// Session du workspace `workspaceId`, qui doit être l'actif (pages supprimées retirées).
#[tauri::command]
#[specta::specta]
pub async fn get_session(
    state: State<'_, AppState>,
    workspace_id: Uuid,
) -> AppResult<SessionState> {
    blocking(&state, move |c| c.get_session(workspace_id)).await
}

/// Enregistre la session de `workspaceId` (tout workspace enregistré, actif ou non).
#[tauri::command]
#[specta::specta]
pub async fn set_session(
    state: State<'_, AppState>,
    workspace_id: Uuid,
    session: SessionState,
) -> AppResult<SessionState> {
    blocking(&state, move |c| c.set_session(workspace_id, session)).await
}

// ------------------------------------------------------------- assistant IA
//
// Le CLI Claude Code (`claude.exe`, abonnement) est lancé par Rust, un
// processus par demande, sans aucun outil ; la suite d'une demande arrive par
// l'événement `ai-stream` (`crate::ai::AiService`).

/// État de l'assistant sur ce poste (CLI trouvé, version, modèles) ; n'appelle
/// jamais l'IA (la première fois : `claude.exe --version`, 5 s au plus, puis
/// `claude auth status`, 8 s au plus ; résultats en cache).
#[tauri::command]
#[specta::specta]
pub async fn ai_status(state: State<'_, AppState>) -> AppResult<AiStatus> {
    blocking(&state, |c| c.ai_status()).await
}

/// Comme `ai_status`, mais l'état de connexion est relu sans cache (`claude
/// auth status`, 8 s au plus) : bouton « Vérifier » des réglages. Un
/// `notLoggedIn` récent appris d'une demande est levé : la relecture fait foi.
#[tauri::command]
#[specta::specta]
pub async fn ai_recheck(state: State<'_, AppState>) -> AppResult<AiStatus> {
    blocking(&state, |c| c.ai_recheck()).await
}

/// Installation et connexion de Claude Code : le front n'envoie qu'une
/// intention (`install`, `login`, `loginSso`, `logout`, `update`, `openHelp`) ;
/// la commande lancée est une constante du code Rust (installateur officiel
/// d'Anthropic en HTTPS, `claude auth login --claudeai`…), dans une console
/// visible sauf la déconnexion. `started` : la fin arrive par l'événement
/// `ai-setup-done` (sauf `openHelp`) ; `refused` : rien n'est lancé (autre
/// opération en cours, Claude Code absent, lancement impossible), `message`
/// dit pourquoi.
#[tauri::command]
#[specta::specta]
pub async fn ai_setup(
    state: State<'_, AppState>,
    action: AiSetupAction,
) -> AppResult<AiSetupStart> {
    blocking(&state, move |c| c.ai_setup(action)).await
}

/// Lance une demande à l'assistant. Le front choisit `request.requestId` et
/// écoute `ai-stream` **avant** l'appel. `started` : la suite (étapes, texte,
/// un seul événement final `done` ou `error`) arrive par `ai-stream` ;
/// `refused` : rien n'est lancé, aucun événement (`cliMissing`, `busy`,
/// `tooLarge`, `processFailed`). Erreurs de commande : `workspaceChanged`,
/// `notFound` (page inconnue ou pièce jointe), `invalidInput` (champ requis
/// absent, id déjà en cours).
#[tauri::command]
#[specta::specta]
pub async fn ai_start(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    request: AiRequest,
) -> AppResult<AiStart> {
    blocking(&state, move |c| c.ai_start(expected_workspace_id, request)).await
}

/// Annule la demande `requestId` (Stop, Échap, fermeture du panneau…) : elle
/// se termine par `ai-stream` `error` / `cancelled`. `true` si elle était en
/// cours. Sans vérification ni verrou du workspace (comme une annulation d'import).
#[tauri::command]
#[specta::specta]
pub async fn ai_cancel(state: State<'_, AppState>, request_id: Uuid) -> AppResult<bool> {
    state.core.ai_cancel(request_id)
}

/// Pièces jointes d'une question du panneau Assistant, lues depuis un dépôt
/// de l'Explorateur (`dropId` rangé par le handler WebView2, message
/// `note-drop:<id>` ; usage unique, 60 s). Fichiers lus côté Rust (le front ne
/// fournit jamais de chemin) : 5 au plus, image (signature PNG, JPEG, GIF,
/// WebP, BMP, AVIF ; SVG refusé), PDF (`%PDF-`), texte UTF-8 (100 000
/// caractères au plus) ; les autres sont dans `refused` avec un message
/// français. Rien n'est écrit sur disque ni envoyé. `dropId` inconnu, expiré
/// ou déjà utilisé : `invalidInput`.
#[tauri::command]
#[specta::specta]
pub async fn ai_read_dropped_attachments(
    state: State<'_, AppState>,
    drop_id: String,
) -> AppResult<AiAttachmentPick> {
    blocking(&state, move |c| c.ai_read_dropped_attachments(&drop_id)).await
}

/// « Joindre » du panneau Assistant : boîte de dialogue native de choix de
/// fichiers (plusieurs), ouverte par Rust ; fichiers lus comme
/// `aiReadDroppedAttachments`. Annulée : pièce et refus vides.
#[tauri::command]
#[specta::specta]
pub async fn ai_pick_attachments(state: State<'_, AppState>) -> AppResult<AiAttachmentPick> {
    let picker = Arc::clone(&state.files_picker);
    let core = Arc::clone(&state.core);
    tauri::async_runtime::spawn_blocking(move || {
        let paths = picker();
        core.ai_read_picked_attachments(&paths)
    })
    .await
    .map_err(|e| AppError::internal(format!("tâche interrompue : {e}")))?
}

/// Image SVG d'un graphique de l'assistant (texte du bloc ```svg, clôture
/// tolérée) : assainie (liste blanche d'éléments et d'attributs, au plus
/// 512 Ko), puis écrite à côté de la note `pageId` sous « Graphique
/// AAAA-MM-JJ HH-MM-SS.svg ». Renvoie le lien Markdown relatif à insérer
/// (`markdownLink`) et un jeton d'annulation (`undoPaste`). Erreurs :
/// `invalidInput` (SVG refusé), `workspaceChanged`, `notFound` (page inconnue
/// ou pièce jointe).
#[tauri::command]
#[specta::specta]
pub async fn ai_save_chart_svg(
    state: State<'_, AppState>,
    expected_workspace_id: Uuid,
    page_id: Uuid,
    svg: String,
) -> AppResult<ChartSvgReport> {
    let at = chrono::Local::now().naive_local();
    blocking(&state, move |c| {
        c.ai_save_chart_svg(expected_workspace_id, page_id, &svg, at)
    })
    .await
}

// ------------------------------------------------------ mode fichier simple
// Décisions du 16/12/2026 (`docs/decisions-2026-12-16-fichier-simple.md`).
// Aucune commande ne reçoit de chemin : seulement l'id d'un fichier ouvert
// par Rust (§ 8).

/// Fichiers ouverts (ordre des onglets) et messages en attente (consommés).
#[tauri::command]
#[specta::specta]
pub async fn file_session(state: State<'_, AppState>) -> AppResult<FileSession> {
    blocking(&state, |c| Ok(c.files().session())).await
}

/// État du fichier ouvert `fileId` (texte connu compris).
#[tauri::command]
#[specta::specta]
pub async fn file_get(state: State<'_, AppState>, file_id: Uuid) -> AppResult<FileView> {
    blocking(&state, move |c| c.files().get(file_id)).await
}

/// Enregistre le texte (LF) du fichier ouvert `fileId` (§ 5 à 7) : rien
/// d'écrit s'il est identique au texte connu (`unchanged`), s'il a changé
/// sur le disque (`conflict`) ou disparu (`missing`), sauf `force`. Lecture
/// seule : `unsafeWrite`.
#[tauri::command]
#[specta::specta]
pub async fn file_save(
    state: State<'_, AppState>,
    file_id: Uuid,
    text: String,
    force: bool,
) -> AppResult<FileSaveStatus> {
    blocking(&state, move |c| c.files().save(file_id, &text, force)).await
}

/// Relit le fichier ouvert `fileId` sur le disque.
#[tauri::command]
#[specta::specta]
pub async fn file_reload(state: State<'_, AppState>, file_id: Uuid) -> AppResult<FileView> {
    blocking(&state, move |c| c.files().reload(file_id)).await
}

/// Ferme l'onglet `fileId` (rien n'est écrit : le front vide son tampon avant).
#[tauri::command]
#[specta::specta]
pub async fn file_close(state: State<'_, AppState>, file_id: Uuid) -> AppResult<()> {
    blocking(&state, move |c| {
        c.files().close(file_id);
        Ok(())
    })
    .await
}

/// « Ouvrir… » : boîte de dialogue native (`.md`, `.txt`) ouverte par Rust ;
/// fichiers ouverts (ou retrouvés), refus en `files-notice`. Annulée : `[]`.
#[tauri::command]
#[specta::specta]
pub async fn file_open_dialog(state: State<'_, AppState>) -> AppResult<Vec<FileView>> {
    let picker = Arc::clone(&state.open_files_picker);
    blocking(&state, move |c| {
        let paths = picker();
        c.files().open_paths(&paths);
        let wanted: Vec<String> = paths
            .iter()
            .filter_map(|p| dunce::canonicalize(p).ok())
            .map(|p| p.to_string_lossy().to_lowercase())
            .collect();
        Ok(c.files()
            .list()
            .into_iter()
            .filter(|f| wanted.contains(&f.path.to_lowercase()))
            .collect())
    })
    .await
}

/// Montre le fichier ouvert `fileId` dans l'Explorateur.
#[tauri::command]
#[specta::specta]
pub async fn file_reveal(state: State<'_, AppState>, file_id: Uuid) -> AppResult<()> {
    let opener = Arc::clone(&state.opener);
    blocking(&state, move |c| {
        let path = c.files().path_of(file_id)?;
        opener
            .reveal(&path)
            .map_err(|e| AppError::new(ErrorKind::Io, e))
    })
    .await
}

/// « Ajouter à un espace » (§ 11) : copie ou déplace le fichier ouvert
/// `fileId` à la racine de l'espace `workspaceId`, ferme son onglet, puis
/// met la fenêtre principale au premier plan pour ouvrir la page.
#[tauri::command]
#[specta::specta]
pub async fn file_add_to_workspace(
    state: State<'_, AppState>,
    file_id: Uuid,
    workspace_id: Uuid,
    mode: FileTransferMode,
) -> AppResult<FileTransferReport> {
    let report = blocking(&state, move |c| {
        c.file_add_to_workspace(file_id, workspace_id, mode)
    })
    .await?;
    (state.window_hook)(WindowRequest::ShowMain {
        workspace: Some(report.workspace_id),
    });
    Ok(report)
}

/// Page à ouvrir dans la fenêtre principale après « Ajouter à un espace »
/// (consommée ; `null` s'il n'y en a pas).
#[tauri::command]
#[specta::specta]
pub async fn take_open_request(state: State<'_, AppState>) -> AppResult<Option<OpenPageRequest>> {
    blocking(&state, |c| Ok(c.take_open_request())).await
}

/// Demande à l'assistant depuis la fenêtre « Fichiers » (§ 10) : `pageId` =
/// id du fichier ouvert ; portée ramenée à la note ; flux `ai-stream` sous
/// l'espace fictif `FILES_AI_WORKSPACE`.
#[tauri::command]
#[specta::specta]
pub async fn file_ai_start(state: State<'_, AppState>, request: AiRequest) -> AppResult<AiStart> {
    blocking(&state, move |c| c.file_ai_start(request)).await
}

/// Image collée dans le `.md` ouvert (§ 9), corps binaire, en-tête
/// `x-note-file` ; mêmes plafonds que `paste_image`. Écrite dans
/// `<nom>.assets/` ; renvoie le lien relatif. **Hors specta** (enveloppe TS
/// écrite à la main : `ui/src/lib/files/transport.ts`).
#[tauri::command]
pub async fn file_paste_image(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> AppResult<FilePasteReport> {
    let headers = request.headers();
    let file = header_uuid(headers, crate::files::HEADER_FILE)?;
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err(AppError::new(
            ErrorKind::InvalidInput,
            "image collée : corps binaire attendu",
        ));
    };
    check_paste_size(data.len() as u64, header_confirmed(headers))?;
    let data = data.clone();
    let at = chrono::Local::now().naive_local();
    blocking(&state, move |c| c.files().paste_image(file, &data, at)).await
}
