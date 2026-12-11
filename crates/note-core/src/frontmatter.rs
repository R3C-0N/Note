//! Frontmatter compatible avec `Note.FileSystem/Frontmatter/FrontmatterParser.cs`.
//!
//! Le format .NET : lignes `cle: valeur` entre deux `---`, clés insensibles à la
//! casse, dernière occurrence gagnante (FrontmatterParser.cs:7, 26).
//!
//! Différences volontaires (sans perte) :
//! - un bloc `---` n'est un frontmatter que s'il est **fermé** et que sa première
//!   ligne non vide est `cle: valeur` ; toute ligne de premier niveau qui n'est pas
//!   `cle: valeur` (ex. du texte entre deux règles horizontales) fait du bloc du
//!   **contenu** ;
//! - les lignes non comprises mais de forme YAML (listes `- a`, lignes indentées,
//!   commentaires `#`, lignes vides) sont **conservées telles quelles** et réécrites
//!   à l'identique ; l'ordre et les clés inconnues sont conservés.

/// Fin de ligne écrite par .NET (`StringBuilder.AppendLine` = `Environment.NewLine`).
pub const LINE_ENDING: &str = if cfg!(windows) { "\r\n" } else { "\n" };

#[derive(Debug, Clone, PartialEq, Eq)]
enum Line {
    Pair {
        key: String,
        value: String,
    },
    /// Ligne conservée telle quelle (sans `\r` final).
    Raw(String),
}

/// Lignes ordonnées du frontmatter.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Frontmatter {
    lines: Vec<Line>,
}

fn is_continuation(raw: &str) -> bool {
    raw.starts_with([' ', '\t']) || raw.starts_with("- ") || raw == "-"
}

impl Frontmatter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Valeur de la dernière occurrence de `key` (insensible à la casse).
    pub fn get(&self, key: &str) -> Option<&str> {
        self.lines.iter().rev().find_map(|l| match l {
            Line::Pair { key: k, value } if k.eq_ignore_ascii_case(key) => Some(value.as_str()),
            _ => None,
        })
    }

    /// Remplace la valeur (toutes les occurrences, en place) ou ajoute la clé en fin.
    /// Les lignes de continuation YAML qui suivaient la clé sont retirées.
    pub fn set(&mut self, key: &str, value: &str) {
        let value = sanitize_value(value);
        if self.get(key).is_none() {
            self.lines.push(Line::Pair {
                key: key.to_string(),
                value,
            });
            return;
        }
        let mut out = Vec::with_capacity(self.lines.len());
        let mut skipping = false;
        for l in self.lines.drain(..) {
            match l {
                Line::Pair { key: k, .. } if k.eq_ignore_ascii_case(key) => {
                    out.push(Line::Pair {
                        key: k,
                        value: value.clone(),
                    });
                    skipping = true;
                }
                Line::Raw(r) if skipping && is_continuation(&r) => {}
                other => {
                    skipping = false;
                    out.push(other);
                }
            }
        }
        self.lines = out;
    }

    /// Retire la clé et ses lignes de continuation.
    pub fn remove(&mut self, key: &str) {
        let mut skipping = false;
        self.lines.retain(|l| match l {
            Line::Pair { key: k, .. } if k.eq_ignore_ascii_case(key) => {
                skipping = true;
                false
            }
            Line::Raw(r) if skipping && is_continuation(r) => false,
            _ => {
                skipping = false;
                true
            }
        });
    }

    /// Paires `cle: valeur` dans l'ordre (les lignes brutes ne sont pas listées).
    pub fn entries(&self) -> Vec<(String, String)> {
        self.lines
            .iter()
            .filter_map(|l| match l {
                Line::Pair { key, value } => Some((key.clone(), value.clone())),
                Line::Raw(_) => None,
            })
            .collect()
    }

    /// `true` si le bloc contient des lignes conservées telles quelles (YAML non compris).
    pub fn has_raw_lines(&self) -> bool {
        self.lines
            .iter()
            .any(|l| matches!(l, Line::Raw(r) if !r.trim().is_empty()))
    }

    pub fn is_empty(&self) -> bool {
        self.lines.is_empty()
    }
}

/// Une valeur ne peut pas contenir de saut de ligne (format ligne à ligne).
fn sanitize_value(v: &str) -> String {
    v.replace(['\r', '\n'], " ").trim().to_string()
}

/// Résultat de [`parse`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedDocument {
    pub frontmatter: Frontmatter,
    pub body: String,
    /// `true` si un frontmatter a été reconnu (sinon tout le fichier est le corps).
    pub closed: bool,
}

/// Retire le BOM UTF-8.
pub fn strip_bom(s: &str) -> &str {
    s.strip_prefix('\u{FEFF}').unwrap_or(s)
}

/// `cle: valeur` : premier `:` en position > 0, suivi d'un blanc ou de la fin de ligne,
/// ligne non indentée et ne commençant pas par `-` ou `#`.
fn parse_pair(line: &str) -> Option<(String, String)> {
    if line.starts_with([' ', '\t', '-', '#']) {
        return None;
    }
    let colon = line.find(':')?;
    if colon == 0 {
        return None;
    }
    let after = &line[colon + 1..];
    if !(after.is_empty() || after.starts_with([' ', '\t'])) {
        return None;
    }
    Some((line[..colon].trim().to_string(), after.trim().to_string()))
}

fn content_only(content: &str) -> ParsedDocument {
    ParsedDocument {
        frontmatter: Frontmatter::new(),
        body: content.to_string(),
        closed: false,
    }
}

/// Analyse un fichier (texte déjà décodé).
/// Corps : lignes après le `---` fermant, rejointes par `\n`, puis
/// `TrimStart('\n', '\r')` comme le .NET (FrontmatterParser.cs:30-32).
pub fn parse(content: &str) -> ParsedDocument {
    let content = strip_bom(content);
    let lines: Vec<&str> = content.split('\n').collect();
    if lines.first().map(|l| l.trim_end()) != Some("---") {
        return content_only(content);
    }
    let Some(end) = lines
        .iter()
        .skip(1)
        .position(|l| l.trim_end() == "---")
        .map(|p| p + 1)
    else {
        return content_only(content);
    };
    let mut fm = Frontmatter::new();
    let mut seen_pair = false;
    for line in &lines[1..end] {
        let l = line.strip_suffix('\r').unwrap_or(line);
        if l.trim().is_empty() {
            fm.lines.push(Line::Raw(l.to_string()));
        } else if let Some((key, value)) = parse_pair(l) {
            fm.lines.push(Line::Pair { key, value });
            seen_pair = true;
        } else if seen_pair && (is_continuation(l) || l.starts_with('#')) {
            fm.lines.push(Line::Raw(l.to_string()));
        } else {
            return content_only(content);
        }
    }
    if !seen_pair {
        return content_only(content);
    }
    let body = lines[end + 1..].join("\n");
    ParsedDocument {
        frontmatter: fm,
        body: body.trim_start_matches(['\n', '\r']).to_string(),
        closed: true,
    }
}

/// Sérialise comme FrontmatterParser.Serialize (lignes 37-47) :
/// `---`, lignes, `---`, ligne vide, corps.
pub fn serialize(fm: &Frontmatter, body: &str) -> String {
    let mut out = String::with_capacity(body.len() + 256);
    out.push_str("---");
    out.push_str(LINE_ENDING);
    for l in &fm.lines {
        match l {
            Line::Pair { key, value } => {
                out.push_str(key);
                out.push_str(": ");
                out.push_str(value);
            }
            Line::Raw(r) => out.push_str(r),
        }
        out.push_str(LINE_ENDING);
    }
    out.push_str("---");
    out.push_str(LINE_ENDING);
    out.push_str(LINE_ENDING);
    out.push_str(body);
    out
}

/// `true` si `serialize(fm, body)` relu redonne exactement `fm` et `body`.
pub fn is_lossless(fm: &Frontmatter, body: &str) -> bool {
    let again = parse(&serialize(fm, body));
    again.closed && again.frontmatter == *fm && again.body == body
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOTNET: &str = "---\r\nid: 5f1c1e2a-0000-4000-8000-000000000001\r\nicon: \u{E8A5}\r\nsortOrder: 3\r\ncreatedAt: 2026-01-02T03:04:05.1234567Z\r\nupdatedAt: 2026-01-02T03:04:05.1234567Z\r\n---\r\n\r\n# Titre\r\n\r\nCorps: avec deux-points\r\n";

    #[test]
    fn parses_dotnet_output() {
        let doc = parse(DOTNET);
        assert!(doc.closed);
        assert_eq!(
            doc.frontmatter.get("id"),
            Some("5f1c1e2a-0000-4000-8000-000000000001")
        );
        assert_eq!(
            doc.frontmatter.get("ID"),
            Some("5f1c1e2a-0000-4000-8000-000000000001")
        );
        assert_eq!(doc.frontmatter.get("sortOrder"), Some("3"));
        assert_eq!(doc.frontmatter.get("icon"), Some("\u{E8A5}"));
        assert_eq!(doc.body, "# Titre\r\n\r\nCorps: avec deux-points\r\n");
    }

    #[test]
    fn round_trip_is_byte_identical_on_dotnet_output() {
        let doc = parse(DOTNET);
        let out = serialize(&doc.frontmatter, &doc.body);
        if cfg!(windows) {
            assert_eq!(out, DOTNET);
        }
        assert_eq!(parse(&out), doc);
        assert!(is_lossless(&doc.frontmatter, &doc.body));
    }

    #[test]
    fn round_trip_keeps_unknown_keys_and_order() {
        let src = "---\ntags: a, b\nid: x\nicon: \n---\n\nbody";
        let doc = parse(src);
        assert_eq!(doc.frontmatter.get("icon"), Some(""));
        let keys: Vec<_> = doc
            .frontmatter
            .entries()
            .into_iter()
            .map(|(k, _)| k)
            .collect();
        assert_eq!(keys, ["tags", "id", "icon"]);
        let again = parse(&serialize(&doc.frontmatter, &doc.body));
        assert_eq!(again.frontmatter, doc.frontmatter);
        assert_eq!(again.body, "body");
    }

    #[test]
    fn no_frontmatter_returns_whole_file() {
        let doc = parse("# Juste du markdown\n---\n");
        assert!(!doc.closed);
        assert!(doc.frontmatter.is_empty());
        assert_eq!(doc.body, "# Juste du markdown\n---\n");
    }

    #[test]
    fn unclosed_block_is_content() {
        let src = "---\nid: abc\npas de fin";
        let doc = parse(src);
        assert!(!doc.closed);
        assert!(doc.frontmatter.is_empty());
        assert_eq!(doc.body, src);
    }

    #[test]
    fn horizontal_rules_around_text_are_content() {
        for src in [
            "---\nDu texte entre deux règles\n---\nsuite",
            "---\n\n# Titre\n---\n",
            "---\nhttp://exemple.com\n---\n",
            "---\n---\n",
        ] {
            let doc = parse(src);
            assert!(!doc.closed, "{src:?}");
            assert_eq!(doc.body, src);
        }
    }

    #[test]
    fn yaml_lists_are_kept_verbatim() {
        let src =
            "---\ntitle: Note\ntags:\n  - a\n  - b\n# commentaire\naliases: [x, y]\n---\n\ncorps";
        let mut doc = parse(src);
        assert!(doc.closed);
        assert!(doc.frontmatter.has_raw_lines());
        assert_eq!(doc.frontmatter.get("tags"), Some(""));
        doc.frontmatter.set("id", "1");
        doc.frontmatter.set("title", "Autre");
        let out = serialize(&doc.frontmatter, &doc.body);
        assert!(
            out.contains(&format!(
                "tags: {LINE_ENDING}  - a{LINE_ENDING}  - b{LINE_ENDING}# commentaire"
            )),
            "{out}"
        );
        assert!(out.contains("aliases: [x, y]"));
        assert!(is_lossless(&doc.frontmatter, &doc.body));
        // Remplacer une clé à liste retire ses lignes de continuation.
        doc.frontmatter.set("tags", "c");
        assert!(!serialize(&doc.frontmatter, "").contains("  - a"));
    }

    #[test]
    fn last_duplicate_key_wins() {
        let doc = parse("---\nid: 1\nID: 2\n---\nx");
        assert_eq!(doc.frontmatter.get("id"), Some("2"));
    }

    #[test]
    fn bom_is_stripped() {
        let doc = parse("\u{FEFF}---\nid: 1\n---\n\nx");
        assert!(doc.closed);
        assert_eq!(doc.body, "x");
    }

    #[test]
    fn set_sanitizes_newlines() {
        let mut fm = Frontmatter::new();
        fm.set("icon", "a\nb");
        assert_eq!(fm.get("icon"), Some("a b"));
    }

    #[test]
    fn leading_blank_lines_are_not_lossless() {
        assert!(!is_lossless(&Frontmatter::new(), "\n\ntexte"));
        let mut fm = Frontmatter::new();
        fm.set("id", "1");
        assert!(is_lossless(&fm, "---\nrègle\n---"));
    }
}
