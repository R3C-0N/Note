//! Liens entre pages : analyse (`[[Titre]]`, `[[Titre|alias]]`, `[[Dossier/Titre]]`,
//! `[[Titre#ancre]]`, `[texte](chemin/relatif.md)`, `[texte](piece.pdf)`,
//! `![texte](image.png)`), résolution et réécriture.
//!
//! Le contenu des blocs de code (```` ``` ```` / `~~~`) et du code inline est ignoré.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::model::{AttachmentMeta, PageMeta};

/// Syntaxe du lien.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LinkKind {
    /// `[[...]]`
    Wiki,
    /// `[texte](chemin.md)`
    Markdown,
    /// `[texte](chemin)` ou `![texte](chemin)` vers une pièce jointe (destination
    /// ni externe ni `.md`). Le `!` d'une image reste hors de la plage du lien.
    Attachment,
}

/// Lien sortant d'une page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageLink {
    /// Texte exact du lien dans le contenu (ex. `[[Titre|alias]]`).
    pub raw: String,
    pub kind: LinkKind,
    /// Cible écrite, sans ancre ni alias (URL-décodée pour un lien Markdown).
    pub target_text: String,
    /// Alias wiki, ou texte d'un lien Markdown.
    pub alias: Option<String>,
    /// Ancre (`#...`), sans le `#`.
    pub anchor: Option<String>,
    /// Page (ou pièce jointe, pour [`LinkKind::Attachment`]) cible résolue ;
    /// `None` = lien non résolu.
    pub target: Option<Uuid>,
    /// Plage en octets UTF-8 dans le contenu.
    pub start: usize,
    pub end: usize,
    /// Même plage en unités UTF-16 (indices JavaScript).
    pub start_utf16: usize,
    pub end_utf16: usize,
}

/// Lien entrant ("Linked from").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    /// Page qui contient le lien.
    pub source: PageMeta,
    /// Ligne contenant le lien (raccourcie autour du lien si longue).
    pub context: String,
    pub link: PageLink,
}

// ------------------------------------------------------------------ analyse

fn is_list_item(line: &str) -> bool {
    let t = line.trim_start();
    if t.starts_with("- ") || t.starts_with("* ") || t.starts_with("+ ") {
        return true;
    }
    let digits = t.chars().take_while(char::is_ascii_digit).count();
    digits > 0 && (t[digits..].starts_with(". ") || t[digits..].starts_with(") "))
}

/// Plages (octets) à ignorer : blocs de code clôturés, blocs de code indentés
/// (4 espaces ou tabulation après une ligne vide, hors liste) et code inline.
fn masked_ranges(content: &str) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut pos = 0;
    let mut fence: Option<(char, usize, usize)> = None; // (caractère, longueur, début)
    let mut indented: Option<usize> = None;
    let mut prev_blank = true;
    let mut in_list = false;
    for line in content.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        let blank = body.trim().is_empty();
        let is_indented = body.starts_with("    ") || body.starts_with('\t');
        if let Some((ch, n, start)) = fence {
            let t = body.trim();
            let run = t.chars().take_while(|c| *c == ch).count();
            if run >= n && t.chars().all(|c| c == ch) {
                ranges.push((start, pos + line.len()));
                fence = None;
            }
            pos += line.len();
            continue;
        }
        if let Some(start) = indented {
            if is_indented || blank {
                pos += line.len();
                prev_blank = blank;
                continue;
            }
            ranges.push((start, pos));
            indented = None;
        }
        if is_indented && !blank && prev_blank && !in_list {
            indented = Some(pos);
            pos += line.len();
            prev_blank = false;
            continue;
        }
        let lead = body.len() - body.trim_start_matches(' ').len();
        if lead <= 3 {
            let t = body.trim();
            for ch in ['`', '~'] {
                let run = t.chars().take_while(|c| *c == ch).count();
                if run >= 3 && !(ch == '`' && t.get(run..).is_some_and(|r| r.contains('`'))) {
                    fence = Some((ch, run, pos));
                    break;
                }
            }
        }
        if !blank && !is_indented {
            in_list = is_list_item(body);
        }
        prev_blank = blank;
        pos += line.len();
    }
    if let Some((_, _, start)) = fence {
        ranges.push((start, content.len()));
    }
    if let Some(start) = indented {
        ranges.push((start, content.len()));
    }

    // Code inline : une séquence de n accents graves fermée par une séquence de n.
    let bytes = content.as_bytes();
    let mut inline = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if in_ranges(&ranges, i) || bytes[i] != b'`' {
            i += 1;
            continue;
        }
        let n = bytes[i..].iter().take_while(|b| **b == b'`').count();
        let mut j = i + n;
        let mut closed = None;
        while j < bytes.len() {
            if in_ranges(&ranges, j) {
                break;
            }
            if bytes[j] == b'`' {
                let m = bytes[j..].iter().take_while(|b| **b == b'`').count();
                if m == n {
                    closed = Some(j + m);
                    break;
                }
                j += m;
            } else {
                j += 1;
            }
        }
        match closed {
            Some(end) => {
                inline.push((i, end));
                i = end;
            }
            None => i += n,
        }
    }
    ranges.extend(inline);
    ranges
}

fn in_ranges(ranges: &[(usize, usize)], i: usize) -> bool {
    ranges.iter().any(|(s, e)| i >= *s && i < *e)
}

fn overlaps(ranges: &[(usize, usize)], s: usize, e: usize) -> bool {
    ranges.iter().any(|(rs, re)| s < *re && *rs < e)
}

/// Décodage `%XX` (les séquences invalides sont laissées telles quelles).
pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2]))
        {
            out.push(h * 16 + l);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

/// Encode un chemin pour une destination de lien Markdown (espaces, parenthèses, `%`, `#`…).
pub fn percent_encode_path(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            ' ' => out.push_str("%20"),
            '%' => out.push_str("%25"),
            '(' => out.push_str("%28"),
            ')' => out.push_str("%29"),
            '#' => out.push_str("%23"),
            '<' => out.push_str("%3C"),
            '>' => out.push_str("%3E"),
            '?' => out.push_str("%3F"),
            _ => out.push(c),
        }
    }
    out
}

/// Destination dans `(...)` : (début, fin) en octets, chevrons inclus, et forme `<...>`.
fn parse_md_dest(inner: &str) -> Option<(usize, usize, bool)> {
    let start = inner.len() - inner.trim_start().len();
    let rest = &inner[start..];
    if let Some(stripped) = rest.strip_prefix('<') {
        let close = stripped.find('>')?;
        return Some((start, start + close + 2, true));
    }
    let mut depth = 0i32;
    let mut end = rest.len();
    for (i, c) in rest.char_indices() {
        match c {
            '(' => depth += 1,
            ')' if depth > 0 => depth -= 1,
            c if c.is_whitespace() => {
                end = i;
                break;
            }
            _ => {}
        }
    }
    if end == 0 {
        return None;
    }
    Some((start, start + end, false))
}

fn is_external(dest: &str) -> bool {
    let lower = dest.to_ascii_lowercase();
    if lower.starts_with("//")
        || lower.starts_with("mailto:")
        || lower.starts_with("http:")
        || lower.starts_with("https:")
    {
        return true;
    }
    // Tout schéma `xxx:` avant le premier `/` (file:, ftp:, data:…), sauf lettre de lecteur.
    match lower.find(':') {
        Some(i) => i > 1 && !lower[..i].contains('/'),
        None => false,
    }
}

fn split_anchor(s: &str) -> (&str, Option<&str>) {
    match s.split_once('#') {
        Some((p, a)) => (p, Some(a)),
        None => (s, None),
    }
}

/// Analyse le contenu ; les cibles (`target`) sont à `None`.
pub fn parse_links(content: &str) -> Vec<PageLink> {
    let masked = masked_ranges(content);
    let bytes = content.as_bytes();
    let mut links: Vec<PageLink> = Vec::new();
    let mut wiki_ranges = Vec::new();

    // Liens wiki.
    let mut i = 0;
    while let Some(off) = content[i..].find("[[") {
        let s = i + off;
        i = s + 2;
        if in_ranges(&masked, s) || (s > 0 && bytes[s - 1] == b'\\') {
            continue;
        }
        let Some(close) = content[s + 2..].find("]]") else {
            break;
        };
        let inner = &content[s + 2..s + 2 + close];
        if inner.trim().is_empty() || inner.contains(['[', ']', '\n']) {
            continue;
        }
        let e = s + 2 + close + 2;
        if overlaps(&masked, s, e) {
            continue;
        }
        let (target_part, alias) = match inner.split_once('|') {
            Some((t, a)) => (t, Some(a.trim().to_string())),
            None => (inner, None),
        };
        let (path, anchor) = split_anchor(target_part);
        links.push(PageLink {
            raw: content[s..e].to_string(),
            kind: LinkKind::Wiki,
            target_text: path.trim().to_string(),
            alias,
            anchor: anchor.map(|a| a.trim().to_string()),
            target: None,
            start: s,
            end: e,
            start_utf16: 0,
            end_utf16: 0,
        });
        wiki_ranges.push((s, e));
        i = e;
    }

    // Liens Markdown : vers des fichiers .md, ou vers des pièces jointes (images comprises).
    let mut i = 0;
    while let Some(off) = content[i..].find('[') {
        let s = i + off;
        i = s + 1;
        if in_ranges(&masked, s) || in_ranges(&wiki_ranges, s) {
            continue;
        }
        if s > 0 && matches!(bytes[s - 1], b'\\' | b'[') || bytes.get(s + 1) == Some(&b'[') {
            continue;
        }
        // `![…](…)` : image. Le lien commence au `[` (le `!` est conservé à la réécriture).
        let image = s > 0 && bytes[s - 1] == b'!';
        let line_end = content[s..].find('\n').map_or(content.len(), |n| s + n);
        let Some(text_close) = content[s + 1..line_end].find(']') else {
            continue;
        };
        let text_end = s + 1 + text_close;
        if bytes.get(text_end + 1) != Some(&b'(') {
            continue;
        }
        let paren_start = text_end + 2;
        let mut depth = 1;
        let mut close = None;
        for (k, c) in content[paren_start..line_end].char_indices() {
            match c {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        close = Some(paren_start + k);
                        break;
                    }
                }
                _ => {}
            }
        }
        let Some(close) = close else { continue };
        let e = close + 1;
        // Ne jamais recouper un lien wiki (ex. `[t](<[[w]].md>)`) ni du code.
        if overlaps(&masked, s, e) || overlaps(&wiki_ranges, s, e) {
            continue;
        }
        let inner = &content[paren_start..close];
        let Some((ds, de, angle)) = parse_md_dest(inner) else {
            continue;
        };
        let dest_raw = if angle {
            &inner[ds + 1..de - 1]
        } else {
            &inner[ds..de]
        };
        if is_external(dest_raw) {
            continue;
        }
        let (path_raw, anchor) = split_anchor(dest_raw);
        let path = percent_decode(path_raw);
        let kind = if path.to_ascii_lowercase().ends_with(".md") {
            // `![x](y.md)` n'est pas un lien vers une page.
            if image {
                continue;
            }
            LinkKind::Markdown
        } else {
            // Ancre seule (`[x](#titre)`) ou dossier (`a/`) : pas une pièce jointe.
            if path.trim().is_empty() || path.ends_with(['/', '\\']) {
                continue;
            }
            LinkKind::Attachment
        };
        links.push(PageLink {
            raw: content[s..e].to_string(),
            kind,
            target_text: path,
            alias: Some(content[s + 1..text_end].to_string()),
            anchor: anchor.map(percent_decode),
            target: None,
            start: s,
            end: e,
            start_utf16: 0,
            end_utf16: 0,
        });
        i = e;
    }

    links.sort_by_key(|l| (l.start, l.end));
    // Garde-fou : plages disjointes et valides uniquement.
    let mut last_end = 0;
    links.retain(|l| {
        let ok = l.start >= last_end && content.get(l.start..l.end).is_some();
        if ok {
            last_end = l.end;
        }
        ok
    });
    // Offsets UTF-16 calculés en un passage.
    let mut byte = 0;
    let mut u16 = 0;
    for l in &mut links {
        u16 += content
            .get(byte..l.start)
            .map_or(0, |s| s.encode_utf16().count());
        l.start_utf16 = u16;
        u16 += content
            .get(l.start..l.end)
            .map_or(0, |s| s.encode_utf16().count());
        l.end_utf16 = u16;
        byte = l.end;
    }
    links
}

/// Ligne contenant `link`, raccourcie à ~160 caractères autour du lien.
/// Ne panique jamais : des offsets invalides donnent simplement le texte brut du lien.
pub fn line_context(content: &str, link: &PageLink) -> String {
    if link.start > link.end {
        return link.raw.clone();
    }
    let (Some(head), Some(tail)) = (content.get(..link.start), content.get(link.end..)) else {
        return link.raw.clone();
    };
    let ls = head.rfind('\n').map_or(0, |i| i + 1);
    let le = tail.find('\n').unwrap_or(tail.len());
    let before: Vec<char> = head[ls..].chars().collect();
    let after: Vec<char> = tail[..le].chars().collect();
    let b: String = before[before.len().saturating_sub(70)..].iter().collect();
    let a: String = after[..after.len().min(70)].iter().collect();
    let mut s = format!("{}{}{}", b.trim_start(), link.raw, a.trim_end());
    if before.len() > 70 {
        s.insert(0, '…');
    }
    if after.len() > 70 {
        s.push('…');
    }
    s.trim().to_string()
}

// --------------------------------------------------------------- résolution

/// Minuscules sans accents (comparaison des titres).
pub fn fold(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.trim().chars().flat_map(char::to_lowercase) {
        match c {
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => out.push('a'),
            'ç' | 'ć' | 'č' => out.push('c'),
            'ď' => out.push('d'),
            'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ė' | 'ę' | 'ě' => out.push('e'),
            'ì' | 'í' | 'î' | 'ï' | 'ī' | 'į' => out.push('i'),
            'ł' => out.push('l'),
            'ñ' | 'ń' | 'ň' => out.push('n'),
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ő' => out.push('o'),
            'ř' => out.push('r'),
            'ś' | 'š' | 'ş' => out.push('s'),
            'ť' | 'ţ' => out.push('t'),
            'ù' | 'ú' | 'û' | 'ü' | 'ū' | 'ů' | 'ű' => out.push('u'),
            'ý' | 'ÿ' => out.push('y'),
            'ź' | 'ż' | 'ž' => out.push('z'),
            'œ' => out.push_str("oe"),
            'æ' => out.push_str("ae"),
            'ß' => out.push_str("ss"),
            _ => out.push(c),
        }
    }
    out
}

fn parent_dir(rel: &str) -> &str {
    rel.rsplit_once('/').map_or("", |(d, _)| d)
}

/// Normalise `a/./b/../c` ; `None` si on remonte au-dessus de la racine.
fn normalize(path: &str) -> Option<String> {
    let mut parts: Vec<&str> = Vec::new();
    for c in path.split(['/', '\\']) {
        match c {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            c => parts.push(c),
        }
    }
    Some(parts.join("/"))
}

fn strip_md(s: &str) -> &str {
    if s.len() >= 3 && s[s.len() - 3..].eq_ignore_ascii_case(".md") {
        &s[..s.len() - 3]
    } else {
        s
    }
}

#[derive(Debug, Clone)]
struct NodeInfo {
    pub parent: Option<Uuid>,
    /// Fichier `.md` (pour un dossier : `D/_index.md`).
    pub rel: String,
    /// Noeud : fichier pour une page, dossier pour une page-dossier.
    pub node: String,
    pub title: String,
}

/// Index de résolution construit à partir des pages du cache.
#[derive(Debug, Default)]
pub(crate) struct LinkResolver {
    nodes: HashMap<Uuid, NodeInfo>,
    by_path: HashMap<String, Uuid>,
    by_title: HashMap<String, Vec<Uuid>>,
    /// Pièces jointes par chemin relatif en minuscules (table séparée : jamais
    /// atteintes par un titre ni par un lien wiki).
    att_by_path: HashMap<String, Uuid>,
}

impl LinkResolver {
    /// Ordre déterministe : pages avant dossiers, puis par chemin. Ainsi une page
    /// `A.md` et un dossier `A/` donnent toujours `[[A]]` → `A.md` (le fichier gagne).
    /// Les pièces jointes ne sont indexées que par chemin ; elles sont aussi
    /// placées dans `nodes` pour le calcul des chemins relatifs.
    pub fn new<'a>(
        pages: impl Iterator<Item = &'a PageMeta>,
        attachments: impl Iterator<Item = &'a AttachmentMeta>,
    ) -> Self {
        let mut r = Self::default();
        let mut sorted: Vec<&PageMeta> = pages.collect();
        sorted.sort_by(|a, b| {
            (
                a.is_folder,
                a.relative_path.to_lowercase(),
                &a.relative_path,
                a.id,
            )
                .cmp(&(
                    b.is_folder,
                    b.relative_path.to_lowercase(),
                    &b.relative_path,
                    b.id,
                ))
        });
        for m in sorted {
            let node = if m.is_folder {
                parent_dir(&m.relative_path).to_string()
            } else {
                m.relative_path.clone()
            };
            let lower_rel = m.relative_path.to_lowercase();
            let lower_node = node.to_lowercase();
            r.by_path.entry(lower_rel).or_insert(m.id);
            r.by_path
                .entry(strip_md(&lower_node).to_string())
                .or_insert(m.id);
            r.by_path.entry(lower_node).or_insert(m.id);
            r.by_title.entry(fold(&m.title)).or_default().push(m.id);
            r.nodes.insert(
                m.id,
                NodeInfo {
                    parent: m.parent_id,
                    rel: m.relative_path.clone(),
                    node,
                    title: m.title.clone(),
                },
            );
        }
        for a in attachments {
            let Some(key) = normalize(&a.relative_path) else {
                continue;
            };
            r.att_by_path.insert(key.to_lowercase(), a.id);
            r.nodes.insert(
                a.id,
                NodeInfo {
                    parent: a.parent_id,
                    rel: a.relative_path.clone(),
                    node: a.relative_path.clone(),
                    title: a.name.clone(),
                },
            );
        }
        r
    }

    /// Lien vers une pièce jointe : chemin relatif au dossier du `.md` source (ou
    /// à la racine s'il commence par `/`), normalisé, comparé sans casse.
    pub fn resolve_attachment(&self, from: Uuid, target: &str) -> Option<Uuid> {
        let target = target.trim();
        let joined = match target.strip_prefix('/') {
            Some(rooted) => rooted.to_string(),
            None => {
                let dir = parent_dir(&self.nodes.get(&from)?.rel);
                if dir.is_empty() {
                    target.to_string()
                } else {
                    format!("{dir}/{target}")
                }
            }
        };
        let key = normalize(&joined)?.to_lowercase();
        if key.is_empty() {
            return None;
        }
        self.att_by_path.get(&key).copied()
    }

    fn lookup_path(&self, path: &str) -> Option<Uuid> {
        let key = normalize(path)?.to_lowercase();
        if key.is_empty() {
            return None;
        }
        self.by_path
            .get(&key)
            .or_else(|| self.by_path.get(strip_md(&key)))
            .copied()
    }

    /// Résolution par chemin : relatif au dossier du fichier source, puis à la racine
    /// (ce dernier seulement si la cible contient un `/`, pour qu'un titre nu suive
    /// la règle du plus proche).
    pub fn resolve_path(&self, from: Uuid, target: &str) -> Option<Uuid> {
        let target = target.trim();
        if target.is_empty() {
            return None;
        }
        let rooted = target.starts_with('/');
        if !rooted && let Some(src) = self.nodes.get(&from) {
            let dir = parent_dir(&src.rel);
            let joined = if dir.is_empty() {
                target.to_string()
            } else {
                format!("{dir}/{target}")
            };
            if let Some(id) = self.lookup_path(&joined) {
                return Some(id);
            }
        }
        if !target.contains('/') && self.nodes.contains_key(&from) {
            return None;
        }
        self.lookup_path(target)
    }

    /// Chemin d'un lien Markdown : relatif au dossier du fichier source
    /// (ou à la racine s'il commence par `/`).
    pub fn resolve_md_path(&self, from: Uuid, target: &str) -> Option<Uuid> {
        let target = target.trim();
        if let Some(rooted) = target.strip_prefix('/') {
            return self.lookup_path(rooted);
        }
        let dir = parent_dir(&self.nodes.get(&from)?.rel);
        self.lookup_path(&if dir.is_empty() {
            target.to_string()
        } else {
            format!("{dir}/{target}")
        })
    }

    /// Résolution selon le type de lien : Markdown = chemin relatif puis titre ;
    /// wiki = [`LinkResolver::resolve`] ; pièce jointe = chemin seulement.
    pub fn resolve_kind(&self, from: Uuid, kind: LinkKind, target: &str) -> Option<Uuid> {
        match kind {
            LinkKind::Wiki => self.resolve(from, target),
            LinkKind::Markdown => self
                .resolve_md_path(from, target)
                .or_else(|| self.resolve_title(from, target)),
            LinkKind::Attachment => self.resolve_attachment(from, target),
        }
    }

    /// Résolution par titre (insensible à la casse et aux accents), le plus proche.
    pub fn resolve_title(&self, from: Uuid, target: &str) -> Option<Uuid> {
        let target = strip_md(target.trim().trim_matches('/'));
        let last = target.rsplit('/').next().unwrap_or(target);
        let cands = self.by_title.get(&fold(last))?;
        let mut cands: Vec<Uuid> = cands.clone();
        if target.contains('/') {
            // `[[Dossier/Titre]]` : le chemin doit être un suffixe du chemin de la page.
            let suffix = fold(target);
            cands.retain(|id| {
                let n = fold(strip_md(&self.nodes[id].node));
                n == suffix || n.ends_with(&format!("/{suffix}"))
            });
        }
        self.closest(from, &cands)
    }

    /// Même dossier que la source, puis ses ancêtres, sinon le premier par chemin.
    fn closest(&self, from: Uuid, cands: &[Uuid]) -> Option<Uuid> {
        let first = *cands.first()?;
        if cands.len() == 1 {
            return Some(first);
        }
        let mut level = self.nodes.get(&from).and_then(|n| n.parent);
        for _ in 0..10_000 {
            if let Some(found) = cands.iter().find(|c| self.nodes[*c].parent == level) {
                return Some(*found);
            }
            match level {
                Some(l) => level = self.nodes.get(&l).and_then(|n| n.parent),
                None => break,
            }
        }
        Some(first)
    }

    /// Résolution complète : vide = la page elle-même (`[[#ancre]]`), chemin, puis titre.
    pub fn resolve(&self, from: Uuid, target: &str) -> Option<Uuid> {
        if target.trim().is_empty() {
            return self.nodes.contains_key(&from).then_some(from);
        }
        self.resolve_path(from, target)
            .or_else(|| self.resolve_title(from, target))
    }

    /// Chemin depuis la racine, sans `.md` (dossier : chemin du dossier).
    pub fn root_path_form(&self, id: Uuid) -> Option<String> {
        self.nodes.get(&id).map(|n| strip_md(&n.node).to_string())
    }

    /// Chemin relatif du fichier de `from` vers le fichier de `to`.
    pub fn md_relative(&self, from: Uuid, to: Uuid) -> Option<String> {
        let src = self.nodes.get(&from)?;
        let dst = self.nodes.get(&to)?;
        let from_dir: Vec<&str> = parent_dir(&src.rel)
            .split('/')
            .filter(|c| !c.is_empty())
            .collect();
        let to_parts: Vec<&str> = dst.rel.split('/').collect();
        let common = from_dir
            .iter()
            .zip(&to_parts)
            .take_while(|(a, b)| a.to_lowercase() == b.to_lowercase())
            .count()
            .min(to_parts.len().saturating_sub(1));
        let mut parts: Vec<&str> = vec![".."; from_dir.len() - common];
        parts.extend(&to_parts[common..]);
        Some(parts.join("/"))
    }

    /// Titre de la page (pour la forme courte `[[Titre]]`).
    pub fn title(&self, id: Uuid) -> Option<&str> {
        self.nodes.get(&id).map(|n| n.title.as_str())
    }
}

/// Résout la cible d'un lien selon son type.
pub(crate) fn resolve_link(r: &LinkResolver, from: Uuid, link: &PageLink) -> Option<Uuid> {
    r.resolve_kind(from, link.kind, &link.target_text)
}

/// Nouveau texte d'un lien pour qu'il pointe vers `target` dans l'état courant.
/// `None` si aucune forme ne convient.
/// Le nouveau texte est validé en le ré-analysant : un seul lien couvrant tout le
/// texte, même type, même ancre, même alias, résolu vers `target`. Sinon `None`
/// (le lien est laissé tel quel).
pub(crate) fn rewrite_link(
    r: &LinkResolver,
    from: Uuid,
    target: Uuid,
    link: &PageLink,
) -> Option<String> {
    let new_raw = build_rewrite(r, from, target, link)?;
    let parsed = parse_links(&new_raw);
    let [p] = parsed.as_slice() else { return None };
    let target_ok = match link.kind {
        LinkKind::Wiki => r.resolve(from, &p.target_text) == Some(target),
        LinkKind::Markdown => r.resolve_md_path(from, &p.target_text) == Some(target),
        LinkKind::Attachment => r.resolve_attachment(from, &p.target_text) == Some(target),
    };
    let same = p.start == 0
        && p.end == new_raw.len()
        && p.kind == link.kind
        && p.anchor == link.anchor
        && p.alias == link.alias;
    (same && target_ok).then_some(new_raw)
}

/// Texte wiki (sans `[[ ]]`) qui se résout vers la page `target` depuis `from` :
/// titre puis chemin depuis la racine (l'inverse si `path_first`), la première
/// forme non ambiguë. `None` pour une pièce jointe : un texte wiki ne se résout
/// jamais vers elle (pas de `[[…]]` vers une pièce jointe).
fn wiki_form(r: &LinkResolver, from: Uuid, target: Uuid, path_first: bool) -> Option<String> {
    let title = r.title(target)?.to_string();
    let path = r.root_path_form(target)?;
    let forms = if path_first {
        [path, title]
    } else {
        [title, path]
    };
    // Un texte wiki ne peut contenir ni `[ ] | #` ni saut de ligne.
    forms
        .into_iter()
        .filter(|f| !f.contains(['[', ']', '|', '#', '\n', '\r']))
        .find(|f| r.resolve(from, f) == Some(target))
}

/// Lien wiki non ambigu vers la page `target`, écrit dans la page `from`
/// (`[[Titre]]`, sinon `[[Dossier/Titre]]`). Même forme que la réécriture d'un
/// lien `[[…]]` sans `/`. Sert à l'insertion d'un lien au dépôt d'un `.md` sur
/// l'éditeur (import, décision 10 : `FsPageStore::import`).
pub(crate) fn page_link_for(r: &LinkResolver, from: Uuid, target: Uuid) -> Option<String> {
    wiki_form(r, from, target, false).map(|f| format!("[[{f}]]"))
}

/// Destination réécrite d'un lien vers une pièce jointe : forme `<…>` gardée si
/// elle était utilisée, ou prise si le chemin contient une espace ou une
/// parenthèse ; `%xx` seulement si le chemin contient `%` ou `#` (ambigus dans
/// les deux formes).
fn attachment_dest(rel: &str, anchor: &str, angle: bool) -> String {
    if rel.contains(['%', '#']) {
        format!("{}{anchor}", percent_encode_path(rel))
    } else if angle || rel.contains([' ', '(', ')']) {
        format!("<{rel}{anchor}>")
    } else {
        format!("{rel}{anchor}")
    }
}

fn build_rewrite(r: &LinkResolver, from: Uuid, target: Uuid, link: &PageLink) -> Option<String> {
    match link.kind {
        LinkKind::Wiki => {
            let chosen = wiki_form(r, from, target, link.target_text.contains('/'))?;
            let mut s = format!("[[{chosen}");
            if let Some(a) = &link.anchor {
                s.push('#');
                s.push_str(a);
            }
            if let Some(a) = &link.alias {
                s.push('|');
                s.push_str(a);
            }
            s.push_str("]]");
            Some(s)
        }
        LinkKind::Markdown | LinkKind::Attachment => {
            let rel = r.md_relative(from, target)?;
            let text = link.alias.as_deref().unwrap_or("");
            let inner = link.raw.get(text.len() + 3..link.raw.len() - 1)?;
            let (ds, de, angle) = parse_md_dest(inner)?;
            let dest_raw = if angle {
                &inner[ds + 1..de - 1]
            } else {
                &inner[ds..de]
            };
            let anchor = dest_raw.find('#').map_or("", |i| &dest_raw[i..]);
            let new_dest = if link.kind == LinkKind::Attachment {
                attachment_dest(&rel, anchor, angle)
            } else if angle {
                format!("<{rel}{anchor}>")
            } else {
                format!("{}{anchor}", percent_encode_path(&rel))
            };
            Some(format!(
                "[{text}]({}{}{})",
                &inner[..ds],
                new_dest,
                &inner[de..]
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_syntaxes() {
        let c = "Voir [[Titre]], [[Autre|alias]], [[Dossier/Page#sec]] et [txt](sous%20dossier/P.md#h).\n![img](x.md) [ext](https://a.b/c.md) [m](mailto:x@y.md) [png](a.png)";
        let l = parse_links(c);
        // `![img](x.md)` et les liens externes sont ignorés ; `[png](a.png)` est une pièce jointe.
        assert_eq!(l.len(), 5, "{l:?}");
        assert_eq!(
            (l[0].kind, l[0].target_text.as_str()),
            (LinkKind::Wiki, "Titre")
        );
        assert_eq!(l[1].alias.as_deref(), Some("alias"));
        assert_eq!(
            (l[2].target_text.as_str(), l[2].anchor.as_deref()),
            ("Dossier/Page", Some("sec"))
        );
        assert_eq!(l[3].kind, LinkKind::Markdown);
        assert_eq!(l[3].target_text, "sous dossier/P.md");
        assert_eq!(l[3].anchor.as_deref(), Some("h"));
        assert_eq!(l[3].alias.as_deref(), Some("txt"));
        assert_eq!(&c[l[3].start..l[3].end], l[3].raw);
        assert_eq!(
            (l[4].kind, l[4].target_text.as_str(), l[4].raw.as_str()),
            (LinkKind::Attachment, "a.png", "[png](a.png)")
        );
    }

    #[test]
    fn parses_attachment_links() {
        let c = "[a](a.png) ![b](<b c.png>) [d](d%20e.pdf#page=2) ![x](y.md) [w](https://x/y.png) [f](file:///c.png) \
                 [n](#ancre) [r](rep/)\n`[i](i.png)`\n```\n![k](k.png)\n```\n";
        let l = parse_links(c);
        let got: Vec<(LinkKind, &str, Option<&str>, Option<&str>)> = l
            .iter()
            .map(|l| {
                (
                    l.kind,
                    l.target_text.as_str(),
                    l.alias.as_deref(),
                    l.anchor.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                (LinkKind::Attachment, "a.png", Some("a"), None),
                (LinkKind::Attachment, "b c.png", Some("b"), None),
                (LinkKind::Attachment, "d e.pdf", Some("d"), Some("page=2")),
            ]
        );
        // Le `!` reste hors de la plage du lien.
        assert_eq!(l[1].raw, "[b](<b c.png>)");
        assert_eq!(&c[l[1].start - 1..l[1].start], "!");
        assert_eq!(&c[l[1].start..l[1].end], l[1].raw);
    }

    fn page(rel: &str, title: &str, parent: Option<Uuid>, is_folder: bool) -> PageMeta {
        let now = chrono::Utc::now();
        PageMeta {
            id: Uuid::new_v4(),
            title: title.into(),
            icon: String::new(),
            parent_id: parent,
            sort_order: 0,
            created_at: now,
            updated_at: now,
            is_favorite: false,
            is_folder,
            relative_path: rel.into(),
        }
    }

    fn att(rel: &str, parent: Option<Uuid>) -> AttachmentMeta {
        let now = chrono::Utc::now();
        AttachmentMeta {
            id: crate::attachment::attachment_id(rel),
            name: rel.rsplit('/').next().unwrap().into(),
            parent_id: parent,
            sort_order: 0,
            relative_path: rel.into(),
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn resolves_attachments_relative_rooted_and_case_insensitive() {
        let d = page("D/_index.md", "D", None, true);
        let src = page("D/Src.md", "Src", Some(d.id), false);
        let top = page("Top.md", "Top", None, false);
        let a = att("D/Img/Photo.PNG", Some(d.id));
        let r = LinkResolver::new([&d, &src, &top].into_iter(), [&a].into_iter());
        assert_eq!(r.resolve_attachment(src.id, "img/photo.png"), Some(a.id));
        assert_eq!(
            r.resolve_attachment(src.id, "./Img/../Img/Photo.PNG"),
            Some(a.id)
        );
        assert_eq!(r.resolve_attachment(src.id, "/D/Img/Photo.PNG"), Some(a.id));
        assert_eq!(r.resolve_attachment(top.id, "D/Img/Photo.PNG"), Some(a.id));
        assert_eq!(r.resolve_attachment(top.id, "Img/Photo.PNG"), None);
        assert_eq!(r.resolve_attachment(src.id, "../../x.png"), None);
        // Jamais par titre ni par lien wiki.
        assert_eq!(r.resolve(src.id, "Photo.PNG"), None);
        assert_eq!(
            r.resolve_kind(src.id, LinkKind::Wiki, "Img/Photo.PNG"),
            None
        );
        assert_eq!(
            r.md_relative(top.id, a.id).as_deref(),
            Some("D/Img/Photo.PNG")
        );
    }

    #[test]
    fn attachment_rewrite_keeps_bang_and_angle_form() {
        let d = page("D/_index.md", "D", None, true);
        let src = page("Src.md", "Src", None, false);
        let a = att("D/b c.png", Some(d.id));
        let p = att("D/plain.pdf", Some(d.id));
        let pct = att("D/100%.pdf", Some(d.id));
        let r = LinkResolver::new([&d, &src].into_iter(), [&a, &p, &pct].into_iter());
        let rw = |link: &str, target: Uuid| {
            let l = parse_links(link).remove(0);
            rewrite_link(&r, src.id, target, &l)
        };
        // Forme `<…>` gardée ; nécessaire pour une espace.
        assert_eq!(
            rw("[x](<old.png>)", a.id).as_deref(),
            Some("[x](<D/b c.png>)")
        );
        assert_eq!(
            rw("[x](old.png)", a.id).as_deref(),
            Some("[x](<D/b c.png>)")
        );
        assert_eq!(
            rw("[x](old.pdf#page=2 \"titre\")", p.id).as_deref(),
            Some("[x](D/plain.pdf#page=2 \"titre\")")
        );
        assert_eq!(
            rw("[x](<old.pdf>)", p.id).as_deref(),
            Some("[x](<D/plain.pdf>)")
        );
        assert_eq!(
            rw("[x](old.pdf)", pct.id).as_deref(),
            Some("[x](D/100%25.pdf)")
        );
        // L'image garde son `!` : seule la plage `[…](…)` est remplacée.
        let c = "voir ![x](<old.png>) !";
        let l = parse_links(c).remove(0);
        let new = rewrite_link(&r, src.id, a.id, &l).unwrap();
        let mut out = c.to_string();
        out.replace_range(l.start..l.end, &new);
        assert_eq!(out, "voir ![x](<D/b c.png>) !");
    }

    #[test]
    fn page_link_for_matches_wiki_rewrite() {
        let a = page("A/_index.md", "A", None, true);
        let b = page("B/_index.md", "B", None, true);
        let na = page("A/Note.md", "Note", Some(a.id), false);
        let nb = page("B/Note.md", "Note", Some(b.id), false);
        let solo = page("A/Solo.md", "Solo", Some(a.id), false);
        let src = page("B/Src.md", "Src", Some(b.id), false);
        let img = att("A/i.png", Some(a.id));
        let r = LinkResolver::new(
            [&a, &b, &na, &nb, &solo, &src].into_iter(),
            [&img].into_iter(),
        );
        for target in [na.id, nb.id, solo.id, a.id] {
            let l = parse_links("[[ancien]]").remove(0);
            assert_eq!(
                page_link_for(&r, src.id, target),
                rewrite_link(&r, src.id, target, &l),
                "{target}"
            );
        }
        // Forme non ambiguë : `Note` désigne la note de B depuis B.
        assert_eq!(
            page_link_for(&r, src.id, nb.id).as_deref(),
            Some("[[Note]]")
        );
        assert_eq!(
            page_link_for(&r, src.id, na.id).as_deref(),
            Some("[[A/Note]]")
        );
        assert_eq!(
            page_link_for(&r, src.id, solo.id).as_deref(),
            Some("[[Solo]]")
        );
        // Jamais de `[[…]]` vers une pièce jointe.
        assert_eq!(page_link_for(&r, src.id, img.id), None);
    }

    #[test]
    fn code_is_ignored() {
        let c = "a `[[inline]]` b\n```\n[[bloc]]\n[x](y.md)\n```\n~~~~\n[[tilde]]\n~~~~\n``[[double ` ]]``\n[[vrai]]";
        let l = parse_links(c);
        assert_eq!(l.len(), 1, "{l:?}");
        assert_eq!(l[0].target_text, "vrai");
    }

    #[test]
    fn utf16_offsets() {
        let c = "😀é [[X]]";
        let l = parse_links(c);
        assert_eq!(l[0].start_utf16, 4);
        assert_eq!(l[0].end_utf16, 9);
    }

    #[test]
    fn fold_and_paths() {
        assert_eq!(fold(" Éléphant Œuvre "), "elephant oeuvre");
        assert_eq!(normalize("a/./b/../c.md").as_deref(), Some("a/c.md"));
        assert_eq!(normalize("../x"), None);
        assert_eq!(percent_decode("a%20b%zz"), "a b%zz");
        assert_eq!(percent_encode_path("a b(1).md"), "a%20b%281%29.md");
    }
}
