//! Pièces jointes du panneau Assistant (images, PDF, textes) : contrôle des
//! pièces reçues du front, lecture des fichiers déposés ou choisis, ligne
//! `stream-json` écrite sur l'entrée standard du CLI.
//!
//! - **Défense en profondeur** (le front valide aussi) : 5 pièces au plus,
//!   20 Mo décodés au total ; image reconnue par sa **signature** (PNG, JPEG,
//!   GIF, WebP ; le type annoncé doit correspondre), 3,75 Mo et 8 000 px de
//!   côté au plus (dimensions lues dans l'en-tête) ; PDF par `%PDF-` ; texte
//!   en UTF-8 (ou UTF-16 avec BOM, converti), 100 000 caractères au plus,
//!   neutralisé comme les autres textes ([`escape_content`]) ; noms assainis.
//! - **Jamais de chemin venant du front** : les fichiers lus ici viennent d'un
//!   dépôt de l'Explorateur (`dropId`, `drops.rs`) ou de la boîte de dialogue
//!   native ouverte par Rust. Plafonds vérifiés **avant** la lecture (taille
//!   du fichier, cumul du lot, 400 Ko pour un texte).
//! - Rien sur disque ; le journal ne garde que des nombres ([`AttachmentStats`]).
//! - L'IA reste **sans outil** : images et PDF partent en blocs `image` /
//!   `document` base64 dans le message, jamais un chemin à lire.

use std::borrow::Cow;
use std::io::Read as _;
use std::path::Path;

use note_core::paste::{ImageKind, sniff_image};
use serde::{Deserialize, Serialize};

use super::prompt::escape_content;
use crate::dto::{
    AiAttachment, AiAttachmentKind, AiAttachmentPick, AiAttachmentRef, AiAttachmentRefusal,
};

/// Pièces jointes par question (et mentions par tour de l'historique), au plus.
pub const MAX_ATTACHMENTS: usize = 5;
/// Octets (décodés) de toutes les pièces d'une question, au plus.
pub const MAX_TOTAL_BYTES: usize = 20 * 1024 * 1024;
/// Octets (décodés) d'une image envoyée, au plus (limite de l'API : 5 Mo en
/// base64 ; le front réduit à 1 568 px, bien en deçà).
pub const MAX_IMAGE_BYTES: usize = 3_932_160;
/// Côté d'une image envoyée, au plus (pixels).
pub const MAX_IMAGE_SIDE: u32 = 8_000;
/// Caractères d'un fichier texte, au plus.
pub const MAX_TEXT_CHARS: usize = 100_000;
/// Caractères d'un nom (assaini).
pub const MAX_NAME_CHARS: usize = 120;
/// Lecture d'une image déposée ou choisie : au-delà, refus (en deçà, le front
/// la réduit avant l'envoi).
pub const MAX_READ_IMAGE_BYTES: u64 = 40 * 1024 * 1024;
/// Lecture d'un PDF déposé ou choisi.
pub const MAX_READ_BYTES: u64 = MAX_TOTAL_BYTES as u64;
/// Lecture d'un fichier ni image ni PDF (texte) : au-delà, refus sans lecture
/// complète (100 000 caractères tiennent en 400 Ko, même en UTF-16 ou en
/// caractères de 4 octets).
pub const MAX_READ_TEXT_BYTES: u64 = 400 * 1024;
/// Cumul des images lues en un lot (dépôt ou choix).
pub const MAX_READ_BATCH_IMAGE_BYTES: u64 = 40 * 1024 * 1024;
/// Cumul des PDF et textes lus en un lot.
pub const MAX_READ_BATCH_OTHER_BYTES: u64 = MAX_TOTAL_BYTES as u64;
/// Image déposée ou choisie : au-delà de ce côté annoncé, refus (le front
/// ne la décode pas dans un canevas).
pub const MAX_READ_IMAGE_SIDE: u32 = 20_000;
/// Nom de remplacement d'un nom vide.
pub const DEFAULT_NAME: &str = "pièce jointe";

/// Types d'image acceptés par `aiStart` (= types acceptés par l'API).
pub const IMAGE_MIMES: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];

/// Type MIME d'un format d'image reconnu.
pub fn image_mime(kind: ImageKind) -> &'static str {
    match kind {
        ImageKind::Png => "image/png",
        ImageKind::Jpeg => "image/jpeg",
        ImageKind::Gif => "image/gif",
        ImageKind::Webp => "image/webp",
        ImageKind::Bmp => "image/bmp",
        ImageKind::Avif => "image/avif",
    }
}

// ------------------------------------------------------------------- base64

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Base64 standard, avec `=`.
pub fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            B64[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

fn b64_value(c: u8) -> Option<u32> {
    Some(match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => return None,
    } as u32)
}

/// Décode du base64 standard **strict et canonique** : longueur multiple de
/// 4, `=` seulement en fin (au plus deux), bits de remplissage nuls, aucun
/// espace ni autre caractère. La chaîne acceptée peut donc être renvoyée
/// telle quelle au CLI (aucun réencodage).
pub fn b64_decode(s: &str) -> Option<Vec<u8>> {
    let bytes = s.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let quads = bytes.len() / 4;
    for (i, q) in bytes.chunks_exact(4).enumerate() {
        let last = i + 1 == quads;
        let pad = q.iter().rev().take_while(|&&c| c == b'=').count();
        if pad > 2 || (pad > 0 && !last) {
            return None;
        }
        let mut n = 0u32;
        for &c in &q[..4 - pad] {
            n = (n << 6) | b64_value(c)?;
        }
        n <<= 6 * pad as u32;
        // Bits de remplissage non nuls : forme non canonique.
        if (pad == 1 && n & 0xFF != 0) || (pad == 2 && n & 0xFFFF != 0) {
            return None;
        }
        out.push((n >> 16) as u8);
        if pad < 2 {
            out.push((n >> 8) as u8);
        }
        if pad < 1 {
            out.push(n as u8);
        }
    }
    Some(out)
}

/// Octets décodés au plus pour une chaîne base64 de cette longueur.
fn b64_decoded_upper_bound(len: usize) -> usize {
    len / 4 * 3
}

// --------------------------------------------------------------- dimensions

fn be16(d: &[u8], i: usize) -> Option<u32> {
    Some(u32::from(u16::from_be_bytes(
        d.get(i..i + 2)?.try_into().ok()?,
    )))
}
fn le16(d: &[u8], i: usize) -> Option<u32> {
    Some(u32::from(u16::from_le_bytes(
        d.get(i..i + 2)?.try_into().ok()?,
    )))
}
fn be32(d: &[u8], i: usize) -> Option<u32> {
    Some(u32::from_be_bytes(d.get(i..i + 4)?.try_into().ok()?))
}
fn le24(d: &[u8], i: usize) -> Option<u32> {
    let b = d.get(i..i + 3)?;
    Some(u32::from(b[0]) | (u32::from(b[1]) << 8) | (u32::from(b[2]) << 16))
}

/// Dimensions (largeur, hauteur) lues dans l'en-tête de l'image, sans la
/// décoder : PNG (IHDR), JPEG (segment SOF), GIF (écran logique), WebP
/// (VP8, VP8L, VP8X), BMP (en-tête DIB), AVIF (boîte `ispe`). `None` :
/// en-tête illisible.
pub fn image_dimensions(kind: ImageKind, d: &[u8]) -> Option<(u32, u32)> {
    match kind {
        ImageKind::Png => {
            if d.get(12..16)? != b"IHDR" {
                return None;
            }
            Some((be32(d, 16)?, be32(d, 20)?))
        }
        ImageKind::Gif => Some((le16(d, 6)?, le16(d, 8)?)),
        ImageKind::Jpeg => jpeg_dimensions(d),
        ImageKind::Webp => match d.get(12..16)? {
            b"VP8 " => {
                if d.get(23..26)? != [0x9D, 0x01, 0x2A] {
                    return None;
                }
                Some((le16(d, 26)? & 0x3FFF, le16(d, 28)? & 0x3FFF))
            }
            b"VP8L" => {
                if *d.get(20)? != 0x2F {
                    return None;
                }
                let bits = u32::from_le_bytes(d.get(21..25)?.try_into().ok()?);
                Some(((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1))
            }
            b"VP8X" => Some((le24(d, 24)? + 1, le24(d, 27)? + 1)),
            _ => None,
        },
        ImageKind::Bmp => {
            let dib = u32::from_le_bytes(d.get(14..18)?.try_into().ok()?);
            if dib == 12 {
                Some((le16(d, 18)?, le16(d, 20)?))
            } else {
                let w = i32::from_le_bytes(d.get(18..22)?.try_into().ok()?);
                let h = i32::from_le_bytes(d.get(22..26)?.try_into().ok()?);
                Some((w.unsigned_abs(), h.unsigned_abs()))
            }
        }
        ImageKind::Avif => {
            let head = &d[..d.len().min(64 * 1024)];
            let at = head.windows(4).position(|w| w == b"ispe")?;
            Some((be32(head, at + 8)?, be32(head, at + 12)?))
        }
    }
}

/// JPEG : parcours des segments jusqu'au premier SOF (baseline, progressif…).
fn jpeg_dimensions(d: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2;
    loop {
        if *d.get(i)? != 0xFF {
            return None;
        }
        while *d.get(i)? == 0xFF {
            i += 1;
        }
        let m = *d.get(i)?;
        let start = i - 1;
        match m {
            0xD8 | 0x01 | 0xD0..=0xD7 => i += 1,
            0xD9 | 0xDA => return None,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF => {
                return Some((be16(d, start + 7)?, be16(d, start + 5)?));
            }
            _ => {
                let len = be16(d, i + 1)? as usize;
                if len < 2 {
                    return None;
                }
                i += 1 + len;
            }
        }
    }
}

// ---------------------------------------------------------------------- noms

fn is_hidden_char(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{FEFF}' | '\u{FFF9}'..='\u{FFFB}' | '\u{E0000}'..='\u{E0FFF}')
}

/// Nom affiché d'une pièce : dernier segment (après `/` ou `\`), sans
/// caractère de contrôle ni invisible (contrôles de direction compris),
/// crochets changés en parenthèses (la mention « [image jointe : nom] » ne
/// peut pas être refermée), espaces réduits, 120 caractères au plus.
pub fn sanitize_name(raw: &str) -> String {
    let last = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let mut out = String::new();
    for c in last.chars() {
        let c = match c {
            '[' => '(',
            ']' => ')',
            c if c.is_whitespace() => ' ',
            c if is_hidden_char(c) => continue,
            c => c,
        };
        if c == ' ' && (out.is_empty() || out.ends_with(' ')) {
            continue;
        }
        out.push(c);
    }
    let out: String = out.trim().chars().take(MAX_NAME_CHARS).collect();
    let out = out.trim_end().to_string();
    if out.is_empty() {
        DEFAULT_NAME.to_string()
    } else {
        out
    }
}

/// Mention d'une pièce dans l'historique (et dans le bloc `<attachments>` de
/// la question) : « [image jointe : nom] » ou « [fichier joint : nom] ».
pub fn mention(name: &str, kind: AiAttachmentKind) -> String {
    let name = sanitize_name(name);
    match kind {
        AiAttachmentKind::Image => format!("[image jointe : {name}]"),
        AiAttachmentKind::Pdf | AiAttachmentKind::Text => format!("[fichier joint : {name}]"),
    }
}

/// Mention d'une référence de l'historique.
pub fn mention_ref(r: &AiAttachmentRef) -> String {
    mention(&r.name, r.kind)
}

// -------------------------------------------------------------- validation

/// Contenu contrôlé, prêt à partir. Le base64 reçu (canonique, vérifié) est
/// **emprunté** à la demande : aucune copie.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Content<'a> {
    /// Image : type lu dans la signature.
    Image {
        media_type: &'static str,
        base64: &'a str,
    },
    /// PDF.
    Pdf { base64: &'a str },
    /// Texte (UTF-8, converti si besoin) neutralisé.
    Text(String),
}

/// Pièce contrôlée.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Checked<'a> {
    /// Nom assaini.
    pub name: String,
    pub kind: AiAttachmentKind,
    pub content: Content<'a>,
}

/// Mesures pour le journal : **ni nom, ni contenu**.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentStats {
    pub count: usize,
    pub images: usize,
    pub pdfs: usize,
    pub texts: usize,
    /// Octets décodés, toutes pièces confondues.
    pub bytes: u64,
}

/// Pièces contrôlées et leurs mesures.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CheckedAttachments<'a> {
    pub items: Vec<Checked<'a>>,
    pub stats: AttachmentStats,
}

fn too_many() -> String {
    format!("{MAX_ATTACHMENTS} pièces jointes au plus par message.")
}

fn too_heavy() -> String {
    "Les pièces jointes dépassent 20 Mo au total.".to_string()
}

/// Contrôle des pièces d'une question. `Err` : message français (refus
/// `attachmentRefused`), qui peut citer le nom (assaini) de la pièce fautive.
pub fn validate(list: &[AiAttachment]) -> Result<CheckedAttachments<'_>, String> {
    if list.len() > MAX_ATTACHMENTS {
        return Err(too_many());
    }
    // Borne avant tout décodage : rien de plus de 20 Mo n'est décodé.
    let upper: usize = list
        .iter()
        .map(|a| b64_decoded_upper_bound(a.data.len()))
        .sum();
    if upper > MAX_TOTAL_BYTES + 2 * list.len() {
        return Err(too_heavy());
    }
    let mut out = CheckedAttachments::default();
    for a in list {
        let name = sanitize_name(&a.name);
        if a.kind == AiAttachmentKind::Image
            && b64_decoded_upper_bound(a.data.len()) > MAX_IMAGE_BYTES + 2
        {
            return Err(image_too_heavy(&name));
        }
        let bytes =
            b64_decode(&a.data).ok_or_else(|| format!("« {name} » : contenu illisible."))?;
        if bytes.is_empty() {
            return Err(format!("« {name} » est vide."));
        }
        out.stats.bytes += bytes.len() as u64;
        if out.stats.bytes > MAX_TOTAL_BYTES as u64 {
            return Err(too_heavy());
        }
        let content = match a.kind {
            AiAttachmentKind::Image => {
                let kind = match sniff_image(&bytes) {
                    Some(
                        k @ (ImageKind::Png | ImageKind::Jpeg | ImageKind::Gif | ImageKind::Webp),
                    ) => k,
                    Some(ImageKind::Bmp | ImageKind::Avif) => {
                        return Err(format!(
                            "« {name} » : image BMP ou AVIF à convertir avant l'envoi (PNG, JPEG, GIF ou WebP)."
                        ));
                    }
                    None => {
                        return Err(format!(
                            "« {name} » n'est pas une image PNG, JPEG, GIF ou WebP."
                        ));
                    }
                };
                let media_type = image_mime(kind);
                if !a.mime.eq_ignore_ascii_case(media_type) {
                    return Err(format!(
                        "« {name} » : le contenu ({media_type}) ne correspond pas au type annoncé."
                    ));
                }
                if bytes.len() > MAX_IMAGE_BYTES {
                    return Err(image_too_heavy(&name));
                }
                match image_dimensions(kind, &bytes) {
                    None => return Err(format!("« {name} » : dimensions de l'image illisibles.")),
                    Some((w, h)) if w == 0 || h == 0 => {
                        return Err(format!("« {name} » : image vide (0 pixel)."));
                    }
                    Some((w, h)) if w > MAX_IMAGE_SIDE || h > MAX_IMAGE_SIDE => {
                        return Err(format!(
                            "« {name} » : image trop grande ({w} × {h} px ; 8 000 px de côté au plus)."
                        ));
                    }
                    Some(_) => {}
                }
                out.stats.images += 1;
                Content::Image {
                    media_type,
                    base64: &a.data,
                }
            }
            AiAttachmentKind::Pdf => {
                if !bytes.starts_with(b"%PDF-") {
                    return Err(format!("« {name} » n'est pas un PDF."));
                }
                if !a.mime.eq_ignore_ascii_case("application/pdf") {
                    return Err(format!(
                        "« {name} » : le contenu (PDF) ne correspond pas au type annoncé."
                    ));
                }
                out.stats.pdfs += 1;
                Content::Pdf { base64: &a.data }
            }
            AiAttachmentKind::Text => {
                let text = decode_text(&bytes).map_err(|why| format!("« {name} » {why}"))?;
                out.stats.texts += 1;
                Content::Text(escape_content(&text))
            }
        };
        out.items.push(Checked {
            name,
            kind: a.kind,
            content,
        });
    }
    out.stats.count = out.items.len();
    Ok(out)
}

fn image_too_heavy(name: &str) -> String {
    format!("« {name} » : image trop lourde (3,75 Mo au plus une fois réduite).")
}

/// Texte UTF-8 (BOM retiré) ou UTF-16 avec BOM (converti), sans NUL, dans le
/// plafond de caractères. `Err` : fin de phrase (« n'est pas un texte UTF-8. »…).
fn decode_text(bytes: &[u8]) -> Result<Cow<'_, str>, &'static str> {
    const NOT_TEXT: &str = "n'est pas un texte UTF-8 (images, PDF et textes seulement).";
    let utf16 = |rest: &[u8], le: bool| -> Result<Cow<'static, str>, &'static str> {
        if !rest.len().is_multiple_of(2) {
            return Err(NOT_TEXT);
        }
        let units = rest.chunks_exact(2).map(|c| {
            if le {
                u16::from_le_bytes([c[0], c[1]])
            } else {
                u16::from_be_bytes([c[0], c[1]])
            }
        });
        char::decode_utf16(units)
            .collect::<Result<String, _>>()
            .map(Cow::Owned)
            .map_err(|_| NOT_TEXT)
    };
    let text = if let Some(rest) = bytes.strip_prefix(b"\xFF\xFE") {
        utf16(rest, true)?
    } else if let Some(rest) = bytes.strip_prefix(b"\xFE\xFF") {
        utf16(rest, false)?
    } else {
        let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
        Cow::Borrowed(std::str::from_utf8(bytes).map_err(|_| NOT_TEXT)?)
    };
    if text.contains('\0') {
        return Err("n'est pas un texte (contenu binaire).");
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err("est trop long (100 000 caractères au plus).");
    }
    Ok(text)
}

// ------------------------------------------------------------ ligne stdin

#[derive(Serialize)]
struct Line<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    message: Message<'a>,
    parent_tool_use_id: Option<()>,
}

#[derive(Serialize)]
struct Message<'a> {
    role: &'static str,
    content: Vec<Block<'a>>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Block<'a> {
    Text { text: &'a str },
    Image { source: Source<'a> },
    Document { source: Source<'a>, title: &'a str },
}

#[derive(Serialize)]
struct Source<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    media_type: &'static str,
    data: &'a str,
}

/// Ligne `stream-json` (`--input-format stream-json`) d'un message de
/// l'utilisateur : bloc `text` (le message construit par `prompt.rs`), puis
/// une pièce par bloc (`image` base64, `document` PDF base64, `document`
/// texte), terminée par `\n`. Format vérifié avec le CLI 2.1.339. Sérialisée
/// directement depuis des emprunts (le base64 n'est copié qu'une fois, dans
/// la ligne).
pub fn user_message_line(text: &str, attachments: &[Checked<'_>]) -> String {
    let mut content = Vec::with_capacity(attachments.len() + 1);
    content.push(Block::Text { text });
    for a in attachments {
        content.push(match &a.content {
            Content::Image { media_type, base64 } => Block::Image {
                source: Source {
                    kind: "base64",
                    media_type,
                    data: base64,
                },
            },
            Content::Pdf { base64 } => Block::Document {
                source: Source {
                    kind: "base64",
                    media_type: "application/pdf",
                    data: base64,
                },
                title: &a.name,
            },
            Content::Text(t) => Block::Document {
                source: Source {
                    kind: "text",
                    media_type: "text/plain",
                    data: t,
                },
                title: &a.name,
            },
        });
    }
    let line = Line {
        kind: "user",
        message: Message {
            role: "user",
            content,
        },
        parent_tool_use_id: None,
    };
    let mut out = serde_json::to_string(&line).expect("sérialisation d'une ligne stream-json");
    out.push('\n');
    out
}

// ------------------------------------------------- fichiers déposés / choisis

/// Cumul des octets lus dans un lot (dépôt ou choix).
#[derive(Debug, Default)]
pub struct ReadBudget {
    images: u64,
    others: u64,
}

fn open_error(name: &str, e: &std::io::Error) -> String {
    // ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33).
    if matches!(e.raw_os_error(), Some(32 | 33)) {
        format!("« {name} » est verrouillé par une autre application : fermez-la puis réessayez.")
    } else if e.kind() == std::io::ErrorKind::PermissionDenied {
        format!("« {name} » : accès refusé.")
    } else {
        format!("« {name} » est introuvable ou illisible.")
    }
}

fn batch_too_heavy(name: &str, what: &str) -> String {
    format!("« {name} » : {what} de ce dépôt dépassent la limite ; joignez-le séparément.")
}

/// Lit un fichier déposé depuis l'Explorateur ou choisi par « Joindre » et
/// le renvoie prêt à joindre. `Err` : message français (le nom y figure).
/// Plafonds vérifiés avant la lecture complète : taille du fichier selon sa
/// nature (lue dans les premiers octets), cumul du lot (`budget`). Les
/// images BMP / AVIF sont acceptées ici (le front les ré-encode) ; SVG,
/// images aux dimensions démesurées et types inconnus refusés.
pub fn read_path(path: &Path, budget: &mut ReadBudget) -> Result<AiAttachment, String> {
    let name = sanitize_name(
        &path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
    );
    let meta = std::fs::metadata(path).map_err(|e| open_error(&name, &e))?;
    if !meta.is_file() {
        return Err(format!("« {name} » n'est pas un fichier."));
    }
    if path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("svg") || e.eq_ignore_ascii_case("svgz"))
    {
        return Err(format!(
            "« {name} » : les images SVG ne sont pas prises en charge."
        ));
    }
    let size = meta.len();
    if size == 0 {
        return Err(format!("« {name} » est vide."));
    }
    if size > MAX_READ_IMAGE_BYTES {
        return Err(format!("« {name} » est trop lourd."));
    }
    let mut file = std::fs::File::open(path).map_err(|e| open_error(&name, &e))?;
    // En-tête : nature du fichier, avant toute lecture complète.
    let mut head = Vec::with_capacity(512);
    (&mut file)
        .take(512)
        .read_to_end(&mut head)
        .map_err(|e| open_error(&name, &e))?;
    let image = sniff_image(&head);
    let pdf = image.is_none() && head.starts_with(b"%PDF-");
    let (cap, batch_cap, used) = match (image, pdf) {
        (Some(_), _) => (
            MAX_READ_IMAGE_BYTES,
            MAX_READ_BATCH_IMAGE_BYTES,
            &mut budget.images,
        ),
        (None, true) => (
            MAX_READ_BYTES,
            MAX_READ_BATCH_OTHER_BYTES,
            &mut budget.others,
        ),
        (None, false) => (
            MAX_READ_TEXT_BYTES,
            MAX_READ_BATCH_OTHER_BYTES,
            &mut budget.others,
        ),
    };
    if size > cap {
        return Err(match (image, pdf) {
            (Some(_), _) => format!("« {name} » est trop lourd (40 Mo au plus)."),
            (None, true) => format!("« {name} » est trop lourd (20 Mo au plus)."),
            (None, false) => {
                format!("« {name} » est trop lourd pour un fichier texte (400 Ko au plus).")
            }
        });
    }
    if *used + size > batch_cap {
        return Err(batch_too_heavy(
            &name,
            if image.is_some() {
                "les images"
            } else {
                "les PDF et textes"
            },
        ));
    }
    let mut bytes = head;
    bytes.reserve(size.saturating_sub(bytes.len() as u64) as usize);
    file.take(cap + 1 - bytes.len() as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| open_error(&name, &e))?;
    if bytes.len() as u64 > cap {
        return Err(format!("« {name} » est trop lourd."));
    }
    if let Some(kind) = image {
        if let Some((w, h)) = image_dimensions(kind, &bytes)
            && (w > MAX_READ_IMAGE_SIDE || h > MAX_READ_IMAGE_SIDE)
        {
            return Err(format!("« {name} » : image démesurée ({w} × {h} px)."));
        }
        *used += bytes.len() as u64;
        return Ok(AiAttachment {
            name,
            mime: image_mime(kind).to_string(),
            kind: AiAttachmentKind::Image,
            data: b64_encode(&bytes),
        });
    }
    if pdf {
        *used += bytes.len() as u64;
        return Ok(AiAttachment {
            name,
            mime: "application/pdf".into(),
            kind: AiAttachmentKind::Pdf,
            data: b64_encode(&bytes),
        });
    }
    match decode_text(&bytes) {
        Ok(text) if looks_like_svg(&text) => Err(format!(
            "« {name} » : les images SVG ne sont pas prises en charge."
        )),
        Ok(text) => {
            *used += bytes.len() as u64;
            Ok(AiAttachment {
                name,
                mime: "text/plain".into(),
                kind: AiAttachmentKind::Text,
                data: b64_encode(text.as_bytes()),
            })
        }
        Err(why) if why.starts_with("est trop long") => Err(format!("« {name} » {why}")),
        Err(_) => Err(format!(
            "« {name} » : type de fichier non pris en charge (images, PDF et textes seulement)."
        )),
    }
}

/// Document SVG (prologue XML ou `<svg` en tête) : refusé comme image.
fn looks_like_svg(text: &str) -> bool {
    let head: String = text
        .trim_start()
        .chars()
        .take(1024)
        .collect::<String>()
        .to_ascii_lowercase();
    head.starts_with("<svg")
        || ((head.starts_with("<?xml") || head.starts_with("<!doctype svg"))
            && head.contains("<svg"))
}

/// Lit les fichiers d'un dépôt ou d'un choix, dans l'ordre : les
/// [`MAX_ATTACHMENTS`] premiers lisibles, dans les plafonds cumulés du lot
/// (40 Mo d'images, 20 Mo de PDF et textes), les autres refusés.
pub fn read_paths(paths: &[std::path::PathBuf]) -> AiAttachmentPick {
    let mut pick = AiAttachmentPick::default();
    let mut budget = ReadBudget::default();
    for path in paths {
        let name = || {
            sanitize_name(
                &path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default(),
            )
        };
        if pick.attachments.len() >= MAX_ATTACHMENTS {
            pick.refused.push(AiAttachmentRefusal {
                name: name(),
                message: too_many(),
            });
            continue;
        }
        match read_path(path, &mut budget) {
            Ok(a) => pick.attachments.push(a),
            Err(message) => pick.refused.push(AiAttachmentRefusal {
                name: name(),
                message,
            }),
        }
    }
    pick
}

/// Images de test (en-têtes minimaux aux dimensions voulues).
#[cfg(any(test, feature = "test-hooks"))]
pub mod samples {
    /// PNG : signature + IHDR `w` × `h`.
    pub fn png(w: u32, h: u32) -> Vec<u8> {
        let mut d = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13];
        d.extend(b"IHDR");
        d.extend(w.to_be_bytes());
        d.extend(h.to_be_bytes());
        d.extend([8, 2, 0, 0, 0, 0, 0, 0, 0]);
        d
    }

    /// JPEG : SOI, APP0, SOF0 `w` × `h`, EOI.
    pub fn jpeg(w: u16, h: u16) -> Vec<u8> {
        let mut d = vec![0xFF, 0xD8, 0xFF, 0xE0, 0, 16];
        d.extend(b"JFIF\0\x01\x01\0\0\x01\0\x01\0\0");
        d.extend([0xFF, 0xC0, 0, 11, 8]);
        d.extend(h.to_be_bytes());
        d.extend(w.to_be_bytes());
        d.extend([1, 1, 0x11, 0, 0xFF, 0xD9]);
        d
    }

    /// GIF : en-tête et écran logique `w` × `h`.
    pub fn gif(w: u16, h: u16) -> Vec<u8> {
        let mut d = b"GIF89a".to_vec();
        d.extend(w.to_le_bytes());
        d.extend(h.to_le_bytes());
        d.extend([0, 0, 0, 0x3B]);
        d
    }

    fn riff(chunk: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut d = b"RIFF".to_vec();
        d.extend(((4 + 8 + data.len()) as u32).to_le_bytes());
        d.extend(b"WEBP");
        d.extend(chunk);
        d.extend((data.len() as u32).to_le_bytes());
        d.extend(data);
        d
    }

    /// WebP avec perte (`VP8 `).
    pub fn webp_vp8(w: u16, h: u16) -> Vec<u8> {
        let mut data = vec![0x10, 0x02, 0x00, 0x9D, 0x01, 0x2A];
        data.extend(w.to_le_bytes());
        data.extend(h.to_le_bytes());
        data.extend([0; 4]);
        riff(b"VP8 ", &data)
    }

    /// WebP sans perte (`VP8L`).
    pub fn webp_vp8l(w: u32, h: u32) -> Vec<u8> {
        let bits = (w - 1) | ((h - 1) << 14);
        let mut data = vec![0x2F];
        data.extend(bits.to_le_bytes());
        data.extend([0; 4]);
        riff(b"VP8L", &data)
    }

    /// WebP étendu (`VP8X`).
    pub fn webp_vp8x(w: u32, h: u32) -> Vec<u8> {
        let mut data = vec![0x10, 0, 0, 0];
        data.extend(&(w - 1).to_le_bytes()[..3]);
        data.extend(&(h - 1).to_le_bytes()[..3]);
        riff(b"VP8X", &data)
    }
}

#[cfg(test)]
mod tests {
    use super::samples::*;
    use super::*;

    fn att(name: &str, mime: &str, kind: AiAttachmentKind, data: &[u8]) -> AiAttachment {
        AiAttachment {
            name: name.into(),
            mime: mime.into(),
            kind,
            data: b64_encode(data),
        }
    }

    #[test]
    fn base64_round_trip_and_strictness() {
        for data in [
            &b""[..],
            b"f",
            b"fo",
            b"foo",
            b"foob",
            b"fooba",
            b"foobar",
            &[0, 255, 128, 7, 9],
        ] {
            assert_eq!(b64_decode(&b64_encode(data)).unwrap(), data);
        }
        assert_eq!(b64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(b64_encode(b"fo"), "Zm8=");
        // « Zm9= » et « Zg== » décodent les mêmes octets que « Zm8= » / « Zg== »
        // seulement si les bits de remplissage sont nuls.
        for bad in [
            "Zm8",
            "Zm9v YmFy",
            "Zm==Zm9v",
            "Zm8===",
            "Z===",
            "Zm9v\n",
            "Zm-_",
            "Zm9=",
            "Zh==",
        ] {
            assert!(b64_decode(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn dimensions_are_read_from_headers() {
        assert_eq!(
            image_dimensions(ImageKind::Png, &png(640, 480)),
            Some((640, 480))
        );
        assert_eq!(
            image_dimensions(ImageKind::Jpeg, &jpeg(1024, 768)),
            Some((1024, 768))
        );
        assert_eq!(image_dimensions(ImageKind::Gif, &gif(16, 9)), Some((16, 9)));
        assert_eq!(
            image_dimensions(ImageKind::Webp, &webp_vp8(300, 200)),
            Some((300, 200))
        );
        assert_eq!(
            image_dimensions(ImageKind::Webp, &webp_vp8l(9000, 3)),
            Some((9000, 3))
        );
        assert_eq!(
            image_dimensions(ImageKind::Webp, &webp_vp8x(30_000, 2)),
            Some((30_000, 2))
        );
        for (k, d) in [
            (ImageKind::Png, png(1, 1)),
            (ImageKind::Jpeg, jpeg(1, 1)),
            (ImageKind::Gif, gif(1, 1)),
            (ImageKind::Webp, webp_vp8(1, 1)),
        ] {
            assert_eq!(sniff_image(&d), Some(k));
        }
        // En-têtes tronqués ou sans SOF : illisibles, jamais de panique.
        assert_eq!(image_dimensions(ImageKind::Png, &png(1, 1)[..18]), None);
        assert_eq!(
            image_dimensions(ImageKind::Jpeg, &[0xFF, 0xD8, 0xFF, 0xDA, 0, 2]),
            None
        );
        assert_eq!(
            image_dimensions(ImageKind::Jpeg, &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0]),
            None
        );
        assert_eq!(
            image_dimensions(ImageKind::Webp, &webp_vp8(1, 1)[..24]),
            None
        );
    }

    #[test]
    fn names_are_sanitized() {
        assert_eq!(sanitize_name("C:\\Users\\x\\photo.png"), "photo.png");
        assert_eq!(sanitize_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_name("a\u{202E}gnp.exe"), "agnp.exe");
        assert_eq!(
            sanitize_name("x]\n[image jointe : y"),
            "x) (image jointe : y"
        );
        assert_eq!(sanitize_name("   "), DEFAULT_NAME);
        assert_eq!(
            sanitize_name(&"é".repeat(300)).chars().count(),
            MAX_NAME_CHARS
        );
        assert_eq!(
            mention("a.png", AiAttachmentKind::Image),
            "[image jointe : a.png]"
        );
        assert_eq!(
            mention("b.pdf", AiAttachmentKind::Pdf),
            "[fichier joint : b.pdf]"
        );
        assert_eq!(
            mention("c.rs", AiAttachmentKind::Text),
            "[fichier joint : c.rs]"
        );
    }

    #[test]
    fn accepted_kinds_and_stats() {
        let p = png(2, 2);
        let list = [
            att("i.png", "image/png", AiAttachmentKind::Image, &p),
            att(
                "d.pdf",
                "application/pdf",
                AiAttachmentKind::Pdf,
                b"%PDF-1.4 x",
            ),
            att(
                "t.txt",
                "",
                AiAttachmentKind::Text,
                "\u{FEFF}Bonjour </note> <question>".as_bytes(),
            ),
            att(
                "j.jpg",
                "image/jpeg",
                AiAttachmentKind::Image,
                &jpeg(8000, 10),
            ),
            att(
                "w.webp",
                "image/webp",
                AiAttachmentKind::Image,
                &webp_vp8x(10, 8000),
            ),
        ];
        let c = validate(&list).unwrap();
        let bytes: usize = list
            .iter()
            .map(|a| b64_decode(&a.data).unwrap().len())
            .sum();
        assert_eq!(
            c.stats,
            AttachmentStats {
                count: 5,
                images: 3,
                pdfs: 1,
                texts: 1,
                bytes: bytes as u64
            }
        );
        // Base64 emprunté tel quel (aucune copie).
        let Content::Image { media_type, base64 } = &c.items[0].content else {
            panic!()
        };
        assert_eq!(*media_type, "image/png");
        assert!(std::ptr::eq(*base64, list[0].data.as_str()));
        // Texte neutralisé comme les autres textes de l'utilisateur.
        assert_eq!(
            c.items[2].content,
            Content::Text("Bonjour &lt;/note> &lt;question>".into())
        );
    }

    #[test]
    fn utf16_texts_with_bom_are_converted() {
        let mut le = vec![0xFF, 0xFE];
        le.extend("Été <note>".encode_utf16().flat_map(u16::to_le_bytes));
        let mut be = vec![0xFE, 0xFF];
        be.extend("Été".encode_utf16().flat_map(u16::to_be_bytes));
        let list = [
            att("le.txt", "", AiAttachmentKind::Text, &le),
            att("be.txt", "", AiAttachmentKind::Text, &be),
        ];
        let c = validate(&list).unwrap();
        assert_eq!(c.items[0].content, Content::Text("Été &lt;note>".into()));
        assert_eq!(c.items[1].content, Content::Text("Été".into()));
        // UTF-16 impair ou surrogate isolé : refus.
        assert!(
            validate(&[att(
                "x.txt",
                "",
                AiAttachmentKind::Text,
                &[0xFF, 0xFE, 0x41]
            )])
            .is_err()
        );
        assert!(
            validate(&[att(
                "x.txt",
                "",
                AiAttachmentKind::Text,
                &[0xFF, 0xFE, 0x00, 0xD8]
            )])
            .is_err()
        );
    }

    #[test]
    fn refusals() {
        let png = || att("i.png", "image/png", AiAttachmentKind::Image, &png(4, 4));
        let many: Vec<_> = (0..6).map(|_| png()).collect();
        assert_eq!(validate(&many).unwrap_err(), too_many());
        let big = att(
            "g.pdf",
            "application/pdf",
            AiAttachmentKind::Pdf,
            &vec![b'%'; MAX_TOTAL_BYTES + 1],
        );
        assert_eq!(validate(&[big]).unwrap_err(), too_heavy());
        let mut half = b"%PDF-".to_vec();
        half.resize(MAX_TOTAL_BYTES / 2 + 1, b'a');
        let two = [
            att("a.pdf", "application/pdf", AiAttachmentKind::Pdf, &half),
            att("b.pdf", "application/pdf", AiAttachmentKind::Pdf, &half),
        ];
        assert_eq!(validate(&two).unwrap_err(), too_heavy());
        // PNG déguisé : un exécutable (MZ) ou un PDF annoncé image/png.
        let exe = att(
            "photo.png",
            "image/png",
            AiAttachmentKind::Image,
            b"MZ\x90\0\x03\0\0\0",
        );
        assert!(
            validate(&[exe])
                .unwrap_err()
                .contains("n'est pas une image")
        );
        let pdf_as_png = att(
            "photo.png",
            "image/png",
            AiAttachmentKind::Image,
            b"%PDF-1.4",
        );
        assert!(validate(&[pdf_as_png]).is_err());
        // Signature JPEG annoncée PNG : refus (type annoncé faux).
        let jpeg_as_png = att("p.png", "image/png", AiAttachmentKind::Image, &jpeg(2, 2));
        assert!(
            validate(&[jpeg_as_png])
                .unwrap_err()
                .contains("ne correspond pas")
        );
        // SVG annoncé image : pas de signature.
        let svg = att(
            "x.svg",
            "image/svg+xml",
            AiAttachmentKind::Image,
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
        );
        assert!(validate(&[svg]).is_err());
        let bmp = {
            let mut b = b"BM".to_vec();
            b.extend([0u8; 12]);
            b.extend(40u32.to_le_bytes());
            b.extend([0u8; 10]);
            att("b.bmp", "image/bmp", AiAttachmentKind::Image, &b)
        };
        assert!(validate(&[bmp]).unwrap_err().contains("BMP ou AVIF"));
        // Image trop grande en pixels, trop lourde, dimensions illisibles.
        let huge = att(
            "h.png",
            "image/png",
            AiAttachmentKind::Image,
            &super::samples::png(8001, 10),
        );
        assert_eq!(
            validate(&[huge]).unwrap_err(),
            "« h.png » : image trop grande (8001 × 10 px ; 8 000 px de côté au plus)."
        );
        let tall = att(
            "t.gif",
            "image/gif",
            AiAttachmentKind::Image,
            &gif(10, 9000),
        );
        assert!(validate(&[tall]).unwrap_err().contains("trop grande"));
        let mut heavy = super::samples::png(10, 10);
        heavy.resize(MAX_IMAGE_BYTES + 1, 0);
        assert!(
            validate(&[att("l.png", "image/png", AiAttachmentKind::Image, &heavy)])
                .unwrap_err()
                .contains("trop lourde")
        );
        let nosof = att(
            "n.jpg",
            "image/jpeg",
            AiAttachmentKind::Image,
            &[0xFF, 0xD8, 0xFF, 0xDA, 0, 2, 0, 0],
        );
        assert!(validate(&[nosof]).unwrap_err().contains("illisibles"));
        let zero = att(
            "z.png",
            "image/png",
            AiAttachmentKind::Image,
            &super::samples::png(0, 10),
        );
        assert!(validate(&[zero]).is_err());
        let not_pdf = att(
            "d.pdf",
            "application/pdf",
            AiAttachmentKind::Pdf,
            b"PK\x03\x04",
        );
        assert!(
            validate(&[not_pdf])
                .unwrap_err()
                .contains("n'est pas un PDF")
        );
        let latin1 = att("t.txt", "text/plain", AiAttachmentKind::Text, b"caf\xE9");
        assert!(validate(&[latin1]).unwrap_err().contains("UTF-8"));
        let bin = att("t.txt", "text/plain", AiAttachmentKind::Text, b"a\0b");
        assert!(validate(&[bin]).is_err());
        let long = att(
            "t.txt",
            "text/plain",
            AiAttachmentKind::Text,
            "é".repeat(MAX_TEXT_CHARS + 1).as_bytes(),
        );
        assert!(validate(&[long]).unwrap_err().contains("100 000"));
        let bad64 = AiAttachment {
            name: "x".into(),
            mime: "image/png".into(),
            kind: AiAttachmentKind::Image,
            data: "@@@@".into(),
        };
        assert!(validate(&[bad64]).unwrap_err().contains("illisible"));
        let empty = att("v.txt", "", AiAttachmentKind::Text, b"");
        assert!(validate(&[empty]).unwrap_err().contains("vide"));
        // Le nom cité est assaini.
        let evil = att(
            "C:\\x\\a\u{202E}b.png",
            "image/png",
            AiAttachmentKind::Image,
            b"xx",
        );
        assert!(validate(&[evil]).unwrap_err().starts_with("« ab.png »"));
    }

    #[test]
    fn stdin_line_is_the_verified_stream_json_format() {
        let p = png(2, 2);
        let list = [
            att("i.png", "image/png", AiAttachmentKind::Image, &p),
            att(
                "d.pdf",
                "application/pdf",
                AiAttachmentKind::Pdf,
                b"%PDF-1.4",
            ),
            att("n.txt", "", AiAttachmentKind::Text, b"La ville est Lyon."),
        ];
        let c = validate(&list).unwrap();
        let line = user_message_line("<question>\nQuoi ?\n</question>\n", &c.items);
        assert!(
            line.ends_with('\n') && !line[..line.len() - 1].contains('\n'),
            "une seule ligne"
        );
        let v: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "type": "user",
                "message": { "role": "user", "content": [
                    { "type": "text", "text": "<question>\nQuoi ?\n</question>\n" },
                    { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64_encode(&p) } },
                    { "type": "document", "source": { "type": "base64", "media_type": "application/pdf", "data": "JVBERi0xLjQ=" }, "title": "d.pdf" },
                    { "type": "document", "source": { "type": "text", "media_type": "text/plain", "data": "La ville est Lyon." }, "title": "n.txt" },
                ] },
                "parent_tool_use_id": null,
            })
        );
        // Ordre des clés de la ligne vérifiée au lot 0b.
        assert!(
            line.starts_with(
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\""
            ),
            "{line}"
        );
        assert!(line.ends_with(",\"parent_tool_use_id\":null}\n"), "{line}");
        // Sans pièce : le seul bloc texte.
        let v: serde_json::Value =
            serde_json::from_str(&user_message_line("Bonjour", &[])).unwrap();
        assert_eq!(
            v["message"]["content"],
            serde_json::json!([{ "type": "text", "text": "Bonjour" }])
        );
    }

    fn tempfile_dir() -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("note-attach-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn files_are_read_by_signature() {
        let dir = tempfile_dir();
        let w = |n: &str, b: &[u8]| {
            let p = dir.join(n);
            std::fs::write(&p, b).unwrap();
            p
        };
        let mut utf16 = vec![0xFF, 0xFE];
        utf16.extend("Bonjour".encode_utf16().flat_map(u16::to_le_bytes));
        let paths = vec![
            w("photo.jpg", &png(10, 10)),
            w("doc.bin", b"%PDF-1.7 ..."),
            w("code.rs", "\u{FEFF}fn main() {}".as_bytes()),
            w("dessin.svg", b"<svg/>"),
            w("dessin.txt", b"<?xml version=\"1.0\"?>\n<svg xmlns=\"x\"/>"),
            w("prog.exe", b"MZ\x90\0\x03\0\0\0\xFF\xFE"),
            w("vide.txt", b""),
            dir.clone(),
        ];
        let pick = read_paths(&paths);
        let got: Vec<(&str, &str, AiAttachmentKind)> = pick
            .attachments
            .iter()
            .map(|a| (a.name.as_str(), a.mime.as_str(), a.kind))
            .collect();
        assert_eq!(
            got,
            [
                ("photo.jpg", "image/png", AiAttachmentKind::Image),
                ("doc.bin", "application/pdf", AiAttachmentKind::Pdf),
                ("code.rs", "text/plain", AiAttachmentKind::Text),
            ]
        );
        assert_eq!(
            b64_decode(&pick.attachments[2].data).unwrap(),
            b"fn main() {}"
        );
        let refused: Vec<&str> = pick.refused.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(refused.len(), 5, "{:?}", pick.refused);
        assert_eq!(
            &refused[..4],
            ["dessin.svg", "dessin.txt", "prog.exe", "vide.txt"]
        );
        assert!(pick.refused[0].message.contains("SVG") && pick.refused[1].message.contains("SVG"));
        assert!(pick.refused[2].message.contains("non pris en charge"));
        // UTF-16 avec BOM : converti en UTF-8.
        let pick = read_paths(&[w("u16.txt", &utf16)]);
        assert_eq!(b64_decode(&pick.attachments[0].data).unwrap(), b"Bonjour");
        // Plus de 5 fichiers : les suivants refusés.
        let six: Vec<_> = (0..6).map(|i| w(&format!("n{i}.txt"), b"x")).collect();
        let pick = read_paths(&six);
        assert_eq!((pick.attachments.len(), pick.refused.len()), (5, 1));
        assert_eq!(pick.refused[0].message, too_many());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Fichier de `len` octets commençant par `head` (creux : rien n'est écrit).
    fn sized(path: &Path, head: &[u8], len: u64) -> std::path::PathBuf {
        let f = std::fs::File::create(path).unwrap();
        f.set_len(len).unwrap();
        drop(f);
        let mut f = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        std::io::Write::write_all(&mut f, head).unwrap();
        path.to_path_buf()
    }

    #[test]
    fn read_caps_are_checked_before_reading() {
        let dir = tempfile_dir();
        let p = png(100, 100);
        // Image de plus de 40 Mo, texte de plus de 400 Ko, PDF de plus de 20 Mo.
        let paths = [
            sized(&dir.join("enorme.png"), &p, MAX_READ_IMAGE_BYTES + 1),
            sized(&dir.join("gros.log"), b"ligne\n", MAX_READ_TEXT_BYTES + 1),
            sized(&dir.join("gros.pdf"), b"%PDF-1.7", MAX_READ_BYTES + 1),
        ];
        let pick = read_paths(&paths);
        assert!(pick.attachments.is_empty());
        let msgs: Vec<&str> = pick.refused.iter().map(|r| r.message.as_str()).collect();
        assert_eq!(
            msgs,
            [
                "« enorme.png » est trop lourd.",
                "« gros.log » est trop lourd pour un fichier texte (400 Ko au plus).",
                "« gros.pdf » est trop lourd (20 Mo au plus)."
            ]
        );
        // Cumul du lot : 30 Mo + 15 Mo d'images, 12 Mo + 12 Mo de PDF.
        let paths = [
            sized(&dir.join("a.png"), &p, 30 * 1024 * 1024),
            sized(&dir.join("b.png"), &p, 15 * 1024 * 1024),
            sized(&dir.join("a.pdf"), b"%PDF-1.7", 12 * 1024 * 1024),
            sized(&dir.join("b.pdf"), b"%PDF-1.7", 12 * 1024 * 1024),
            sized(&dir.join("c.png"), &p, 1024),
        ];
        let pick = read_paths(&paths);
        let ok: Vec<&str> = pick.attachments.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(ok, ["a.png", "a.pdf", "c.png"]);
        let refused: Vec<(&str, &str)> = pick
            .refused
            .iter()
            .map(|r| (r.name.as_str(), r.message.as_str()))
            .collect();
        assert_eq!(
            refused,
            [
                (
                    "b.png",
                    "« b.png » : les images de ce dépôt dépassent la limite ; joignez-le séparément."
                ),
                (
                    "b.pdf",
                    "« b.pdf » : les PDF et textes de ce dépôt dépassent la limite ; joignez-le séparément."
                ),
            ]
        );
        // Dimensions démesurées annoncées : refus sans passer par le front.
        let pick = read_paths(&[
            sized(&dir.join("geant.png"), &png(30_000, 10), 64),
            sized(&dir.join("ok.png"), &png(8_001, 10), 64),
        ]);
        assert_eq!(pick.attachments.len(), 1, "8 001 px : lu (le front réduit)");
        assert_eq!(
            pick.refused[0].message,
            "« geant.png » : image démesurée (30000 × 10 px)."
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn locked_file_has_a_precise_message() {
        use std::os::windows::fs::OpenOptionsExt as _;
        let dir = tempfile_dir();
        let path = dir.join("verrou.txt");
        std::fs::write(&path, b"x").unwrap();
        // Ouvert sans partage : toute autre ouverture échoue (violation de partage).
        let hold = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        let pick = read_paths(std::slice::from_ref(&path));
        assert_eq!(
            pick.refused[0].message,
            "« verrou.txt » est verrouillé par une autre application : fermez-la puis réessayez."
        );
        drop(hold);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
