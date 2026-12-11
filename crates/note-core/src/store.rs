//! `PageStore` : port de `Note.FileSystem/Repositories/FilePageRepository.cs`
//! (+ la logique de `Note.Core/Services/PageService.cs` et du `MovePageAsync`
//! de `ShellViewModel`).
//!
//! Règles de sûreté :
//! - **aucune réécriture automatique avec perte** : à l'ouverture, un id manquant
//!   n'est persisté que si la réécriture est sans perte (frontmatter + corps relus à
//!   l'identique, encodage réversible) ; un fichier non décodable n'est jamais réécrit ;
//! - rien n'est écrit lors d'un rechargement (`reload`, `refresh_path`, cache invalidé) :
//!   la persistance d'id n'a lieu qu'à l'ouverture explicite ou à la première mutation ;
//! - le cache n'est modifié qu'après le succès de l'écriture disque ; une erreur
//!   d'E/S au milieu d'une opération structurelle provoque un rescan du disque ;
//! - `.note/index.json`, l'indexer et la réécriture des liens d'autres pages sont
//!   « au mieux » : leurs erreurs n'annulent pas l'opération et sont exposées par
//!   [`FsPageStore::take_warnings`] / [`FsPageStore::take_indexer_error`].
//!
//! Pièces jointes (fichiers non-`.md` affichés dans l'arbre) : table **séparée**
//! des pages (recherche, `index.json`, favoris, récents, `get_page` restent aux
//! pages seules). Elles partagent avec les pages l'ordre des frères
//! (`children_sorted`, `reorder`, `move_page`) ; leur `sortOrder` vit dans
//! `.note/attachments.json`, clé = chemin relatif en minuscules.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use chrono::{NaiveDateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::attachment::{attachment_id, is_hidden_file_name, synthetic_dir_id};
use crate::comments::{self, CommentAnchor, CommentMessage, CommentThread};
use crate::dotnote::{self, IndexEntry};
use crate::error::{CoreError, IoContext, Result};
use crate::filename::{
    INDEX_FILE, MAX_PATH_UTF16, attachment_file_name, file_name_to_title, make_unique,
    title_to_file_name, title_to_folder_name,
};
use crate::frontmatter::{Frontmatter, ParsedDocument, is_lossless, parse, serialize};
use crate::fsutil::{
    Fingerprint, SelfWriteTracker, Target, TextEncoding, atomic_write_to, cleanup_temp_files,
    create_dir, decode, encode, fingerprint, is_vanished, read_decoded, remove_path, rename_path,
};
use crate::import::{
    Copied, HeldSource, ImportControl, ImportDest, ImportFailure, ImportMode, ImportReport,
    ImportedItem, ImportedKind, SourceKind, WARN_SOURCE_KEPT, attachment_link, check_top_source,
    classify_child, clear_readonly, copy_chunked, find_index_file, is_md_name, rename_no_replace,
    source_name, write_tmp_bytes,
};
use crate::links::{self, Backlink, LinkKind, LinkResolver, PageLink, parse_links};
use crate::model::{AttachmentMeta, DEFAULT_PAGE_ICON, NEW_FOLDER_ICON, Page, PageMeta, TreeNode};
use crate::paste::{
    FileStamp, MAX_PASTE_BYTES, STAMP_HASH_LIMIT, file_stamp, hash_bytes, mark_confirmed,
    paste_confirm_marker, paste_token_dir, pasted_image_name, quick_stamp, sniff_image,
    stamp_matches, write_keep_note,
};
use crate::recent::{self, MAX_RECENT, RecentEntry, RecentPage};
use crate::scanner::{is_page_file, is_scanned_dir, scan};
use crate::search::{IndexDoc, SearchHit, SearchIndexer, fallback_search};
use crate::timefmt::{format_dotnet, parse_dotnet};

/// Opérations sur les pages d'un workspace.
pub trait PageStore: Send + Sync {
    /// Dossier racine du workspace.
    fn root(&self) -> &Path;
    /// Arbre complet, enfants triés par `sortOrder`.
    fn tree(&self) -> Result<Vec<TreeNode>>;
    /// Toutes les pages (ordre de l'arbre, en profondeur).
    fn list_pages(&self) -> Result<Vec<PageMeta>>;
    fn get_page(&self, id: Uuid) -> Result<Page>;
    /// Crée une page (`.md`) ou un dossier (`Dossier/_index.md`) en dernière position.
    fn create_page(&self, parent: Option<Uuid>, title: &str, is_folder: bool) -> Result<Page>;
    /// Crée une page avec un contenu initial (import).
    fn import_page(&self, parent: Option<Uuid>, title: &str, content: &str) -> Result<Page>;
    fn update_content(&self, id: Uuid, content: &str) -> Result<PageMeta>;
    fn update_icon(&self, id: Uuid, icon: &str) -> Result<PageMeta>;
    /// Renomme le fichier / dossier ; renvoie le titre effectif (nom unique).
    fn rename(&self, id: Uuid, title: &str) -> Result<PageMeta>;
    /// Déplace sous `new_parent` (None = racine) à la position `index`, puis
    /// renumérote `sortOrder` 0..n des frères (source et destination).
    fn move_page(&self, id: Uuid, new_parent: Option<Uuid>, index: usize) -> Result<PageMeta>;
    /// Réordonne les enfants de `parent` selon `ordered` (les absents suivent).
    fn reorder(&self, parent: Option<Uuid>, ordered: &[Uuid]) -> Result<()>;
    /// Supprime (récursivement pour un dossier, **y compris les fichiers non-notes**
    /// qu'il contient : voir [`PageStore::delete_preview`]). Renvoie les ids supprimés.
    fn delete(&self, id: Uuid) -> Result<Vec<Uuid>>;
    /// Ce que `delete` supprimerait (pour une confirmation dans l'UI).
    fn delete_preview(&self, id: Uuid) -> Result<DeletePreview>;
    /// Favoris triés par titre.
    fn favorites(&self) -> Result<Vec<PageMeta>>;
    /// Bascule le favori ; renvoie le nouvel état.
    fn toggle_favorite(&self, id: Uuid) -> Result<bool>;
    /// Recherche via l'indexer s'il existe, sinon recherche simple insensible à la casse.
    fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>>;
    /// Tous les documents à indexer (pour `SearchIndexer::rebuild`), triés par chemin.
    fn index_docs(&self) -> Result<Vec<IndexDoc>>;
    /// Id de la page dont le fichier (ou le dossier) est `relative_path` (`/` ou `\`).
    fn id_for_path(&self, relative_path: &str) -> Result<Option<Uuid>>;
    /// Relit un fichier modifié hors de l'app (n'écrit jamais). Recharge tout si
    /// l'id a changé ou si le chemin est inconnu. Renvoie l'id rafraîchi.
    fn refresh_path(&self, relative_path: &str) -> Result<Option<Uuid>>;
    /// Rescanne immédiatement le disque (n'écrit aucune page).
    fn reload(&self) -> Result<()>;
    /// Invalide le cache ; le prochain appel rescannera.
    fn invalidate(&self);

    // --- Liens -------------------------------------------------------------

    /// Liens sortants de la page (ordre du texte), cibles résolues.
    fn outgoing_links(&self, id: Uuid) -> Result<Vec<PageLink>>;
    /// Liens entrants ("Linked from"), triés par titre de la page source.
    fn backlinks(&self, id: Uuid) -> Result<Vec<Backlink>>;
    /// Résout un lien tel que cliqué dans la page `from` : `[[Titre#a|b]]`, `Titre`,
    /// `Dossier/Titre`, `[t](chemin.md)` ou `chemin%20relatif.md`. Une destination
    /// de pièce jointe (`[t](image.png)`, `![t](<a b.png>)`, `a%20b.png`) donne
    /// l'id de la pièce jointe.
    fn resolve_link(&self, from: Uuid, raw: &str) -> Result<Option<Uuid>>;
    /// Pages dont le contenu a été réécrit par le store depuis le dernier appel
    /// (réécriture de liens après `rename` / `move_page`) : le front doit recharger
    /// ces onglets. Vide la liste.
    fn take_changed_pages(&self) -> Vec<Uuid>;

    // --- Récents, fil d'Ariane, création rapide ----------------------------

    /// Note l'ouverture d'une page dans `.note/recent.json`.
    fn mark_opened(&self, id: Uuid) -> Result<()>;
    /// Pages ouvertes récemment (plus récente d'abord), complétées par les pages
    /// (hors dossiers) les plus récemment modifiées.
    fn recent(&self, limit: usize) -> Result<Vec<RecentPage>>;
    /// Ancêtres de la page, racine d'abord (la page elle-même est exclue).
    fn breadcrumb(&self, id: Uuid) -> Result<Vec<PageMeta>>;
    /// Crée une page « Untitled » (« Untitled (2) »… si besoin) en dernière position.
    fn create_quick_note(&self, parent: Option<Uuid>) -> Result<Page>;

    // --- Commentaires (`.note/comments/<pageId>.json`) ---------------------

    fn list_comments(&self, page: Uuid) -> Result<Vec<CommentThread>>;
    fn add_comment_thread(
        &self,
        page: Uuid,
        anchor: CommentAnchor,
        body: &str,
        author: Option<&str>,
    ) -> Result<CommentThread>;
    fn reply_comment(
        &self,
        page: Uuid,
        thread: Uuid,
        body: &str,
        author: Option<&str>,
    ) -> Result<CommentMessage>;
    fn edit_comment(
        &self,
        page: Uuid,
        thread: Uuid,
        message: Uuid,
        body: &str,
    ) -> Result<CommentMessage>;
    fn set_thread_resolved(
        &self,
        page: Uuid,
        thread: Uuid,
        resolved: bool,
    ) -> Result<CommentThread>;
    /// Supprime un message ; le fil est supprimé s'il devient vide.
    fn delete_comment(&self, page: Uuid, thread: Uuid, message: Uuid) -> Result<()>;
    fn delete_thread(&self, page: Uuid, thread: Uuid) -> Result<()>;

    // --- Pièces jointes ----------------------------------------------------
    //
    // `move_page` et `reorder` acceptent aussi leurs ids ; `move_page` renvoie
    // alors la vue « noeud » de la pièce jointe (nouvel id : il suit le chemin).

    /// Pièce jointe d'id `id`.
    fn get_attachment(&self, id: Uuid) -> Result<AttachmentMeta>;
    /// Renomme : `name` = nom **complet**, extension comprise (rendu unique dans
    /// le dossier). Renvoie la pièce jointe sous son nouvel id.
    fn rename_attachment(&self, id: Uuid, name: &str) -> Result<AttachmentMeta>;
    /// Supprime le fichier.
    fn delete_attachment(&self, id: Uuid) -> Result<()>;
}

/// Résultat de [`PageStore::delete_preview`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletePreview {
    /// Noeuds supprimés (la page elle-même et, pour un dossier, ses descendants :
    /// pages **et pièces jointes**), triés par chemin.
    pub pages: Vec<Uuid>,
    /// Parmi `pages`, les ids des **pièces jointes** (même ordre) : le front compte
    /// pages et pièces jointes sans dépendre de son arbre local.
    pub attachments: Vec<Uuid>,
    /// Autres fichiers du dossier qui seraient supprimés sans être affichés
    /// (noms réservés, contenu des dossiers cachés, fichiers pas encore relus…).
    pub other_files: usize,
}

/// Issue de l'annulation ou du rétablissement d'un collage, pour un fichier.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PasteUndoOutcome {
    /// Fichier mis de côté (`.note/paste-undo/<jeton>/`).
    Stashed,
    /// Fichier remis en place, sous ce nouvel id (chemin relatif `rel`).
    Restored { id: Uuid, rel: String },
    /// Fichier laissé où il est (en place pour une annulation, de côté pour
    /// un rétablissement) : motif exploitable et raison à afficher.
    Kept { code: KeptCode, reason: String },
}

/// Motif d'un fichier laissé où il est par l'annulation ou le rétablissement
/// d'un collage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeptCode {
    /// Renommé, déplacé ou supprimé depuis le collage.
    Missing,
    /// Contenu, taille ou date changés.
    Modified,
    /// Une autre page (enregistrée) y renvoie.
    LinkedElsewhere,
    /// Rétablissement : un fichier du même nom occupe la place.
    NameTaken,
    /// Rétablissement : la page ou son dossier n'existe plus.
    PageMissing,
    /// Rétablissement : le fichier mis de côté a disparu.
    StashMissing,
    /// Modifié pendant l'annulation et impossible à remettre en place :
    /// gardé dans `.note/paste-undo/<jeton>/`, jamais purgé.
    Pinned,
    /// Erreur d'entrée-sortie (renommage, lecture).
    Io,
}

/// Rappel de test de [`FsPageStore::set_stash_hook`].
pub type StashHook = Arc<dyn Fn(&Path) + Send + Sync>;

/// Options d'ouverture.
#[derive(Clone)]
pub struct StoreOptions {
    /// Index plein texte (tantivy via la couche Tauri). `None` : recherche de repli.
    pub indexer: Option<Arc<dyn SearchIndexer>>,
    /// À l'ouverture explicite (`open`/`open_with`), écrit un frontmatter quand l'id
    /// manque ou est dupliqué — **seulement si la réécriture est sans perte**. Le .NET
    /// ne le fait pas (id régénéré à chaque scan, WorkspaceScanner.cs:68,133).
    pub persist_missing_ids: bool,
    /// Réécrit `.note/index.json` après un scan s'il est périmé.
    pub sync_index_json: bool,
    /// Durée pendant laquelle une écriture du store est reconnue par le watcher.
    pub self_write_ttl: Duration,
    /// Réécrit les liens (`[[...]]`, `[..](..md)`) des pages après un renommage
    /// ou un déplacement. Pages touchées : [`PageStore::take_changed_pages`].
    pub rewrite_links: bool,
}

impl Default for StoreOptions {
    fn default() -> Self {
        Self {
            indexer: None,
            persist_missing_ids: true,
            sync_index_json: true,
            self_write_ttl: Duration::from_secs(3),
            rewrite_links: true,
        }
    }
}

impl std::fmt::Debug for StoreOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoreOptions")
            .field("indexer", &self.indexer.is_some())
            .field("persist_missing_ids", &self.persist_missing_ids)
            .field("sync_index_json", &self.sync_index_json)
            .field("self_write_ttl", &self.self_write_ttl)
            .field("rewrite_links", &self.rewrite_links)
            .finish()
    }
}

#[derive(Debug, Clone)]
struct Entry {
    meta: PageMeta,
    content: String,
    fm: Frontmatter,
    encoding: TextEncoding,
    /// Dossier sans `_index.md` sur disque.
    synthetic: bool,
    /// Id non encore écrit dans le fichier.
    generated_id: bool,
    /// Empreinte du fichier au moment où `content`/`fm` en ont été lus ou écrits :
    /// les écritures de fond (renumérotation, réécriture de liens) ne remplacent
    /// jamais un fichier qui a changé (ou disparu) depuis.
    disk: Option<Fingerprint>,
}

#[derive(Debug, Default)]
struct Inner {
    loaded: bool,
    pages: HashMap<Uuid, Entry>,
    /// Ordre conservé ; peut contenir des ids inconnus (comme le .NET).
    favorites: Vec<Uuid>,
    /// `favorites.json` illisible : sauvegardé en `.bak` avant toute réécriture.
    favorites_unreadable: bool,
    /// Liens sortants analysés et résolus, par page source.
    links: HashMap<Uuid, Vec<PageLink>>,
    recent: Vec<RecentEntry>,
    recent_unreadable: bool,
    changed_pages: Vec<Uuid>,
    /// Écritures de fond non faites pendant l'opération en cours (fichier modifié
    /// ou supprimé hors de l'app) : un seul avertissement par opération.
    skipped: Vec<String>,
    /// Pièces jointes, table séparée des pages.
    attachments: HashMap<Uuid, AttachmentMeta>,
    /// `attachments.json` illisible : sauvegardé en `.bak` avant toute réécriture.
    att_unreadable: bool,
    /// Ordre ou chemins des pièces jointes modifiés depuis la dernière écriture
    /// réussie de `attachments.json`.
    att_dirty: bool,
    /// Entrées de `attachments.json` sans pièce jointe au dernier chargement :
    /// ignorées en mémoire mais **jamais purgées par un chargement** (un fichier
    /// peut être absent un instant, Word enregistrant via un temporaire). Elles ne
    /// sont retirées qu'à la prochaine écriture due à une opération de l'app, et
    /// seulement si leur fichier est toujours absent à ce moment-là.
    att_orphans: BTreeMap<String, i32>,
    /// Pièces jointes déplacées ou renommées pendant l'opération structurelle en
    /// cours (ancien id → nouvel id : l'id v5 suit le chemin). Vidé par
    /// [`FsPageStore::snapshot`], lu par `rewrite_after_structure`.
    att_moved: HashMap<Uuid, Uuid>,
}

/// Remplacement (début, fin, ancien texte, nouveau texte) dans un contenu.
type TextEdit = (usize, usize, String, String);

/// État des liens avant une opération structurelle (renommage, déplacement).
struct LinkSnapshot {
    links: HashMap<Uuid, Vec<PageLink>>,
    resolver: LinkResolver,
}

/// Implémentation fichiers de [`PageStore`], partageable (`Arc<FsPageStore>`).
pub struct FsPageStore {
    root: PathBuf,
    options: StoreOptions,
    tracker: Arc<SelfWriteTracker>,
    inner: Mutex<Inner>,
    indexer_error: Mutex<Option<String>>,
    warnings: Mutex<Vec<String>>,
    /// Feuille : chemins relatifs (minuscules) choisis par un import dont la
    /// copie est en cours hors du verrou `inner` : [`FsPageStore::existing_names`]
    /// les compte comme pris, pour qu'aucune autre opération ne les réutilise.
    reserved: Mutex<HashSet<String>>,
    /// Tests : Maj sans `rename` direct ([`FsPageStore::set_import_move_by_copy`]).
    move_by_copy: std::sync::atomic::AtomicBool,
    /// Tests : appelé après la mise de côté d'un fichier ([`FsPageStore::set_stash_hook`]).
    stash_hook: Mutex<Option<StashHook>>,
}

impl std::fmt::Debug for FsPageStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FsPageStore")
            .field("root", &self.root)
            .field("options", &self.options)
            .finish()
    }
}

fn parent_rel(rel: &str) -> &str {
    rel.rsplit_once('/').map(|(d, _)| d).unwrap_or("")
}

fn last_component(rel: &str) -> &str {
    rel.rsplit_once('/').map(|(_, n)| n).unwrap_or(rel)
}

fn join_rel(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

fn normalize_rel(rel: &str) -> String {
    rel.replace('\\', "/").trim_matches('/').to_string()
}

/// Chemin "noeud" : le dossier pour une page-dossier, le fichier sinon.
fn node_rel(meta: &PageMeta) -> String {
    if meta.is_folder {
        parent_rel(&meta.relative_path).to_string()
    } else {
        meta.relative_path.clone()
    }
}

/// Reste de `rel` sous le dossier `dir` (comparaison par composants, insensible
/// à la casse), ou `None` si `rel` n'est pas strictement sous `dir`.
fn under(rel: &str, dir: &str) -> Option<String> {
    let d: Vec<&str> = dir.split('/').filter(|c| !c.is_empty()).collect();
    let parts: Vec<&str> = rel.split('/').collect();
    if d.is_empty() || parts.len() <= d.len() {
        return None;
    }
    d.iter()
        .zip(&parts)
        .all(|(a, b)| a.to_lowercase() == b.to_lowercase())
        .then(|| parts[d.len()..].join("/"))
}

/// Clé de tri des frères (voir [`sibling_key`]).
type SiblingKey = (i32, bool, String, String);

/// Ordre des frères : `sortOrder`, puis fichiers avant dossiers, nom, chemin (déterministe).
fn sibling_key(m: &PageMeta) -> SiblingKey {
    (
        m.sort_order,
        m.is_folder,
        m.title.to_lowercase(),
        m.relative_path.clone(),
    )
}

/// Même ordre pour une pièce jointe (traitée comme un fichier).
fn att_sibling_key(a: &AttachmentMeta) -> SiblingKey {
    (
        a.sort_order,
        false,
        a.name.to_lowercase(),
        a.relative_path.clone(),
    )
}

fn is_io(e: &CoreError) -> bool {
    matches!(e, CoreError::Io { .. })
}

impl FsPageStore {
    /// Ouvre un workspace (le dossier doit exister) avec les options par défaut.
    pub fn open(root: impl Into<PathBuf>) -> Result<Self> {
        Self::open_with(root, StoreOptions::default())
    }

    /// Ouvre un workspace, nettoie les temporaires orphelins et le scanne.
    /// Les erreurs d'écriture (id non persistables, `index.json`…) ne sont jamais
    /// fatales : voir [`FsPageStore::take_warnings`].
    pub fn open_with(root: impl Into<PathBuf>, options: StoreOptions) -> Result<Self> {
        let root = root.into();
        if !root.is_dir() {
            return Err(CoreError::InvalidWorkspace(format!(
                "{} n'est pas un dossier",
                root.display()
            )));
        }
        let store = Self {
            tracker: Arc::new(SelfWriteTracker::new(options.self_write_ttl)),
            root,
            options,
            inner: Mutex::new(Inner::default()),
            indexer_error: Mutex::new(None),
            warnings: Mutex::new(Vec::new()),
            reserved: Mutex::new(HashSet::new()),
            move_by_copy: std::sync::atomic::AtomicBool::new(false),
            stash_hook: Mutex::new(None),
        };
        for p in cleanup_temp_files(&store.root, Duration::from_secs(60)) {
            store.warn(format!(
                "temporaire orphelin non supprimé : {}",
                p.display()
            ));
        }
        {
            let mut inner = store.lock();
            store.load(&mut inner, true)?;
        }
        Ok(store)
    }

    /// Suivi des écritures du store (utilisé par le watcher).
    pub fn self_write_tracker(&self) -> Arc<SelfWriteTracker> {
        Arc::clone(&self.tracker)
    }

    /// Dernière erreur de l'indexer (les mutations n'échouent pas pour autant :
    /// le disque fait foi). La lecture la consomme.
    pub fn take_indexer_error(&self) -> Option<String> {
        self.indexer_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    /// Avertissements non fatals accumulés depuis le dernier appel (id non
    /// persistés, `index.json` non écrit, fichiers sauvegardés en `.bak`, réécriture
    /// de liens impossible…). La lecture les consomme.
    pub fn take_warnings(&self) -> Vec<String> {
        std::mem::take(&mut *self.warnings.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// Dossier absolu « de la page » (dossier de travail d'un bloc de code
    /// exécuté) : page-dossier → son propre dossier ; page simple → le dossier
    /// de son `.md` (racine du workspace pour une page racine). Même règle que
    /// le dossier d'accueil d'une image collée ([`Self::import_bytes`]).
    /// `NotFound` pour un id inconnu ou une pièce jointe (pas une page).
    pub fn page_dir(&self, page: Uuid) -> Result<PathBuf> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let e = Self::entry(&inner, page)?;
        let rel = &e.meta.relative_path;
        let dir = if e.meta.is_folder && !last_component(rel).eq_ignore_ascii_case(INDEX_FILE) {
            rel.as_str()
        } else {
            parent_rel(rel)
        };
        Ok(self.abs(dir))
    }

    fn warn(&self, msg: impl Into<String>) {
        self.warnings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(msg.into());
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn abs(&self, rel: &str) -> PathBuf {
        rel.split('/')
            .filter(|c| !c.is_empty())
            .fold(self.root.clone(), |p, c| p.join(c))
    }

    /// Refuse un chemin trop long pour Windows sans support des chemins longs.
    fn check_path_len(&self, rel: &str) -> Result<()> {
        if cfg!(windows) {
            let n = self.abs(rel).to_string_lossy().encode_utf16().count();
            if n > MAX_PATH_UTF16 {
                return Err(CoreError::PathTooLong(format!(
                    "{rel} ({n} > {MAX_PATH_UTF16} caractères)"
                )));
            }
        }
        Ok(())
    }

    fn record_indexer(&self, res: Result<()>) {
        if let Err(e) = res {
            *self.indexer_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(e.to_string());
        }
    }

    fn index_upsert(&self, e: &Entry) {
        if let Some(ix) = &self.options.indexer {
            self.record_indexer(ix.upsert(&to_doc(e)));
        }
    }

    fn index_remove(&self, id: Uuid) {
        if let Some(ix) = &self.options.indexer {
            self.record_indexer(ix.remove(id));
        }
    }

    // ---------------------------------------------------------------- chargement

    /// Scanne le disque. `persist` : persister les ids manquants (ouverture
    /// explicite uniquement), sans perte et sans erreur fatale.
    fn load(&self, inner: &mut Inner, persist: bool) -> Result<()> {
        let result = scan(&self.root)?;
        let mut pages: HashMap<Uuid, Entry> = HashMap::with_capacity(result.pages.len());
        let mut to_persist = Vec::new();
        // Un dossier synthétique (id v5 calculé) cède toujours son id à une page
        // réelle qui le porterait déjà (dossier renommé hors de l'app, par ex.).
        let real_ids: HashSet<Uuid> = result
            .pages
            .iter()
            .filter(|p| !p.synthetic)
            .map(|p| p.meta.id)
            .collect();
        for sp in result.pages {
            let mut meta = sp.meta;
            let mut generated = sp.generated_id;
            if sp.synthetic {
                if real_ids.contains(&meta.id) || pages.contains_key(&meta.id) {
                    meta.id = Uuid::new_v4();
                }
            } else if pages.contains_key(&meta.id) {
                // Id dupliqué (fichier copié) : nouvel id pour le second.
                meta.id = Uuid::new_v4();
                generated = true;
            }
            if generated && !sp.synthetic {
                to_persist.push(meta.id);
            }
            let entry = Entry {
                meta,
                content: sp.content,
                fm: sp.frontmatter,
                encoding: sp.encoding,
                synthetic: sp.synthetic,
                generated_id: generated,
                disk: sp.disk,
            };
            pages.insert(entry.meta.id, entry);
        }
        // Parents recalculés depuis les chemins (robuste aux ids dédoublonnés).
        let folder_by_dir: HashMap<String, Uuid> = pages
            .values()
            .filter(|e| e.meta.is_folder)
            .map(|e| (parent_rel(&e.meta.relative_path).to_lowercase(), e.meta.id))
            .collect();
        for e in pages.values_mut() {
            let node = node_rel(&e.meta).to_lowercase();
            e.meta.parent_id = folder_by_dir.get(parent_rel(&node)).copied();
        }
        let mut attachments: HashMap<Uuid, AttachmentMeta> =
            HashMap::with_capacity(result.attachments.len());
        for sa in result.attachments {
            let mut id = sa.id;
            if pages.contains_key(&id) || attachments.contains_key(&id) {
                // Collision (casse différente sur un disque sensible à la casse…).
                id = Uuid::new_v4();
            }
            let parent_id = folder_by_dir
                .get(parent_rel(&sa.relative_path.to_lowercase()))
                .copied();
            attachments.insert(
                id,
                AttachmentMeta {
                    id,
                    name: sa.name,
                    parent_id,
                    sort_order: 0,
                    relative_path: sa.relative_path,
                    created_at: sa.created_at,
                    updated_at: sa.updated_at,
                },
            );
        }
        // Ordre des pièces jointes. Les entrées orphelines sont mises de côté, pas
        // purgées : un chargement (rescan du watcher) n'écrit jamais ce fichier.
        let mut orphans = BTreeMap::new();
        match dotnote::read_attachment_order(&self.root) {
            Ok(order) => {
                let mut known = HashSet::with_capacity(attachments.len());
                for a in attachments.values_mut() {
                    let key = a.relative_path.to_lowercase();
                    if let Some(o) = order.get(&key) {
                        a.sort_order = *o;
                    }
                    known.insert(key);
                }
                orphans = order
                    .into_iter()
                    .filter(|(k, _)| !known.contains(k))
                    .collect();
                inner.att_unreadable = false;
            }
            Err(e) => {
                self.warn(format!(
                    "ordre des pièces jointes illisible ({e}) : ignoré, sauvegardé en .bak avant toute réécriture"
                ));
                inner.att_unreadable = true;
            }
        }
        inner.pages = pages;
        inner.attachments = attachments;
        inner.att_dirty = false;
        inner.att_orphans = orphans;
        match dotnote::read_favorites(&self.root) {
            Ok(f) => {
                inner.favorites = f;
                inner.favorites_unreadable = false;
            }
            Err(e) => {
                self.warn(format!(
                    "favoris illisibles ({e}) : ignorés, sauvegardés en .bak avant toute réécriture"
                ));
                inner.favorites = Vec::new();
                inner.favorites_unreadable = true;
            }
        }
        match recent::read_recent_strict(&self.root) {
            Ok(r) => {
                inner.recent = r;
                inner.recent_unreadable = false;
            }
            Err(e) => {
                self.warn(format!(
                    "récents illisibles ({e}) : ignorés, sauvegardés en .bak avant toute réécriture"
                ));
                inner.recent = Vec::new();
                inner.recent_unreadable = true;
            }
        }
        inner.links = inner
            .pages
            .iter()
            .map(|(id, e)| (*id, parse_links(&e.content)))
            .collect();
        Self::relink_all(inner);
        inner.loaded = true;

        if persist && self.options.persist_missing_ids {
            to_persist.sort_by_key(|id| inner.pages.get(id).map(|e| e.meta.relative_path.clone()));
            for id in to_persist {
                let Some(e) = inner.pages.get_mut(&id) else {
                    continue;
                };
                let orig = e.clone();
                match self.write_background(&orig, e, true) {
                    Ok(true) => e.generated_id = false,
                    Ok(false) => inner.skipped.push(orig.meta.relative_path),
                    Err(err) => self.warn(format!(
                        "id non persisté pour {} : {err}",
                        e.meta.relative_path
                    )),
                }
            }
            self.flush_skipped(inner);
        }
        if self.options.sync_index_json
            && (self.root.join(dotnote::NOTE_DIR).is_dir() || !inner.pages.is_empty())
        {
            self.sync_index(inner);
        }
        self.sync_att_order(inner);
        if let Some(ix) = &self.options.indexer {
            let docs = Self::docs(inner);
            self.record_indexer(ix.rebuild(&docs));
        }
        Ok(())
    }

    fn ensure_loaded(&self, inner: &mut Inner) -> Result<()> {
        if inner.loaded {
            Ok(())
        } else {
            self.load(inner, false)
        }
    }

    /// Sur erreur d'E/S (disque peut-être modifié à moitié), resynchronise le cache
    /// sur le disque (sans rien écrire), puis renvoie l'erreur.
    fn recover<T>(&self, inner: &mut Inner, r: Result<T>) -> Result<T> {
        self.flush_skipped(inner);
        if let Err(e) = &r
            && is_io(e)
        {
            inner.loaded = false;
            if let Err(e2) = self.load(inner, false) {
                self.warn(format!("rescan après erreur impossible : {e2}"));
            }
        }
        r
    }

    fn docs(inner: &Inner) -> Vec<IndexDoc> {
        let mut docs: Vec<IndexDoc> = inner.pages.values().map(to_doc).collect();
        docs.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        docs
    }

    // ------------------------------------------------------------------ écriture

    /// `WritePageFileAsync` (FilePageRepository.cs:422-436) : id, icon, sortOrder,
    /// createdAt, updatedAt (+ isFolder: true). Les clés et lignes inconnues sont
    /// conservées. `strict` : refuse toute perte (corps compris) — utilisé pour les
    /// écritures automatiques ; sinon seul le frontmatter doit être relu à l'identique
    /// (le corps peut perdre ses sauts de ligne initiaux, comme en .NET).
    ///
    /// `target` : seule une création explicite ([`Target::Create`]) peut faire
    /// naître un fichier ; sinon une cible disparue n'est jamais recréée. En cas de
    /// succès, `e.disk` reçoit l'empreinte du fichier écrit.
    fn write_entry(&self, e: &mut Entry, strict: bool, target: Target) -> Result<()> {
        let path = self.abs(&e.meta.relative_path);
        let bytes = self.render(e, strict)?;
        atomic_write_to(&path, &bytes, &self.tracker, target)?;
        e.disk = fingerprint(&path);
        Ok(())
    }

    /// Octets que [`write_entry`](Self::write_entry) écrirait pour `e`.
    fn render(&self, e: &Entry, strict: bool) -> Result<Vec<u8>> {
        if !e.encoding.is_writable() {
            return Err(CoreError::UnsafeWrite(format!(
                "{} : encodage non reconnu, fichier jamais réécrit",
                e.meta.relative_path
            )));
        }
        let mut fm = e.fm.clone();
        fm.set("id", &e.meta.id.to_string());
        fm.set("icon", &e.meta.icon);
        fm.set("sortOrder", &e.meta.sort_order.to_string());
        for (key, value) in [
            ("createdAt", e.meta.created_at),
            ("updatedAt", e.meta.updated_at),
        ] {
            // Conserve la chaîne d'origine si elle désigne le même instant.
            if fm.get(key).and_then(parse_dotnet) != Some(value) {
                fm.set(key, &format_dotnet(&value));
            }
        }
        if e.meta.is_folder {
            fm.set("isFolder", "true");
        } else if fm.get("isFolder").is_some() {
            fm.remove("isFolder");
        }
        let ok = if strict {
            is_lossless(&fm, &e.content)
        } else {
            let again = parse(&serialize(&fm, &e.content));
            again.closed && again.frontmatter == fm
        };
        if !ok {
            return Err(CoreError::UnsafeWrite(format!(
                "{} : la réécriture perdrait des données",
                e.meta.relative_path
            )));
        }
        encode(&serialize(&fm, &e.content), e.encoding)
            .ok_or_else(|| CoreError::UnsafeWrite(e.meta.relative_path.clone()))
    }

    /// Écriture « de fond » (non demandée pour cette page : id manquant,
    /// renumérotation, réécriture de liens) de `e`, copie modifiée de `orig` (l'entrée
    /// en cache). Jamais par-dessus un fichier qui a changé depuis sa lecture, ni à
    /// la place d'un fichier disparu : renvoie alors `Ok(false)` (rien écrit ;
    /// l'appelant l'ajoute à `Inner::skipped`). Un dossier sans `_index.md` reste
    /// écrivable.
    fn write_background(&self, orig: &Entry, e: &mut Entry, strict: bool) -> Result<bool> {
        if !e.synthetic {
            let path = self.abs(&e.meta.relative_path);
            let now = fingerprint(&path);
            if now != e.disk {
                // Empreinte périmée (événement manqué, empreinte absente au
                // chargement…) : ne refuser que si le contenu relu diffère vraiment.
                // Identique = ce que le store y a écrit (rendu de l'entrée en cache)
                // ou ce qu'il en a lu (page chargée depuis le disque).
                let same = now.is_some()
                    && fs::read(&path).is_ok_and(|bytes| {
                        self.render(orig, false).is_ok_and(|r| r == bytes)
                            || read_decoded(&path).is_ok_and(|(text, enc)| {
                                let doc = parse(&text);
                                enc == orig.encoding
                                    && doc.body == orig.content
                                    && doc.frontmatter == orig.fm
                            })
                    });
                if !same {
                    return Ok(false);
                }
                e.disk = now;
            }
        }
        let target = Target::Existing { file: !e.synthetic };
        match self.write_entry(e, strict, target) {
            Ok(()) => Ok(true),
            Err(err) if is_vanished(&err) => Ok(false),
            Err(err) => Err(err),
        }
    }

    /// Un seul avertissement pour toutes les écritures de fond non faites.
    fn flush_skipped(&self, inner: &mut Inner) {
        if inner.skipped.is_empty() {
            return;
        }
        let mut paths = std::mem::take(&mut inner.skipped);
        paths.sort();
        paths.dedup();
        self.warn(format!(
            "{} page(s) modifiée(s) ou supprimée(s) hors de l'app depuis leur lecture, non réécrite(s) (ordre ou liens gardés en mémoire) : {}",
            paths.len(),
            paths.join(", ")
        ));
    }

    fn write_index_json(&self, inner: &Inner) -> Result<()> {
        let mut entries: Vec<IndexEntry> = inner
            .pages
            .values()
            .map(|e| IndexEntry {
                id: e.meta.id,
                relative_path: dotnote::to_native_separators(&e.meta.relative_path),
                title: e.meta.title.clone(),
                content_snippet: dotnote::snippet(&e.content),
            })
            .collect();
        entries.sort_by(|a, b| {
            (a.relative_path.to_lowercase(), &a.relative_path)
                .cmp(&(b.relative_path.to_lowercase(), &b.relative_path))
        });
        dotnote::ensure_note_dir(&self.root)?;
        dotnote::write_index(&self.root, &entries, &self.tracker)?;
        Ok(())
    }

    /// `index.json` au mieux : une erreur devient un avertissement.
    fn sync_index(&self, inner: &Inner) {
        if let Err(e) = self.write_index_json(inner) {
            self.warn(format!("index.json non écrit : {e}"));
        }
    }

    fn write_favorites(&self, inner: &mut Inner) -> Result<()> {
        dotnote::ensure_note_dir(&self.root)?;
        if inner.favorites_unreadable {
            let path = dotnote::note_dir(&self.root).join(dotnote::FAVORITES_FILE);
            if let Some(bak) = dotnote::backup_file(&path)? {
                self.warn(format!(
                    "favorites.json illisible sauvegardé dans {}",
                    bak.display()
                ));
            }
            inner.favorites_unreadable = false;
        }
        dotnote::write_favorites(&self.root, &inner.favorites, &self.tracker)
    }

    /// Ordre courant de toutes les pièces jointes, clé = chemin en minuscules.
    fn att_order_map(inner: &Inner) -> BTreeMap<String, i32> {
        inner
            .attachments
            .values()
            .map(|a| (a.relative_path.to_lowercase(), a.sort_order))
            .collect()
    }

    /// Écrit `attachments.json` (une écriture atomique).
    fn write_att_order(&self, inner: &mut Inner) -> Result<()> {
        dotnote::ensure_note_dir(&self.root)?;
        if inner.att_unreadable {
            let path = dotnote::note_dir(&self.root).join(dotnote::ATTACHMENTS_FILE);
            if let Some(bak) = dotnote::backup_file(&path)? {
                self.warn(format!(
                    "attachments.json illisible sauvegardé dans {}",
                    bak.display()
                ));
            }
            inner.att_unreadable = false;
        }
        let mut map = Self::att_order_map(inner);
        // Orphelines : gardées si leur fichier est revenu entre-temps (le prochain
        // rescan les rattachera), purgées sinon.
        inner
            .att_orphans
            .retain(|k, _| !map.contains_key(k) && self.abs(k).is_file());
        map.extend(inner.att_orphans.iter().map(|(k, v)| (k.clone(), *v)));
        dotnote::write_attachment_order(&self.root, &map, &self.tracker)?;
        inner.att_dirty = false;
        Ok(())
    }

    /// `attachments.json` au mieux (après une opération déjà faite sur le disque) :
    /// une erreur devient un avertissement.
    fn sync_att_order(&self, inner: &mut Inner) {
        if inner.att_dirty
            && let Err(e) = self.write_att_order(inner)
        {
            self.warn(format!(
                "attachments.json non écrit : {e} (ordre des pièces jointes gardé en mémoire)"
            ));
        }
    }

    fn write_recent(&self, inner: &mut Inner) -> Result<()> {
        if inner.recent_unreadable {
            let path = dotnote::note_dir(&self.root).join(recent::RECENT_FILE);
            if let Some(bak) = dotnote::backup_file(&path)? {
                self.warn(format!(
                    "recent.json illisible sauvegardé dans {}",
                    bak.display()
                ));
            }
            inner.recent_unreadable = false;
        }
        recent::write_recent(&self.root, &inner.recent, &self.tracker)
    }

    // ------------------------------------------------------------------- helpers

    fn meta_out(inner: &Inner, e: &Entry) -> PageMeta {
        let mut m = e.meta.clone();
        m.is_favorite = inner.favorites.contains(&m.id);
        m
    }

    fn entry(inner: &Inner, id: Uuid) -> Result<&Entry> {
        inner.pages.get(&id).ok_or(CoreError::NotFound(id))
    }

    /// Dossier relatif accueillant les enfants de `parent`.
    fn container_rel(inner: &Inner, parent: Option<Uuid>) -> Result<String> {
        match parent {
            None => Ok(String::new()),
            Some(pid) => {
                if inner.attachments.contains_key(&pid) {
                    return Err(CoreError::NotAFolder(pid));
                }
                let e = Self::entry(inner, pid)?;
                if !e.meta.is_folder {
                    return Err(CoreError::NotAFolder(pid));
                }
                Ok(parent_rel(&e.meta.relative_path).to_string())
            }
        }
    }

    /// Enfants de **chaque** parent, dans l'ordre affiché (un seul parcours,
    /// pour construire l'arbre sans repasser sur toutes les entrées par dossier).
    fn children_index(inner: &Inner) -> HashMap<Option<Uuid>, Vec<Uuid>> {
        let mut by_parent: HashMap<Option<Uuid>, Vec<(SiblingKey, Uuid)>> = HashMap::new();
        for e in inner.pages.values() {
            by_parent
                .entry(e.meta.parent_id)
                .or_default()
                .push((sibling_key(&e.meta), e.meta.id));
        }
        for a in inner.attachments.values() {
            by_parent
                .entry(a.parent_id)
                .or_default()
                .push((att_sibling_key(a), a.id));
        }
        by_parent
            .into_iter()
            .map(|(p, mut v)| {
                v.sort();
                (p, v.into_iter().map(|(_, id)| id).collect())
            })
            .collect()
    }

    /// Enfants (pages et pièces jointes mêlées) de `parent`, dans l'ordre affiché.
    fn children_sorted(inner: &Inner, parent: Option<Uuid>) -> Vec<Uuid> {
        let mut v: Vec<((i32, bool, String, String), Uuid)> = inner
            .pages
            .values()
            .filter(|e| e.meta.parent_id == parent)
            .map(|e| (sibling_key(&e.meta), e.meta.id))
            .chain(
                inner
                    .attachments
                    .values()
                    .filter(|a| a.parent_id == parent)
                    .map(|a| (att_sibling_key(a), a.id)),
            )
            .collect();
        v.sort();
        v.into_iter().map(|(_, id)| id).collect()
    }

    /// `GetNextSortOrderAsync` (FilePageRepository.cs:175-180), pièces jointes comprises.
    fn next_sort_order(inner: &Inner, parent: Option<Uuid>) -> i32 {
        inner
            .pages
            .values()
            .filter(|e| e.meta.parent_id == parent)
            .map(|e| e.meta.sort_order)
            .chain(
                inner
                    .attachments
                    .values()
                    .filter(|a| a.parent_id == parent)
                    .map(|a| a.sort_order),
            )
            .max()
            .map_or(0, |m| m.saturating_add(1))
    }

    /// Noms existants (minuscules) dans `dir_rel` : **toutes** les entrées
    /// (fichiers de tout type, dossiers, noms cachés), plus les noms réservés
    /// par un import en cours, pour qu'un nom rendu unique n'écrase jamais rien.
    fn existing_names(&self, dir_rel: &str, exclude: Option<&str>) -> HashSet<String> {
        let exclude = exclude.map(str::to_lowercase);
        let mut set = HashSet::new();
        if let Ok(rd) = fs::read_dir(self.abs(dir_rel)) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if Some(&name) != exclude.as_ref() {
                    set.insert(name);
                }
            }
        }
        let dir = normalize_rel(dir_rel).to_lowercase();
        let reserved = self.reserved.lock().unwrap_or_else(|e| e.into_inner());
        set.extend(
            reserved
                .iter()
                .filter(|r| parent_rel(r) == dir)
                .map(|r| last_component(r).to_string()),
        );
        set
    }

    /// Réserve (ou libère) le chemin relatif `rel` pendant une copie d'import.
    fn reserve(&self, rel: &str, on: bool) {
        let key = normalize_rel(rel).to_lowercase();
        let mut reserved = self.reserved.lock().unwrap_or_else(|e| e.into_inner());
        if on {
            reserved.insert(key);
        } else {
            reserved.remove(&key);
        }
    }

    /// Remplace le dossier `old` par `new` dans tous les chemins en cache, par
    /// composants (FilePageRepository.cs:292-295, frontière de composant en plus).
    ///
    /// Les ids calculés suivent le chemin : les dossiers synthétiques dessous (sauf
    /// `except`, le dossier renommé/déplacé lui-même, qui est réécrit avec son id)
    /// et les pièces jointes reçoivent l'id v5 de leur nouveau chemin ; parents,
    /// favoris et récents suivent. Renvoie les ids (à jour) des pages déplacées.
    fn rewrite_prefix(&self, inner: &mut Inner, old: &str, new: &str, except: Uuid) -> Vec<Uuid> {
        let ids: Vec<Uuid> = inner
            .pages
            .values()
            .filter(|e| under(&e.meta.relative_path, old).is_some())
            .map(|e| e.meta.id)
            .collect();
        for id in &ids {
            if let Some(e) = inner.pages.get_mut(id)
                && let Some(rest) = under(&e.meta.relative_path, old)
            {
                e.meta.relative_path = join_rel(new, &rest);
            }
        }
        let mut remap: HashMap<Uuid, Uuid> = HashMap::new();
        for id in &ids {
            let Some(e) = inner.pages.get(id) else {
                continue;
            };
            if e.synthetic && *id != except {
                let v5 = synthetic_dir_id(parent_rel(&e.meta.relative_path));
                if v5 != *id && !inner.pages.contains_key(&v5) {
                    remap.insert(*id, v5);
                }
            }
        }
        for (old_id, new_id) in &remap {
            if let Some(mut e) = inner.pages.remove(old_id) {
                e.meta.id = *new_id;
                inner.pages.insert(*new_id, e);
            }
            if let Some(l) = inner.links.remove(old_id) {
                inner.links.insert(*new_id, l);
            }
            self.index_remove(*old_id);
        }
        for e in inner.pages.values_mut() {
            if let Some(p) = e.meta.parent_id.and_then(|p| remap.get(&p)) {
                e.meta.parent_id = Some(*p);
            }
        }
        let att_ids: Vec<Uuid> = inner
            .attachments
            .values()
            .filter(|a| under(&a.relative_path, old).is_some())
            .map(|a| a.id)
            .collect();
        for aid in att_ids {
            let Some(mut a) = inner.attachments.remove(&aid) else {
                continue;
            };
            if let Some(rest) = under(&a.relative_path, old) {
                a.relative_path = join_rel(new, &rest);
            }
            a.id = attachment_id(&a.relative_path);
            if let Some(p) = a.parent_id.and_then(|p| remap.get(&p)) {
                a.parent_id = Some(*p);
            }
            if a.id != aid {
                inner.att_moved.insert(aid, a.id);
            }
            inner.attachments.insert(a.id, a);
            inner.att_dirty = true;
        }
        if !remap.is_empty() {
            let mut fav = false;
            for f in &mut inner.favorites {
                if let Some(n) = remap.get(f) {
                    *f = *n;
                    fav = true;
                }
            }
            if fav && let Err(e) = self.write_favorites(inner) {
                self.warn(format!("favorites.json non mis à jour : {e}"));
            }
            let mut rec = false;
            for r in &mut inner.recent {
                if let Some(n) = remap.get(&r.id) {
                    r.id = *n;
                    rec = true;
                }
            }
            if rec && let Err(e) = self.write_recent(inner) {
                self.warn(format!("recent.json non mis à jour : {e}"));
            }
        }
        let mut changed: Vec<Uuid> = ids.iter().map(|id| *remap.get(id).unwrap_or(id)).collect();
        changed.sort();
        changed
    }

    /// Vérifie la longueur des chemins après remplacement de `old` par `new`.
    fn check_prefix_len(&self, inner: &Inner, old: &str, new: &str, is_folder: bool) -> Result<()> {
        if !is_folder {
            return self.check_path_len(new);
        }
        self.check_path_len(&join_rel(new, INDEX_FILE))?;
        let paths = inner
            .pages
            .values()
            .map(|e| &e.meta.relative_path)
            .chain(inner.attachments.values().map(|a| &a.relative_path));
        for rel in paths {
            if let Some(rest) = under(rel, old) {
                self.check_path_len(&join_rel(new, &rest))?;
            }
        }
        Ok(())
    }

    fn is_descendant_or_self(inner: &Inner, candidate: Option<Uuid>, ancestor: Uuid) -> bool {
        let mut cur = candidate;
        let mut guard = 0;
        while let Some(id) = cur {
            if id == ancestor {
                return true;
            }
            cur = inner.pages.get(&id).and_then(|e| e.meta.parent_id);
            guard += 1;
            if guard > 10_000 {
                return true;
            }
        }
        false
    }

    /// Renumérote 0..n selon `order` (pages et pièces jointes mêlées) ; chaque page
    /// modifiée est écrite puis mise en cache (sauf `skip_write`, mise en cache
    /// seulement). Les pages non réécrivables (encodage inconnu) ne gardent leur
    /// ordre qu'en mémoire. **Puis** `attachments.json` en une écriture si une
    /// pièce jointe a changé (ou si l'ordre en attente d'écriture) : un échec
    /// est une erreur d'E/S (l'appelant relit alors le disque via `recover`).
    fn renumber(&self, inner: &mut Inner, order: &[Uuid], skip_write: Option<Uuid>) -> Result<()> {
        for (i, id) in order.iter().enumerate() {
            let i = i32::try_from(i).unwrap_or(i32::MAX);
            if let Some(a) = inner.attachments.get_mut(id) {
                if a.sort_order != i {
                    a.sort_order = i;
                    inner.att_dirty = true;
                }
                continue;
            }
            let Some(cur) = inner.pages.get(id) else {
                continue;
            };
            if cur.meta.sort_order == i {
                continue;
            }
            let mut e = cur.clone();
            e.meta.sort_order = i;
            if Some(*id) != skip_write && e.encoding.is_writable() {
                // Ordre gardé en mémoire seulement si l'écriture est sautée ; le
                // watcher resynchronisera.
                match self.write_background(cur, &mut e, false) {
                    Ok(true) => {
                        e.synthetic = false;
                        e.generated_id = false;
                    }
                    Ok(false) => inner.skipped.push(e.meta.relative_path.clone()),
                    Err(err) if !is_io(&err) => {
                        self.warn(format!(
                            "ordre non enregistré pour {} : {err}",
                            e.meta.relative_path
                        ));
                    }
                    Err(err) => return Err(err),
                }
            }
            inner.pages.insert(*id, e);
        }
        if inner.att_dirty {
            self.write_att_order(inner)?;
        }
        Ok(())
    }

    // ------------------------------------------------------------------- liens

    fn resolver(inner: &Inner) -> LinkResolver {
        LinkResolver::new(
            inner.pages.values().map(|e| &e.meta),
            inner.attachments.values(),
        )
    }

    fn reparse(inner: &mut Inner, id: Uuid) {
        if let Some(e) = inner.pages.get(&id) {
            inner.links.insert(id, parse_links(&e.content));
        }
    }

    fn relink_all(inner: &mut Inner) {
        let r = Self::resolver(inner);
        let pages = &inner.pages;
        inner.links.retain(|id, _| pages.contains_key(id));
        for (src, links) in &mut inner.links {
            for l in links.iter_mut() {
                l.target = links::resolve_link(&r, *src, l);
            }
        }
    }

    /// État des liens avant une opération structurelle ; remet à zéro le suivi
    /// des pièces jointes déplacées (`att_moved`).
    fn snapshot(inner: &mut Inner) -> LinkSnapshot {
        inner.att_moved.clear();
        LinkSnapshot {
            links: inner.links.clone(),
            resolver: Self::resolver(inner),
        }
    }

    /// Après un renommage/déplacement : réécrit (au mieux) les liens qui ne
    /// pointeraient plus vers leur cible, puis re-résout tous les liens.
    fn rewrite_after_structure(&self, inner: &mut Inner, before: &LinkSnapshot) {
        if self.options.rewrite_links {
            let r = Self::resolver(inner);
            // Une pièce jointe déplacée a changé d'id : on suit l'ancien vers le nouveau.
            let moved = std::mem::take(&mut inner.att_moved);
            let mut sources: Vec<&Uuid> = before.links.keys().collect();
            sources.sort_by_key(|id| inner.pages.get(id).map(|e| e.meta.relative_path.clone()));
            let mut edits: Vec<(Uuid, Vec<TextEdit>)> = Vec::new();
            for src in sources {
                if !inner.pages.contains_key(src) {
                    continue;
                }
                let mut page_edits = Vec::new();
                for l in &before.links[src] {
                    let Some(old_t) = l.target else { continue };
                    if l.target_text.trim().is_empty() {
                        continue;
                    }
                    let t = match l.kind {
                        LinkKind::Attachment => *moved.get(&old_t).unwrap_or(&old_t),
                        LinkKind::Wiki | LinkKind::Markdown => old_t,
                    };
                    let exists = match l.kind {
                        LinkKind::Attachment => inner.attachments.contains_key(&t),
                        LinkKind::Wiki | LinkKind::Markdown => inner.pages.contains_key(&t),
                    };
                    if !exists {
                        continue;
                    }
                    let still = match l.kind {
                        LinkKind::Wiki => r.resolve(*src, &l.target_text),
                        LinkKind::Markdown => {
                            // Un lien Markdown n'est réécrit que s'il était valide par chemin.
                            if before.resolver.resolve_md_path(*src, &l.target_text) != Some(old_t)
                            {
                                continue;
                            }
                            r.resolve_md_path(*src, &l.target_text)
                        }
                        // Toujours par chemin : comme un lien Markdown.
                        LinkKind::Attachment => {
                            if before.resolver.resolve_attachment(*src, &l.target_text)
                                != Some(old_t)
                            {
                                continue;
                            }
                            r.resolve_attachment(*src, &l.target_text)
                        }
                    };
                    if still == Some(t) {
                        continue;
                    }
                    if let Some(new_raw) = links::rewrite_link(&r, *src, t, l)
                        && new_raw != l.raw
                    {
                        page_edits.push((l.start, l.end, l.raw.clone(), new_raw));
                    }
                }
                if !page_edits.is_empty() {
                    edits.push((*src, page_edits));
                }
            }
            let now = Utc::now();
            let mut any = false;
            for (src, mut page_edits) in edits {
                page_edits.sort_by(|a, b| b.0.cmp(&a.0));
                let Some(orig) = inner.pages.get(&src) else {
                    continue;
                };
                if !orig.encoding.is_writable() {
                    self.warn(format!(
                        "liens non réécrits dans {} (encodage non reconnu)",
                        orig.meta.relative_path
                    ));
                    continue;
                }
                let mut e = orig.clone();
                let mut changed = false;
                for (start, end, old, new) in page_edits {
                    if e.content.get(start..end) == Some(old.as_str()) {
                        e.content.replace_range(start..end, &new);
                        changed = true;
                    }
                }
                if !changed {
                    continue;
                }
                e.meta.updated_at = now;
                match self.write_background(orig, &mut e, false) {
                    Err(err) => self.warn(format!(
                        "liens non réécrits dans {} : {err}",
                        e.meta.relative_path
                    )),
                    Ok(false) => inner.skipped.push(e.meta.relative_path),
                    Ok(true) => {
                        e.synthetic = false;
                        e.generated_id = false;
                        self.index_upsert(&e);
                        inner.pages.insert(src, e);
                        Self::reparse(inner, src);
                        if !inner.changed_pages.contains(&src) {
                            inner.changed_pages.push(src);
                        }
                        any = true;
                    }
                }
            }
            if any {
                self.sync_index(inner);
            }
        }
        Self::relink_all(inner);
    }

    // ---------------------------------------------------------- commentaires

    fn with_threads<T>(
        &self,
        page: Uuid,
        f: impl FnOnce(&mut Vec<CommentThread>) -> Result<T>,
    ) -> Result<T> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        Self::entry(&inner, page)?;
        let mut threads = comments::read_threads(&self.root, page)?;
        let out = f(&mut threads)?;
        comments::write_threads(&self.root, page, &threads, &self.tracker)?;
        Ok(out)
    }

    fn build_tree(
        inner: &Inner,
        index: &HashMap<Option<Uuid>, Vec<Uuid>>,
        parent: Option<Uuid>,
        depth: usize,
    ) -> Vec<TreeNode> {
        if depth > 1_000 {
            return Vec::new();
        }
        index
            .get(&parent)
            .into_iter()
            .flatten()
            .filter_map(|&id| {
                if let Some(e) = inner.pages.get(&id) {
                    let children = if e.meta.is_folder {
                        Self::build_tree(inner, index, Some(e.meta.id), depth + 1)
                    } else {
                        Vec::new()
                    };
                    return Some(TreeNode {
                        meta: Self::meta_out(inner, e),
                        child_count: children.len(),
                        children,
                        attachment: None,
                    });
                }
                inner.attachments.get(&id).map(|a| TreeNode {
                    meta: a.to_page_meta(),
                    child_count: 0,
                    children: Vec::new(),
                    attachment: Some(a.info()),
                })
            })
            .collect()
    }

    // ------------------------------------------------------------- opérations

    /// Met en cache une entrée écrite avec succès et met à jour liens/index.
    fn commit_entry(&self, inner: &mut Inner, e: Entry) -> PageMeta {
        let id = self.cache_entry(inner, e);
        Self::relink_all(inner);
        self.sync_index(inner);
        Self::meta_out(inner, &inner.pages[&id])
    }

    /// Comme [`commit_entry`](Self::commit_entry), sans re-résolution des liens
    /// ni écriture de `index.json` : un import en fait une seule en fin de lot.
    fn cache_entry(&self, inner: &mut Inner, mut e: Entry) -> Uuid {
        e.synthetic = false;
        e.generated_id = false;
        let id = e.meta.id;
        self.index_upsert(&e);
        inner.pages.insert(id, e);
        Self::reparse(inner, id);
        id
    }

    fn create_op(
        &self,
        inner: &mut Inner,
        parent: Option<Uuid>,
        title: &str,
        is_folder: bool,
        content: &str,
    ) -> Result<Page> {
        let container = Self::container_rel(inner, parent)?;
        let now = Utc::now();
        let (rel, title, icon, dir_to_create) = if is_folder {
            let name = make_unique(
                &title_to_folder_name(title),
                &self.existing_names(&container, None),
                false,
            );
            let dir_rel = join_rel(&container, &name);
            (
                join_rel(&dir_rel, INDEX_FILE),
                name,
                NEW_FOLDER_ICON,
                Some(dir_rel),
            )
        } else {
            let name = make_unique(
                &title_to_file_name(title),
                &self.existing_names(&container, None),
                true,
            );
            let t = file_name_to_title(&name);
            (join_rel(&container, &name), t, DEFAULT_PAGE_ICON, None)
        };
        self.check_path_len(&rel)?;
        create_dir(&self.abs(&container), &self.tracker)?;
        if let Some(d) = &dir_to_create {
            create_dir(&self.abs(d), &self.tracker)?;
        }
        let entry = Entry {
            meta: PageMeta {
                id: Uuid::new_v4(),
                title,
                icon: icon.to_string(),
                parent_id: parent,
                sort_order: Self::next_sort_order(inner, parent),
                created_at: now,
                updated_at: now,
                is_favorite: false,
                is_folder,
                relative_path: rel,
            },
            content: content.to_string(),
            fm: Frontmatter::new(),
            encoding: TextEncoding::Utf8,
            synthetic: false,
            generated_id: false,
            disk: None,
        };
        let mut entry = entry;
        // Seule écriture qui puisse créer un fichier : la création explicite.
        self.write_entry(&mut entry, false, Target::Create)?;
        let content = entry.content.clone();
        let meta = self.commit_entry(inner, entry);
        Ok(Page { meta, content })
    }

    /// `true` si la page existe encore sur le disque : son fichier, ou pour un
    /// dossier-page son répertoire (un `_index.md` absent est alors recréé, comme
    /// pour un dossier synthétique).
    fn on_disk(&self, e: &Entry) -> bool {
        if e.meta.is_folder {
            self.abs(&node_rel(&e.meta)).is_dir()
        } else {
            self.abs(&e.meta.relative_path).is_file()
        }
    }

    /// Modifie une copie, l'écrit, puis seulement met le cache à jour.
    ///
    /// Si la page a disparu du disque (supprimée hors de l'app, watcher pas encore
    /// passé), elle n'est pas recréée : le cache est resynchronisé sur le disque et
    /// `NotFound` est renvoyé. Si elle a seulement changé de chemin (renommée hors
    /// de l'app, même id), l'écriture se fait au nouvel emplacement.
    fn mutate(&self, id: Uuid, f: impl Fn(&mut Entry)) -> Result<PageMeta> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        // Deux passes au plus : la page peut disparaître de son chemin *pendant*
        // l'écriture (renommée hors de l'app) ; après relecture du disque, on
        // réessaie une fois à son nouvel emplacement.
        for _ in 0..2 {
            if !self.on_disk(Self::entry(&inner, id)?) {
                self.resync(&mut inner);
                if !Self::entry(&inner, id).is_ok_and(|e| self.on_disk(e)) {
                    return Err(CoreError::NotFound(id));
                }
            }
            let mut e = Self::entry(&inner, id)?.clone();
            f(&mut e);
            e.meta.updated_at = Utc::now();
            // Dossier-page : le répertoire suffit (`_index.md` absent recréé).
            let target = Target::Existing {
                file: !e.meta.is_folder,
            };
            match self.write_entry(&mut e, false, target) {
                Ok(()) => return Ok(self.commit_entry(&mut inner, e)),
                // Disparue pendant l'écriture : jamais recréée ; relire le disque.
                Err(err) if is_vanished(&err) => self.resync(&mut inner),
                Err(err) => return Err(err),
            }
        }
        Err(CoreError::NotFound(id))
    }

    /// Recharge le cache depuis le disque (sans rien écrire).
    fn resync(&self, inner: &mut Inner) {
        inner.loaded = false;
        if let Err(e) = self.load(inner, false) {
            self.warn(format!("rescan après disparition impossible : {e}"));
        }
    }

    fn rename_op(&self, inner: &mut Inner, id: Uuid, title: &str) -> Result<PageMeta> {
        let meta = Self::entry(inner, id)?.meta.clone();
        let before = Self::snapshot(inner);
        let node = node_rel(&meta);
        let container = parent_rel(&node).to_string();
        let current = last_component(&node).to_string();
        let desired = if meta.is_folder {
            title_to_folder_name(title)
        } else {
            title_to_file_name(title)
        };
        let mut moved = Vec::new();
        if desired != current {
            let names = self.existing_names(&container, Some(&current));
            let new_name = make_unique(&desired, &names, !meta.is_folder);
            if new_name != current {
                let new_node = join_rel(&container, &new_name);
                self.check_prefix_len(inner, &node, &new_node, meta.is_folder)?;
                rename_path(&self.abs(&node), &self.abs(&new_node), &self.tracker)?;
                // Le disque a changé : le cache suit immédiatement.
                if meta.is_folder {
                    moved = self.rewrite_prefix(inner, &node, &new_node, id);
                    // Clés de `attachments.json` déplacées **avant** toute écriture de
                    // page : un échec plus loin (puis `recover`) ne perd pas l'ordre.
                    self.sync_att_order(inner);
                }
                if let Some(e) = inner.pages.get_mut(&id) {
                    if meta.is_folder {
                        e.meta.title = new_name;
                    } else {
                        e.meta.title = file_name_to_title(&new_name);
                        e.meta.relative_path = new_node;
                    }
                }
            }
        }
        let mut e = Self::entry(inner, id)?.clone();
        if e.encoding.is_writable() {
            e.meta.updated_at = Utc::now();
            let target = Target::Existing { file: !e.synthetic };
            self.write_entry(&mut e, false, target)?;
        }
        let out = self.commit_entry(inner, e);
        for mid in moved.into_iter().filter(|m| *m != id) {
            if let Some(d) = inner.pages.get(&mid) {
                self.index_upsert(d);
            }
        }
        self.sync_att_order(inner);
        self.rewrite_after_structure(inner, &before);
        Ok(Self::entry(inner, id)
            .map(|e| Self::meta_out(inner, e))
            .unwrap_or(out))
    }

    fn move_op(
        &self,
        inner: &mut Inner,
        id: Uuid,
        new_parent: Option<Uuid>,
        index: usize,
    ) -> Result<PageMeta> {
        if inner.attachments.contains_key(&id) {
            return self.move_att_op(inner, id, new_parent, index);
        }
        let meta = Self::entry(inner, id)?.meta.clone();
        if Self::is_descendant_or_self(inner, new_parent, id) {
            return Err(CoreError::InvalidMove(
                "une page ne peut pas être déplacée dans elle-même ou un descendant".into(),
            ));
        }
        let new_container = Self::container_rel(inner, new_parent)?;
        let before = Self::snapshot(inner);
        let old_parent = meta.parent_id;
        let mut moved = vec![id];

        if old_parent != new_parent {
            // Déplacement physique (FilePageRepository.cs:262-309) ; en cas de
            // collision le .NET ne bougeait rien, ici le nom est rendu unique.
            let node = node_rel(&meta);
            let name = last_component(&node).to_string();
            let names = self.existing_names(&new_container, None);
            let new_name = make_unique(&name, &names, !meta.is_folder);
            let new_node = join_rel(&new_container, &new_name);
            self.check_prefix_len(inner, &node, &new_node, meta.is_folder)?;
            rename_path(&self.abs(&node), &self.abs(&new_node), &self.tracker)?;
            if meta.is_folder {
                moved = self.rewrite_prefix(inner, &node, &new_node, id);
                // Avant `renumber` et l'écriture de `_index.md` (voir `rename_op`).
                self.sync_att_order(inner);
            }
            if let Some(e) = inner.pages.get_mut(&id) {
                if meta.is_folder {
                    e.meta.title = new_name;
                } else {
                    e.meta.title = file_name_to_title(&new_name);
                    e.meta.relative_path = new_node;
                }
                e.meta.parent_id = new_parent;
            }
            // Renumérote les frères laissés derrière (ShellViewModel.MovePageAsync).
            let old_siblings = Self::children_sorted(inner, old_parent);
            self.renumber(inner, &old_siblings, None)?;
        }

        let mut siblings: Vec<Uuid> = Self::children_sorted(inner, new_parent)
            .into_iter()
            .filter(|s| *s != id)
            .collect();
        siblings.insert(index.min(siblings.len()), id);
        self.renumber(inner, &siblings, Some(id))?;
        let mut e = Self::entry(inner, id)?.clone();
        if e.encoding.is_writable() {
            let target = Target::Existing { file: !e.synthetic };
            self.write_entry(&mut e, false, target)?;
        }
        self.commit_entry(inner, e);
        for mid in moved.into_iter().filter(|m| *m != id) {
            if let Some(d) = inner.pages.get(&mid) {
                self.index_upsert(d);
            }
        }
        self.rewrite_after_structure(inner, &before);
        let e = Self::entry(inner, id)?;
        Ok(Self::meta_out(inner, e))
    }

    /// Déplacement d'une pièce jointe : physique si le parent change (nom rendu
    /// unique parmi **toutes** les entrées du dossier cible, nouvel id v5, clé de
    /// `attachments.json` déplacée), puis renumérotation des deux fratries.
    fn move_att_op(
        &self,
        inner: &mut Inner,
        id: Uuid,
        new_parent: Option<Uuid>,
        index: usize,
    ) -> Result<PageMeta> {
        let a = inner
            .attachments
            .get(&id)
            .cloned()
            .ok_or(CoreError::NotFound(id))?;
        let new_container = Self::container_rel(inner, new_parent)?;
        let old_parent = a.parent_id;
        // Simple réordonnancement (même parent) : chemin inchangé, aucun lien à
        // réécrire, donc ni instantané ni réécriture.
        let before = (old_parent != new_parent).then(|| Self::snapshot(inner));
        let mut cur = id;
        if old_parent != new_parent {
            let new_name = make_unique(&a.name, &self.existing_names(&new_container, None), true);
            let new_rel = join_rel(&new_container, &new_name);
            self.check_path_len(&new_rel)?;
            rename_path(
                &self.abs(&a.relative_path),
                &self.abs(&new_rel),
                &self.tracker,
            )?;
            inner.attachments.remove(&id);
            cur = attachment_id(&new_rel);
            if cur != id {
                inner.att_moved.insert(id, cur);
            }
            inner.attachments.insert(
                cur,
                AttachmentMeta {
                    id: cur,
                    name: new_name,
                    parent_id: new_parent,
                    relative_path: new_rel,
                    ..a
                },
            );
            inner.att_dirty = true;
            // Clé déplacée avant les écritures de pages de `renumber`.
            self.sync_att_order(inner);
            let old_siblings = Self::children_sorted(inner, old_parent);
            self.renumber(inner, &old_siblings, None)?;
        }
        let mut siblings: Vec<Uuid> = Self::children_sorted(inner, new_parent)
            .into_iter()
            .filter(|s| *s != cur)
            .collect();
        siblings.insert(index.min(siblings.len()), cur);
        self.renumber(inner, &siblings, None)?;
        // Liens vers la pièce jointe (chemin changé) réécrits dans les pages.
        if let Some(before) = before {
            self.rewrite_after_structure(inner, &before);
        }
        inner
            .attachments
            .get(&cur)
            .map(AttachmentMeta::to_page_meta)
            .ok_or(CoreError::NotFound(cur))
    }

    fn rename_att_op(&self, inner: &mut Inner, id: Uuid, name: &str) -> Result<AttachmentMeta> {
        let a = inner
            .attachments
            .get(&id)
            .cloned()
            .ok_or(CoreError::NotFound(id))?;
        let wanted = name.trim();
        if wanted.trim_end_matches(['.', ' ']).is_empty() {
            return Err(CoreError::InvalidName("nom de fichier vide".into()));
        }
        let desired = attachment_file_name(wanted)
            .ok_or_else(|| CoreError::InvalidName("nom de fichier vide".into()))?;
        if is_hidden_file_name(&desired) {
            return Err(CoreError::InvalidName(format!(
                "« {desired} » : nom réservé (« .x », « ~$x », « ~x.tmp », « desktop.ini », « Thumbs.db »), il serait masqué"
            )));
        }
        if is_page_file(&desired) || desired.eq_ignore_ascii_case(INDEX_FILE) {
            return Err(CoreError::InvalidName(format!(
                "« {desired} » : une pièce jointe ne peut pas prendre l'extension .md"
            )));
        }
        if desired == a.name {
            return Ok(a);
        }
        let container = parent_rel(&a.relative_path).to_string();
        let new_name = make_unique(
            &desired,
            &self.existing_names(&container, Some(&a.name)),
            true,
        );
        if new_name == a.name {
            // Chemin inchangé : ni instantané ni réécriture de liens.
            return Ok(a);
        }
        let new_rel = join_rel(&container, &new_name);
        self.check_path_len(&new_rel)?;
        let before = Self::snapshot(inner);
        rename_path(
            &self.abs(&a.relative_path),
            &self.abs(&new_rel),
            &self.tracker,
        )?;
        inner.attachments.remove(&id);
        let new_id = attachment_id(&new_rel);
        if new_id != id {
            inner.att_moved.insert(id, new_id);
        }
        let out = AttachmentMeta {
            id: new_id,
            name: new_name,
            relative_path: new_rel,
            updated_at: Utc::now(),
            ..a
        };
        inner.attachments.insert(new_id, out.clone());
        inner.att_dirty = true;
        self.sync_att_order(inner);
        // Liens vers la pièce jointe réécrits (l'ancien id était dans l'instantané).
        self.rewrite_after_structure(inner, &before);
        Ok(out)
    }

    fn delete_att_op(&self, inner: &mut Inner, id: Uuid) -> Result<()> {
        let a = inner
            .attachments
            .get(&id)
            .cloned()
            .ok_or(CoreError::NotFound(id))?;
        remove_path(&self.abs(&a.relative_path), false, &self.tracker)?;
        inner.attachments.remove(&id);
        inner.att_dirty = true;
        // Comme `delete_op` : les liens vers la pièce jointe supprimée ne
        // pointent plus vers son id.
        Self::relink_all(inner);
        self.sync_att_order(inner);
        Ok(())
    }

    fn reorder_op(&self, inner: &mut Inner, parent: Option<Uuid>, ordered: &[Uuid]) -> Result<()> {
        if parent.is_some() {
            Self::container_rel(inner, parent)?;
        }
        let current = Self::children_sorted(inner, parent);
        let known: HashSet<Uuid> = current.iter().copied().collect();
        if let Some(id) = ordered.iter().find(|id| !known.contains(id)) {
            return Err(CoreError::InvalidMove(format!(
                "{id} n'est pas un enfant du parent indiqué"
            )));
        }
        let mut seen: HashSet<Uuid> = HashSet::with_capacity(ordered.len());
        let mut order: Vec<Uuid> = Vec::with_capacity(current.len());
        order.extend(ordered.iter().copied().filter(|id| seen.insert(*id)));
        order.extend(current.into_iter().filter(|c| !seen.contains(c)));
        self.renumber(inner, &order, None)
    }

    /// Ids supprimés par `delete(id)` (pages et pièces jointes), triés par chemin.
    fn removal_set(inner: &Inner, meta: &PageMeta) -> Vec<Uuid> {
        let mut ids: Vec<(&str, Uuid)> = if meta.is_folder {
            let dir = node_rel(meta);
            inner
                .pages
                .values()
                .filter(|e| under(&e.meta.relative_path, &dir).is_some())
                .map(|e| (e.meta.relative_path.as_str(), e.meta.id))
                .chain(
                    inner
                        .attachments
                        .values()
                        .filter(|a| under(&a.relative_path, &dir).is_some())
                        .map(|a| (a.relative_path.as_str(), a.id)),
                )
                .collect()
        } else {
            vec![(meta.relative_path.as_str(), meta.id)]
        };
        ids.sort();
        ids.into_iter().map(|(_, id)| id).collect()
    }

    fn delete_op(&self, inner: &mut Inner, id: Uuid) -> Result<Vec<Uuid>> {
        let meta = Self::entry(inner, id)?.meta.clone();
        let removed = Self::removal_set(inner, &meta);
        if meta.is_folder {
            remove_path(&self.abs(&node_rel(&meta)), true, &self.tracker)?;
        } else {
            remove_path(&self.abs(&meta.relative_path), false, &self.tracker)?;
        }
        // Disque supprimé : le cache suit ; le reste est « au mieux ».
        for rid in &removed {
            if inner.attachments.remove(rid).is_some() {
                inner.att_dirty = true;
                continue;
            }
            inner.pages.remove(rid);
            inner.links.remove(rid);
            self.index_remove(*rid);
            if let Err(e) = comments::delete_threads(&self.root, *rid, &self.tracker) {
                self.warn(format!("commentaires de {rid} non supprimés : {e}"));
            }
        }
        Self::relink_all(inner);
        let recent_len = inner.recent.len();
        inner.recent.retain(|r| !removed.contains(&r.id));
        if inner.recent.len() != recent_len
            && let Err(e) = self.write_recent(inner)
        {
            self.warn(format!("recent.json non mis à jour : {e}"));
        }
        inner.favorites.retain(|f| !removed.contains(f));
        // Comme le .NET (FilePageRepository.cs:418-419) : favoris + index réécrits.
        if let Err(e) = self.write_favorites(inner) {
            self.warn(format!("favorites.json non mis à jour : {e}"));
        }
        self.sync_index(inner);
        self.sync_att_order(inner);
        Ok(removed)
    }
}

// ------------------------------------------------------------------- import

/// Emplacement d'un élément importé. Le dossier qui le reçoit n'est **pas**
/// figé : il est recalculé sous le verrou, à chaque fichier, à partir de
/// `parent` ([`FsPageStore::import_container`]), car le dossier visé peut être
/// renommé, déplacé ou supprimé pendant un long import.
struct Place {
    parent: Option<Uuid>,
    sort: i32,
}

/// Issue de l'import d'un élément : id s'il a été importé (un dossier l'est
/// même si son contenu est annulé), annulation à propager.
#[derive(Default)]
struct Step {
    id: Option<Uuid>,
    cancelled: bool,
}

/// Page à créer pour un `.md` importé (ou le `_index.md` d'un dossier).
struct NewPage {
    title: String,
    rel: String,
    parent: Option<Uuid>,
    sort: i32,
    is_folder: bool,
}

/// État d'un import en cours.
struct ImportRun<'a> {
    mode: ImportMode,
    ctl: &'a ImportControl<'a>,
    report: ImportReport,
    /// `sortOrder` des pièces jointes importées, réappliqué en fin de lot (un
    /// rechargement du watcher pendant l'import relit `attachments.json`, pas
    /// encore écrit).
    att_orders: Vec<(Uuid, i32)>,
    /// Un dossier de destination a disparu pendant l'import : tous les
    /// éléments restants sont mis dans `failed`, aucune source n'est supprimée.
    stopped: bool,
}

impl ImportRun<'_> {
    fn fail(&mut self, name: &str, error: CoreError) -> Step {
        self.report.failed.push(ImportFailure {
            name: name.to_string(),
            error,
        });
        Step::default()
    }

    /// Élément non importé parce que le dossier de destination a disparu.
    fn fail_stopped(&mut self, name: &str) -> Step {
        self.stopped = true;
        self.fail(
            name,
            CoreError::InvalidImport(format!(
                "« {name} » non importé : le dossier de destination a été supprimé ou n'existe plus (import arrêté)"
            )),
        )
    }

    fn done(
        &mut self,
        id: Uuid,
        name: String,
        kind: ImportedKind,
        warning: Option<String>,
    ) -> Step {
        self.done_hashed(id, name, kind, warning, None)
    }

    /// Comme [`Self::done`], avec le hachage du contenu écrit (pièce jointe copiée).
    fn done_hashed(
        &mut self,
        id: Uuid,
        name: String,
        kind: ImportedKind,
        warning: Option<String>,
        content_hash: Option<u64>,
    ) -> Step {
        self.report.imported.push(ImportedItem {
            id,
            name,
            kind,
            warning,
            content_hash,
        });
        Step {
            id: Some(id),
            cancelled: false,
        }
    }

    /// Maj : supprime la source `src` d'un fichier importé (par le handle tenu
    /// depuis le début de la lecture), seulement si sa copie `dst` a la taille
    /// attendue, si l'import n'est ni annulé ni arrêté, et si la source n'a pas
    /// changé ni été ouverte en écriture ailleurs ([`HeldSource::remove`]).
    /// `None` si supprimée (ou en mode copie), sinon « source non supprimée ».
    fn remove_source(
        &self,
        held: HeldSource,
        src: &Path,
        dst: &Path,
        expected: Option<u64>,
    ) -> Option<String> {
        if self.mode != ImportMode::Move {
            return None;
        }
        let verified = expected.is_some() && fs::metadata(dst).ok().map(|m| m.len()) == expected;
        if verified && !self.ctl.is_cancelled() && !self.stopped && held.remove(src) {
            None
        } else {
            Some(WARN_SOURCE_KEPT.to_string())
        }
    }
}

/// Nom réservé pendant une copie d'import, libéré à la sortie (panique comprise).
struct Reservation<'a> {
    store: &'a FsPageStore,
    rel: String,
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        self.store.reserve(&self.rel, false);
    }
}

impl FsPageStore {
    /// **Tests uniquement** : en Maj, désactive le `rename` direct des pièces
    /// jointes pour passer par la copie puis la suppression de la source
    /// (chemin d'un import entre deux volumes).
    #[doc(hidden)]
    pub fn set_import_move_by_copy(&self, on: bool) {
        self.move_by_copy
            .store(on, std::sync::atomic::Ordering::SeqCst);
    }

    /// Dossier relatif qui reçoit les enfants de `parent`, recalculé sous le
    /// verrou. `None` (et import arrêté) si le parent a disparu du cache, n'est
    /// plus un dossier, ou si son dossier n'existe plus sur le disque : jamais
    /// recréé par l'import.
    fn import_container(&self, inner: &Inner, parent: Option<Uuid>) -> Option<String> {
        Self::container_rel(inner, parent)
            .ok()
            .filter(|c| self.abs(c).is_dir())
    }

    /// Importe des fichiers et dossiers déposés depuis l'Explorateur (chemins
    /// absolus, dans l'ordre du dépôt) : `.md` ⇒ page (en-tête complété), autre
    /// fichier ⇒ pièce jointe (octets intacts), dossier ⇒ import récursif.
    ///
    /// Chaque élément à part (rapport `imported` / `failed`, jamais de rollback) ;
    /// une erreur n'est renvoyée que si la destination est invalide (parent
    /// introuvable ou qui n'est pas un dossier, page introuvable). Le verrou du
    /// store n'est tenu que pour placer (nom unique, réservé pendant la copie) et
    /// mettre en cache : la copie, par blocs et annulable, se fait hors verrou.
    /// Le dossier de destination est recalculé à chaque fichier ; s'il a
    /// disparu, l'import s'arrête (éléments restants dans `failed`).
    /// En fin de lot : une renumérotation, une écriture de `index.json` et de
    /// `attachments.json`. Toutes les écritures sont enregistrées dans le
    /// [`SelfWriteTracker`] : le watcher ne les signale pas.
    pub fn import(
        &self,
        sources: &[PathBuf],
        dest: ImportDest,
        mode: ImportMode,
        ctl: &ImportControl<'_>,
    ) -> Result<ImportReport> {
        let root = fs::canonicalize(&self.root).at(&self.root)?;
        let (parent, index, base, beside) = {
            let mut inner = self.lock();
            self.ensure_loaded(&mut inner)?;
            match dest {
                ImportDest::Tree { parent, index } => {
                    Self::container_rel(&inner, parent)?;
                    (
                        parent,
                        index,
                        i32::try_from(index).unwrap_or(i32::MAX),
                        None,
                    )
                }
                ImportDest::Beside { page } => {
                    let e = Self::entry(&inner, page)?;
                    // Dossier du `.md` réel : celui de la page (dossier de son
                    // parent), ou le dossier d'une page-dossier.
                    let parent = if e.meta.is_folder {
                        Some(page)
                    } else {
                        e.meta.parent_id
                    };
                    (
                        parent,
                        usize::MAX,
                        Self::next_sort_order(&inner, parent),
                        Some(page),
                    )
                }
            }
        };
        let mut run = ImportRun {
            mode,
            ctl,
            report: ImportReport::default(),
            att_orders: Vec::new(),
            stopped: false,
        };
        let mut top: Vec<(Uuid, ImportedKind, String)> = Vec::new();
        for src in sources {
            if ctl.is_cancelled() {
                run.report.cancelled = true;
                break;
            }
            let label = source_name(src);
            let kind = match check_top_source(src, &root) {
                Ok(SourceKind::Dir) if beside.is_some() => {
                    run.fail(
                        &label,
                        CoreError::InvalidImport(format!(
                            "« {label} » : un dossier se dépose dans l'arbre, pas dans une page"
                        )),
                    );
                    continue;
                }
                Ok(k) => k,
                Err(e) => {
                    run.fail(&label, e);
                    continue;
                }
            };
            if run.stopped {
                run.fail_stopped(&label);
                continue;
            }
            let sort = base.saturating_add(i32::try_from(top.len()).unwrap_or(i32::MAX));
            let place = Place { parent, sort };
            let step = match kind {
                SourceKind::Page => self.import_page_file(&mut run, src, &label, &place),
                SourceKind::Attachment => self.import_att_file(&mut run, src, &label, &place),
                SourceKind::Dir => self.import_dir(&mut run, src, &label, &place),
            };
            if let Some(id) = step.id
                && let Some(item) = run.report.imported.iter().find(|i| i.id == id)
            {
                top.push((id, item.kind, item.name.clone()));
            }
            if step.cancelled {
                run.report.cancelled = true;
                break;
            }
        }
        self.finish_import(&mut run, parent, index, &top, beside);
        Ok(run.report)
    }

    /// Fin de lot : ordre des éléments déposés (insérés à `index`, dans l'ordre
    /// du dépôt, une renumérotation), `attachments.json`, liens re-résolus,
    /// `index.json`, puis liens à insérer pour un dépôt sur l'éditeur.
    fn finish_import(
        &self,
        run: &mut ImportRun<'_>,
        parent: Option<Uuid>,
        index: usize,
        top: &[(Uuid, ImportedKind, String)],
        beside: Option<Uuid>,
    ) {
        let mut inner = self.lock();
        if let Err(e) = self.ensure_loaded(&mut inner) {
            self.warn(format!("import : relecture du workspace impossible ({e})"));
            return;
        }
        for (id, sort) in &run.att_orders {
            if let Some(a) = inner.attachments.get_mut(id)
                && a.sort_order != *sort
            {
                a.sort_order = *sort;
                inner.att_dirty = true;
            }
        }
        if !top.is_empty() {
            let ids: HashSet<Uuid> = top.iter().map(|t| t.0).collect();
            let mut order: Vec<Uuid> = Self::children_sorted(&inner, parent)
                .into_iter()
                .filter(|c| !ids.contains(c))
                .collect();
            let at = index.min(order.len());
            order.splice(at..at, top.iter().map(|t| t.0));
            if let Err(e) = self.renumber(&mut inner, &order, None) {
                self.warn(format!("ordre des éléments importés non enregistré : {e}"));
                self.resync(&mut inner);
            }
        }
        self.sync_att_order(&mut inner);
        Self::relink_all(&mut inner);
        if !run.report.imported.is_empty() {
            self.sync_index(&inner);
        }
        self.flush_skipped(&mut inner);
        let Some(from) = beside else { return };
        let r = Self::resolver(&inner);
        for (id, kind, name) in top {
            let link = match kind {
                // Fabrique du résolveur ; repli (titre ambigu sous toutes ses
                // formes) : lien Markdown relatif.
                ImportedKind::Page => links::page_link_for(&r, from, *id).or_else(|| {
                    let text = file_name_to_title(name).replace('[', "(").replace(']', ")");
                    r.md_relative(from, *id)
                        .map(|rel| format!("[{text}](<{rel}>)"))
                }),
                ImportedKind::Attachment | ImportedKind::Folder => Some(attachment_link(name)),
            };
            if let Some(link) = link {
                run.report.links.push(link);
                run.report.linked.push(*id);
            }
        }
    }

    /// Entrée d'une page importée : en-tête source relu (clés inconnues
    /// gardées), id repris s'il est libre dans le workspace (sinon nouveau),
    /// icône et date de création reprises, `updatedAt` = maintenant.
    fn imported_entry(
        inner: &Inner,
        doc: ParsedDocument,
        encoding: TextEncoding,
        p: NewPage,
    ) -> Entry {
        let fm = doc.frontmatter;
        let id = fm
            .get("id")
            .and_then(|s| Uuid::parse_str(s.trim()).ok())
            .filter(|u| {
                !u.is_nil() && !inner.pages.contains_key(u) && !inner.attachments.contains_key(u)
            })
            .unwrap_or_else(Uuid::new_v4);
        let now = Utc::now();
        let default_icon = if p.is_folder {
            NEW_FOLDER_ICON
        } else {
            DEFAULT_PAGE_ICON
        };
        let icon = fm
            .get("icon")
            .filter(|i| !i.trim().is_empty())
            .unwrap_or(default_icon)
            .to_string();
        let created_at = fm.get("createdAt").and_then(parse_dotnet).unwrap_or(now);
        Entry {
            meta: PageMeta {
                id,
                title: p.title,
                icon,
                parent_id: p.parent,
                sort_order: p.sort,
                created_at,
                updated_at: now,
                is_favorite: false,
                is_folder: p.is_folder,
                relative_path: p.rel,
            },
            content: doc.body,
            fm,
            encoding,
            synthetic: false,
            generated_id: false,
            disk: None,
        }
    }

    /// Lit une page source (`.md`) par un handle tenu jusqu'à sa suppression
    /// (Maj) : `(handle, texte décodé, encodage)`.
    fn read_source_page(
        run: &ImportRun<'_>,
        src: &Path,
        label: &str,
    ) -> Result<(HeldSource, String, TextEncoding)> {
        let held = HeldSource::open(src, run.mode == ImportMode::Move)?;
        let bytes = held.read_all(src)?;
        let (text, encoding) = decode(&bytes);
        if !encoding.is_writable() {
            return Err(CoreError::UnsafeWrite(format!(
                "« {label} » : encodage non reconnu, la page perdrait des caractères"
            )));
        }
        Ok((held, text, encoding))
    }

    /// `.md` ⇒ page : lu hors verrou (handle gardé jusqu'à la suppression en
    /// Maj), encodage conservé (non décodable : `unsafeWrite`), écrit sous le
    /// verrou avec son en-tête complété.
    fn import_page_file(
        &self,
        run: &mut ImportRun<'_>,
        src: &Path,
        label: &str,
        place: &Place,
    ) -> Step {
        let (held, text, encoding) = match Self::read_source_page(run, src, label) {
            Ok(r) => r,
            Err(e) => return run.fail(label, e),
        };
        let doc = parse(&text);
        let name = source_name(src);
        let mut inner = self.lock();
        if let Err(e) = self.ensure_loaded(&mut inner) {
            return run.fail(label, e);
        }
        let Some(container) = self.import_container(&inner, place.parent) else {
            return run.fail_stopped(label);
        };
        let mut names = self.existing_names(&container, None);
        if name.eq_ignore_ascii_case(INDEX_FILE) {
            // Déposé directement : page ordinaire, renommée même sans collision
            // (« _index (2).md »), jamais le contenu du dossier visé.
            names.insert(INDEX_FILE.to_string());
        }
        let final_name = make_unique(&name, &names, true);
        let rel = join_rel(&container, &final_name);
        if let Err(e) = self.check_path_len(&rel) {
            return run.fail(label, e);
        }
        let new = NewPage {
            title: file_name_to_title(&final_name),
            rel,
            parent: place.parent,
            sort: place.sort,
            is_folder: false,
        };
        let mut entry = Self::imported_entry(&inner, doc, encoding, new);
        if let Err(e) = self.write_entry(&mut entry, false, Target::Create) {
            return run.fail(label, e);
        }
        let dst = self.abs(&entry.meta.relative_path);
        let expected = entry.disk.map(|d| d.0);
        let id = self.cache_entry(&mut inner, entry);
        drop(inner);
        let warning = run.remove_source(held, src, &dst, expected);
        run.done(id, final_name, ImportedKind::Page, warning)
    }

    /// Met en cache une pièce jointe posée à `rel` (sous le verrou).
    fn cache_attachment(
        &self,
        inner: &mut Inner,
        run: &mut ImportRun<'_>,
        rel: &str,
        place: &Place,
    ) -> Uuid {
        let id = attachment_id(rel);
        let now = Utc::now();
        inner.attachments.insert(
            id,
            AttachmentMeta {
                id,
                name: last_component(rel).to_string(),
                parent_id: place.parent,
                sort_order: place.sort,
                relative_path: rel.to_string(),
                created_at: now,
                updated_at: now,
            },
        );
        inner.att_dirty = true;
        run.att_orders.push((id, place.sort));
        id
    }

    /// Autre fichier ⇒ pièce jointe. Maj : `rename` direct sans remplacement
    /// (même volume) ; s'il échoue (autre volume, source verrouillée, nom pris
    /// entre-temps), copie depuis un handle qui interdit l'écriture, puis
    /// suppression de la source par ce même handle ([`HeldSource`]).
    fn import_att_file(
        &self,
        run: &mut ImportRun<'_>,
        src: &Path,
        label: &str,
        place: &Place,
    ) -> Step {
        let name = source_name(src);
        let reservation = {
            let mut inner = self.lock();
            if let Err(e) = self.ensure_loaded(&mut inner) {
                return run.fail(label, e);
            }
            let Some(container) = self.import_container(&inner, place.parent) else {
                return run.fail_stopped(label);
            };
            let unique = make_unique(&name, &self.existing_names(&container, None), true);
            let rel = join_rel(&container, &unique);
            if let Err(e) = self.check_path_len(&rel) {
                return run.fail(label, e);
            }
            if run.mode == ImportMode::Move
                && !self.move_by_copy.load(std::sync::atomic::Ordering::SeqCst)
            {
                let dst = self.abs(&rel);
                self.tracker.begin_write(&dst);
                if rename_no_replace(src, &dst).is_ok() {
                    clear_readonly(&dst);
                    self.tracker.end_write(&dst);
                    let id = self.cache_attachment(&mut inner, run, &rel, place);
                    return run.done(id, unique, ImportedKind::Attachment, None);
                }
                self.tracker.cancel_write(&dst);
            }
            // Nom tenu pendant la copie, faite hors verrou.
            self.reserve(&rel, true);
            Reservation { store: self, rel }
        };
        let held = match HeldSource::open(src, run.mode == ImportMode::Move) {
            Ok(h) => h,
            Err(e) => return run.fail(label, e),
        };
        // Temporaire à la racine du workspace (jamais renommée ni supprimée) :
        // le dossier visé n'a aucun fichier ouvert pendant la copie et peut être
        // renommé, déplacé ou supprimé ; il est relu ci-dessous.
        let (tmp, len, hash) = match copy_chunked(&held, src, &self.root, label, run.ctl) {
            Ok(Copied::Done { tmp, len, hash }) => (tmp, len, hash),
            Ok(Copied::Cancelled) => {
                return Step {
                    id: None,
                    cancelled: true,
                };
            }
            Err(e) => return run.fail(label, e),
        };
        match self.place_att_tmp(run, tmp, reservation, label, place) {
            Ok((id, final_name, dst)) => {
                let warning = run.remove_source(held, src, &dst, Some(len));
                run.done_hashed(
                    id,
                    final_name,
                    ImportedKind::Attachment,
                    warning,
                    Some(hash),
                )
            }
            Err(step) => step,
        }
    }

    /// Place le temporaire complet `tmp` (à la racine) sous le nom réservé par
    /// `reservation`, dans le dossier de `place` **recalculé** (il a pu être
    /// renommé, déplacé ou supprimé pendant la copie), sans jamais écraser
    /// (nom pris entre-temps : nouveau nom), puis met la pièce jointe en cache.
    /// Le temporaire est supprimé sur tout échec. `Ok((id, nom final, chemin))`.
    fn place_att_tmp(
        &self,
        run: &mut ImportRun<'_>,
        tmp: PathBuf,
        reservation: Reservation<'_>,
        label: &str,
        place: &Place,
    ) -> std::result::Result<(Uuid, String, PathBuf), Step> {
        let mut inner = self.lock();
        let wanted = last_component(&reservation.rel).to_string();
        drop(reservation);
        // Temporaire supprimé sur tout échec ci-dessous.
        let mut tmp = TmpFile(Some(tmp));
        if let Err(e) = self.ensure_loaded(&mut inner) {
            return Err(run.fail(label, e));
        }
        // Dossier recalculé : il a pu être renommé ou déplacé pendant la copie,
        // ou supprimé (import arrêté).
        let Some(container) = self.import_container(&inner, place.parent) else {
            return Err(run.fail_stopped(label));
        };
        let tmp_path = tmp.0.clone().unwrap_or_default();
        // Un fichier du même nom a pu apparaître pendant la copie : jamais écrasé
        // (renommage sans remplacement ; nom pris entre-temps : nouveau nom).
        let mut last_err = None;
        for _ in 0..3 {
            let names = self.existing_names(&container, None);
            let final_name = if names.contains(&wanted.to_lowercase()) {
                make_unique(&wanted, &names, true)
            } else {
                wanted.clone()
            };
            let rel = join_rel(&container, &final_name);
            if let Err(e) = self.check_path_len(&rel) {
                return Err(run.fail(label, e));
            }
            let dst = self.abs(&rel);
            self.tracker.begin_write(&dst);
            match rename_no_replace(&tmp_path, &dst) {
                Ok(()) => {
                    tmp.0 = None;
                    self.tracker.end_write(&dst);
                    let id = self.cache_attachment(&mut inner, run, &rel, place);
                    return Ok((id, final_name, dst));
                }
                Err(e) => {
                    self.tracker.cancel_write(&dst);
                    let exists = e.kind() == std::io::ErrorKind::AlreadyExists;
                    last_err = Some(CoreError::Io {
                        path: dst,
                        source: e,
                    });
                    if !exists {
                        break;
                    }
                }
            }
        }
        Err(run.fail(
            label,
            last_err.unwrap_or_else(|| {
                CoreError::InvalidImport(format!("« {label} » : nom indisponible"))
            }),
        ))
    }

    /// Image collée sans chemin (capture d'écran…), posée comme un dépôt sur
    /// l'éditeur de `page` (dossier de son `.md` réel ; page-dossier : dans son
    /// dossier), sous le nom horodaté de `at` ([`pasted_image_name`]). Format lu
    /// dans la signature (liste fermée, [`sniff_image`]), jamais dans un nom ;
    /// au plus [`MAX_PASTE_BYTES`]. Octets écrits dans un temporaire à la racine
    /// (`sync_all`, taille vérifiée), puis renommés sans écrasement (doublon :
    /// « (2) »). Même fin de lot qu'un dépôt : ordre, `attachments.json`, liens
    /// re-résolus, `index.json`, lien à insérer dans `links`. Erreur (rien
    /// d'écrit) si le contenu est refusé ou si l'écriture échoue.
    pub fn import_bytes(&self, page: Uuid, data: &[u8], at: NaiveDateTime) -> Result<ImportReport> {
        let len = data.len() as u64;
        if len > MAX_PASTE_BYTES {
            return Err(CoreError::InvalidImport(format!(
                "image collée trop volumineuse ({} Mo, au plus {} Mo)",
                len.div_ceil(1024 * 1024),
                MAX_PASTE_BYTES / (1024 * 1024)
            )));
        }
        let kind = sniff_image(data).ok_or_else(|| {
            CoreError::InvalidImport("contenu collé refusé : ce n'est pas une image reconnue (PNG, JPEG, GIF, WebP, BMP, AVIF)".into())
        })?;
        self.import_named_bytes(page, data, &pasted_image_name(at, kind))
    }

    /// Octets produits par l'application (graphique SVG de l'assistant…)
    /// posés comme une pièce jointe sur l'éditeur de `page`, sous le nom
    /// `name` : mêmes garanties qu'une image collée ([`Self::import_bytes`]) —
    /// dossier du `.md` réel (page-dossier : dans son dossier), nom rendu
    /// unique (« (2) »), temporaire à la racine puis renommage sans
    /// écrasement, cache, ordre, `attachments.json`, liens re-résolus,
    /// `index.json`, lien à insérer dans `links`, hachage du contenu dans
    /// `imported[0].content_hash`. **Aucun contrôle du contenu** : l'appelant
    /// l'a produit ou assaini. Refus (`InvalidImport`, rien d'écrit) : plus de
    /// [`MAX_PASTE_BYTES`], nom qui n'est pas un nom de pièce jointe déjà
    /// propre (séparateur, caractère interdit, nom réservé Windows ou masqué,
    /// `.md`).
    pub fn import_named_bytes(&self, page: Uuid, data: &[u8], name: &str) -> Result<ImportReport> {
        let len = data.len() as u64;
        if len > MAX_PASTE_BYTES {
            return Err(CoreError::InvalidImport(format!(
                "contenu trop volumineux ({} Mo, au plus {} Mo)",
                len.div_ceil(1024 * 1024),
                MAX_PASTE_BYTES / (1024 * 1024)
            )));
        }
        if attachment_file_name(name).as_deref() != Some(name)
            || is_hidden_file_name(name)
            || is_md_name(name)
        {
            return Err(CoreError::InvalidImport(format!(
                "« {name} » : nom de pièce jointe refusé"
            )));
        }
        let (parent, base) = {
            let mut inner = self.lock();
            self.ensure_loaded(&mut inner)?;
            let e = Self::entry(&inner, page)?;
            let parent = if e.meta.is_folder {
                Some(page)
            } else {
                e.meta.parent_id
            };
            (parent, Self::next_sort_order(&inner, parent))
        };
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let progress = |_: &str, _: u64, _: u64| {};
        let ctl = ImportControl {
            cancel: &cancel,
            progress: &progress,
        };
        let mut run = ImportRun {
            mode: ImportMode::Copy,
            ctl: &ctl,
            report: ImportReport::default(),
            att_orders: Vec::new(),
            stopped: false,
        };
        let place = Place { parent, sort: base };
        let step = self.import_att_bytes(&mut run, data, name, &place);
        let top: Vec<(Uuid, ImportedKind, String)> = step
            .id
            .and_then(|id| {
                run.report
                    .imported
                    .iter()
                    .find(|i| i.id == id)
                    .map(|i| (id, i.kind, i.name.clone()))
            })
            .into_iter()
            .collect();
        self.finish_import(&mut run, parent, usize::MAX, &top, Some(page));
        if run.report.imported.is_empty()
            && let Some(f) = run.report.failed.pop()
        {
            return Err(f.error);
        }
        Ok(run.report)
    }

    /// Octets ⇒ pièce jointe nommée `name` dans le dossier de `place`.
    fn import_att_bytes(
        &self,
        run: &mut ImportRun<'_>,
        data: &[u8],
        name: &str,
        place: &Place,
    ) -> Step {
        let reservation = {
            let mut inner = self.lock();
            if let Err(e) = self.ensure_loaded(&mut inner) {
                return run.fail(name, e);
            }
            let Some(container) = self.import_container(&inner, place.parent) else {
                return run.fail_stopped(name);
            };
            let unique = make_unique(name, &self.existing_names(&container, None), true);
            let rel = join_rel(&container, &unique);
            if let Err(e) = self.check_path_len(&rel) {
                return run.fail(name, e);
            }
            self.reserve(&rel, true);
            Reservation { store: self, rel }
        };
        let tmp = match write_tmp_bytes(&self.root, data) {
            Ok(t) => t,
            Err(e) => return run.fail(name, e),
        };
        match self.place_att_tmp(run, tmp, reservation, name, place) {
            Ok((id, final_name, _)) => run.done_hashed(
                id,
                final_name,
                ImportedKind::Attachment,
                None,
                Some(hash_bytes(data)),
            ),
            Err(step) => step,
        }
    }

    // ------------------------------------------------------ annuler un collage

    /// **Tests uniquement** : appelé juste après la mise de côté d'un fichier
    /// (chemin mis de côté en argument), avant sa revérification complète :
    /// permet de simuler une écriture glissée pendant l'annulation.
    #[doc(hidden)]
    pub fn set_stash_hook(&self, hook: Option<StashHook>) {
        *self.stash_hook.lock().unwrap_or_else(|e| e.into_inner()) = hook;
    }

    /// Pièce jointe `id` et son empreinte, prise juste après un collage ou un
    /// dépôt pour l'annuler plus tard sans risque. `known_hash` : hachage déjà
    /// calculé pendant l'écriture (octets collés, copie par blocs) ; sinon le
    /// fichier est relu, hors du verrou du store. Au-delà de
    /// [`crate::paste::STAMP_HASH_LIMIT`], taille et date seulement.
    pub fn attachment_stamp(
        &self,
        id: Uuid,
        known_hash: Option<u64>,
    ) -> Result<(AttachmentMeta, FileStamp)> {
        let a = {
            let mut inner = self.lock();
            self.ensure_loaded(&mut inner)?;
            inner
                .attachments
                .get(&id)
                .cloned()
                .ok_or(CoreError::NotFound(id))?
        };
        let path = self.abs(&a.relative_path);
        let mut stamp = match known_hash {
            Some(h) => FileStamp {
                hash: Some(h),
                ..quick_stamp(&path).at(&path)?
            },
            None => file_stamp(&path).at(&path)?,
        };
        if stamp.len > STAMP_HASH_LIMIT {
            stamp.hash = None;
        }
        Ok((a, stamp))
    }

    /// Annulation d'un collage : met de côté la pièce jointe `id` (chemin
    /// relatif `rel`, empreinte `stamp` prise à sa création) dans
    /// `.note/paste-undo/<token>/`, **seulement si** elle est toujours au même
    /// chemin, inchangée, et si aucune page autre que `page` n'y renvoie (liens
    /// **enregistrés** seulement : le front enregistre d'abord les autres pages).
    /// Sinon rien ne bouge : `Kept`. Le fichier n'est jamais supprimé ici.
    ///
    /// Sous le verrou du store : contrôles rapides (chemin, liens, taille et
    /// date), renommage dans le même volume, retrait du cache. Hors verrou :
    /// relecture complète du fichier mis de côté ; contenu différent ⇒ remis en
    /// place (`Kept`, `modified`). S'il ne peut pas être remis en place, il
    /// reste de côté **sans** marqueur positif (jamais purgé, voir
    /// [`crate::paste::paste_confirm_marker`]) : `Kept`,
    /// `pinned`, avec son emplacement.
    pub fn stash_pasted(
        &self,
        page: Uuid,
        id: Uuid,
        rel: &str,
        stamp: &FileStamp,
        token: Uuid,
    ) -> Result<PasteUndoOutcome> {
        let kept = |code: KeptCode, why: String| Ok(PasteUndoOutcome::Kept { code, reason: why });
        let (meta, abs, dir, dst) = {
            let mut inner = self.lock();
            self.ensure_loaded(&mut inner)?;
            let Some(a) = inner.attachments.get(&id).cloned() else {
                return kept(
                    KeptCode::Missing,
                    "le fichier a été renommé, déplacé ou supprimé depuis".into(),
                );
            };
            if a.relative_path != rel {
                return kept(KeptCode::Missing, "le fichier a été renommé depuis".into());
            }
            let mut others: Vec<String> = inner
                .links
                .iter()
                .filter(|(src, links)| **src != page && links.iter().any(|l| l.target == Some(id)))
                .filter_map(|(src, _)| inner.pages.get(src).map(|e| e.meta.title.clone()))
                .collect();
            if !others.is_empty() {
                others.sort_by_key(|t| t.to_lowercase());
                return kept(
                    KeptCode::LinkedElsewhere,
                    format!(
                        "d'autres pages pointent vers ce fichier ({})",
                        others.join(", ")
                    ),
                );
            }
            let abs = self.abs(rel);
            match quick_stamp(&abs) {
                Ok(q) if q.quick_eq(stamp) => {}
                Ok(_) => return kept(KeptCode::Modified, "le fichier a été modifié depuis".into()),
                Err(e) => return kept(KeptCode::Io, format!("fichier illisible ({e})")),
            }
            let dir = paste_token_dir(&self.root, token);
            if let Err(e) = fs::create_dir_all(&dir) {
                return kept(KeptCode::Io, format!("mise de côté impossible ({e})"));
            }
            let dst = dir.join(&a.name);
            self.tracker.mark_removed(&abs);
            if let Err(e) = rename_no_replace(&abs, &dst) {
                let _ = fs::remove_dir(&dir);
                return kept(KeptCode::Io, format!("mise de côté impossible ({e})"));
            }
            inner.attachments.remove(&id);
            inner.att_dirty = true;
            Self::relink_all(&mut inner);
            self.sync_att_order(&mut inner);
            (a, abs, dir, dst)
        };
        let hook = self
            .stash_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(h) = hook {
            h(&dst);
        }
        // Relecture complète hors verrou (jusqu'à 256 Mo).
        if stamp_matches(&dst, stamp) {
            // Vérifié : seulement maintenant, le dossier devient purgeable. Si
            // le marqueur ne peut pas être écrit, le fichier ne sera jamais
            // purgé (et le rétablissement reste possible).
            if let Err(e) = mark_confirmed(&self.root, token) {
                self.warn(format!(
                    "« {} » mis de côté, mais ne sera pas purgé (marqueur non écrit : {e})",
                    meta.name
                ));
            }
            return Ok(PasteUndoOutcome::Stashed);
        }
        // Contenu différent (écriture glissée avant ou pendant le renommage) :
        // remis en place, sans jamais écraser.
        let mut inner = self.lock();
        self.tracker.begin_write(&abs);
        match rename_no_replace(&dst, &abs) {
            Ok(()) => {
                self.tracker.end_write(&abs);
                let _ = fs::remove_dir(&dir);
                if let Err(e) = self.ensure_loaded(&mut inner) {
                    self.warn(format!(
                        "« {} » remis en place, cache non relu : {e}",
                        meta.name
                    ));
                } else {
                    inner.attachments.insert(id, meta);
                    inner.att_dirty = true;
                    Self::relink_all(&mut inner);
                    self.sync_att_order(&mut inner);
                }
                kept(
                    KeptCode::Modified,
                    "le fichier a été modifié pendant l'annulation".into(),
                )
            }
            Err(e) => {
                self.tracker.cancel_write(&abs);
                // Aucun marqueur positif : jamais purgé ; note explicative au mieux.
                let _ = write_keep_note(&self.root, token, &meta.name);
                let why = format!(
                    "le fichier a été modifié pendant l'annulation et n'a pas pu être remis en place ({e}) : il est gardé dans {}",
                    dir.display()
                );
                self.warn(why.clone());
                kept(KeptCode::Pinned, why)
            }
        }
    }

    /// Rétablissement d'un collage annulé : remet le fichier `name` mis de côté
    /// sous `token` dans le dossier **actuel** de la page `page` (le lien inséré
    /// est relatif à ce dossier), s'il est inchangé (`stamp`, relu **hors** du
    /// verrou) et si le nom est libre (jamais d'écrasement, jamais de nom changé
    /// en silence : le lien rétabli ne correspondrait plus). Sinon `Kept`,
    /// fichier gardé de côté.
    pub fn unstash_pasted(
        &self,
        page: Uuid,
        token: Uuid,
        name: &str,
        stamp: &FileStamp,
    ) -> Result<PasteUndoOutcome> {
        let kept = |code: KeptCode, why: String| Ok(PasteUndoOutcome::Kept { code, reason: why });
        let dir = paste_token_dir(&self.root, token);
        let src = dir.join(name);
        if !src.is_file() {
            return kept(
                KeptCode::StashMissing,
                "le fichier mis de côté a disparu".into(),
            );
        }
        if !stamp_matches(&src, stamp) {
            return kept(
                KeptCode::Modified,
                "le fichier mis de côté a été modifié".into(),
            );
        }
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        // Contrôle rapide sous le verrou : rien n'a bougé depuis la relecture.
        if !quick_stamp(&src).is_ok_and(|q| q.quick_eq(stamp)) {
            return kept(
                KeptCode::Modified,
                "le fichier mis de côté a été modifié".into(),
            );
        }
        let Ok(e) = Self::entry(&inner, page) else {
            return kept(KeptCode::PageMissing, "la page n'existe plus".into());
        };
        let parent = if e.meta.is_folder {
            Some(page)
        } else {
            e.meta.parent_id
        };
        let Some(container) = self.import_container(&inner, parent) else {
            return kept(
                KeptCode::PageMissing,
                "le dossier de la page n'existe plus".into(),
            );
        };
        let rel = join_rel(&container, name);
        self.check_path_len(&rel)?;
        let dst = self.abs(&rel);
        self.tracker.begin_write(&dst);
        if let Err(e) = rename_no_replace(&src, &dst) {
            self.tracker.cancel_write(&dst);
            return if e.kind() == std::io::ErrorKind::AlreadyExists {
                kept(
                    KeptCode::NameTaken,
                    format!("un fichier « {name} » existe déjà à cet endroit"),
                )
            } else {
                kept(KeptCode::Io, format!("remise en place impossible ({e})"))
            };
        }
        self.tracker.end_write(&dst);
        let _ = fs::remove_dir(&dir);
        let _ = fs::remove_file(paste_confirm_marker(&self.root, token));
        let id = attachment_id(&rel);
        let now = Utc::now();
        let sort = Self::next_sort_order(&inner, parent);
        inner.attachments.insert(
            id,
            AttachmentMeta {
                id,
                name: last_component(&rel).to_string(),
                parent_id: parent,
                sort_order: sort,
                relative_path: rel.clone(),
                created_at: now,
                updated_at: now,
            },
        );
        inner.att_dirty = true;
        Self::relink_all(&mut inner);
        self.sync_att_order(&mut inner);
        Ok(PasteUndoOutcome::Restored { id, rel })
    }

    /// Dossier ⇒ page-dossier (`_index.md` source repris : texte, en-tête relu,
    /// id déjà utilisé remplacé ; sinon créé), puis son contenu, récursivement,
    /// trié par nom (noms réservés et dossiers techniques ignorés sans bruit,
    /// liens refusés). Maj : chaque fichier importé est supprimé à part, puis
    /// le dossier source s'il est devenu vide (`remove_dir` seul).
    fn import_dir(&self, run: &mut ImportRun<'_>, src: &Path, label: &str, place: &Place) -> Step {
        let name = source_name(src);
        let index_src = find_index_file(src);
        let mut index_doc = None;
        if let Some(p) = &index_src {
            let index_label = format!("{label}/{}", source_name(p));
            match Self::read_source_page(run, p, &index_label) {
                Ok((held, text, enc)) => index_doc = Some((held, parse(&text), enc)),
                Err(CoreError::UnsafeWrite(_)) => {
                    run.fail(
                        &index_label,
                        CoreError::UnsafeWrite(format!(
                            "« {index_label} » : encodage non reconnu, texte du dossier non repris"
                        )),
                    );
                }
                Err(e) => {
                    run.fail(&index_label, e);
                }
            }
        }
        let (index_held, doc, encoding) = match index_doc {
            Some((held, doc, enc)) => (Some(held), doc, enc),
            None => (None, parse(""), TextEncoding::Utf8),
        };
        let (id, final_name, dst_index, expected) = {
            let mut inner = self.lock();
            if let Err(e) = self.ensure_loaded(&mut inner) {
                return run.fail(label, e);
            }
            let Some(container) = self.import_container(&inner, place.parent) else {
                return run.fail_stopped(label);
            };
            let unique = make_unique(&name, &self.existing_names(&container, None), false);
            let dir_rel = join_rel(&container, &unique);
            let index_rel = join_rel(&dir_rel, INDEX_FILE);
            if let Err(e) = self.check_path_len(&index_rel) {
                return run.fail(label, e);
            }
            if let Err(e) = create_dir(&self.abs(&dir_rel), &self.tracker) {
                return run.fail(label, e);
            }
            let new = NewPage {
                title: unique.clone(),
                rel: index_rel,
                parent: place.parent,
                sort: place.sort,
                is_folder: true,
            };
            let mut entry = Self::imported_entry(&inner, doc, encoding, new);
            if let Err(e) = self.write_entry(&mut entry, false, Target::Create) {
                let _ = fs::remove_dir(self.abs(&dir_rel));
                return run.fail(label, e);
            }
            let dst = self.abs(&entry.meta.relative_path);
            let expected = entry.disk.map(|d| d.0);
            (self.cache_entry(&mut inner, entry), unique, dst, expected)
        };
        let warning = match (index_held, &index_src) {
            (Some(held), Some(p)) => run.remove_source(held, p, &dst_index, expected),
            _ => None,
        };
        run.done(id, final_name, ImportedKind::Folder, warning);
        let imported = Step {
            id: Some(id),
            cancelled: false,
        };
        let mut children: Vec<(String, PathBuf)> = match fs::read_dir(src).at(src) {
            Ok(rd) => rd
                .flatten()
                .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
                .collect(),
            Err(e) => {
                run.fail(label, e);
                return imported;
            }
        };
        children.sort_by_key(|(n, _)| (n.to_lowercase(), n.clone()));
        let mut sort = 0i32;
        for (child_name, path) in children {
            if run.ctl.is_cancelled() {
                return Step {
                    id: Some(id),
                    cancelled: true,
                };
            }
            let child_label = format!("{label}/{child_name}");
            let kind = match classify_child(&path, &child_name) {
                None => continue,
                Some(Err(e)) => {
                    run.fail(&child_label, e);
                    continue;
                }
                Some(Ok(k)) => k,
            };
            if run.stopped {
                run.fail_stopped(&child_label);
                continue;
            }
            // Dossier des enfants recalculé à chaque fichier depuis l'id du dossier importé.
            let child = Place {
                parent: Some(id),
                sort,
            };
            let step = match kind {
                SourceKind::Page => self.import_page_file(run, &path, &child_label, &child),
                SourceKind::Attachment => self.import_att_file(run, &path, &child_label, &child),
                SourceKind::Dir => self.import_dir(run, &path, &child_label, &child),
            };
            if step.id.is_some() {
                sort = sort.saturating_add(1);
            }
            if step.cancelled {
                return Step {
                    id: Some(id),
                    cancelled: true,
                };
            }
        }
        if run.mode == ImportMode::Move && !run.ctl.is_cancelled() && !run.stopped {
            // Élagage : `remove_dir` seul, qui échoue si quelque chose est resté
            // (échec, nom réservé, lien) : jamais `remove_dir_all`.
            let _ = fs::remove_dir(src);
        }
        imported
    }
}

/// Temporaire d'import supprimé s'il n'est pas renommé (échec, panique).
struct TmpFile(Option<PathBuf>);

impl Drop for TmpFile {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = fs::remove_file(p);
        }
    }
}

fn to_doc(e: &Entry) -> IndexDoc {
    IndexDoc {
        id: e.meta.id,
        title: e.meta.title.clone(),
        relative_path: e.meta.relative_path.clone(),
        content: e.content.clone(),
    }
}

/// Pages seules (les pièces jointes de l'arbre sont omises).
fn flatten(nodes: Vec<TreeNode>, out: &mut Vec<PageMeta>) {
    for n in nodes {
        if n.attachment.is_some() {
            continue;
        }
        out.push(n.meta);
        flatten(n.children, out);
    }
}

/// Compte les fichiers sous `dir` (chemin relatif `dir_rel`) qui ne sont pas
/// affichés : ni page, ni pièce jointe connues (`known`, chemins en minuscules).
/// Le contenu des dossiers cachés est compté en entier.
fn count_other_files(dir: &Path, dir_rel: &str, known: &HashSet<String>) -> usize {
    let mut count = 0;
    let mut stack = vec![(dir.to_path_buf(), dir_rel.to_string())];
    while let Some((d, rel)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            let name = entry.file_name().to_string_lossy().into_owned();
            let child_rel = join_rel(&rel, &name);
            if ft.is_dir() {
                if is_scanned_dir(&name) {
                    stack.push((entry.path(), child_rel));
                } else {
                    count += count_files(&entry.path());
                }
            } else if !known.contains(&child_rel.to_lowercase()) {
                count += 1;
            }
        }
    }
    count
}

fn count_files(dir: &Path) -> usize {
    let mut count = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for entry in rd.flatten() {
            match entry.file_type() {
                Ok(ft) if ft.is_dir() => stack.push(entry.path()),
                Ok(_) => count += 1,
                Err(_) => {}
            }
        }
    }
    count
}

impl PageStore for FsPageStore {
    fn root(&self) -> &Path {
        &self.root
    }

    fn tree(&self) -> Result<Vec<TreeNode>> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        // Contrairement au .NET (racines dans l'ordre de scan, FilePageRepository.cs:75),
        // les racines sont aussi triées par sortOrder.
        let index = Self::children_index(&inner);
        let mut tree = Self::build_tree(&inner, &index, None, 0);
        // Pages orphelines (parent disparu) : rattachées à la racine.
        let mut orphans: Vec<&Entry> = inner
            .pages
            .values()
            .filter(|e| {
                e.meta
                    .parent_id
                    .is_some_and(|p| !inner.pages.contains_key(&p))
            })
            .collect();
        orphans.sort_by(|a, b| a.meta.relative_path.cmp(&b.meta.relative_path));
        for e in orphans {
            let children = Self::build_tree(&inner, &index, Some(e.meta.id), 1);
            tree.push(TreeNode {
                meta: Self::meta_out(&inner, e),
                child_count: children.len(),
                children,
                attachment: None,
            });
        }
        Ok(tree)
    }

    fn list_pages(&self) -> Result<Vec<PageMeta>> {
        let mut out = Vec::new();
        flatten(self.tree()?, &mut out);
        Ok(out)
    }

    fn get_page(&self, id: Uuid) -> Result<Page> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let e = Self::entry(&inner, id)?;
        Ok(Page {
            meta: Self::meta_out(&inner, e),
            content: e.content.clone(),
        })
    }

    fn create_page(&self, parent: Option<Uuid>, title: &str, is_folder: bool) -> Result<Page> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let r = self.create_op(&mut inner, parent, title, is_folder, "");
        self.recover(&mut inner, r)
    }

    fn import_page(&self, parent: Option<Uuid>, title: &str, content: &str) -> Result<Page> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let r = self.create_op(&mut inner, parent, title, false, content);
        self.recover(&mut inner, r)
    }

    fn update_content(&self, id: Uuid, content: &str) -> Result<PageMeta> {
        self.mutate(id, |e| e.content = content.to_string())
    }

    fn update_icon(&self, id: Uuid, icon: &str) -> Result<PageMeta> {
        let icon = icon.replace(['\r', '\n'], " ").trim().to_string();
        self.mutate(id, |e| e.meta.icon.clone_from(&icon))
    }

    fn rename(&self, id: Uuid, title: &str) -> Result<PageMeta> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let r = self.rename_op(&mut inner, id, title);
        self.recover(&mut inner, r)
    }

    fn move_page(&self, id: Uuid, new_parent: Option<Uuid>, index: usize) -> Result<PageMeta> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let r = self.move_op(&mut inner, id, new_parent, index);
        self.recover(&mut inner, r)
    }

    fn reorder(&self, parent: Option<Uuid>, ordered: &[Uuid]) -> Result<()> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let r = self.reorder_op(&mut inner, parent, ordered);
        self.recover(&mut inner, r)
    }

    fn delete(&self, id: Uuid) -> Result<Vec<Uuid>> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let r = self.delete_op(&mut inner, id);
        self.recover(&mut inner, r)
    }

    fn delete_preview(&self, id: Uuid) -> Result<DeletePreview> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        if inner.attachments.contains_key(&id) {
            return Ok(DeletePreview {
                pages: vec![id],
                attachments: vec![id],
                other_files: 0,
            });
        }
        let meta = Self::entry(&inner, id)?.meta.clone();
        let pages = Self::removal_set(&inner, &meta);
        let attachments = pages
            .iter()
            .copied()
            .filter(|p| inner.attachments.contains_key(p))
            .collect();
        let other_files = if meta.is_folder {
            let known: HashSet<String> = inner
                .pages
                .values()
                .map(|e| e.meta.relative_path.to_lowercase())
                .chain(
                    inner
                        .attachments
                        .values()
                        .map(|a| a.relative_path.to_lowercase()),
                )
                .collect();
            let dir = node_rel(&meta);
            count_other_files(&self.abs(&dir), &dir, &known)
        } else {
            0
        };
        Ok(DeletePreview {
            pages,
            attachments,
            other_files,
        })
    }

    fn favorites(&self) -> Result<Vec<PageMeta>> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let mut v: Vec<PageMeta> = inner
            .favorites
            .iter()
            .filter_map(|id| inner.pages.get(id))
            .map(|e| Self::meta_out(&inner, e))
            .collect();
        v.sort_by(|a, b| {
            (a.title.to_lowercase(), &a.relative_path)
                .cmp(&(b.title.to_lowercase(), &b.relative_path))
        });
        Ok(v)
    }

    fn toggle_favorite(&self, id: Uuid) -> Result<bool> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        Self::entry(&inner, id)?;
        let now_fav = if let Some(pos) = inner.favorites.iter().position(|f| *f == id) {
            inner.favorites.remove(pos);
            false
        } else {
            inner.favorites.push(id);
            true
        };
        if let Err(e) = self.write_favorites(&mut inner) {
            // Annule en mémoire : l'état affiché reste celui du disque.
            if now_fav {
                inner.favorites.retain(|f| *f != id);
            } else {
                inner.favorites.push(id);
            }
            return Err(e);
        }
        Ok(now_fav)
    }

    fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
        if query.trim().is_empty() {
            return Ok(Vec::new());
        }
        if let Some(ix) = &self.options.indexer {
            return ix.search(query, limit);
        }
        Ok(fallback_search(&self.index_docs()?, query, limit))
    }

    fn index_docs(&self) -> Result<Vec<IndexDoc>> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        Ok(Self::docs(&inner))
    }

    fn id_for_path(&self, relative_path: &str) -> Result<Option<Uuid>> {
        let rel = normalize_rel(relative_path).to_lowercase();
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let mut found: Vec<&Entry> = inner
            .pages
            .values()
            .filter(|e| {
                let p = e.meta.relative_path.to_lowercase();
                p == rel || (e.meta.is_folder && parent_rel(&p) == rel)
            })
            .collect();
        found.sort_by_key(|e| e.meta.is_folder);
        Ok(found.first().map(|e| e.meta.id))
    }

    fn refresh_path(&self, relative_path: &str) -> Result<Option<Uuid>> {
        let rel = normalize_rel(relative_path);
        let Some(id) = self.id_for_path(&rel)? else {
            self.reload()?;
            return self.id_for_path(&rel);
        };
        let mut inner = self.lock();
        let Ok(e) = Self::entry(&inner, id).cloned() else {
            drop(inner);
            self.reload()?;
            return self.id_for_path(&rel);
        };
        let path = self.abs(&e.meta.relative_path);
        let disk = fingerprint(&path);
        let Ok((text, encoding)) = read_decoded(&path) else {
            drop(inner);
            self.reload()?;
            return self.id_for_path(&rel);
        };
        let doc = parse(&text);
        let file_id = doc
            .frontmatter
            .get("id")
            .and_then(|s| Uuid::parse_str(s.trim()).ok());
        if file_id.is_some_and(|f| f != id) {
            drop(inner);
            self.reload()?;
            return self.id_for_path(&rel);
        }
        // Lecture seule : rien n'est écrit (le fichier peut être en cours d'écriture).
        let mut e = e;
        if let Some(icon) = doc.frontmatter.get("icon") {
            e.meta.icon = icon.to_string();
        }
        if let Some(so) = doc
            .frontmatter
            .get("sortOrder")
            .and_then(|s| s.trim().parse().ok())
        {
            e.meta.sort_order = so;
        }
        if let Some(d) = doc.frontmatter.get("updatedAt").and_then(parse_dotnet) {
            e.meta.updated_at = d;
        }
        e.generated_id = file_id.is_none();
        e.synthetic = false;
        e.content = doc.body;
        e.fm = doc.frontmatter;
        e.encoding = encoding;
        e.disk = disk;
        self.index_upsert(&e);
        inner.pages.insert(id, e);
        Self::reparse(&mut inner, id);
        Self::relink_all(&mut inner);
        self.sync_index(&inner);
        Ok(Some(id))
    }

    fn reload(&self) -> Result<()> {
        let mut inner = self.lock();
        inner.loaded = false;
        self.load(&mut inner, false)
    }

    fn invalidate(&self) {
        self.lock().loaded = false;
    }

    fn outgoing_links(&self, id: Uuid) -> Result<Vec<PageLink>> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        Self::entry(&inner, id)?;
        Ok(inner.links.get(&id).cloned().unwrap_or_default())
    }

    fn backlinks(&self, id: Uuid) -> Result<Vec<Backlink>> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        Self::entry(&inner, id)?;
        let mut out = Vec::new();
        for (src, links) in &inner.links {
            if *src == id {
                continue;
            }
            let Some(e) = inner.pages.get(src) else {
                continue;
            };
            for l in links.iter().filter(|l| l.target == Some(id)) {
                out.push(Backlink {
                    source: Self::meta_out(&inner, e),
                    context: links::line_context(&e.content, l),
                    link: l.clone(),
                });
            }
        }
        out.sort_by(|a, b| {
            (
                a.source.title.to_lowercase(),
                a.source.relative_path.to_lowercase(),
                a.link.start,
            )
                .cmp(&(
                    b.source.title.to_lowercase(),
                    b.source.relative_path.to_lowercase(),
                    b.link.start,
                ))
        });
        Ok(out)
    }

    fn resolve_link(&self, from: Uuid, raw: &str) -> Result<Option<Uuid>> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        Self::entry(&inner, from)?;
        let raw = raw.trim();
        // Image `![t](…)` : le lien analysé commence au `[`.
        let raw = raw
            .strip_prefix('!')
            .filter(|r| r.starts_with('[') && !r.starts_with("[["))
            .unwrap_or(raw);
        let parsed = parse_links(raw);
        let (kind, target) = match parsed.first() {
            Some(l) if l.start == 0 && l.end == raw.len() => (l.kind, l.target_text.clone()),
            _ => {
                let wiki = raw.starts_with("[[");
                let text = raw
                    .strip_prefix("[[")
                    .and_then(|r| r.strip_suffix("]]"))
                    .unwrap_or(raw);
                // Destination cliquée sous la forme `<…>`.
                let text = if wiki {
                    text
                } else {
                    text.strip_prefix('<')
                        .and_then(|r| r.strip_suffix('>'))
                        .unwrap_or(text)
                };
                let no_alias = text.split('|').next().unwrap_or("");
                let no_anchor = no_alias.split('#').next().unwrap_or("");
                let t = links::percent_decode(no_anchor.trim());
                // Une destination `....md` cliquée suit la sémantique Markdown (relative).
                let kind = if t.to_ascii_lowercase().ends_with(".md") {
                    LinkKind::Markdown
                } else {
                    LinkKind::Wiki
                };
                let r = Self::resolver(&inner);
                let found = r.resolve_kind(from, kind, &t);
                // Destination cliquée hors `[[…]]` qui n'est pas une page : pièce jointe ?
                if found.is_none() && kind == LinkKind::Wiki && !wiki {
                    return Ok(r.resolve_attachment(from, &t));
                }
                return Ok(found);
            }
        };
        Ok(Self::resolver(&inner).resolve_kind(from, kind, &target))
    }

    fn take_changed_pages(&self) -> Vec<Uuid> {
        std::mem::take(&mut self.lock().changed_pages)
    }

    fn mark_opened(&self, id: Uuid) -> Result<()> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        Self::entry(&inner, id)?;
        inner.recent.retain(|r| r.id != id);
        inner.recent.insert(
            0,
            RecentEntry {
                id,
                opened_at: Utc::now(),
            },
        );
        inner.recent.truncate(MAX_RECENT);
        self.write_recent(&mut inner)
    }

    fn recent(&self, limit: usize) -> Result<Vec<RecentPage>> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let mut out: Vec<RecentPage> = inner
            .recent
            .iter()
            .filter_map(|r| {
                inner.pages.get(&r.id).map(|e| RecentPage {
                    meta: Self::meta_out(&inner, e),
                    opened_at: Some(r.opened_at),
                })
            })
            .take(limit)
            .collect();
        if out.len() < limit {
            let mut rest: Vec<&Entry> = inner
                .pages
                .values()
                .filter(|e| !e.meta.is_folder && !out.iter().any(|r| r.meta.id == e.meta.id))
                .collect();
            rest.sort_by(|a, b| {
                b.meta
                    .updated_at
                    .cmp(&a.meta.updated_at)
                    .then_with(|| a.meta.relative_path.cmp(&b.meta.relative_path))
            });
            let missing = limit - out.len();
            out.extend(rest.into_iter().take(missing).map(|e| RecentPage {
                meta: Self::meta_out(&inner, e),
                opened_at: None,
            }));
        }
        Ok(out)
    }

    fn breadcrumb(&self, id: Uuid) -> Result<Vec<PageMeta>> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let mut cur = Self::entry(&inner, id)?.meta.parent_id;
        let mut out = Vec::new();
        while let Some(pid) = cur {
            let Some(e) = inner.pages.get(&pid) else {
                break;
            };
            if out.len() > 10_000 {
                break;
            }
            out.push(Self::meta_out(&inner, e));
            cur = e.meta.parent_id;
        }
        out.reverse();
        Ok(out)
    }

    fn create_quick_note(&self, parent: Option<Uuid>) -> Result<Page> {
        self.create_page(parent, "Untitled", false)
    }

    fn list_comments(&self, page: Uuid) -> Result<Vec<CommentThread>> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        Self::entry(&inner, page)?;
        comments::read_threads(&self.root, page)
    }

    fn add_comment_thread(
        &self,
        page: Uuid,
        anchor: CommentAnchor,
        body: &str,
        author: Option<&str>,
    ) -> Result<CommentThread> {
        self.with_threads(page, |threads| {
            let now = Utc::now();
            let thread = CommentThread {
                id: Uuid::new_v4(),
                anchor,
                created_at: now,
                resolved: false,
                messages: vec![CommentMessage {
                    id: Uuid::new_v4(),
                    author: author.map(str::to_string),
                    body: body.to_string(),
                    created_at: now,
                    edited_at: None,
                }],
            };
            threads.push(thread.clone());
            Ok(thread)
        })
    }

    fn reply_comment(
        &self,
        page: Uuid,
        thread: Uuid,
        body: &str,
        author: Option<&str>,
    ) -> Result<CommentMessage> {
        self.with_threads(page, |threads| {
            let t = threads
                .iter_mut()
                .find(|t| t.id == thread)
                .ok_or(CoreError::NotFound(thread))?;
            let msg = CommentMessage {
                id: Uuid::new_v4(),
                author: author.map(str::to_string),
                body: body.to_string(),
                created_at: Utc::now(),
                edited_at: None,
            };
            t.messages.push(msg.clone());
            Ok(msg)
        })
    }

    fn edit_comment(
        &self,
        page: Uuid,
        thread: Uuid,
        message: Uuid,
        body: &str,
    ) -> Result<CommentMessage> {
        self.with_threads(page, |threads| {
            let t = threads
                .iter_mut()
                .find(|t| t.id == thread)
                .ok_or(CoreError::NotFound(thread))?;
            let m = t
                .messages
                .iter_mut()
                .find(|m| m.id == message)
                .ok_or(CoreError::NotFound(message))?;
            m.body = body.to_string();
            m.edited_at = Some(Utc::now());
            Ok(m.clone())
        })
    }

    fn set_thread_resolved(
        &self,
        page: Uuid,
        thread: Uuid,
        resolved: bool,
    ) -> Result<CommentThread> {
        self.with_threads(page, |threads| {
            let t = threads
                .iter_mut()
                .find(|t| t.id == thread)
                .ok_or(CoreError::NotFound(thread))?;
            t.resolved = resolved;
            Ok(t.clone())
        })
    }

    fn delete_comment(&self, page: Uuid, thread: Uuid, message: Uuid) -> Result<()> {
        self.with_threads(page, |threads| {
            let t = threads
                .iter_mut()
                .find(|t| t.id == thread)
                .ok_or(CoreError::NotFound(thread))?;
            let before = t.messages.len();
            t.messages.retain(|m| m.id != message);
            if t.messages.len() == before {
                return Err(CoreError::NotFound(message));
            }
            threads.retain(|t| !t.messages.is_empty());
            Ok(())
        })
    }

    fn delete_thread(&self, page: Uuid, thread: Uuid) -> Result<()> {
        self.with_threads(page, |threads| {
            let before = threads.len();
            threads.retain(|t| t.id != thread);
            if threads.len() == before {
                return Err(CoreError::NotFound(thread));
            }
            Ok(())
        })
    }

    fn get_attachment(&self, id: Uuid) -> Result<AttachmentMeta> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        inner
            .attachments
            .get(&id)
            .cloned()
            .ok_or(CoreError::NotFound(id))
    }

    fn rename_attachment(&self, id: Uuid, name: &str) -> Result<AttachmentMeta> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let r = self.rename_att_op(&mut inner, id, name);
        self.recover(&mut inner, r)
    }

    fn delete_attachment(&self, id: Uuid) -> Result<()> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let r = self.delete_att_op(&mut inner, id);
        self.recover(&mut inner, r)
    }
}
