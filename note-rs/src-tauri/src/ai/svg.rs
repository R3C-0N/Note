//! Assainissement d'une image SVG écrite par l'assistant (action « graphique »,
//! forme de dernier recours quand ni un tableau ni Mermaid ne conviennent).
//!
//! Le SVG reçu n'est **jamais recopié** : il est analysé (`quick-xml`) puis
//! **réécrit** à partir d'une **liste blanche** d'éléments et d'attributs. Ce
//! qui sort ne contient donc que ce que ce module émet lui-même.
//!
//! - **Refus** (erreur, rien d'écrit) : vide, plus de [`MAX_CHART_SVG_BYTES`],
//!   XML mal formé, `<!DOCTYPE>` (donc aucune entité déclarée), référence
//!   d'entité autre que les cinq prédéfinies et les références numériques,
//!   instruction de traitement (`<?xml-stylesheet …?>`…), racine autre que
//!   `<svg>` dans l'espace de noms SVG, plusieurs racines, texte hors de la
//!   racine, imbrication de plus de [`MAX_DEPTH`] niveaux, plus de
//!   [`MAX_ELEMENTS`] éléments.
//! - **Suppression** (comptée dans [`SanitizedSvg::removed`]) : tout élément
//!   hors liste blanche **avec son contenu** (`<script>`, `<foreignObject>`,
//!   `<image>`, `<a>`, `<iframe>`, animations `<set>`/`<animate>`, éléments
//!   préfixés `html:…`…), tout attribut hors liste (`on*`, `xmlns:*` repris
//!   par nous, `xlink:*` sauf `xlink:href`…), un `href` / `xlink:href` qui
//!   n'est pas une ancre locale `#id`, une valeur contenant `url(` vers autre
//!   chose qu'une ancre locale, `javascript:`, `data:`…, un attribut `style`
//!   ou un élément `<style>` dont la CSS n'est pas sûre ([`sanitize_css`]),
//!   les commentaires.
//!
//! Défense en profondeur : l'image est servie ensuite comme toute pièce jointe
//! SVG (`image/svg+xml`, CSP `sandbox`, affichée par `<img>` seulement).

use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, XmlVersion};

/// Taille maximale du SVG reçu (512 Kio).
pub const MAX_CHART_SVG_BYTES: usize = 512 * 1024;
/// Imbrication maximale des éléments.
pub const MAX_DEPTH: usize = 64;
/// Nombre maximal d'éléments lus (gardés ou non).
pub const MAX_ELEMENTS: usize = 20_000;

/// Espace de noms SVG (seul accepté à la racine).
pub const SVG_NS: &str = "http://www.w3.org/2000/svg";

/// Éléments gardés (noms exacts, sans préfixe).
const ELEMENTS: &[&str] = &[
    "svg",
    "g",
    "defs",
    "symbol",
    "use",
    "title",
    "desc",
    "style",
    "path",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "text",
    "tspan",
    "textPath",
    "linearGradient",
    "radialGradient",
    "stop",
    "clipPath",
    "mask",
    "pattern",
    "marker",
    "filter",
    "feGaussianBlur",
    "feOffset",
    "feFlood",
    "feComposite",
    "feMerge",
    "feMergeNode",
    "feBlend",
    "feColorMatrix",
    "feDropShadow",
];

/// Éléments qui peuvent porter un `href` (ancre locale `#id` seulement).
const HREF_ELEMENTS: &[&str] = &["use", "textPath", "linearGradient", "radialGradient", "pattern", "filter"];

/// Attributs gardés (noms exacts), sur tout élément gardé.
const ATTRIBUTES: &[&str] = &[
    // Structure et accessibilité.
    "id",
    "class",
    "style",
    "version",
    "viewBox",
    "preserveAspectRatio",
    "role",
    "aria-label",
    "aria-hidden",
    "lang",
    "xml:lang",
    "xml:space",
    // Géométrie.
    "x",
    "y",
    "x1",
    "y1",
    "x2",
    "y2",
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "fx",
    "fy",
    "fr",
    "width",
    "height",
    "d",
    "points",
    "pathLength",
    "transform",
    // Peinture.
    "fill",
    "fill-opacity",
    "fill-rule",
    "stroke",
    "stroke-width",
    "stroke-opacity",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "opacity",
    "color",
    "visibility",
    "display",
    "overflow",
    "vector-effect",
    "shape-rendering",
    "text-rendering",
    "paint-order",
    "clip-path",
    "clip-rule",
    "mask",
    "filter",
    // Texte.
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "font-variant",
    "text-anchor",
    "dominant-baseline",
    "alignment-baseline",
    "baseline-shift",
    "letter-spacing",
    "word-spacing",
    "text-decoration",
    "writing-mode",
    "dx",
    "dy",
    "rotate",
    "textLength",
    "lengthAdjust",
    "startOffset",
    "method",
    "spacing",
    // Dégradés, motifs, découpes, marqueurs.
    "offset",
    "stop-color",
    "stop-opacity",
    "gradientUnits",
    "gradientTransform",
    "spreadMethod",
    "clipPathUnits",
    "maskUnits",
    "maskContentUnits",
    "patternUnits",
    "patternContentUnits",
    "patternTransform",
    "markerWidth",
    "markerHeight",
    "markerUnits",
    "refX",
    "refY",
    "orient",
    "marker-start",
    "marker-mid",
    "marker-end",
    // Filtres.
    "filterUnits",
    "primitiveUnits",
    "in",
    "in2",
    "result",
    "mode",
    "operator",
    "k1",
    "k2",
    "k3",
    "k4",
    "stdDeviation",
    "flood-color",
    "flood-opacity",
    "type",
    "values",
];

/// Jetons interdits dans toute valeur d'attribut ou CSS (comparaison sans
/// casse, espaces retirés) : chargements, scripts, liaisons.
const FORBIDDEN_TOKENS: &[&str] = &[
    "javascript:",
    "vbscript:",
    "data:",
    "expression(",
    "behavior:",
    "-moz-binding",
    "image-set(",
    "image(",
    "cross-fade(",
    "element(",
    "src(",
];

/// SVG assaini, prêt à écrire.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SanitizedSvg {
    /// Document réécrit (UTF-8, racine `<svg xmlns="…">`, sans déclaration XML).
    pub svg: String,
    /// Éléments (sous-arbres), attributs, CSS et commentaires retirés.
    pub removed: usize,
}

/// Motif de refus d'un SVG.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SvgError {
    Empty,
    TooLarge(usize),
    Malformed(String),
    NotSvg(String),
    Forbidden(String),
}

impl std::fmt::Display for SvgError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Empty => write!(f, "image SVG vide"),
            Self::TooLarge(n) => {
                write!(f, "image SVG trop volumineuse ({} Ko, au plus {} Ko)", n.div_ceil(1024), MAX_CHART_SVG_BYTES / 1024)
            }
            Self::Malformed(m) => write!(f, "image SVG mal formée : {m}"),
            Self::NotSvg(m) => write!(f, "ce n'est pas une image SVG : {m}"),
            Self::Forbidden(m) => write!(f, "image SVG refusée : {m}"),
        }
    }
}

impl std::error::Error for SvgError {}

/// Retire une éventuelle clôture Markdown (```svg … ```), une marque d'ordre
/// des octets et les espaces autour.
fn strip_fence(input: &str) -> &str {
    let s = input.trim_start_matches('\u{feff}').trim();
    let Some(rest) = s.strip_prefix("```") else { return s };
    // Ligne d'ouverture : « ```svg », « ```xml », « ``` ».
    let body = match rest.find('\n') {
        Some(i) => &rest[i + 1..],
        None => return s,
    };
    body.trim_end().strip_suffix("```").unwrap_or(body).trim()
}

/// Analyse `input` (texte d'un bloc ```svg, clôture tolérée) et le réécrit à
/// partir de la liste blanche (voir l'en-tête du module).
pub fn sanitize_svg(input: &str) -> Result<SanitizedSvg, SvgError> {
    if input.len() > MAX_CHART_SVG_BYTES {
        return Err(SvgError::TooLarge(input.len()));
    }
    let body = strip_fence(input);
    if body.is_empty() {
        return Err(SvgError::Empty);
    }
    Sanitizer::default().run(body)
}

/// Élément ouvert dans le document lu.
struct Frame {
    /// Gardé (émis) ; sinon tout son contenu est ignoré.
    kept: bool,
    /// Nom émis (pour la balise fermante).
    name: &'static str,
}

#[derive(Default)]
struct Sanitizer {
    out: String,
    removed: usize,
    stack: Vec<Frame>,
    elements: usize,
    root_seen: bool,
    root_closed: bool,
    /// Contenu d'un `<style>` gardé, émis (ou retiré) à sa fermeture.
    style: Option<String>,
}

fn malformed(e: impl std::fmt::Display) -> SvgError {
    SvgError::Malformed(e.to_string())
}

impl Sanitizer {
    fn run(mut self, body: &str) -> Result<SanitizedSvg, SvgError> {
        let mut reader = Reader::from_str(body);
        reader.config_mut().trim_text(false);
        reader.config_mut().check_end_names = true;
        loop {
            let ev = reader.read_event().map_err(malformed)?;
            match ev {
                Event::Eof => break,
                Event::Decl(_) => {
                    if self.root_seen {
                        return Err(SvgError::Malformed("déclaration XML après la racine".into()));
                    }
                }
                Event::DocType(_) => return Err(SvgError::Forbidden("déclaration <!DOCTYPE> (entités) interdite".into())),
                Event::PI(_) => return Err(SvgError::Forbidden("instruction de traitement <?…?> interdite".into())),
                Event::Comment(_) => self.removed += 1,
                Event::Start(e) => self.open(&e, false)?,
                Event::Empty(e) => self.open(&e, true)?,
                Event::End(_) => self.close()?,
                Event::Text(t) => self.text(&t.xml10_content())?,
                Event::CData(c) => {
                    let raw = c.into_inner();
                    self.text(&raw)?;
                }
                Event::GeneralRef(r) => {
                    let ch = match r.resolve_char_ref().map_err(malformed)? {
                        Some(c) => c,
                        None => match &*r {
                            "lt" => '<',
                            "gt" => '>',
                            "amp" => '&',
                            "apos" => '\'',
                            "quot" => '"',
                            other => return Err(SvgError::Forbidden(format!("entité « &{other}; » interdite"))),
                        },
                    };
                    self.text(&ch.to_string())?;
                }
            }
        }
        if !self.root_seen {
            return Err(SvgError::NotSvg("aucun élément <svg>".into()));
        }
        if !self.root_closed || !self.stack.is_empty() {
            return Err(SvgError::Malformed("élément non fermé".into()));
        }
        Ok(SanitizedSvg { svg: self.out, removed: self.removed })
    }

    /// `true` si le contenu courant est ignoré (sous un élément retiré).
    fn skipping(&self) -> bool {
        self.stack.iter().any(|f| !f.kept)
    }

    fn open(&mut self, e: &BytesStart<'_>, empty: bool) -> Result<(), SvgError> {
        self.elements += 1;
        if self.elements > MAX_ELEMENTS {
            return Err(SvgError::Forbidden(format!("plus de {MAX_ELEMENTS} éléments")));
        }
        if self.stack.len() >= MAX_DEPTH {
            return Err(SvgError::Forbidden(format!("imbrication de plus de {MAX_DEPTH} niveaux")));
        }
        if self.root_closed {
            return Err(SvgError::Malformed("plusieurs éléments racine".into()));
        }
        let raw_name = e.name().as_ref().to_string();
        let is_root = !self.root_seen;
        if is_root {
            if raw_name != "svg" {
                return Err(SvgError::NotSvg(format!("racine <{raw_name}> au lieu de <svg>")));
            }
            self.root_seen = true;
        }
        // Sous un élément retiré, ou dans un <style> : ignoré.
        let known = ELEMENTS.iter().find(|n| **n == raw_name).copied();
        let kept = match known {
            Some(name) if !self.skipping() && self.style.is_none() => Some(name),
            _ => None,
        };
        let Some(name) = kept else {
            if !self.skipping() {
                self.removed += 1;
            }
            // (La racine `<svg>` est toujours gardée : jamais ici.)
            if !empty {
                self.stack.push(Frame { kept: false, name: "" });
            }
            return Ok(());
        };
        let attrs = self.attributes(e, name, is_root)?;
        self.out.push('<');
        self.out.push_str(name);
        if is_root {
            self.out.push_str(" xmlns=\"");
            self.out.push_str(SVG_NS);
            self.out.push('"');
        }
        for (k, v) in attrs {
            self.out.push(' ');
            self.out.push_str(k);
            self.out.push_str("=\"");
            escape_into(&mut self.out, &v, true);
            self.out.push('"');
        }
        if empty {
            self.out.push_str("/>");
            if is_root {
                self.root_closed = true;
            }
        } else {
            self.out.push('>');
            if name == "style" {
                self.style = Some(String::new());
            }
            self.stack.push(Frame { kept: true, name });
        }
        Ok(())
    }

    /// Attributs gardés de `e` (nom émis, valeur décodée).
    fn attributes(&mut self, e: &BytesStart<'_>, element: &str, is_root: bool) -> Result<Vec<(&'static str, String)>, SvgError> {
        let mut kept = Vec::new();
        for attr in e.attributes() {
            let attr = attr.map_err(malformed)?;
            let key = attr.key.as_ref().to_string();
            let value = attr.normalized_value(XmlVersion::Implicit1_0).map_err(|err| match err {
                quick_xml::Error::Escape(e) => SvgError::Forbidden(format!("attribut « {key} » : {e}")),
                other => malformed(other),
            })?;
            if key == "xmlns" {
                if is_root && value.trim() != SVG_NS {
                    return Err(SvgError::NotSvg(format!("espace de noms « {} »", value.trim())));
                }
                // Repris par nous à la racine ; ailleurs, retiré.
                if !is_root || value.trim() != SVG_NS {
                    self.removed += 1;
                }
                continue;
            }
            if key.starts_with("xmlns:") {
                continue;
            }
            if key == "href" || key == "xlink:href" {
                if HREF_ELEMENTS.contains(&element) && is_local_ref(value.trim()) {
                    kept.push(("href", value.trim().to_string()));
                } else {
                    self.removed += 1;
                }
                continue;
            }
            let Some(name) = ATTRIBUTES.iter().find(|n| **n == key).copied() else {
                self.removed += 1;
                continue;
            };
            let clean = if name == "style" { sanitize_css(&value) } else { safe_value(&value).then(|| value.into_owned()) };
            match clean {
                Some(v) => kept.push((name, v)),
                None => self.removed += 1,
            }
        }
        Ok(kept)
    }

    fn close(&mut self) -> Result<(), SvgError> {
        let Some(frame) = self.stack.pop() else {
            return Err(SvgError::Malformed("balise fermante sans ouvrante".into()));
        };
        if frame.kept {
            if frame.name == "style" {
                let css = self.style.take().unwrap_or_default();
                match sanitize_css(&css) {
                    Some(css) => escape_into(&mut self.out, &css, false),
                    None => self.removed += 1,
                }
            }
            self.out.push_str("</");
            self.out.push_str(frame.name);
            self.out.push('>');
        }
        if self.stack.is_empty() {
            self.root_closed = true;
        }
        Ok(())
    }

    fn text(&mut self, s: &str) -> Result<(), SvgError> {
        if self.stack.is_empty() {
            if s.trim().is_empty() {
                return Ok(());
            }
            return Err(SvgError::Malformed("texte hors de l'élément <svg>".into()));
        }
        if self.skipping() {
            return Ok(());
        }
        match self.style.as_mut() {
            Some(buf) => buf.push_str(s),
            None => escape_into(&mut self.out, s, false),
        }
        Ok(())
    }
}

/// Ancre locale `#id` (caractères d'un identifiant XML simple).
fn is_local_ref(v: &str) -> bool {
    let Some(id) = v.strip_prefix('#') else { return false };
    let mut chars = id.chars();
    chars.next().is_some_and(|c| c.is_alphabetic() || c == '_')
        && chars.all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

/// Minuscules, sans espaces ni caractères de contrôle (pour chercher un jeton
/// coupé par des espaces : `java script:`, `url (`…).
fn squeeze(v: &str) -> String {
    v.chars().filter(|c| !c.is_whitespace() && !c.is_control()).flat_map(char::to_lowercase).collect()
}

/// Valeur d'attribut (hors `style`) sans jeton interdit, et dont chaque `url(…)`
/// vise une ancre locale.
fn safe_value(v: &str) -> bool {
    let s = squeeze(v);
    !v.contains('\\') && !FORBIDDEN_TOKENS.iter().any(|t| s.contains(t)) && urls_are_local(&s)
}

/// Chaque `url(…)` de `s` (déjà passé par [`squeeze`]) vise `#id`.
fn urls_are_local(s: &str) -> bool {
    let mut rest = s;
    while let Some(i) = rest.find("url(") {
        let after = &rest[i + 4..];
        let Some(end) = after.find(')') else { return false };
        let target = after[..end].trim_matches(|c| c == '"' || c == '\'');
        if !is_local_ref(target) {
            return false;
        }
        rest = &after[end + 1..];
    }
    true
}

/// CSS d'un attribut `style` ou d'un élément `<style>` : `Some(css sans
/// commentaires)` si elle est sûre, sinon `None` (retirée entière). Refus :
/// échappement `\` (masquerait un mot), commentaire non fermé, toute règle `@`
/// (`@import`, `@font-face`, `@namespace`…), jeton interdit, `url(` vers autre
/// chose qu'une ancre locale, `<` (fermerait l'élément).
pub fn sanitize_css(css: &str) -> Option<String> {
    if css.contains('\\') || css.contains('<') {
        return None;
    }
    let mut out = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(i) = rest.find("/*") {
        out.push_str(&rest[..i]);
        out.push(' ');
        let end = rest[i + 2..].find("*/")?;
        rest = &rest[i + 2 + end + 2..];
    }
    out.push_str(rest);
    let s = squeeze(&out);
    if s.contains('@') || FORBIDDEN_TOKENS.iter().any(|t| s.contains(t)) || !urls_are_local(&s) {
        return None;
    }
    Some(out)
}

/// Échappe `s` pour un texte (`attr = false`) ou une valeur entre guillemets ;
/// retire les caractères interdits en XML 1.0.
fn escape_into(out: &mut String, s: &str, attr: bool) {
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' if attr => out.push_str("&quot;"),
            '\t' | '\n' | '\r' => out.push(c),
            c if (c as u32) < 0x20 || c == '\u{fffe}' || c == '\u{ffff}' => {}
            c => out.push(c),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(s: &str) -> SanitizedSvg {
        sanitize_svg(s).unwrap_or_else(|e| panic!("{s} : {e}"))
    }

    fn svg(inner: &str) -> String {
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50">{inner}</svg>"#)
    }

    /// Le SVG assaini ne contient aucun de ces motifs (minuscules).
    fn assert_clean(out: &str) {
        // L'espace de noms émis par nous à la racine mis à part.
        let low = out.replacen(SVG_NS, "", 1).to_lowercase();
        for bad in
            ["<script", "foreignobject", "onload", "onclick", "onerror", "javascript", "<image", "<iframe", "@import", "http:", "https:", "data:", "<!doctype", "<!entity", "<set", "<animate", "<a ", "<a>", "xlink:href", "<?"]
        {
            assert!(!low.contains(bad), "« {bad} » reste dans {out}");
        }
    }

    #[test]
    fn a_simple_chart_is_kept() {
        let input = svg(
            r##"<title>Ventes</title><g fill="#4a90d9" stroke="none"><rect x="10" y="20" width="15" height="30"/><rect x="30" y="10" width="15" height="40"/></g><line x1="0" y1="50" x2="100" y2="50" stroke="#333" stroke-width="1"/><text x="10" y="48" font-size="4" text-anchor="middle">Janv. &amp; févr. &lt;2026&gt;</text>"##,
        );
        let r = ok(&input);
        assert_eq!(r.removed, 0, "{}", r.svg);
        assert!(r.svg.starts_with(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50">"#));
        assert!(r.svg.contains(r#"<rect x="10" y="20" width="15" height="30"/>"#));
        assert!(r.svg.contains("Janv. &amp; févr. &lt;2026&gt;"));
        assert!(r.svg.ends_with("</svg>"));
        // Idempotent : le résultat repasse sans changement.
        assert_eq!(ok(&r.svg).svg, r.svg);
    }

    #[test]
    fn fence_bom_and_xml_declaration_are_tolerated() {
        let inner = svg(r#"<circle cx="5" cy="5" r="4"/>"#);
        for input in [
            format!("```svg\n{inner}\n```"),
            format!("```xml\r\n<?xml version=\"1.0\" encoding=\"UTF-8\"?>\r\n{inner}\r\n```\r\n"),
            format!("\u{feff}  {inner}  "),
            format!("<?xml version=\"1.0\"?>\n<!-- auteur -->\n{inner}"),
        ] {
            let r = ok(&input);
            assert!(r.svg.starts_with("<svg ") && r.svg.contains(r#"<circle cx="5" cy="5" r="4"/>"#), "{}", r.svg);
        }
        // Sans xmlns : ajouté.
        assert!(ok(r#"<svg viewBox="0 0 1 1"/>"#).svg.starts_with(r#"<svg xmlns="http://www.w3.org/2000/svg""#));
    }

    #[test]
    fn active_elements_are_removed_with_their_content() {
        let attacks = [
            r#"<script>alert(1)</script>"#,
            r#"<script type="text/javascript"><![CDATA[alert(1)]]></script>"#,
            r#"<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml"><iframe src="https://x"/></div></foreignObject>"#,
            r#"<image href="https://evil.example/x.png" width="10" height="10"/>"#,
            r#"<image xlink:href="data:image/png;base64,AAAA"/>"#,
            r#"<a href="javascript:alert(1)"><rect width="5" height="5"/></a>"#,
            r#"<a xlink:href="https://evil.example"><text>clic</text></a>"#,
            r#"<set attributeName="href" to="javascript:alert(1)"/>"#,
            r#"<animate attributeName="href" values="javascript:alert(1)"/>"#,
            r#"<iframe src="https://evil.example"/>"#,
            r#"<html:script xmlns:html="http://www.w3.org/1999/xhtml">alert(1)</html:script>"#,
            r#"<svg:script xmlns:svg="http://www.w3.org/2000/svg">alert(1)</svg:script>"#,
            r#"<g><g><script>alert(1)</script></g></g>"#,
            r#"<SCRIPT>alert(1)</SCRIPT>"#,
            r#"<feImage href="https://evil.example/x.svg"/>"#,
            r#"<use href="https://evil.example/s.svg#x"/>"#,
            r#"<handler xmlns:ev="http://www.w3.org/2001/xml-events" ev:event="load">alert(1)</handler>"#,
            r#"<style><script>alert(1)</script></style>"#,
        ];
        for a in attacks {
            let r = ok(&svg(a));
            assert_clean(&r.svg);
            assert!(r.removed >= 1, "{a} → {}", r.svg);
            assert!(!r.svg.contains("alert"), "{a} → {}", r.svg);
        }
    }

    #[test]
    fn dangerous_attributes_are_removed() {
        let attacks = [
            r#"<rect onload="alert(1)" width="1" height="1"/>"#,
            r#"<rect ONCLICK="alert(1)" width="1" height="1"/>"#,
            r#"<rect onmouseover = 'alert(1)' width="1" height="1"/>"#,
            r#"<use href="javascript:alert(1)"/>"#,
            r#"<use xlink:href="https://evil.example/a.svg#x" xmlns:xlink="http://www.w3.org/1999/xlink"/>"#,
            r#"<use href="data:image/svg+xml,%3Csvg%3E"/>"#,
            r##"<rect href="#a" width="1" height="1"/>"##,
            r#"<rect fill="url(https://evil.example/p.svg#g)" width="1" height="1"/>"#,
            r#"<rect fill="url( 'http://evil.example/p' )" width="1" height="1"/>"#,
            r#"<rect filter="url(data:image/svg+xml,x)" width="1" height="1"/>"#,
            r#"<rect fill="java&#x09;script:alert(1)" width="1" height="1"/>"#,
            r#"<rect style="fill:url(https://evil.example/x)" width="1" height="1"/>"#,
            r#"<rect style="background:url(javascript:alert(1))" width="1" height="1"/>"#,
            r##"<rect style="behavior: url(#x); fill: red" width="1" height="1"/>"##,
            r#"<rect style="fill: u\72l(https://evil.example)" width="1" height="1"/>"#,
            r#"<rect style="width: expression(alert(1))" width="1" height="1"/>"#,
            r#"<rect style="fill: red; /* commentaire non fermé" width="1" height="1"/>"#,
            r#"<rect style="background-image: image-set('https://evil.example/x.png' 1x)" width="1" height="1"/>"#,
            r#"<rect xml:base="https://evil.example/" width="1" height="1"/>"#,
            r#"<rect xlink:actuate="onLoad" width="1" height="1"/>"#,
            r#"<rect formaction="javascript:alert(1)" width="1" height="1"/>"#,
        ];
        for a in attacks {
            let r = ok(&svg(a));
            assert_clean(&r.svg);
            assert!(r.removed >= 1, "{a} → {}", r.svg);
            assert!(!r.svg.contains("alert") && !r.svg.contains("evil"), "{a} → {}", r.svg);
        }
    }

    #[test]
    fn local_references_are_kept() {
        let input = svg(
            r##"<defs><linearGradient id="g1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#000"/></linearGradient><path id="p" d="M0 0 L10 10"/></defs><rect fill="url(#g1)" style="stroke: url('#g1'); fill-opacity: .5" width="10" height="10"/><use xlink:href="#p" xmlns:xlink="http://www.w3.org/1999/xlink"/><text><textPath href="#p">abc</textPath></text>"##,
        );
        let r = ok(&input);
        assert_eq!(r.removed, 0, "{}", r.svg);
        assert!(r.svg.contains(r##"fill="url(#g1)""##));
        assert!(r.svg.contains(r##"<use href="#p"/>"##), "{}", r.svg);
        assert!(r.svg.contains(r##"<textPath href="#p">abc</textPath>"##));
        assert!(r.svg.contains("stroke: url('#g1')"));
    }

    #[test]
    fn style_element_is_filtered() {
        let safe = ok(&svg("<style>/* thème */ .bar { fill: #4a90d9; } text { font: 4px sans-serif; }</style>"));
        assert!(safe.svg.contains(".bar { fill: #4a90d9; }") && !safe.svg.contains("thème"), "{}", safe.svg);
        for bad in [
            "<style>@import url(https://evil.example/x.css);</style>",
            "<style>@import 'https://evil.example/x.css';</style>",
            "<style>@IMPORT 'x.css';</style>",
            "<style>@font-face { font-family: x; src: url(https://evil.example/f.woff) }</style>",
            "<style>.a { background: url(https://evil.example/t.png) }</style>",
            "<style>.a { background: url(\"//evil.example/t.png\") }</style>",
            "<style><![CDATA[ .a { background: url(http://evil.example/t) } ]]></style>",
            "<style>.a { fill: u\\72l(http://evil.example) }</style>",
            "<style>.a { -moz-binding: url(#x) }</style>",
            "<style>@namespace x url(http://evil.example);</style>",
        ] {
            let r = ok(&svg(bad));
            assert_eq!(r.svg, svg("<style></style>"), "{bad}");
            assert_eq!(r.removed, 1, "{bad}");
        }
    }

    #[test]
    fn refusals() {
        let cases: Vec<(String, &str)> = vec![
            (String::new(), "vide"),
            ("   ".into(), "vide"),
            ("```svg\n```".into(), "vide"),
            (format!(r#"<!DOCTYPE svg [<!ENTITY x "y">]>{}"#, svg("<text>&x;</text>")), "DOCTYPE"),
            (r#"<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg/>"#.into(), "DOCTYPE"),
            (svg("<text>&xxe;</text>"), "entité"),
            (svg(r#"<rect fill="&xxe;"/>"#), "entité"),
            (format!(r#"<?xml-stylesheet href="https://evil.example/x.css"?>{}"#, svg("")), "instruction"),
            (svg(r#"<?php echo 1 ?>"#), "instruction"),
            (r#"<html><svg/></html>"#.into(), "racine"),
            (r#"<svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>"#.into(), "racine"),
            (r#"<svg xmlns="http://www.w3.org/1999/xhtml"/>"#.into(), "espace de noms"),
            (r#"<svg/><svg/>"#.into(), "racines"),
            (format!("texte {}", svg("")), "texte"),
            (format!("{} texte", svg("")), "texte"),
            (r#"<svg><rect></svg>"#.into(), "mal formé"),
            (r#"<svg><g>"#.into(), "non fermé"),
            (r#"<svg a="1" a="2"/>"#.into(), "doublon"),
            ("pas du tout du XML".into(), "texte"),
            (svg(&"<g>".repeat(MAX_DEPTH + 1)), "profondeur"),
        ];
        for (input, why) in cases {
            assert!(sanitize_svg(&input).is_err(), "{why} : {input} → {:?}", sanitize_svg(&input));
        }
        let big = svg(&format!("<desc>{}</desc>", "x".repeat(MAX_CHART_SVG_BYTES)));
        assert!(matches!(sanitize_svg(&big), Err(SvgError::TooLarge(_))));
        let many = svg(&"<rect/>".repeat(MAX_ELEMENTS + 1));
        assert!(many.len() < MAX_CHART_SVG_BYTES);
        assert!(matches!(sanitize_svg(&many), Err(SvgError::Forbidden(_))));
    }

    #[test]
    fn character_references_and_controls() {
        let r = ok(&svg("<text>&#233;t&#xE9; &#x1; &quot;ok&apos;</text>"));
        assert!(r.svg.contains("<text>été  \"ok'</text>"), "{}", r.svg);
        // Valeur d'attribut : guillemets échappés, pas d'injection d'attribut.
        let r = ok(&svg(r#"<rect id='a" onload="alert(1)' width="1"/>"#));
        assert!(r.svg.contains(r#"id="a&quot; onload=&quot;alert(1)""#), "{}", r.svg);
        assert_eq!(ok(&r.svg).svg, r.svg);
    }
}
