//! Contrat de recherche plein texte.
//!
//! L'implémentation tantivy vit dans une autre crate (`note-search`) ; la couche
//! Tauri l'adapte à [`SearchIndexer`] et la passe à [`crate::FsPageStore`].

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::CoreError;

/// Document à indexer (une page).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexDoc {
    pub id: Uuid,
    pub title: String,
    /// Chemin relatif, séparateur `/`.
    pub relative_path: String,
    /// Markdown brut complet.
    pub content: String,
}

/// Résultat de recherche.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub id: Uuid,
    pub title: String,
    pub relative_path: String,
    pub snippet: String,
    pub score: f32,
}

/// Index de recherche branché sur le store. Le store appelle `upsert`/`remove`
/// à chaque mutation et `rebuild` à chaque (re)chargement du workspace.
pub trait SearchIndexer: Send + Sync {
    fn upsert(&self, doc: &IndexDoc) -> Result<(), CoreError>;
    fn remove(&self, id: Uuid) -> Result<(), CoreError>;
    fn rebuild(&self, docs: &[IndexDoc]) -> Result<(), CoreError>;
    fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>, CoreError>;
}

const SNIPPET_RADIUS: usize = 60;

/// Recherche de repli sans index : sous-chaîne insensible à la casse sur le
/// titre (score 2) et le contenu (score 1), triée par score puis titre.
pub(crate) fn fallback_search(docs: &[IndexDoc], query: &str, limit: usize) -> Vec<SearchHit> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() || limit == 0 {
        return Vec::new();
    }
    let mut hits: Vec<SearchHit> = docs
        .iter()
        .filter_map(|d| {
            let in_title = d.title.to_lowercase().contains(&needle);
            let content_pos = find_char_pos(&d.content, &needle);
            if !in_title && content_pos.is_none() {
                return None;
            }
            let score =
                if in_title { 2.0 } else { 0.0 } + if content_pos.is_some() { 1.0 } else { 0.0 };
            Some(SearchHit {
                id: d.id,
                title: d.title.clone(),
                relative_path: d.relative_path.clone(),
                snippet: make_snippet(&d.content, content_pos, needle.chars().count()),
                score,
            })
        })
        .collect();
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });
    hits.truncate(limit);
    hits
}

/// Position (en caractères) de `needle` (déjà en minuscules) dans `hay`.
fn find_char_pos(hay: &str, needle: &str) -> Option<usize> {
    let lower: Vec<char> = hay.chars().flat_map(char::to_lowercase).collect();
    let n: Vec<char> = needle.chars().collect();
    if n.len() > lower.len() {
        return None;
    }
    // `to_lowercase` peut allonger certains caractères : la position est approchée
    // dans ces rares cas, ce qui suffit pour un extrait.
    (0..=lower.len() - n.len()).find(|&i| lower[i..i + n.len()] == n[..])
}

fn make_snippet(content: &str, pos: Option<usize>, len: usize) -> String {
    let chars: Vec<char> = content.chars().collect();
    let (start, end) = match pos {
        Some(p) => (
            p.saturating_sub(SNIPPET_RADIUS),
            (p + len + SNIPPET_RADIUS).min(chars.len()),
        ),
        None => (0, (2 * SNIPPET_RADIUS).min(chars.len())),
    };
    let start = start.min(chars.len());
    let mut s: String = chars[start..end]
        .iter()
        .map(|c| if c.is_whitespace() { ' ' } else { *c })
        .collect();
    s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if start > 0 {
        s.insert(0, '…');
    }
    if end < chars.len() {
        s.push('…');
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(title: &str, content: &str) -> IndexDoc {
        IndexDoc {
            id: Uuid::new_v4(),
            title: title.into(),
            relative_path: format!("{title}.md"),
            content: content.into(),
        }
    }

    #[test]
    fn case_insensitive_title_first() {
        let docs = [
            doc("Recette", "rien"),
            doc("Autre", "une RECETTE de crêpes"),
            doc("X", "y"),
        ];
        let hits = fallback_search(&docs, "recette", 10);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].title, "Recette");
        assert!(hits[1].snippet.contains("RECETTE"));
        assert!(fallback_search(&docs, "  ", 10).is_empty());
        assert_eq!(fallback_search(&docs, "e", 1).len(), 1);
    }
}
