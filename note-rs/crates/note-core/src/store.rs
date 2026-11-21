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

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::comments::{self, CommentAnchor, CommentMessage, CommentThread};
use crate::dotnote::{self, IndexEntry};
use crate::error::{CoreError, Result};
use crate::filename::{
    INDEX_FILE, MAX_PATH_UTF16, file_name_to_title, make_unique, title_to_file_name, title_to_folder_name,
};
use crate::frontmatter::{Frontmatter, is_lossless, parse, serialize};
use crate::fsutil::{
    Fingerprint, SelfWriteTracker, Target, TextEncoding, atomic_write_to, cleanup_temp_files, create_dir, encode,
    fingerprint, is_vanished, read_decoded, remove_path, rename_path,
};
use crate::links::{self, Backlink, LinkKind, LinkResolver, PageLink, parse_links};
use crate::model::{DEFAULT_PAGE_ICON, NEW_FOLDER_ICON, Page, PageMeta, TreeNode};
use crate::recent::{self, MAX_RECENT, RecentEntry, RecentPage};
use crate::scanner::{is_page_file, scan};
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
    /// `Dossier/Titre`, `[t](chemin.md)` ou `chemin%20relatif.md`.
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
    fn add_comment_thread(&self, page: Uuid, anchor: CommentAnchor, body: &str, author: Option<&str>) -> Result<CommentThread>;
    fn reply_comment(&self, page: Uuid, thread: Uuid, body: &str, author: Option<&str>) -> Result<CommentMessage>;
    fn edit_comment(&self, page: Uuid, thread: Uuid, message: Uuid, body: &str) -> Result<CommentMessage>;
    fn set_thread_resolved(&self, page: Uuid, thread: Uuid, resolved: bool) -> Result<CommentThread>;
    /// Supprime un message ; le fil est supprimé s'il devient vide.
    fn delete_comment(&self, page: Uuid, thread: Uuid, message: Uuid) -> Result<()>;
    fn delete_thread(&self, page: Uuid, thread: Uuid) -> Result<()>;
}

/// Résultat de [`PageStore::delete_preview`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletePreview {
    /// Pages supprimées (la page elle-même et, pour un dossier, ses descendants), triées par chemin.
    pub pages: Vec<Uuid>,
    /// Autres fichiers du dossier qui seraient supprimés (images, PDF, fichiers cachés…).
    pub other_files: usize,
}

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
}

impl std::fmt::Debug for FsPageStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FsPageStore").field("root", &self.root).field("options", &self.options).finish()
    }
}

fn parent_rel(rel: &str) -> &str {
    rel.rsplit_once('/').map(|(d, _)| d).unwrap_or("")
}

fn last_component(rel: &str) -> &str {
    rel.rsplit_once('/').map(|(_, n)| n).unwrap_or(rel)
}

fn join_rel(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") }
}

fn normalize_rel(rel: &str) -> String {
    rel.replace('\\', "/").trim_matches('/').to_string()
}

/// Chemin "noeud" : le dossier pour une page-dossier, le fichier sinon.
fn node_rel(meta: &PageMeta) -> String {
    if meta.is_folder { parent_rel(&meta.relative_path).to_string() } else { meta.relative_path.clone() }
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

/// Ordre des frères : `sortOrder`, puis fichiers avant dossiers, nom, chemin (déterministe).
fn sibling_key(m: &PageMeta) -> (i32, bool, String, String) {
    (m.sort_order, m.is_folder, m.title.to_lowercase(), m.relative_path.clone())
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
            return Err(CoreError::InvalidWorkspace(format!("{} n'est pas un dossier", root.display())));
        }
        let store = Self {
            tracker: Arc::new(SelfWriteTracker::new(options.self_write_ttl)),
            root,
            options,
            inner: Mutex::new(Inner::default()),
            indexer_error: Mutex::new(None),
            warnings: Mutex::new(Vec::new()),
        };
        for p in cleanup_temp_files(&store.root, Duration::from_secs(60)) {
            store.warn(format!("temporaire orphelin non supprimé : {}", p.display()));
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
        self.indexer_error.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    /// Avertissements non fatals accumulés depuis le dernier appel (id non
    /// persistés, `index.json` non écrit, fichiers sauvegardés en `.bak`, réécriture
    /// de liens impossible…). La lecture les consomme.
    pub fn take_warnings(&self) -> Vec<String> {
        std::mem::take(&mut *self.warnings.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn warn(&self, msg: impl Into<String>) {
        self.warnings.lock().unwrap_or_else(|e| e.into_inner()).push(msg.into());
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn abs(&self, rel: &str) -> PathBuf {
        rel.split('/').filter(|c| !c.is_empty()).fold(self.root.clone(), |p, c| p.join(c))
    }

    /// Refuse un chemin trop long pour Windows sans support des chemins longs.
    fn check_path_len(&self, rel: &str) -> Result<()> {
        if cfg!(windows) {
            let n = self.abs(rel).to_string_lossy().encode_utf16().count();
            if n > MAX_PATH_UTF16 {
                return Err(CoreError::PathTooLong(format!("{rel} ({n} > {MAX_PATH_UTF16} caractères)")));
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
        for sp in result.pages {
            let mut meta = sp.meta;
            let mut generated = sp.generated_id;
            if pages.contains_key(&meta.id) {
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
        inner.pages = pages;
        match dotnote::read_favorites(&self.root) {
            Ok(f) => {
                inner.favorites = f;
                inner.favorites_unreadable = false;
            }
            Err(e) => {
                self.warn(format!("favoris illisibles ({e}) : ignorés, sauvegardés en .bak avant toute réécriture"));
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
                self.warn(format!("récents illisibles ({e}) : ignorés, sauvegardés en .bak avant toute réécriture"));
                inner.recent = Vec::new();
                inner.recent_unreadable = true;
            }
        }
        inner.links = inner.pages.iter().map(|(id, e)| (*id, parse_links(&e.content))).collect();
        Self::relink_all(inner);
        inner.loaded = true;

        if persist && self.options.persist_missing_ids {
            to_persist.sort_by_key(|id| inner.pages.get(id).map(|e| e.meta.relative_path.clone()));
            for id in to_persist {
                let Some(e) = inner.pages.get_mut(&id) else { continue };
                let orig = e.clone();
                match self.write_background(&orig, e, true) {
                    Ok(true) => e.generated_id = false,
                    Ok(false) => inner.skipped.push(orig.meta.relative_path),
                    Err(err) => self.warn(format!("id non persisté pour {} : {err}", e.meta.relative_path)),
                }
            }
            self.flush_skipped(inner);
        }
        if self.options.sync_index_json && (self.root.join(dotnote::NOTE_DIR).is_dir() || !inner.pages.is_empty()) {
            self.sync_index(inner);
        }
        if let Some(ix) = &self.options.indexer {
            let docs = Self::docs(inner);
            self.record_indexer(ix.rebuild(&docs));
        }
        Ok(())
    }

    fn ensure_loaded(&self, inner: &mut Inner) -> Result<()> {
        if inner.loaded { Ok(()) } else { self.load(inner, false) }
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
            return Err(CoreError::UnsafeWrite(format!("{} : encodage non reconnu, fichier jamais réécrit", e.meta.relative_path)));
        }
        let mut fm = e.fm.clone();
        fm.set("id", &e.meta.id.to_string());
        fm.set("icon", &e.meta.icon);
        fm.set("sortOrder", &e.meta.sort_order.to_string());
        for (key, value) in [("createdAt", e.meta.created_at), ("updatedAt", e.meta.updated_at)] {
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
            return Err(CoreError::UnsafeWrite(format!("{} : la réécriture perdrait des données", e.meta.relative_path)));
        }
        encode(&serialize(&fm, &e.content), e.encoding).ok_or_else(|| CoreError::UnsafeWrite(e.meta.relative_path.clone()))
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
                                enc == orig.encoding && doc.body == orig.content && doc.frontmatter == orig.fm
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
            (a.relative_path.to_lowercase(), &a.relative_path).cmp(&(b.relative_path.to_lowercase(), &b.relative_path))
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
                self.warn(format!("favorites.json illisible sauvegardé dans {}", bak.display()));
            }
            inner.favorites_unreadable = false;
        }
        dotnote::write_favorites(&self.root, &inner.favorites, &self.tracker)
    }

    fn write_recent(&self, inner: &mut Inner) -> Result<()> {
        if inner.recent_unreadable {
            let path = dotnote::note_dir(&self.root).join(recent::RECENT_FILE);
            if let Some(bak) = dotnote::backup_file(&path)? {
                self.warn(format!("recent.json illisible sauvegardé dans {}", bak.display()));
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
                let e = Self::entry(inner, pid)?;
                if !e.meta.is_folder {
                    return Err(CoreError::NotAFolder(pid));
                }
                Ok(parent_rel(&e.meta.relative_path).to_string())
            }
        }
    }

    fn children_sorted(inner: &Inner, parent: Option<Uuid>) -> Vec<Uuid> {
        let mut v: Vec<&Entry> = inner.pages.values().filter(|e| e.meta.parent_id == parent).collect();
        v.sort_by(|a, b| sibling_key(&a.meta).cmp(&sibling_key(&b.meta)));
        v.into_iter().map(|e| e.meta.id).collect()
    }

    /// `GetNextSortOrderAsync` (FilePageRepository.cs:175-180).
    fn next_sort_order(inner: &Inner, parent: Option<Uuid>) -> i32 {
        inner
            .pages
            .values()
            .filter(|e| e.meta.parent_id == parent)
            .map(|e| e.meta.sort_order)
            .max()
            .map_or(0, |m| m.saturating_add(1))
    }

    /// Noms existants (minuscules) dans `dir_rel` : fichiers `.md` ou dossiers.
    fn existing_names(&self, dir_rel: &str, dirs: bool, exclude: Option<&str>) -> HashSet<String> {
        let exclude = exclude.map(str::to_lowercase);
        let mut set = HashSet::new();
        if let Ok(rd) = fs::read_dir(self.abs(dir_rel)) {
            for entry in rd.flatten() {
                let Ok(ft) = entry.file_type() else { continue };
                let name = entry.file_name().to_string_lossy().to_lowercase();
                let keep = if dirs { ft.is_dir() } else { ft.is_file() && name.ends_with(".md") };
                if keep && Some(&name) != exclude.as_ref() {
                    set.insert(name);
                }
            }
        }
        set
    }

    /// Remplace le dossier `old` par `new` dans tous les chemins en cache, par
    /// composants (FilePageRepository.cs:292-295, frontière de composant en plus).
    fn rewrite_prefix(inner: &mut Inner, old: &str, new: &str) -> Vec<Uuid> {
        let mut changed = Vec::new();
        for e in inner.pages.values_mut() {
            if let Some(rest) = under(&e.meta.relative_path, old) {
                e.meta.relative_path = join_rel(new, &rest);
                changed.push(e.meta.id);
            }
        }
        changed.sort();
        changed
    }

    /// Vérifie la longueur des chemins après remplacement de `old` par `new`.
    fn check_prefix_len(&self, inner: &Inner, old: &str, new: &str, is_folder: bool) -> Result<()> {
        if !is_folder {
            return self.check_path_len(new);
        }
        self.check_path_len(&join_rel(new, INDEX_FILE))?;
        for e in inner.pages.values() {
            if let Some(rest) = under(&e.meta.relative_path, old) {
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

    /// Renumérote 0..n selon `order` ; chaque page modifiée est écrite puis mise
    /// en cache (sauf `skip_write`, mise en cache seulement). Les pages non
    /// réécrivables (encodage inconnu) ne gardent leur ordre qu'en mémoire.
    fn renumber(&self, inner: &mut Inner, order: &[Uuid], skip_write: Option<Uuid>) -> Result<()> {
        for (i, id) in order.iter().enumerate() {
            let i = i32::try_from(i).unwrap_or(i32::MAX);
            let Some(cur) = inner.pages.get(id) else { continue };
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
                        self.warn(format!("ordre non enregistré pour {} : {err}", e.meta.relative_path));
                    }
                    Err(err) => return Err(err),
                }
            }
            inner.pages.insert(*id, e);
        }
        Ok(())
    }

    // ------------------------------------------------------------------- liens

    fn resolver(inner: &Inner) -> LinkResolver {
        LinkResolver::new(inner.pages.values().map(|e| &e.meta))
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

    fn snapshot(inner: &Inner) -> LinkSnapshot {
        LinkSnapshot { links: inner.links.clone(), resolver: Self::resolver(inner) }
    }

    /// Après un renommage/déplacement : réécrit (au mieux) les liens qui ne
    /// pointeraient plus vers leur cible, puis re-résout tous les liens.
    fn rewrite_after_structure(&self, inner: &mut Inner, before: &LinkSnapshot) {
        if self.options.rewrite_links {
            let r = Self::resolver(inner);
            let mut sources: Vec<&Uuid> = before.links.keys().collect();
            sources.sort_by_key(|id| inner.pages.get(id).map(|e| e.meta.relative_path.clone()));
            let mut edits: Vec<(Uuid, Vec<TextEdit>)> = Vec::new();
            for src in sources {
                if !inner.pages.contains_key(src) {
                    continue;
                }
                let mut page_edits = Vec::new();
                for l in &before.links[src] {
                    let Some(t) = l.target else { continue };
                    if !inner.pages.contains_key(&t) || l.target_text.trim().is_empty() {
                        continue;
                    }
                    let still = match l.kind {
                        LinkKind::Wiki => r.resolve(*src, &l.target_text),
                        LinkKind::Markdown => {
                            // Un lien Markdown n'est réécrit que s'il était valide par chemin.
                            if before.resolver.resolve_md_path(*src, &l.target_text) != Some(t) {
                                continue;
                            }
                            r.resolve_md_path(*src, &l.target_text)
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
                let Some(orig) = inner.pages.get(&src) else { continue };
                if !orig.encoding.is_writable() {
                    self.warn(format!("liens non réécrits dans {} (encodage non reconnu)", orig.meta.relative_path));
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
                    Err(err) => self.warn(format!("liens non réécrits dans {} : {err}", e.meta.relative_path)),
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

    fn with_threads<T>(&self, page: Uuid, f: impl FnOnce(&mut Vec<CommentThread>) -> Result<T>) -> Result<T> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        Self::entry(&inner, page)?;
        let mut threads = comments::read_threads(&self.root, page)?;
        let out = f(&mut threads)?;
        comments::write_threads(&self.root, page, &threads, &self.tracker)?;
        Ok(out)
    }

    fn build_tree(inner: &Inner, parent: Option<Uuid>, depth: usize) -> Vec<TreeNode> {
        if depth > 1_000 {
            return Vec::new();
        }
        Self::children_sorted(inner, parent)
            .into_iter()
            .filter_map(|id| inner.pages.get(&id))
            .map(|e| {
                let children = if e.meta.is_folder { Self::build_tree(inner, Some(e.meta.id), depth + 1) } else { Vec::new() };
                TreeNode { meta: Self::meta_out(inner, e), child_count: children.len(), children }
            })
            .collect()
    }

    // ------------------------------------------------------------- opérations

    /// Met en cache une entrée écrite avec succès et met à jour liens/index.
    fn commit_entry(&self, inner: &mut Inner, mut e: Entry) -> PageMeta {
        e.synthetic = false;
        e.generated_id = false;
        let id = e.meta.id;
        self.index_upsert(&e);
        inner.pages.insert(id, e);
        Self::reparse(inner, id);
        Self::relink_all(inner);
        self.sync_index(inner);
        Self::meta_out(inner, &inner.pages[&id])
    }

    fn create_op(&self, inner: &mut Inner, parent: Option<Uuid>, title: &str, is_folder: bool, content: &str) -> Result<Page> {
        let container = Self::container_rel(inner, parent)?;
        let now = Utc::now();
        let (rel, title, icon, dir_to_create) = if is_folder {
            let name = make_unique(&title_to_folder_name(title), &self.existing_names(&container, true, None), false);
            let dir_rel = join_rel(&container, &name);
            (join_rel(&dir_rel, INDEX_FILE), name, NEW_FOLDER_ICON, Some(dir_rel))
        } else {
            let name = make_unique(&title_to_file_name(title), &self.existing_names(&container, false, None), true);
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
            let target = Target::Existing { file: !e.meta.is_folder };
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
        let desired = if meta.is_folder { title_to_folder_name(title) } else { title_to_file_name(title) };
        let mut moved = Vec::new();
        if desired != current {
            let names = self.existing_names(&container, meta.is_folder, Some(&current));
            let new_name = make_unique(&desired, &names, !meta.is_folder);
            if new_name != current {
                let new_node = join_rel(&container, &new_name);
                self.check_prefix_len(inner, &node, &new_node, meta.is_folder)?;
                rename_path(&self.abs(&node), &self.abs(&new_node), &self.tracker)?;
                // Le disque a changé : le cache suit immédiatement.
                if meta.is_folder {
                    moved = Self::rewrite_prefix(inner, &node, &new_node);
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
        self.rewrite_after_structure(inner, &before);
        Ok(Self::entry(inner, id).map(|e| Self::meta_out(inner, e)).unwrap_or(out))
    }

    fn move_op(&self, inner: &mut Inner, id: Uuid, new_parent: Option<Uuid>, index: usize) -> Result<PageMeta> {
        let meta = Self::entry(inner, id)?.meta.clone();
        if Self::is_descendant_or_self(inner, new_parent, id) {
            return Err(CoreError::InvalidMove("une page ne peut pas être déplacée dans elle-même ou un descendant".into()));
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
            let names = self.existing_names(&new_container, meta.is_folder, None);
            let new_name = make_unique(&name, &names, !meta.is_folder);
            let new_node = join_rel(&new_container, &new_name);
            self.check_prefix_len(inner, &node, &new_node, meta.is_folder)?;
            rename_path(&self.abs(&node), &self.abs(&new_node), &self.tracker)?;
            if meta.is_folder {
                moved = Self::rewrite_prefix(inner, &node, &new_node);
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

        let mut siblings: Vec<Uuid> = Self::children_sorted(inner, new_parent).into_iter().filter(|s| *s != id).collect();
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

    fn reorder_op(&self, inner: &mut Inner, parent: Option<Uuid>, ordered: &[Uuid]) -> Result<()> {
        if parent.is_some() {
            Self::container_rel(inner, parent)?;
        }
        let current = Self::children_sorted(inner, parent);
        for id in ordered {
            if !current.contains(id) {
                return Err(CoreError::InvalidMove(format!("{id} n'est pas un enfant du parent indiqué")));
            }
        }
        let mut order: Vec<Uuid> = Vec::with_capacity(current.len());
        for id in ordered {
            if !order.contains(id) {
                order.push(*id);
            }
        }
        order.extend(current.into_iter().filter(|c| !ordered.contains(c)));
        self.renumber(inner, &order, None)
    }

    /// Ids supprimés par `delete(id)`, triés par chemin.
    fn removal_set(inner: &Inner, meta: &PageMeta) -> Vec<Uuid> {
        let mut ids: Vec<(&str, Uuid)> = if meta.is_folder {
            let dir = node_rel(meta);
            inner
                .pages
                .values()
                .filter(|e| under(&e.meta.relative_path, &dir).is_some())
                .map(|e| (e.meta.relative_path.as_str(), e.meta.id))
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
        Ok(removed)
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

fn flatten(nodes: Vec<TreeNode>, out: &mut Vec<PageMeta>) {
    for n in nodes {
        out.push(n.meta);
        flatten(n.children, out);
    }
}

/// Compte les fichiers sous `dir` qui ne sont pas des pages.
fn count_other_files(dir: &Path) -> usize {
    let mut count = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            let name = entry.file_name().to_string_lossy().into_owned();
            let hidden = name.starts_with('.');
            if ft.is_dir() {
                if hidden {
                    count += count_files(&entry.path());
                } else {
                    stack.push(entry.path());
                }
            } else if !(is_page_file(&name) || name.eq_ignore_ascii_case(INDEX_FILE)) {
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
        let mut tree = Self::build_tree(&inner, None, 0);
        // Pages orphelines (parent disparu) : rattachées à la racine.
        let mut orphans: Vec<&Entry> = inner
            .pages
            .values()
            .filter(|e| e.meta.parent_id.is_some_and(|p| !inner.pages.contains_key(&p)))
            .collect();
        orphans.sort_by(|a, b| a.meta.relative_path.cmp(&b.meta.relative_path));
        for e in orphans {
            let children = Self::build_tree(&inner, Some(e.meta.id), 1);
            tree.push(TreeNode { meta: Self::meta_out(&inner, e), child_count: children.len(), children });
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
        Ok(Page { meta: Self::meta_out(&inner, e), content: e.content.clone() })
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
        let meta = Self::entry(&inner, id)?.meta.clone();
        let pages = Self::removal_set(&inner, &meta);
        let other_files = if meta.is_folder { count_other_files(&self.abs(&node_rel(&meta))) } else { 0 };
        Ok(DeletePreview { pages, other_files })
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
        v.sort_by(|a, b| (a.title.to_lowercase(), &a.relative_path).cmp(&(b.title.to_lowercase(), &b.relative_path)));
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
        let file_id = doc.frontmatter.get("id").and_then(|s| Uuid::parse_str(s.trim()).ok());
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
        if let Some(so) = doc.frontmatter.get("sortOrder").and_then(|s| s.trim().parse().ok()) {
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
            let Some(e) = inner.pages.get(src) else { continue };
            for l in links.iter().filter(|l| l.target == Some(id)) {
                out.push(Backlink {
                    source: Self::meta_out(&inner, e),
                    context: links::line_context(&e.content, l),
                    link: l.clone(),
                });
            }
        }
        out.sort_by(|a, b| {
            (a.source.title.to_lowercase(), a.source.relative_path.to_lowercase(), a.link.start).cmp(&(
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
        let parsed = parse_links(raw);
        let (kind, target) = match parsed.first() {
            Some(l) if l.start == 0 && l.end == raw.len() => (l.kind, l.target_text.clone()),
            _ => {
                let text = raw.strip_prefix("[[").and_then(|r| r.strip_suffix("]]")).unwrap_or(raw);
                let no_alias = text.split('|').next().unwrap_or("");
                let no_anchor = no_alias.split('#').next().unwrap_or("");
                let t = links::percent_decode(no_anchor.trim());
                // Une destination `....md` cliquée suit la sémantique Markdown (relative).
                let kind = if t.to_ascii_lowercase().ends_with(".md") { LinkKind::Markdown } else { LinkKind::Wiki };
                (kind, t)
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
        inner.recent.insert(0, RecentEntry { id, opened_at: Utc::now() });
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
                inner.pages.get(&r.id).map(|e| RecentPage { meta: Self::meta_out(&inner, e), opened_at: Some(r.opened_at) })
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
            out.extend(rest.into_iter().take(missing).map(|e| RecentPage { meta: Self::meta_out(&inner, e), opened_at: None }));
        }
        Ok(out)
    }

    fn breadcrumb(&self, id: Uuid) -> Result<Vec<PageMeta>> {
        let mut inner = self.lock();
        self.ensure_loaded(&mut inner)?;
        let mut cur = Self::entry(&inner, id)?.meta.parent_id;
        let mut out = Vec::new();
        while let Some(pid) = cur {
            let Some(e) = inner.pages.get(&pid) else { break };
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

    fn add_comment_thread(&self, page: Uuid, anchor: CommentAnchor, body: &str, author: Option<&str>) -> Result<CommentThread> {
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

    fn reply_comment(&self, page: Uuid, thread: Uuid, body: &str, author: Option<&str>) -> Result<CommentMessage> {
        self.with_threads(page, |threads| {
            let t = threads.iter_mut().find(|t| t.id == thread).ok_or(CoreError::NotFound(thread))?;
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

    fn edit_comment(&self, page: Uuid, thread: Uuid, message: Uuid, body: &str) -> Result<CommentMessage> {
        self.with_threads(page, |threads| {
            let t = threads.iter_mut().find(|t| t.id == thread).ok_or(CoreError::NotFound(thread))?;
            let m = t.messages.iter_mut().find(|m| m.id == message).ok_or(CoreError::NotFound(message))?;
            m.body = body.to_string();
            m.edited_at = Some(Utc::now());
            Ok(m.clone())
        })
    }

    fn set_thread_resolved(&self, page: Uuid, thread: Uuid, resolved: bool) -> Result<CommentThread> {
        self.with_threads(page, |threads| {
            let t = threads.iter_mut().find(|t| t.id == thread).ok_or(CoreError::NotFound(thread))?;
            t.resolved = resolved;
            Ok(t.clone())
        })
    }

    fn delete_comment(&self, page: Uuid, thread: Uuid, message: Uuid) -> Result<()> {
        self.with_threads(page, |threads| {
            let t = threads.iter_mut().find(|t| t.id == thread).ok_or(CoreError::NotFound(thread))?;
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
}
