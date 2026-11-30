//! Types échangés avec le front.
//!
//! Miroirs des types de `note-core` / `note-search` (qui n'ont pas de derive
//! `specta::Type` et ne doivent pas dépendre de specta) avec conversions `From`.
//! Même forme JSON (camelCase) que les types du coeur.

use std::path::Path;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use specta::Type;
use uuid::Uuid;

use crate::error::{AppError, ErrorKind};

/// Métadonnées d'une page (sans contenu).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PageMeta {
    pub id: Uuid,
    /// Titre affiché = nom du fichier sans `.md` (ou du dossier).
    pub title: String,
    /// Emoji ou glyphe.
    pub icon: String,
    pub parent_id: Option<Uuid>,
    pub sort_order: i32,
    /// ISO 8601 (UTC).
    pub created_at: DateTime<Utc>,
    /// ISO 8601 (UTC) — « Edited … ».
    pub updated_at: DateTime<Utc>,
    pub is_favorite: bool,
    pub is_folder: bool,
    /// Chemin relatif au workspace, séparateur `/` (dossier : `Dossier/_index.md`).
    pub relative_path: String,
}

impl From<note_core::PageMeta> for PageMeta {
    fn from(m: note_core::PageMeta) -> Self {
        Self {
            id: m.id,
            title: m.title,
            icon: m.icon,
            parent_id: m.parent_id,
            sort_order: m.sort_order,
            created_at: m.created_at,
            updated_at: m.updated_at,
            is_favorite: m.is_favorite,
            is_folder: m.is_folder,
            relative_path: m.relative_path,
        }
    }
}

/// Page complète : métadonnées + Markdown brut.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    #[serde(flatten)]
    pub meta: PageMeta,
    /// Corps Markdown brut (sans frontmatter).
    pub content: String,
}

impl From<note_core::Page> for Page {
    fn from(p: note_core::Page) -> Self {
        Self { meta: p.meta.into(), content: p.content }
    }
}

/// Noeud de l'arbre : page, dossier-page ou pièce jointe (fichier non-`.md`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    /// Pour une pièce jointe : `title` = nom complet (extension comprise),
    /// `isFolder` = `false`, `isFavorite` = `false` ; son `id` (uuid v5 du chemin)
    /// change quand elle est déplacée ou renommée.
    #[serde(flatten)]
    pub meta: PageMeta,
    /// Nombre d'enfants directs affichés, pages et pièces jointes (compteur de l'arbre).
    pub child_count: u32,
    pub children: Vec<TreeNode>,
    /// Non `null` pour une pièce jointe (qui n'est pas une page : `getPage` la refuse).
    pub attachment: Option<AttachmentInfo>,
}

impl From<note_core::TreeNode> for TreeNode {
    fn from(n: note_core::TreeNode) -> Self {
        Self {
            meta: n.meta.into(),
            child_count: to_u32(n.child_count),
            children: n.children.into_iter().map(Into::into).collect(),
            attachment: n.attachment.map(Into::into),
        }
    }
}

/// Propriétés d'un noeud « pièce jointe ».
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentInfo {
    /// Extension dans la liste blanche d'ouverture avec l'application système.
    pub can_open: bool,
    /// Image affichable (png, jpg, gif, webp, bmp, avif, svg).
    pub is_image: bool,
}

impl From<note_core::AttachmentInfo> for AttachmentInfo {
    fn from(i: note_core::AttachmentInfo) -> Self {
        Self { can_open: i.can_open, is_image: i.is_image }
    }
}

/// Pièce jointe (renvoyée par `renameAttachment`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentMeta {
    /// uuid v5 du chemin relatif en minuscules : nouveau après un renommage.
    pub id: Uuid,
    /// Nom complet, extension comprise.
    pub name: String,
    pub parent_id: Option<Uuid>,
    pub sort_order: i32,
    /// Chemin relatif au workspace, séparateur `/`.
    pub relative_path: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub can_open: bool,
    pub is_image: bool,
}

impl From<note_core::AttachmentMeta> for AttachmentMeta {
    fn from(a: note_core::AttachmentMeta) -> Self {
        let info = a.info();
        Self {
            id: a.id,
            name: a.name,
            parent_id: a.parent_id,
            sort_order: a.sort_order,
            relative_path: a.relative_path,
            created_at: a.created_at,
            updated_at: a.updated_at,
            can_open: info.can_open,
            is_image: info.is_image,
        }
    }
}

/// `usize` → `u32` (specta interdit les entiers 64 bits côté TypeScript).
fn to_u32(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

/// Type de lien interne.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum LinkKind {
    /// `[[Titre]]`, `[[Titre#ancre|alias]]`.
    Wiki,
    /// `[texte](Chemin.md)`.
    Markdown,
    /// `[texte](chemin)` ou `![texte](chemin)` vers une pièce jointe (`target` =
    /// id de la pièce jointe, qui change quand son chemin change).
    Attachment,
}

impl From<note_core::LinkKind> for LinkKind {
    fn from(k: note_core::LinkKind) -> Self {
        match k {
            note_core::LinkKind::Wiki => Self::Wiki,
            note_core::LinkKind::Markdown => Self::Markdown,
            note_core::LinkKind::Attachment => Self::Attachment,
        }
    }
}

/// Lien sortant d'une page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PageLink {
    /// Texte exact du lien dans le contenu.
    pub raw: String,
    pub kind: LinkKind,
    /// Cible écrite, sans ancre ni alias.
    pub target_text: String,
    pub alias: Option<String>,
    /// Ancre, sans le `#`.
    pub anchor: Option<String>,
    /// Page cible (pièce jointe pour `attachment`) ; `null` = lien non résolu.
    pub target: Option<Uuid>,
    /// Plage en octets UTF-8 dans le contenu.
    pub start: u32,
    pub end: u32,
    /// Même plage en unités UTF-16 (indices JavaScript).
    pub start_utf16: u32,
    pub end_utf16: u32,
}

impl From<note_core::PageLink> for PageLink {
    fn from(l: note_core::PageLink) -> Self {
        Self {
            raw: l.raw,
            kind: l.kind.into(),
            target_text: l.target_text,
            alias: l.alias,
            anchor: l.anchor,
            target: l.target,
            start: to_u32(l.start),
            end: to_u32(l.end),
            start_utf16: to_u32(l.start_utf16),
            end_utf16: to_u32(l.end_utf16),
        }
    }
}

/// Lien entrant (« Linked from »).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    /// Page qui contient le lien.
    pub source: PageMeta,
    /// Ligne contenant le lien.
    pub context: String,
    pub link: PageLink,
}

impl From<note_core::Backlink> for Backlink {
    fn from(b: note_core::Backlink) -> Self {
        Self { source: b.source.into(), context: b.context, link: b.link.into() }
    }
}

/// Page récente (`openedAt` = `null` si elle complète la liste par date de modification).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RecentPage {
    #[serde(flatten)]
    pub meta: PageMeta,
    pub opened_at: Option<DateTime<Utc>>,
}

impl From<note_core::RecentPage> for RecentPage {
    fn from(r: note_core::RecentPage) -> Self {
        Self { meta: r.meta.into(), opened_at: r.opened_at }
    }
}

/// Ancrage d'un fil de commentaires : texte cité + contexte avant/après
/// (pour le retrouver après édition).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CommentAnchor {
    pub quote: String,
    /// Texte juste avant la citation (peut être vide).
    pub prefix: String,
    /// Texte juste après la citation (peut être vide).
    pub suffix: String,
}

impl From<note_core::CommentAnchor> for CommentAnchor {
    fn from(a: note_core::CommentAnchor) -> Self {
        Self { quote: a.quote, prefix: a.prefix, suffix: a.suffix }
    }
}

impl From<CommentAnchor> for note_core::CommentAnchor {
    fn from(a: CommentAnchor) -> Self {
        Self { quote: a.quote, prefix: a.prefix, suffix: a.suffix }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CommentMessage {
    pub id: Uuid,
    pub author: Option<String>,
    pub body: String,
    pub created_at: DateTime<Utc>,
    pub edited_at: Option<DateTime<Utc>>,
}

impl From<note_core::CommentMessage> for CommentMessage {
    fn from(m: note_core::CommentMessage) -> Self {
        Self { id: m.id, author: m.author, body: m.body, created_at: m.created_at, edited_at: m.edited_at }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CommentThread {
    pub id: Uuid,
    pub anchor: CommentAnchor,
    pub created_at: DateTime<Utc>,
    pub resolved: bool,
    pub messages: Vec<CommentMessage>,
}

impl From<note_core::CommentThread> for CommentThread {
    fn from(t: note_core::CommentThread) -> Self {
        Self {
            id: t.id,
            anchor: t.anchor.into(),
            created_at: t.created_at,
            resolved: t.resolved,
            messages: t.messages.into_iter().map(Into::into).collect(),
        }
    }
}

/// Résultat de recherche.
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub id: Uuid,
    pub title: String,
    pub relative_path: String,
    /// Extrait en texte brut.
    pub snippet: String,
    pub score: f32,
    /// Plages `[début, fin)` de `snippet` à surligner, en **unités UTF-16**
    /// (directement utilisables avec `String.prototype.slice`). Vide en recherche de repli.
    pub highlights: Vec<Highlight>,
}

/// Plage à surligner, en unités UTF-16.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
pub struct Highlight {
    pub start: u32,
    pub end: u32,
}

/// Convertit un décalage en octets UTF-8 en unités UTF-16.
fn utf16_offset(s: &str, byte: usize) -> u32 {
    let byte = byte.min(s.len());
    // Recule jusqu'à une frontière de caractère (défensif).
    let byte = (0..=byte).rev().find(|&b| s.is_char_boundary(b)).unwrap_or(0);
    let n: usize = s[..byte].chars().map(char::len_utf16).sum();
    u32::try_from(n).unwrap_or(u32::MAX)
}

impl From<note_search::SearchHit> for SearchHit {
    fn from(h: note_search::SearchHit) -> Self {
        let highlights = h
            .highlights
            .iter()
            .map(|&(a, b)| Highlight { start: utf16_offset(&h.snippet, a), end: utf16_offset(&h.snippet, b) })
            .collect();
        Self {
            id: h.id,
            title: h.title,
            relative_path: h.relative_path,
            snippet: h.snippet,
            score: h.score,
            highlights,
        }
    }
}

impl From<note_core::SearchHit> for SearchHit {
    fn from(h: note_core::SearchHit) -> Self {
        Self {
            id: h.id,
            title: h.title,
            relative_path: h.relative_path,
            snippet: h.snippet,
            score: h.score,
            highlights: Vec::new(),
        }
    }
}

/// Ce que supprimerait `delete_page` (à confirmer côté front quand
/// `otherFiles > 0` : fichiers du dossier qui ne sont pas affichés dans l'arbre).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DeletePreview {
    /// Noeuds supprimés : la page et, pour un dossier, ses descendants, pages
    /// **et pièces jointes** (triés par chemin).
    pub pages: Vec<Uuid>,
    /// Parmi `pages`, les ids des **pièces jointes** (même ordre).
    pub attachments: Vec<Uuid>,
    /// Autres fichiers du dossier qui partiraient avec lui sans être affichés
    /// (noms réservés, contenu des dossiers cachés…).
    pub other_files: u32,
}

impl From<note_core::DeletePreview> for DeletePreview {
    fn from(p: note_core::DeletePreview) -> Self {
        Self { pages: p.pages, attachments: p.attachments, other_files: to_u32(p.other_files) }
    }
}

/// Copie (défaut) ou déplacement (Maj enfoncée au relâché) d'un import.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ImportMode {
    Copy,
    /// Copie vérifiée puis suppression de la source, fichier par fichier.
    Move,
}

impl From<ImportMode> for note_core::ImportMode {
    fn from(m: ImportMode) -> Self {
        match m {
            ImportMode::Copy => Self::Copy,
            ImportMode::Move => Self::Move,
        }
    }
}

/// Nature d'un élément importé.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ImportedKind {
    Page,
    Attachment,
    Folder,
}

impl From<note_core::ImportedKind> for ImportedKind {
    fn from(k: note_core::ImportedKind) -> Self {
        match k {
            note_core::ImportedKind::Page => Self::Page,
            note_core::ImportedKind::Attachment => Self::Attachment,
            note_core::ImportedKind::Folder => Self::Folder,
        }
    }
}

/// Élément importé (contenu des dossiers déposés compris).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportedItem {
    pub id: Uuid,
    /// Nom final (après suffixe de collision), sans le chemin.
    pub name: String,
    pub kind: ImportedKind,
    /// Ex. « source non supprimée » (Maj : copie réussie, source verrouillée).
    pub warning: Option<String>,
}

impl From<note_core::ImportedItem> for ImportedItem {
    fn from(i: note_core::ImportedItem) -> Self {
        Self { id: i.id, name: i.name, kind: i.kind.into(), warning: i.warning }
    }
}

/// Élément non importé.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportFailure {
    /// Nom source (chemin depuis l'élément déposé pour le contenu d'un dossier).
    pub name: String,
    /// `invalidImport` (source refusée), `io`, `unsafeWrite`, `pathTooLong`…
    pub kind: ErrorKind,
    pub message: String,
}

impl From<note_core::ImportFailure> for ImportFailure {
    fn from(f: note_core::ImportFailure) -> Self {
        let e = AppError::from(f.error);
        Self { name: f.name, kind: e.kind, message: e.message }
    }
}

/// Rapport de `import_files` : chaque élément à part, jamais de rollback.
/// Annulé (`cancel_import`) : `cancelled`, éléments non traités absents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub imported: Vec<ImportedItem>,
    pub failed: Vec<ImportFailure>,
    pub cancelled: bool,
}

impl From<note_core::ImportReport> for ImportReport {
    fn from(r: note_core::ImportReport) -> Self {
        Self {
            imported: r.imported.into_iter().map(Into::into).collect(),
            failed: r.failed.into_iter().map(Into::into).collect(),
            cancelled: r.cancelled,
        }
    }
}

/// Rapport de `attach_files` : celui de l'import, plus les liens à insérer au
/// point de dépôt, un par élément importé, dans l'ordre du dépôt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AttachReport {
    pub imported: Vec<ImportedItem>,
    pub failed: Vec<ImportFailure>,
    pub cancelled: bool,
    /// `![nom](<chemin>)` (image), `[nom](<chemin>)` (autre fichier),
    /// `[[Titre]]` (page) ; un par ligne à l'insertion.
    pub links: Vec<String>,
    /// Jetons d'annulation (`undoPaste` / `redoPaste` / `releasePastes`), un
    /// par **pièce jointe** importée en copie (jamais pour une page ni en Maj :
    /// on ne retire alors que le lien), à joindre à l'entrée d'historique de
    /// l'insertion des liens.
    pub undo_tokens: Vec<Uuid>,
}

impl From<note_core::ImportReport> for AttachReport {
    fn from(r: note_core::ImportReport) -> Self {
        let links = r.links.clone();
        let base = ImportReport::from(r);
        Self { imported: base.imported, failed: base.failed, cancelled: base.cancelled, links, undo_tokens: Vec::new() }
    }
}

/// Réponse de `paste_image` (commande à corps binaire, hors bindings générés :
/// enveloppe écrite à la main dans `ui/src/lib/pasteTransport.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PasteReport {
    /// Id de la pièce jointe créée.
    pub id: Uuid,
    /// Nom final (« Image collée AAAA-MM-JJ HH-MM-SS.png », « (2) » si doublon).
    pub name: String,
    /// Lien à insérer au curseur : `![nom](<nom>)`.
    pub link: String,
    /// Jeton d'annulation ; `null` si l'empreinte du fichier n'a pas pu être
    /// prise (Ctrl+Z retirera alors seulement le lien).
    pub undo_token: Option<Uuid>,
}

/// Motif d'échec du téléchargement d'une image web (`downloadImages`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DownloadFailCode {
    /// Adresse mal formée, trop longue (8 Kio), schéma autre que
    /// `http`/`https`, identifiants dans l'adresse.
    InvalidUrl,
    /// Nom de domaine introuvable.
    Unresolved,
    /// Adresse non publique (bouclage, réseau privé, link-local, CGNAT,
    /// multicast, non spécifiée…), à l'origine ou après une redirection ;
    /// redirection de https vers http.
    Blocked,
    /// Connexion, TLS ou protocole en échec.
    Network,
    /// Délai dépassé (connexion : 10 s ; adresse : 30 s ; commande : 120 s,
    /// adresses restantes abandonnées).
    Timeout,
    /// Réponse HTTP autre que 2xx (le code est dans le message).
    HttpStatus,
    /// Plus de 3 redirections.
    TooManyRedirects,
    /// Plus de 256 Mo.
    TooLarge,
    /// Contenu vide ou qui n'est pas une image reconnue (PNG, JPEG, GIF, WebP, BMP, AVIF).
    NotImage,
    /// Abandonnée : bascule ou fermeture du workspace, page supprimée,
    /// application en fermeture (les adresses restantes aussi, sans réseau).
    Cancelled,
    /// Image téléchargée mais pas écrite (disque plein, droits…).
    Store,
}

/// Échec du téléchargement d'une image : motif et raison à afficher.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFailure {
    pub code: DownloadFailCode,
    pub message: String,
}

impl DownloadFailure {
    pub fn new(code: DownloadFailCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

/// Résultat de `downloadImages` pour une adresse, dans l'ordre de la demande :
/// `pasted` (même réponse que `paste_image` : lien à insérer et jeton
/// d'annulation) **ou** `failure` (lien à ne pas insérer ; toast récapitulatif).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedImage {
    /// Adresse telle que demandée.
    pub url: String,
    pub pasted: Option<PasteReport>,
    pub failure: Option<DownloadFailure>,
}

/// Motif d'un fichier laissé où il est par `undoPaste` / `redoPaste`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PasteKeptCode {
    /// Jeton inconnu (application redémarrée, jeton relâché ou évincé).
    Unknown,
    /// Annulation ou rétablissement déjà en cours sur ce jeton.
    Busy,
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
    /// Modifié pendant l'annulation, impossible à remettre en place : gardé
    /// dans `.note/paste-undo/<jeton>/` (jamais purgé), à signaler.
    Pinned,
    /// Erreur d'entrée-sortie.
    Io,
}

impl From<note_core::KeptCode> for PasteKeptCode {
    fn from(c: note_core::KeptCode) -> Self {
        use note_core::KeptCode as K;
        match c {
            K::Missing => Self::Missing,
            K::Modified => Self::Modified,
            K::LinkedElsewhere => Self::LinkedElsewhere,
            K::NameTaken => Self::NameTaken,
            K::PageMissing => Self::PageMissing,
            K::StashMissing => Self::StashMissing,
            K::Pinned => Self::Pinned,
            K::Io => Self::Io,
        }
    }
}

/// Fichier d'un collage laissé où il est par `undoPaste` (en place) ou
/// `redoPaste` (de côté), avec son motif et la raison à afficher.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PasteKept {
    pub token: Uuid,
    /// Nom du fichier (vide si le jeton est inconnu ou occupé).
    pub name: String,
    pub code: PasteKeptCode,
    pub reason: String,
}

/// Résultat de `undoPaste` / `redoPaste` : jetons traités (`done`) et fichiers
/// laissés où ils sont (`kept`).
///
/// Contrat pour le front :
/// - `undoPaste` : le lien est déjà retiré par l'annulation. `done` : fichier
///   mis de côté. `kept` : fichier **en place** (rien perdu) ; avertir
///   (« lien retiré, fichier gardé : … »). `pinned` : le fichier a quitté son
///   dossier et reste dans `.note/paste-undo/<jeton>/` (marqué « à garder ») :
///   avertir avec la raison, qui donne l'emplacement.
/// - `redoPaste` : le lien est déjà rétabli. `done` : fichier remis en place.
///   **Tout `kept` signifie que le fichier N'EST PAS en place : le lien rétabli
///   est cassé** (`nameTaken` : un autre fichier porte ce nom ; `pageMissing`,
///   `stashMissing`, `modified`, `pinned`…). Le front annule alors le
///   rétablissement du lien (ou avertit), sans rappeler `undoPaste`.
/// - `busy` : un autre Ctrl+Z / Ctrl+Y est en cours sur ce jeton ; rien n'a bougé.
/// - Avant `undoPaste`, le front enregistre les autres pages modifiées
///   (`flushAll`) : le contrôle « une autre page y renvoie » ne voit que les
///   liens enregistrés.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PasteUndoReport {
    pub done: Vec<Uuid>,
    pub kept: Vec<PasteKept>,
}

/// Workspace tel que vu par le front (entrée du registre + état).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    pub id: Uuid,
    pub name: String,
    pub icon: String,
    /// Chemin absolu du dossier.
    pub root: String,
    /// `true` si le dossier n'existe plus (déplacé, disque débranché...).
    pub missing: bool,
    /// `true` pour le workspace actif.
    pub active: bool,
}

pub(crate) fn path_string(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_offsets() {
        let s = "é😀ab";
        // é = 2 octets / 1 unité ; 😀 = 4 octets / 2 unités.
        assert_eq!(utf16_offset(s, 0), 0);
        assert_eq!(utf16_offset(s, 2), 1);
        assert_eq!(utf16_offset(s, 6), 3);
        assert_eq!(utf16_offset(s, 7), 4);
        assert_eq!(utf16_offset(s, 99), 5);
        // Au milieu d'un caractère : recule.
        assert_eq!(utf16_offset(s, 3), 1);
    }
}
