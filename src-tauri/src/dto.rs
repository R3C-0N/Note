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
        Self {
            meta: p.meta.into(),
            content: p.content,
        }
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
        Self {
            can_open: i.can_open,
            is_image: i.is_image,
        }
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
        Self {
            source: b.source.into(),
            context: b.context,
            link: b.link.into(),
        }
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
        Self {
            meta: r.meta.into(),
            opened_at: r.opened_at,
        }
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
        Self {
            quote: a.quote,
            prefix: a.prefix,
            suffix: a.suffix,
        }
    }
}

impl From<CommentAnchor> for note_core::CommentAnchor {
    fn from(a: CommentAnchor) -> Self {
        Self {
            quote: a.quote,
            prefix: a.prefix,
            suffix: a.suffix,
        }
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
        Self {
            id: m.id,
            author: m.author,
            body: m.body,
            created_at: m.created_at,
            edited_at: m.edited_at,
        }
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
    let byte = (0..=byte)
        .rev()
        .find(|&b| s.is_char_boundary(b))
        .unwrap_or(0);
    let n: usize = s[..byte].chars().map(char::len_utf16).sum();
    u32::try_from(n).unwrap_or(u32::MAX)
}

impl From<note_search::SearchHit> for SearchHit {
    fn from(h: note_search::SearchHit) -> Self {
        let highlights = h
            .highlights
            .iter()
            .map(|&(a, b)| Highlight {
                start: utf16_offset(&h.snippet, a),
                end: utf16_offset(&h.snippet, b),
            })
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
        Self {
            pages: p.pages,
            attachments: p.attachments,
            other_files: to_u32(p.other_files),
        }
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
        Self {
            id: i.id,
            name: i.name,
            kind: i.kind.into(),
            warning: i.warning,
        }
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
        Self {
            name: f.name,
            kind: e.kind,
            message: e.message,
        }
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
        Self {
            imported: base.imported,
            failed: base.failed,
            cancelled: base.cancelled,
            links,
            undo_tokens: Vec::new(),
        }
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

/// Réponse de `aiSaveChartSvg` : image SVG d'un graphique de l'assistant,
/// assainie puis écrite à côté de la note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ChartSvgReport {
    /// Id de la pièce jointe créée.
    pub id: Uuid,
    /// Nom final (« Graphique AAAA-MM-JJ HH-MM-SS.svg », « (2) » si doublon).
    pub name: String,
    /// Chemin relatif à la racine du workspace (séparateur `/`).
    pub rel_path: String,
    /// Lien à insérer au curseur, relatif à la note : `![nom](<nom>)`.
    pub markdown_link: String,
    /// Jeton d'annulation (comme un collage : `undoPaste`) ; `null` si
    /// l'empreinte du fichier n'a pas pu être prise.
    pub undo_token: Option<Uuid>,
    /// Éléments, attributs ou règles CSS retirés par l'assainissement.
    pub removed: u32,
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
        Self {
            code,
            message: message.into(),
        }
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

// ------------------------------------------------------------- assistant IA

/// Action demandée à l'assistant. Les consignes (prompts système) sont fixées
/// côté Rust pour chaque action : le front ne choisit que l'action et des
/// paramètres bornés, jamais le texte des consignes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiAction {
    /// Question du panneau (`question` requis ; `history` ; portée note ou espace).
    Chat,
    /// Pilule « Expliquer » : la sélection, expliquée ; réponse dans le panneau.
    Explain,
    /// Pilule « Réécrire » (`selection` requis) : remplacement sur place.
    Rewrite,
    /// Pilule « Raccourcir » (`selection` requis).
    Shorten,
    /// Pilule « Développer » (`selection` requis).
    Expand,
    /// Pilule « Traduire » (`selection` et `targetLang` requis).
    Translate,
    /// Slash / « Écrire avec l'IA » : texte à insérer au curseur selon
    /// `instruction` (requis), avec le texte avant/après le curseur.
    Write,
    /// Slash « Continuer » : suite du texte qui précède le curseur.
    Continue,
    /// Slash « Résumer » : la sélection si elle existe, sinon la note.
    Summarize,
    /// Extra « Faire un graphique » : un bloc Mermaid (`xychart-beta` ou
    /// `pie`) tiré de la sélection (ou de la note) ; `instruction` facultative.
    Chart,
    /// Extra « Suggérer » des emojis pour l'icône de la page (titre + début
    /// de la note) : la réponse est une liste d'emojis séparés par des espaces.
    SuggestEmoji,
}

/// Ce que l'assistant peut lire pour une question du panneau. Ignoré pour les
/// autres actions (toujours la note seule).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiScope {
    /// Cette note (texte envoyé par l'éditeur).
    #[default]
    Note,
    /// Tout l'espace : cette note, plus les notes trouvées par la recherche
    /// sur la question et les notes liées (lues côté Rust, bornées).
    Workspace,
}

/// Langue cible de « Traduire » (liste fermée).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiLanguage {
    Fr,
    En,
    Es,
    De,
    It,
}

/// Modèle (alias du CLI Claude Code, liste fermée).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiModel {
    Haiku,
    Sonnet,
    Opus,
}

/// Modèles utilisés selon l'endroit d'où part la demande.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiModels {
    /// Panneau (`chat`, `explain`). Défaut : Sonnet.
    pub panel: AiModel,
    /// Pilule, slash et extras (toutes les autres actions). Défaut : Haiku.
    pub inline: AiModel,
}

impl Default for AiModels {
    fn default() -> Self {
        Self {
            panel: AiModel::Sonnet,
            inline: AiModel::Haiku,
        }
    }
}

/// Auteur d'un tour de l'historique du panneau.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiRole {
    User,
    Assistant,
}

/// Tour précédent de la conversation du panneau (renvoyé dans le prompt,
/// borné : les plus anciens sont retirés en premier).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiTurn {
    pub role: AiRole,
    pub text: String,
    /// Pièces jointes de ce tour (question de l'utilisateur) : **jamais leur
    /// contenu**, seulement le nom et la nature. Rust les écrit dans le tour
    /// sous la forme « [image jointe : nom] » / « [fichier joint : nom] »
    /// (une ligne chacune, après le texte) : le front n'écrit pas ces mentions
    /// lui-même dans `text`. Au plus 5 par tour : les suivantes sont ignorées.
    #[serde(default)]
    pub attachments: Vec<AiAttachmentRef>,
}

/// Nature d'une pièce jointe envoyée à l'assistant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiAttachmentKind {
    /// PNG, JPEG, GIF ou WebP (vérifié par la signature ; BMP / AVIF à
    /// ré-encoder par le front avant l'envoi ; SVG refusé).
    Image,
    /// PDF (signature `%PDF-`).
    Pdf,
    /// Texte ou code en UTF-8 (100 000 caractères au plus).
    Text,
}

/// Pièce jointe d'une question du panneau (`chat`) : envoyée **une seule
/// fois**, avec la question où elle est jointe ; les tours suivants n'en
/// gardent que la mention ([`AiTurn::attachments`]). Au plus 5 pièces et
/// 20 Mo (octets décodés) par question ; refus `attachmentRefused` sinon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiAttachment {
    /// Nom affiché (assaini côté Rust : dernier segment, sans contrôle,
    /// 120 caractères au plus). Jamais écrit au journal.
    pub name: String,
    /// Type MIME : `image/png`, `image/jpeg`, `image/gif`, `image/webp`
    /// (doit correspondre à la signature), `application/pdf` ; ignoré pour
    /// `text` (toujours envoyé en `text/plain`).
    pub mime: String,
    pub kind: AiAttachmentKind,
    /// Contenu encodé en base64 standard (alphabet `+/`, avec `=`).
    pub data: String,
}

/// Mention d'une pièce jointe dans l'historique (sans contenu).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiAttachmentRef {
    pub name: String,
    pub kind: AiAttachmentKind,
}

/// Fichier refusé à la lecture (`aiReadDroppedAttachments`, `aiPickAttachments`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiAttachmentRefusal {
    /// Nom du fichier (assaini).
    pub name: String,
    /// En français, à afficher tel quel.
    pub message: String,
}

/// Fichiers lus côté Rust (déposés depuis l'Explorateur ou choisis par
/// « Joindre ») : pièces prêtes à joindre (images éventuellement à réduire
/// ou à ré-encoder par le front : `image/bmp` et `image/avif` possibles ici,
/// refusés par `aiStart`) et fichiers refusés, dans l'ordre reçu.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiAttachmentPick {
    pub attachments: Vec<AiAttachment>,
    pub refused: Vec<AiAttachmentRefusal>,
}

/// Demande à l'assistant (`ai_start`). Les champs inutiles à l'action sont
/// ignorés ; un champ requis absent ou vide ⇒ `invalidInput`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiRequest {
    /// Choisi par le front (UUID v4) **avant** l'appel, pour écouter
    /// `ai-stream` sans course ; un id déjà en cours ⇒ `invalidInput`.
    pub request_id: Uuid,
    pub action: AiAction,
    /// Page de l'éditeur (son titre est lu côté Rust) ; pièce jointe refusée.
    pub page_id: Uuid,
    #[serde(default)]
    pub scope: AiScope,
    /// Texte courant de l'éditeur (modifications non encore enregistrées comprises).
    pub note_text: String,
    /// Position du curseur dans `noteText`, en unités UTF-16 (indice JS) ;
    /// sert à centrer la fenêtre envoyée quand la note est trop longue.
    #[serde(default)]
    pub cursor: Option<u32>,
    /// Texte sélectionné (pilule ; facultatif pour `summarize` / `chart`).
    #[serde(default)]
    pub selection: Option<String>,
    /// Texte juste avant la sélection ou le curseur (contexte, tronqué côté Rust).
    #[serde(default)]
    pub before: Option<String>,
    /// Texte juste après la sélection ou le curseur (contexte, tronqué côté Rust).
    #[serde(default)]
    pub after: Option<String>,
    /// Question du panneau (`chat`).
    #[serde(default)]
    pub question: Option<String>,
    /// Consigne libre du slash (`write`, facultative pour `chart`).
    #[serde(default)]
    pub instruction: Option<String>,
    /// Langue cible (`translate`).
    #[serde(default)]
    pub target_lang: Option<AiLanguage>,
    /// Tours précédents de la conversation (`chat`), du plus ancien au plus récent.
    #[serde(default)]
    pub history: Vec<AiTurn>,
    /// Pièces jointes de la question (`chat` seulement ; ailleurs : `invalidInput`).
    #[serde(default)]
    pub attachments: Vec<AiAttachment>,
}

/// Code d'erreur de l'assistant (message français joint, à afficher tel quel).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiErrorCode {
    /// `claude.exe` introuvable : installer Claude Code puis se connecter.
    CliMissing,
    /// Version du CLI non vérifiée (avertissement seulement dans `AiStatus`).
    CliVersion,
    /// Claude Code n'est pas connecté à un compte (`claude` puis `/login`).
    NotLoggedIn,
    /// Limite d'utilisation de l'abonnement atteinte.
    RateLimited,
    /// Pas de réponse dans les délais.
    Timeout,
    /// Annulée (Stop, Échap, fermeture, bascule de workspace).
    Cancelled,
    /// Le CLI a échoué ou renvoyé une sortie illisible.
    ProcessFailed,
    /// Texte envoyé ou réponse trop long.
    TooLarge,
    /// L'IA a tenté d'utiliser un outil : arrêtée (ne doit jamais arriver).
    ToolRefused,
    /// Le workspace a changé pendant la génération.
    WorkspaceChanged,
    /// Trop de demandes en cours.
    Busy,
    /// Assistant désactivé dans les réglages.
    Disabled,
    /// Claude Code est authentifié par une clé API (facturation à l'usage) :
    /// l'assistant n'utilise que l'abonnement (décision Q1), demande arrêtée.
    ApiKeyBilling,
    /// Consentement de 1re utilisation (envoi des données à Anthropic) non
    /// donné dans les réglages : demande refusée sans rien lancer.
    ConsentRequired,
    /// Pièce jointe refusée (trop de pièces, trop lourdes, type non pris en
    /// charge, contenu qui ne correspond pas au type annoncé) : le message dit pourquoi.
    AttachmentRefused,
}

/// Erreur de l'assistant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiError {
    pub code: AiErrorCode,
    /// En français, destiné à l'utilisateur.
    pub message: String,
}

impl AiErrorCode {
    /// Message par défaut, en français.
    pub fn default_message(self) -> &'static str {
        match self {
            Self::CliMissing => {
                "Claude Code n'est pas installé sur ce poste : installez-le depuis le panneau Assistant."
            }
            Self::CliVersion => {
                "Cette version de Claude Code est plus ancienne que celle vérifiée avec Note : mettez-la à jour depuis les réglages (l'assistant peut mal fonctionner)."
            }
            Self::NotLoggedIn => {
                "Claude Code n'est pas connecté à votre compte Claude : connectez-vous depuis le panneau Assistant."
            }
            Self::RateLimited => {
                "La limite d'utilisation de votre abonnement Claude est atteinte. Réessayez plus tard."
            }
            Self::Timeout => "L'assistant n'a pas répondu à temps.",
            Self::Cancelled => "Demande annulée.",
            Self::ProcessFailed => {
                "Claude Code a échoué. Réessayez ; si le problème persiste, lancez « claude » dans un terminal pour vérifier."
            }
            Self::TooLarge => "Le texte est trop long pour l'assistant.",
            Self::ToolRefused => {
                "L'assistant a tenté une action non autorisée : la demande a été arrêtée."
            }
            Self::WorkspaceChanged => "L'espace de travail a changé : demande arrêtée.",
            Self::Busy => "Trop de demandes en cours : attendez la fin de l'une d'elles.",
            Self::Disabled => "L'assistant est désactivé dans les réglages.",
            Self::ApiKeyBilling => {
                "Claude Code est connecté avec une clé API (facturation à l'usage) : l'assistant n'utilise que l'abonnement. Connectez-vous avec votre abonnement Claude."
            }
            Self::ConsentRequired => {
                "Acceptez l'envoi des données à Anthropic pour utiliser l'assistant."
            }
            Self::AttachmentRefused => "Pièce jointe refusée.",
        }
    }
}

impl AiError {
    /// Erreur avec le message par défaut du code.
    pub fn new(code: AiErrorCode) -> Self {
        Self {
            code,
            message: code.default_message().to_string(),
        }
    }

    pub fn with_message(code: AiErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Réponse de `ai_start` : la demande est partie (la suite arrive par
/// `ai-stream`), ou elle est refusée avant tout lancement (CLI absent,
/// trop de demandes, texte trop long, assistant désactivé, consentement
/// absent). Aucun événement
/// n'est émis pour une demande refusée.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum AiStart {
    Started,
    Refused { error: AiError },
}

/// État de l'assistant sur ce poste (`ai_status` : aucun appel à l'IA).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiStatus {
    /// Réglage « Assistant IA activé ». Désactivé : `available` faux,
    /// `problem` = `disabled`, le CLI n'est pas cherché.
    pub enabled: bool,
    /// Une demande peut être lancée (`ai_start` ne sera pas refusé pour
    /// `cliMissing` ni `disabled`).
    pub available: bool,
    pub cli_found: bool,
    /// Sortie de `claude --version` (ex. `2.1.339`), si lue.
    pub version: Option<String>,
    /// `true` : version au moins égale à celle vérifiée avec Note (plus récente
    /// comprise). `false` : plus ancienne ou illisible (avertissement `cliVersion`
    /// et mise à jour proposée ; l'assistant reste utilisable).
    pub version_ok: bool,
    /// Claude Code connecté à un compte : lu par `claude auth status` (en
    /// cache 5 min, relu après une connexion, une déconnexion ou par
    /// `ai_recheck`) ; une demande terminée en `notLoggedIn` depuis moins de
    /// 5 min l'emporte (`false`), sauf après `ai_recheck` qui la lève ; lecture impossible : appris à la dernière
    /// demande terminée (`true` : réponse reçue ; `false` : `notLoggedIn`) ;
    /// `null` : inconnu.
    pub logged_in: Option<bool>,
    /// Mode de connexion lu par `claude auth status` (`null` : inconnu ou non
    /// connecté). `console` (clé API, facturation à l'usage) : assistant
    /// inutilisable, `problem` = `apiKeyBilling`.
    pub auth_mode: Option<AiAuthMode>,
    /// Problème à afficher (`cliMissing`, `notLoggedIn`, `apiKeyBilling`,
    /// `cliVersion`, `disabled`), sinon `null`.
    pub problem: Option<AiError>,
    /// Opération d'installation ou de connexion en cours (`ai_setup`), sinon `null`.
    pub setup: Option<AiSetupAction>,
    /// Modèles retenus (réglages).
    pub models: AiModels,
}

/// Mode de connexion de Claude Code (champ `authMethod` de `claude auth status`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiAuthMode {
    /// Abonnement Claude (`claude.ai`, SSO d'entreprise compris).
    Subscription,
    /// Console Anthropic : clé API, facturation à l'usage (refusée, décision Q1).
    Console,
    /// Autre fournisseur ou valeur inconnue.
    Other,
}

/// Intention envoyée par l'interface à `ai_setup` : la commande lancée est
/// une constante du code Rust (aucune chaîne venue du front).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiSetupAction {
    /// Installateur officiel d'Anthropic (`https://claude.ai/install.ps1`)
    /// dans une console PowerShell visible.
    Install,
    /// `claude auth login --claudeai` (abonnement), console visible.
    Login,
    /// `claude auth login --sso` (connexion d'entreprise), console visible.
    LoginSso,
    /// `claude auth logout`, sans fenêtre.
    Logout,
    /// `claude update`, console visible.
    Update,
    /// Ouvre la page d'installation officielle dans le navigateur.
    OpenHelp,
}

/// Réponse de `ai_setup` : l'opération est lancée (sa fin arrive par
/// l'événement `ai-setup-done`), ou refusée sans rien lancer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum AiSetupStart {
    Started,
    Refused { message: String },
}

/// Étape d'une demande en cours.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiPhase {
    /// Lecture du contexte (recherche dans l'espace).
    Reading,
    /// CLI lancé, en attente du premier mot.
    Thinking,
    /// Texte en cours d'arrivée.
    Writing,
}

/// Note lue pour répondre (portée « Tout l'espace ») : `[n]` dans la réponse.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiSource {
    pub n: u32,
    pub page_id: Uuid,
    pub title: String,
}

/// Fenêtre de limite d'utilisation de l'abonnement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiQuotaWindow {
    FiveHour,
    SevenDay,
    Other,
}

/// Alerte de quota : émise quand l'utilisation d'une fenêtre atteint 90 %
/// ou que la limite est atteinte (`blocked`).
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiQuota {
    pub window: AiQuotaWindow,
    /// Part utilisée, de 0 à 1.
    pub utilization: f64,
    /// Remise à zéro (secondes depuis l'époque Unix), si connue.
    pub resets_at: Option<f64>,
    /// Limite atteinte : les demandes sont refusées jusqu'à `resetsAt`.
    pub blocked: bool,
}

// ------------------------------------------------------- mode fichier simple
// Décisions du 16/12/2026 (docs/decisions-2026-12-16-fichier-simple.md).

/// Nature d'un fichier ouvert hors espace (§ 4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum FileKind {
    /// `.md`, `.markdown` : éditeur Markdown.
    Markdown,
    /// `.txt` : texte brut, sans mise en forme.
    Text,
}

/// Fin de ligne du fichier, remise à l'écriture (§ 6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum LineEnding {
    Lf,
    Crlf,
}

/// Fichier ouvert dans la fenêtre « Fichiers ».
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileView {
    /// Identifiant de session (seule clé acceptée par les commandes `file_*`).
    pub id: Uuid,
    /// Chemin complet, pour l'affichage.
    pub path: String,
    /// Nom du fichier (extension comprise).
    pub name: String,
    /// Dossier du fichier, pour l'affichage.
    pub dir: String,
    pub kind: FileKind,
    /// Texte connu, fins de ligne en LF, sans BOM.
    pub text: String,
    /// Raison de la lecture seule (encodage, attribut), ou `null`.
    pub read_only: Option<String>,
    pub line_ending: LineEnding,
    /// UTF-8 avec BOM.
    pub bom: bool,
    /// Le fichier n'est plus sur le disque (supprimé ou déplacé).
    pub missing: bool,
}

/// Fichiers ouverts (ordre des onglets) et messages en attente (ouvertures
/// refusées au lancement, consommés par la lecture).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileSession {
    pub files: Vec<FileView>,
    pub notices: Vec<String>,
    /// Espace fictif des demandes à l'assistant de la fenêtre « Fichiers »
    /// (`workspaceId` des événements `ai-stream`, § 10).
    pub ai_workspace_id: Uuid,
}

/// Issue d'un enregistrement (§ 5 et 7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum FileSaveStatus {
    /// Écrit sur le disque.
    Saved,
    /// Texte identique au texte connu : rien d'écrit.
    Unchanged,
    /// Modifié par un autre programme depuis la dernière lecture : rien d'écrit.
    Conflict,
    /// Supprimé ou déplacé : rien d'écrit.
    Missing,
}

/// Copier ou déplacer vers un espace (§ 11).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum FileTransferMode {
    Copy,
    Move,
}

/// Réponse de `fileAddToWorkspace` : page créée dans l'espace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileTransferReport {
    pub workspace_id: Uuid,
    pub page_id: Uuid,
    pub title: String,
    /// Avertissements non bloquants (original gardé, images non déplacées…).
    pub warnings: Vec<String>,
}

/// Page à ouvrir dans la fenêtre principale (après « Ajouter à un espace »).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenPageRequest {
    pub workspace_id: Uuid,
    pub page_id: Uuid,
}

/// Réponse de `file_paste_image` (commande à corps binaire, hors bindings
/// générés : enveloppe écrite à la main dans `ui/src/lib/files/transport.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FilePasteReport {
    /// Nom final dans `<nom>.assets/`.
    pub name: String,
    /// Lien relatif à insérer : `![nom](<nom.assets/…>)`.
    pub link: String,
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
