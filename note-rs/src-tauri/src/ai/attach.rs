//! Pièces jointes du panneau Assistant (images, PDF, textes) : contrôle des
//! pièces reçues du front, lecture des fichiers déposés ou choisis, ligne
//! `stream-json` écrite sur l'entrée standard du CLI.
//!
//! - **Défense en profondeur** (le front valide aussi) : 5 pièces au plus,
//!   20 Mo décodés au total ; image reconnue par sa **signature** (PNG, JPEG,
//!   GIF, WebP ; le type annoncé doit correspondre), PDF par `%PDF-`, texte en
//!   UTF-8 valide (100 000 caractères au plus, neutralisé comme les autres
//!   textes : [`escape_content`]) ; noms assainis.
//! - **Jamais de chemin venant du front** : les fichiers lus ici viennent d'un
//!   dépôt de l'Explorateur (`dropId`, `drops.rs`) ou de la boîte de dialogue
//!   native ouverte par Rust.
//! - Rien sur disque ; le journal ne garde que des nombres ([`AttachmentStats`]).
//! - L'IA reste **sans outil** : images et PDF partent en blocs `image` /
//!   `document` base64 dans le message, jamais un chemin à lire.

use std::io::Read as _;
use std::path::Path;

use note_core::paste::{ImageKind, sniff_image};
use serde::{Deserialize, Serialize};

use super::prompt::escape_content;
use crate::dto::{AiAttachment, AiAttachmentKind, AiAttachmentPick, AiAttachmentRef, AiAttachmentRefusal};

/// Pièces jointes par question, au plus.
pub const MAX_ATTACHMENTS: usize = 5;
/// Octets (décodés) de toutes les pièces d'une question, au plus.
pub const MAX_TOTAL_BYTES: usize = 20 * 1024 * 1024;
/// Caractères d'un fichier texte, au plus.
pub const MAX_TEXT_CHARS: usize = 100_000;
/// Caractères d'un nom (assaini).
pub const MAX_NAME_CHARS: usize = 120;
/// Lecture d'une image déposée ou choisie : au-delà, refus (en deçà, le front
/// la réduit avant l'envoi, qui reste borné à [`MAX_TOTAL_BYTES`]).
pub const MAX_READ_IMAGE_BYTES: u64 = 40 * 1024 * 1024;
/// Lecture d'un PDF ou d'un texte déposé ou choisi.
pub const MAX_READ_BYTES: u64 = MAX_TOTAL_BYTES as u64;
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
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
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

/// Décode du base64 standard **strict** : longueur multiple de 4, `=`
/// seulement en fin (au plus deux), aucun espace ni autre caractère.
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
    if out.is_empty() { DEFAULT_NAME.to_string() } else { out }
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

/// Contenu contrôlé, prêt à partir.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Content {
    /// Image : type lu dans la signature, base64 réencodé depuis les octets.
    Image { media_type: &'static str, base64: String },
    /// PDF : base64 réencodé.
    Pdf { base64: String },
    /// Texte neutralisé.
    Text(String),
}

/// Pièce contrôlée.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Checked {
    /// Nom assaini.
    pub name: String,
    pub kind: AiAttachmentKind,
    pub content: Content,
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
pub struct CheckedAttachments {
    pub items: Vec<Checked>,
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
pub fn validate(list: &[AiAttachment]) -> Result<CheckedAttachments, String> {
    if list.len() > MAX_ATTACHMENTS {
        return Err(too_many());
    }
    // Borne avant tout décodage : rien de plus de 20 Mo n'est décodé.
    let upper: usize = list.iter().map(|a| b64_decoded_upper_bound(a.data.len())).sum();
    if upper > MAX_TOTAL_BYTES + 2 * list.len() {
        return Err(too_heavy());
    }
    let mut out = CheckedAttachments::default();
    for a in list {
        let name = sanitize_name(&a.name);
        let bytes = b64_decode(&a.data).ok_or_else(|| format!("« {name} » : contenu illisible."))?;
        if bytes.is_empty() {
            return Err(format!("« {name} » est vide."));
        }
        out.stats.bytes += bytes.len() as u64;
        if out.stats.bytes > MAX_TOTAL_BYTES as u64 {
            return Err(too_heavy());
        }
        let content = match a.kind {
            AiAttachmentKind::Image => {
                let media_type = match sniff_image(&bytes) {
                    Some(k @ (ImageKind::Png | ImageKind::Jpeg | ImageKind::Gif | ImageKind::Webp)) => image_mime(k),
                    Some(ImageKind::Bmp | ImageKind::Avif) => {
                        return Err(format!("« {name} » : image BMP ou AVIF à convertir avant l'envoi (PNG, JPEG, GIF ou WebP)."));
                    }
                    None => return Err(format!("« {name} » n'est pas une image PNG, JPEG, GIF ou WebP.")),
                };
                if !a.mime.eq_ignore_ascii_case(media_type) {
                    return Err(format!("« {name} » : le contenu ({media_type}) ne correspond pas au type annoncé."));
                }
                out.stats.images += 1;
                Content::Image { media_type, base64: b64_encode(&bytes) }
            }
            AiAttachmentKind::Pdf => {
                if !bytes.starts_with(b"%PDF-") {
                    return Err(format!("« {name} » n'est pas un PDF."));
                }
                if !a.mime.eq_ignore_ascii_case("application/pdf") {
                    return Err(format!("« {name} » : le contenu (PDF) ne correspond pas au type annoncé."));
                }
                out.stats.pdfs += 1;
                Content::Pdf { base64: b64_encode(&bytes) }
            }
            AiAttachmentKind::Text => {
                let text = decode_text(&bytes).map_err(|why| format!("« {name} » {why}"))?;
                out.stats.texts += 1;
                Content::Text(escape_content(text))
            }
        };
        out.items.push(Checked { name, kind: a.kind, content });
    }
    out.stats.count = out.items.len();
    Ok(out)
}

/// Texte UTF-8 (BOM retiré), sans NUL, dans le plafond de caractères.
/// `Err` : fin de phrase (« n'est pas un texte UTF-8. »…).
fn decode_text(bytes: &[u8]) -> Result<&str, &'static str> {
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    let text = std::str::from_utf8(bytes).map_err(|_| "n'est pas un texte UTF-8 (images, PDF et textes seulement).")?;
    if text.contains('\0') {
        return Err("n'est pas un texte (contenu binaire).");
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err("est trop long (100 000 caractères au plus).");
    }
    Ok(text)
}

// ------------------------------------------------------------ ligne stdin

/// Ligne `stream-json` (`--input-format stream-json`) d'un message de
/// l'utilisateur : bloc `text` (le message construit par `prompt.rs`), puis
/// une pièce par bloc (`image` base64, `document` PDF base64, `document`
/// texte), terminée par `\n`. Format vérifié avec le CLI 2.1.339.
pub fn user_message_line(text: &str, attachments: &[Checked]) -> String {
    use serde_json::{Value, json};
    let mut content: Vec<Value> = vec![json!({ "type": "text", "text": text })];
    for a in attachments {
        content.push(match &a.content {
            Content::Image { media_type, base64 } => {
                json!({ "type": "image", "source": { "type": "base64", "media_type": media_type, "data": base64 } })
            }
            Content::Pdf { base64 } => json!({
                "type": "document",
                "source": { "type": "base64", "media_type": "application/pdf", "data": base64 },
                "title": a.name,
            }),
            Content::Text(t) => json!({
                "type": "document",
                "source": { "type": "text", "media_type": "text/plain", "data": t },
                "title": a.name,
            }),
        });
    }
    let msg = json!({
        "type": "user",
        "message": { "role": "user", "content": content },
        "parent_tool_use_id": null,
    });
    let mut line = msg.to_string();
    line.push('\n');
    line
}

// ------------------------------------------------- fichiers déposés / choisis

/// Lit un fichier déposé depuis l'Explorateur ou choisi par « Joindre » et
/// le renvoie prêt à joindre. `Err` : message français (le nom y figure).
/// Les images BMP / AVIF sont acceptées ici (le front les ré-encode) ; SVG
/// et types inconnus refusés.
pub fn read_path(path: &Path) -> Result<AiAttachment, String> {
    let name = sanitize_name(&path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
    let meta = std::fs::metadata(path).map_err(|_| format!("« {name} » est introuvable ou illisible."))?;
    if !meta.is_file() {
        return Err(format!("« {name} » n'est pas un fichier."));
    }
    let is_svg_ext = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("svg") || e.eq_ignore_ascii_case("svgz"));
    if is_svg_ext {
        return Err(format!("« {name} » : les images SVG ne sont pas prises en charge."));
    }
    if meta.len() > MAX_READ_IMAGE_BYTES {
        return Err(format!("« {name} » est trop lourd."));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    std::fs::File::open(path)
        .and_then(|f| f.take(MAX_READ_IMAGE_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|_| format!("« {name} » est introuvable ou illisible."))?;
    if bytes.is_empty() {
        return Err(format!("« {name} » est vide."));
    }
    if bytes.len() as u64 > MAX_READ_IMAGE_BYTES {
        return Err(format!("« {name} » est trop lourd."));
    }
    if let Some(kind) = sniff_image(&bytes) {
        return Ok(AiAttachment { name, mime: image_mime(kind).to_string(), kind: AiAttachmentKind::Image, data: b64_encode(&bytes) });
    }
    if bytes.len() as u64 > MAX_READ_BYTES {
        return Err(format!("« {name} » est trop lourd (20 Mo au plus)."));
    }
    if bytes.starts_with(b"%PDF-") {
        return Ok(AiAttachment { name, mime: "application/pdf".into(), kind: AiAttachmentKind::Pdf, data: b64_encode(&bytes) });
    }
    match decode_text(&bytes) {
        Ok(text) if looks_like_svg(text) => Err(format!("« {name} » : les images SVG ne sont pas prises en charge.")),
        Ok(text) => Ok(AiAttachment { name, mime: "text/plain".into(), kind: AiAttachmentKind::Text, data: b64_encode(text.as_bytes()) }),
        Err(why) if why.starts_with("est trop long") => Err(format!("« {name} » {why}")),
        Err(_) => Err(format!("« {name} » : type de fichier non pris en charge (images, PDF et textes seulement).")),
    }
}

/// Document SVG (prologue XML ou `<svg` en tête) : refusé comme image.
fn looks_like_svg(text: &str) -> bool {
    let head: String = text.trim_start().chars().take(1024).collect::<String>().to_ascii_lowercase();
    head.starts_with("<svg") || ((head.starts_with("<?xml") || head.starts_with("<!doctype svg")) && head.contains("<svg"))
}

/// Lit les fichiers d'un dépôt ou d'un choix, dans l'ordre : les
/// [`MAX_ATTACHMENTS`] premiers lisibles, les autres refusés.
pub fn read_paths(paths: &[std::path::PathBuf]) -> AiAttachmentPick {
    let mut pick = AiAttachmentPick::default();
    for path in paths {
        let name = || sanitize_name(&path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
        if pick.attachments.len() >= MAX_ATTACHMENTS {
            pick.refused.push(AiAttachmentRefusal { name: name(), message: too_many() });
            continue;
        }
        match read_path(path) {
            Ok(a) => pick.attachments.push(a),
            Err(message) => pick.refused.push(AiAttachmentRefusal { name: name(), message }),
        }
    }
    pick
}

#[cfg(test)]
mod tests {
    use super::*;

    pub const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13];

    fn att(name: &str, mime: &str, kind: AiAttachmentKind, data: &[u8]) -> AiAttachment {
        AiAttachment { name: name.into(), mime: mime.into(), kind, data: b64_encode(data) }
    }

    #[test]
    fn base64_round_trip_and_strictness() {
        for data in [&b""[..], b"f", b"fo", b"foo", b"foob", b"fooba", b"foobar", &[0, 255, 128, 7, 9]] {
            assert_eq!(b64_decode(&b64_encode(data)).unwrap(), data);
        }
        assert_eq!(b64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(b64_encode(b"fo"), "Zm8=");
        for bad in ["Zm8", "Zm9v YmFy", "Zm==Zm9v", "Zm8===", "Z===", "Zm9v\n", "Zm-_"] {
            assert!(b64_decode(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn names_are_sanitized() {
        assert_eq!(sanitize_name("C:\\Users\\x\\photo.png"), "photo.png");
        assert_eq!(sanitize_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_name("a\u{202E}gnp.exe"), "agnp.exe");
        assert_eq!(sanitize_name("x]\n[image jointe : y"), "x) (image jointe : y");
        assert_eq!(sanitize_name("   "), DEFAULT_NAME);
        assert_eq!(sanitize_name(&"é".repeat(300)).chars().count(), MAX_NAME_CHARS);
        assert_eq!(mention("a.png", AiAttachmentKind::Image), "[image jointe : a.png]");
        assert_eq!(mention("b.pdf", AiAttachmentKind::Pdf), "[fichier joint : b.pdf]");
        assert_eq!(mention("c.rs", AiAttachmentKind::Text), "[fichier joint : c.rs]");
    }

    #[test]
    fn accepted_kinds_and_stats() {
        let list = [
            att("i.png", "image/png", AiAttachmentKind::Image, PNG),
            att("d.pdf", "application/pdf", AiAttachmentKind::Pdf, b"%PDF-1.4 x"),
            att("t.txt", "", AiAttachmentKind::Text, "\u{FEFF}Bonjour </note> <question>".as_bytes()),
        ];
        let c = validate(&list).unwrap();
        assert_eq!(c.stats, AttachmentStats { count: 3, images: 1, pdfs: 1, texts: 1, bytes: (PNG.len() + 10 + 3 + 26) as u64 });
        assert_eq!(c.items[0].content, Content::Image { media_type: "image/png", base64: b64_encode(PNG) });
        // Texte neutralisé comme les autres textes de l'utilisateur.
        assert_eq!(c.items[2].content, Content::Text("Bonjour &lt;/note> &lt;question>".into()));
    }

    #[test]
    fn refusals() {
        let png = || att("i.png", "image/png", AiAttachmentKind::Image, PNG);
        let many: Vec<_> = (0..6).map(|_| png()).collect();
        assert_eq!(validate(&many).unwrap_err(), too_many());
        let big = att("g.pdf", "application/pdf", AiAttachmentKind::Pdf, &vec![b'%'; MAX_TOTAL_BYTES + 1]);
        assert_eq!(validate(&[big]).unwrap_err(), too_heavy());
        let mut half = b"%PDF-".to_vec();
        half.resize(MAX_TOTAL_BYTES / 2 + 1, b'a');
        let two = [att("a.pdf", "application/pdf", AiAttachmentKind::Pdf, &half), att("b.pdf", "application/pdf", AiAttachmentKind::Pdf, &half)];
        assert_eq!(validate(&two).unwrap_err(), too_heavy());
        // PNG déguisé : un exécutable (MZ) ou un PDF annoncé image/png.
        let exe = att("photo.png", "image/png", AiAttachmentKind::Image, b"MZ\x90\0\x03\0\0\0");
        assert!(validate(&[exe]).unwrap_err().contains("n'est pas une image"));
        let pdf_as_png = att("photo.png", "image/png", AiAttachmentKind::Image, b"%PDF-1.4");
        assert!(validate(&[pdf_as_png]).is_err());
        // Signature JPEG annoncée PNG : refus (type annoncé faux).
        let jpeg_as_png = att("p.png", "image/png", AiAttachmentKind::Image, &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0]);
        assert!(validate(&[jpeg_as_png]).unwrap_err().contains("ne correspond pas"));
        // SVG annoncé image : pas de signature.
        let svg = att("x.svg", "image/svg+xml", AiAttachmentKind::Image, b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
        assert!(validate(&[svg]).is_err());
        let bmp = {
            let mut b = b"BM".to_vec();
            b.extend([0u8; 12]);
            b.extend(40u32.to_le_bytes());
            b.extend([0u8; 10]);
            att("b.bmp", "image/bmp", AiAttachmentKind::Image, &b)
        };
        assert!(validate(&[bmp]).unwrap_err().contains("BMP ou AVIF"));
        let not_pdf = att("d.pdf", "application/pdf", AiAttachmentKind::Pdf, b"PK\x03\x04");
        assert!(validate(&[not_pdf]).unwrap_err().contains("n'est pas un PDF"));
        let latin1 = att("t.txt", "text/plain", AiAttachmentKind::Text, b"caf\xE9");
        assert!(validate(&[latin1]).unwrap_err().contains("UTF-8"));
        let bin = att("t.txt", "text/plain", AiAttachmentKind::Text, b"a\0b");
        assert!(validate(&[bin]).is_err());
        let long = att("t.txt", "text/plain", AiAttachmentKind::Text, "é".repeat(MAX_TEXT_CHARS + 1).as_bytes());
        assert!(validate(&[long]).unwrap_err().contains("100 000"));
        let bad64 = AiAttachment { name: "x".into(), mime: "image/png".into(), kind: AiAttachmentKind::Image, data: "@@@@".into() };
        assert!(validate(&[bad64]).unwrap_err().contains("illisible"));
        let empty = att("v.txt", "", AiAttachmentKind::Text, b"");
        assert!(validate(&[empty]).unwrap_err().contains("vide"));
        // Le nom cité est assaini.
        let evil = att("C:\\x\\a\u{202E}b.png", "image/png", AiAttachmentKind::Image, b"xx");
        assert!(validate(&[evil]).unwrap_err().starts_with("« ab.png »"));
    }

    #[test]
    fn stdin_line_is_the_verified_stream_json_format() {
        let c = validate(&[
            att("i.png", "image/png", AiAttachmentKind::Image, PNG),
            att("d.pdf", "application/pdf", AiAttachmentKind::Pdf, b"%PDF-1.4"),
            att("n.txt", "", AiAttachmentKind::Text, b"La ville est Lyon."),
        ])
        .unwrap();
        let line = user_message_line("<question>\nQuoi ?\n</question>\n", &c.items);
        assert!(line.ends_with('\n') && !line[..line.len() - 1].contains('\n'), "une seule ligne");
        let v: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["type"], "user");
        assert_eq!(v["parent_tool_use_id"], serde_json::Value::Null);
        assert_eq!(v["message"]["role"], "user");
        let content = v["message"]["content"].as_array().unwrap();
        assert_eq!(content.len(), 4);
        assert_eq!(content[0], serde_json::json!({ "type": "text", "text": "<question>\nQuoi ?\n</question>\n" }));
        assert_eq!(
            content[1],
            serde_json::json!({ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64_encode(PNG) } })
        );
        assert_eq!(
            content[2],
            serde_json::json!({ "type": "document", "source": { "type": "base64", "media_type": "application/pdf", "data": "JVBERi0xLjQ=" }, "title": "d.pdf" })
        );
        assert_eq!(
            content[3],
            serde_json::json!({ "type": "document", "source": { "type": "text", "media_type": "text/plain", "data": "La ville est Lyon." }, "title": "n.txt" })
        );
        // Sans pièce : le seul bloc texte.
        let v: serde_json::Value = serde_json::from_str(&user_message_line("Bonjour", &[])).unwrap();
        assert_eq!(v["message"]["content"], serde_json::json!([{ "type": "text", "text": "Bonjour" }]));
    }

    #[test]
    fn files_are_read_by_signature() {
        let dir = tempfile_dir();
        let w = |n: &str, b: &[u8]| {
            let p = dir.join(n);
            std::fs::write(&p, b).unwrap();
            p
        };
        let paths = vec![
            w("photo.jpg", PNG),
            w("doc.bin", b"%PDF-1.7 ..."),
            w("code.rs", "\u{FEFF}fn main() {}".as_bytes()),
            w("dessin.svg", b"<svg/>"),
            w("dessin.txt", b"<?xml version=\"1.0\"?>\n<svg xmlns=\"x\"/>"),
            w("prog.exe", b"MZ\x90\0\x03\0\0\0\xFF\xFE"),
            w("vide.txt", b""),
            dir.clone(),
        ];
        let pick = read_paths(&paths);
        let got: Vec<(&str, &str, AiAttachmentKind)> = pick.attachments.iter().map(|a| (a.name.as_str(), a.mime.as_str(), a.kind)).collect();
        assert_eq!(
            got,
            [
                ("photo.jpg", "image/png", AiAttachmentKind::Image),
                ("doc.bin", "application/pdf", AiAttachmentKind::Pdf),
                ("code.rs", "text/plain", AiAttachmentKind::Text),
            ]
        );
        assert_eq!(b64_decode(&pick.attachments[2].data).unwrap(), b"fn main() {}");
        let refused: Vec<&str> = pick.refused.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(refused.len(), 5, "{:?}", pick.refused);
        assert_eq!(&refused[..4], ["dessin.svg", "dessin.txt", "prog.exe", "vide.txt"]);
        assert!(pick.refused[0].message.contains("SVG") && pick.refused[1].message.contains("SVG"));
        assert!(pick.refused[2].message.contains("non pris en charge"));
        // Plus de 5 fichiers : les suivants refusés.
        let six: Vec<_> = (0..6).map(|i| w(&format!("n{i}.txt"), b"x")).collect();
        let pick = read_paths(&six);
        assert_eq!((pick.attachments.len(), pick.refused.len()), (5, 1));
        assert_eq!(pick.refused[0].message, too_many());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn tempfile_dir() -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("note-attach-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
}
