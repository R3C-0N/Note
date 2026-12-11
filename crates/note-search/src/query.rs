//! Construction de la requête tantivy à partir du texte libre de l'utilisateur.
//!
//! Le texte n'est pas passé au `QueryParser` (dont la syntaxe peut échouer) :
//! il est découpé avec l'analyseur de l'index, et chaque jeton devient une
//! clause obligatoire.

use tantivy::Term;
use tantivy::query::{BooleanQuery, BoostQuery, FuzzyTermQuery, Occur, Query, TermQuery};
use tantivy::schema::{Field, IndexRecordOption};
use tantivy::tokenizer::TextAnalyzer;

use crate::analyzer;

/// Longueur minimale (en caractères) d'un terme pour tolérer une faute.
pub(crate) const FUZZY_MIN_CHARS: usize = 4;

const FUZZY_BOOST: f32 = 0.5;
const PREFIX_BOOST: f32 = 0.8;

/// Termes normalisés d'une requête ; le dernier est traité comme un préfixe.
pub(crate) struct QueryTerms {
    terms: Vec<String>,
}

impl QueryTerms {
    pub(crate) fn parse(analyzer: &mut TextAnalyzer, query: &str) -> Self {
        let mut terms = analyzer::tokens(analyzer, query);
        terms.dedup();
        QueryTerms { terms }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.terms.is_empty()
    }

    fn is_last(&self, i: usize) -> bool {
        i + 1 == self.terms.len()
    }

    /// Poids de surlignage si `token` (déjà normalisé) correspond à un terme de la requête.
    pub(crate) fn match_weight(&self, token: &str) -> Option<f32> {
        let mut best: Option<f32> = None;
        for (i, term) in self.terms.iter().enumerate() {
            let weight = if token == term {
                1.0
            } else if self.is_last(i) && token.starts_with(term.as_str()) {
                PREFIX_BOOST
            } else if term.chars().count() >= FUZZY_MIN_CHARS && within_one_edit(term, token) {
                FUZZY_BOOST
            } else {
                continue;
            };
            best = Some(best.map_or(weight, |b: f32| b.max(weight)));
        }
        best
    }
}

/// Requête : chaque terme est obligatoire ; pour chacun, correspondance exacte,
/// par préfixe (dernier terme) ou à une faute près, dans le titre ou le contenu.
pub(crate) fn build(
    terms: &QueryTerms,
    title: Field,
    content: Field,
    title_boost: f32,
) -> BooleanQuery {
    let clauses = terms
        .terms
        .iter()
        .enumerate()
        .map(|(i, text)| {
            let mut alternatives: Vec<(Occur, Box<dyn Query>)> = Vec::new();
            for (field, boost) in [(title, title_boost), (content, 1.0)] {
                for q in term_variants(field, text, terms.is_last(i)) {
                    alternatives.push((Occur::Should, Box::new(BoostQuery::new(q, boost))));
                }
            }
            (
                Occur::Must,
                Box::new(BooleanQuery::new(alternatives)) as Box<dyn Query>,
            )
        })
        .collect();
    BooleanQuery::new(clauses)
}

fn term_variants(field: Field, text: &str, is_last: bool) -> Vec<Box<dyn Query>> {
    let term = Term::from_field_text(field, text);
    let mut out: Vec<Box<dyn Query>> = vec![Box::new(TermQuery::new(
        term.clone(),
        IndexRecordOption::WithFreqs,
    ))];
    if is_last {
        out.push(Box::new(BoostQuery::new(
            Box::new(FuzzyTermQuery::new_prefix(term.clone(), 0, true)),
            PREFIX_BOOST,
        )));
    }
    if text.chars().count() >= FUZZY_MIN_CHARS {
        out.push(Box::new(BoostQuery::new(
            Box::new(FuzzyTermQuery::new(term, 1, true)),
            FUZZY_BOOST,
        )));
    }
    out
}

/// Distance de Damerau-Levenshtein (transposition adjacente comptée 1) ≤ 1.
fn within_one_edit(a: &str, b: &str) -> bool {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let (la, lb) = (a.len(), b.len());
    if la.abs_diff(lb) > 1 {
        return false;
    }
    let prefix = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    if prefix == la && prefix == lb {
        return true;
    }
    let (ra, rb) = (&a[prefix..], &b[prefix..]);
    match la.cmp(&lb) {
        std::cmp::Ordering::Equal => {
            // substitution, ou transposition de deux caractères voisins
            ra[1..] == rb[1..]
                || (ra.len() >= 2 && ra[0] == rb[1] && ra[1] == rb[0] && ra[2..] == rb[2..])
        }
        std::cmp::Ordering::Less => ra == &rb[1..],
        std::cmp::Ordering::Greater => &ra[1..] == rb,
    }
}

#[cfg(test)]
mod tests {
    use super::within_one_edit;

    #[test]
    fn one_edit() {
        assert!(within_one_edit("markdwn", "markdown"));
        assert!(within_one_edit("markdown", "markdwon"));
        assert!(within_one_edit("chat", "chit"));
        assert!(within_one_edit("chat", "chat"));
        assert!(!within_one_edit("chat", "chien"));
        assert!(!within_one_edit("abcd", "badc"));
    }
}
