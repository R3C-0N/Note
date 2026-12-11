//! Analyseur de texte partagé par l'index et les requêtes : découpage simple,
//! minuscules, suppression des accents. Pas de racinisation (stemming) : elle
//! casserait la recherche par préfixe au fil de la frappe.

use tantivy::Index;
use tantivy::tokenizer::{
    AsciiFoldingFilter, LowerCaser, RemoveLongFilter, SimpleTokenizer, TextAnalyzer, TokenStream,
};

/// Nom sous lequel l'analyseur est enregistré dans l'index.
pub(crate) const TOKENIZER_NAME: &str = "note_fr";

pub(crate) fn build() -> TextAnalyzer {
    TextAnalyzer::builder(SimpleTokenizer::default())
        .filter(RemoveLongFilter::limit(64))
        .filter(LowerCaser)
        .filter(AsciiFoldingFilter)
        .build()
}

pub(crate) fn register(index: &Index) {
    index.tokenizers().register(TOKENIZER_NAME, build());
}

/// Jetons normalisés de `text`.
pub(crate) fn tokens(analyzer: &mut TextAnalyzer, text: &str) -> Vec<String> {
    let mut stream = analyzer.token_stream(text);
    let mut out = Vec::new();
    while stream.advance() {
        out.push(stream.token().text.clone());
    }
    out
}
