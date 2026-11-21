//! Port de `Note.FileSystem/Helpers/FileNameHelper.cs`, durci pour Windows.

use std::collections::HashSet;

/// Caractères remplacés par `_` (FileNameHelper.cs:5).
const INVALID_CHARS: [char; 9] = ['\\', '/', ':', '*', '?', '"', '<', '>', '|'];

/// Noms de périphériques réservés par Windows (avec ou sans extension).
const RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Longueur max (en unités UTF-16, comme Windows) d'un nom avant extension.
const MAX_STEM_UTF16: usize = 200;

/// Longueur max (unités UTF-16) d'un chemin absolu sous Windows sans support
/// des chemins longs (MAX_PATH = 260, marge pour `.~note-*.tmp` non comprise).
pub const MAX_PATH_UTF16: usize = 250;

/// Fichier portant le contenu et le frontmatter d'une page-dossier.
pub const INDEX_FILE: &str = "_index.md";

fn sanitize(title: &str) -> Option<String> {
    if title.trim().is_empty() {
        return None;
    }
    let replaced: String = title
        .chars()
        .map(|c| if INVALID_CHARS.contains(&c) || c.is_control() { '_' } else { c })
        .collect();
    // Windows retire silencieusement les points et espaces finaux.
    let mut s = replaced.trim().trim_end_matches(['.', ' ']).trim().to_string();
    if s.encode_utf16().count() > MAX_STEM_UTF16 {
        // Windows limite un composant à 255 unités UTF-16 : on coupe à 200.
        let mut units = 0;
        s = s
            .chars()
            .take_while(|c| {
                units += c.len_utf16();
                units <= MAX_STEM_UTF16
            })
            .collect::<String>()
            .trim_end_matches(['.', ' '])
            .to_string();
    }
    if s.is_empty() {
        return None;
    }
    let base = s.split('.').next().unwrap_or("").trim_end();
    if RESERVED.iter().any(|r| r.eq_ignore_ascii_case(base)) {
        s.push('_');
    }
    Some(s)
}

/// `TitleToFileName` (FileNameHelper.cs:7-13) : titre vide donne `Untitled.md`.
/// En plus du .NET : noms réservés Windows suffixés par `_`, points/espaces finaux
/// retirés, caractères de contrôle remplacés, longueur bornée, et `_index` évité
/// (sinon la page serait lue comme l'index d'un dossier).
pub fn title_to_file_name(title: &str) -> String {
    let mut stem = sanitize(title).unwrap_or_else(|| "Untitled".to_string());
    if stem.eq_ignore_ascii_case("_index") {
        stem.push('_');
    }
    format!("{stem}.md")
}

/// `TitleToFolderName` (FileNameHelper.cs:20-25) : titre vide donne `New Folder`.
pub fn title_to_folder_name(title: &str) -> String {
    sanitize(title).unwrap_or_else(|| "New Folder".to_string())
}

/// `FileNameToTitle` = `Path.GetFileNameWithoutExtension` (FileNameHelper.cs:15-18).
pub fn file_name_to_title(file_name: &str) -> String {
    match file_name.rfind('.') {
        Some(idx) => file_name[..idx].to_string(),
        None => file_name.to_string(),
    }
}

/// `MakeUnique` (FileNameHelper.cs:27-40) : `Nom (2).md`, `Nom (3).md`…
/// `existing` contient des noms **en minuscules** (comparaison insensible à la casse
/// comme `StringComparer.OrdinalIgnoreCase`). `has_extension` vaut `false` pour un
/// dossier (le .NET prenait à tort `.2` comme extension de `v1.2`).
pub fn make_unique(name: &str, existing: &HashSet<String>, has_extension: bool) -> String {
    if !existing.contains(&name.to_lowercase()) {
        return name.to_string();
    }
    let (base, ext) = match (has_extension, name.rfind('.')) {
        (true, Some(idx)) => (&name[..idx], &name[idx..]),
        _ => (name, ""),
    };
    let mut counter = 2;
    loop {
        let candidate = format!("{base} ({counter}){ext}");
        if !existing.contains(&candidate.to_lowercase()) {
            return candidate;
        }
        counter += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(names: &[&str]) -> HashSet<String> {
        names.iter().map(|s| s.to_lowercase()).collect()
    }

    #[test]
    fn dotnet_rules() {
        assert_eq!(title_to_file_name("Ma page"), "Ma page.md");
        assert_eq!(title_to_file_name("a/b:c*d?e\"f<g>h|i\\j"), "a_b_c_d_e_f_g_h_i_j.md");
        assert_eq!(title_to_file_name("   "), "Untitled.md");
        assert_eq!(title_to_file_name("  x  "), "x.md");
        assert_eq!(title_to_folder_name(""), "New Folder");
        assert_eq!(title_to_folder_name("Projets"), "Projets");
        assert_eq!(file_name_to_title("Ma page.md"), "Ma page");
        assert_eq!(file_name_to_title("v1.2.md"), "v1.2");
    }

    #[test]
    fn windows_hardening() {
        assert_eq!(title_to_file_name("CON"), "CON_.md");
        assert_eq!(title_to_file_name("nul.txt"), "nul.txt_.md");
        assert_eq!(title_to_folder_name("com1"), "com1_");
        assert_eq!(title_to_file_name("Fin..."), "Fin.md");
        assert_eq!(title_to_file_name("..."), "Untitled.md");
        assert_eq!(title_to_file_name("a\tb"), "a_b.md");
        assert_eq!(title_to_file_name("_index"), "_index_.md");
        assert_eq!(title_to_folder_name("_index"), "_index");
        assert_eq!(title_to_file_name(&"x".repeat(300)).len(), 203);
        // 150 emojis = 300 unités UTF-16 : coupé à 100 emojis (200 unités).
        let stem = file_name_to_title(&title_to_file_name(&"😀".repeat(150)));
        assert_eq!(stem.encode_utf16().count(), 200);
    }

    #[test]
    fn unique_names() {
        let existing = set(&["Untitled.md", "untitled (2).md"]);
        assert_eq!(make_unique("Untitled.md", &existing, true), "Untitled (3).md");
        assert_eq!(make_unique("Autre.md", &existing, true), "Autre.md");
        let dirs = set(&["v1.2"]);
        assert_eq!(make_unique("V1.2", &dirs, false), "V1.2 (2)");
    }
}
