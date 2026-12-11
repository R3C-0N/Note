//! Moteur de recherche plein texte de NoteApp, basé sur [tantivy].
//!
//! Une [`SearchIndex`] indexe des pages ([`IndexDoc`]) et répond à des requêtes
//! en texte libre tapées par l'utilisateur ([`SearchIndex::search`]) :
//!
//! - insensible à la casse et aux accents (« eleve » trouve « Élève ») ;
//! - préfixe sur le dernier terme (recherche au fil de la frappe) ;
//! - tolérance d'une faute pour les termes de 4 caractères ou plus ;
//! - tous les termes sont requis (ET) ;
//! - ne renvoie jamais d'erreur de syntaxe : la requête est découpée avec le
//!   même analyseur que l'index, les caractères spéciaux sont ignorés.
//!
//! L'index sur disque vit normalement dans `<workspace>/.note/search-index/`.

mod analyzer;
mod error;
mod query;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tantivy::collector::TopDocs;
use tantivy::directory::error::LockError;
use tantivy::schema::{
    Field, IndexRecordOption, STORED, STRING, Schema, TextFieldIndexing, TextOptions, Value,
};
use tantivy::snippet::SnippetGenerator;
use tantivy::{
    Index, IndexReader, IndexWriter, ReloadPolicy, TantivyDocument, TantivyError, Term, doc,
};
use uuid::Uuid;

pub use error::SearchError;

/// Version du schéma de l'index. À incrémenter dès que le schéma ou l'analyseur
/// change : un index existant d'une autre version est alors recréé (il faut
/// ensuite appeler [`SearchIndex::rebuild`]).
pub const SCHEMA_VERSION: u32 = 1;

/// Nom du fichier, placé dans le dossier de l'index, qui contient la version du schéma.
pub const SCHEMA_VERSION_FILE: &str = "note-search-schema.version";

/// Nombre maximal de caractères d'un extrait.
pub const SNIPPET_MAX_CHARS: usize = 160;

const WRITER_MEMORY_BYTES: usize = 32 * 1024 * 1024;
const TITLE_BOOST: f32 = 3.0;

/// Résultat type des opérations de ce crate.
pub type Result<T> = std::result::Result<T, SearchError>;

/// Une page à indexer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexDoc {
    pub id: Uuid,
    pub title: String,
    pub relative_path: String,
    /// Contenu Markdown brut.
    pub content: String,
}

/// Un résultat de recherche.
#[derive(Debug, Clone, PartialEq)]
pub struct SearchHit {
    pub id: Uuid,
    pub title: String,
    pub relative_path: String,
    /// Extrait du contenu, en texte brut (pas de HTML).
    pub snippet: String,
    pub score: f32,
    /// Plages d'octets (début, fin) de `snippet` qui correspondent à la requête.
    pub highlights: Vec<(usize, usize)>,
}

#[derive(Clone, Copy)]
struct Fields {
    id: Field,
    title: Field,
    relative_path: Field,
    content: Field,
}

/// Index de recherche plein texte. `Send + Sync` : peut être partagé via `Arc`.
pub struct SearchIndex {
    reader: IndexReader,
    writer: Mutex<IndexWriter>,
    fields: Fields,
    dir: Option<PathBuf>,
}

impl std::fmt::Debug for SearchIndex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SearchIndex")
            .field("dir", &self.dir)
            .finish_non_exhaustive()
    }
}

fn build_schema() -> (Schema, Fields) {
    let mut builder = Schema::builder();
    let text = |stored: bool| {
        let indexing = TextFieldIndexing::default()
            .set_tokenizer(analyzer::TOKENIZER_NAME)
            .set_index_option(IndexRecordOption::WithFreqsAndPositions);
        let opts = TextOptions::default().set_indexing_options(indexing);
        if stored { opts.set_stored() } else { opts }
    };
    let id = builder.add_text_field("id", STRING | STORED);
    let title = builder.add_text_field("title", text(true));
    let relative_path = builder.add_text_field("relative_path", STORED);
    let content = builder.add_text_field("content", text(true));
    (
        builder.build(),
        Fields {
            id,
            title,
            relative_path,
            content,
        },
    )
}

impl SearchIndex {
    /// Crée ou ouvre un index sur disque dans `dir` (créé au besoin).
    ///
    /// Si l'index existant est illisible ou d'une autre version de schéma, le
    /// dossier est vidé et un index vide est recréé : l'appelant doit alors le
    /// remplir avec [`SearchIndex::rebuild`] (voir [`SearchIndex::doc_count`]).
    ///
    /// Renvoie [`SearchError::Locked`] si un autre processus écrit déjà dans cet index.
    pub fn open(dir: &Path) -> Result<Self> {
        fs::create_dir_all(dir).map_err(|e| SearchError::io(dir, e))?;
        let (schema, fields) = build_schema();

        let index = match Self::try_open_existing(dir, &schema)? {
            Some(index) => index,
            None => {
                Self::wipe_dir(dir)?;
                let index = Index::create_in_dir(dir, schema)?;
                let version_file = dir.join(SCHEMA_VERSION_FILE);
                fs::write(&version_file, SCHEMA_VERSION.to_string())
                    .map_err(|e| SearchError::io(&version_file, e))?;
                index
            }
        };
        Self::from_index(index, fields, Some(dir.to_path_buf()))
    }

    /// Crée un index en mémoire (tests, index temporaire).
    pub fn open_in_ram() -> Result<Self> {
        let (schema, fields) = build_schema();
        Self::from_index(Index::create_in_ram(schema), fields, None)
    }

    /// Ouvre l'index existant s'il est compatible ; `None` s'il faut le recréer.
    fn try_open_existing(dir: &Path, schema: &Schema) -> Result<Option<Index>> {
        let version = fs::read_to_string(dir.join(SCHEMA_VERSION_FILE)).ok();
        if version.as_deref().map(str::trim) != Some(&SCHEMA_VERSION.to_string()) {
            return Ok(None);
        }
        match Index::open_in_dir(dir) {
            Ok(index) if index.schema() == *schema => Ok(Some(index)),
            Ok(_) => Ok(None),
            Err(TantivyError::LockFailure(_, _)) => Err(SearchError::Locked {
                path: dir.to_path_buf(),
            }),
            // Index absent, corrompu ou illisible : on le reconstruit.
            Err(_) => Ok(None),
        }
    }

    /// Vide le contenu du dossier de l'index (sans supprimer le dossier lui-même).
    fn wipe_dir(dir: &Path) -> Result<()> {
        let entries = fs::read_dir(dir).map_err(|e| SearchError::io(dir, e))?;
        for entry in entries {
            let path = entry.map_err(|e| SearchError::io(dir, e))?.path();
            let res = if path.is_dir() {
                fs::remove_dir_all(&path)
            } else {
                fs::remove_file(&path)
            };
            res.map_err(|e| SearchError::io(&path, e))?;
        }
        Ok(())
    }

    fn from_index(index: Index, fields: Fields, dir: Option<PathBuf>) -> Result<Self> {
        analyzer::register(&index);
        let writer = index
            .writer_with_num_threads(1, WRITER_MEMORY_BYTES)
            .map_err(|e| match e {
                TantivyError::LockFailure(LockError::LockBusy, _) => SearchError::Locked {
                    path: dir.clone().unwrap_or_default(),
                },
                other => other.into(),
            })?;
        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()?;
        Ok(SearchIndex {
            reader,
            writer: Mutex::new(writer),
            fields,
            dir,
        })
    }

    /// Dossier de l'index sur disque (`None` pour un index en mémoire).
    pub fn dir(&self) -> Option<&Path> {
        self.dir.as_deref()
    }

    fn lock_writer(&self) -> Result<std::sync::MutexGuard<'_, IndexWriter>> {
        self.writer.lock().map_err(|_| SearchError::Poisoned)
    }

    fn to_document(&self, doc: &IndexDoc) -> TantivyDocument {
        let f = self.fields;
        doc!(
            f.id => doc.id.to_string(),
            f.title => doc.title.as_str(),
            f.relative_path => doc.relative_path.as_str(),
            f.content => doc.content.as_str(),
        )
    }

    fn id_term(&self, id: Uuid) -> Term {
        Term::from_field_text(self.fields.id, &id.to_string())
    }

    fn commit(&self, writer: &mut IndexWriter) -> Result<()> {
        writer.commit()?;
        self.reader.reload()?;
        Ok(())
    }

    /// Ajoute la page ou remplace celle de même `id`, puis valide (commit).
    pub fn upsert(&self, doc: &IndexDoc) -> Result<()> {
        let mut writer = self.lock_writer()?;
        writer.delete_term(self.id_term(doc.id));
        writer.add_document(self.to_document(doc))?;
        self.commit(&mut writer)
    }

    /// Ajoute ou remplace plusieurs pages en un seul commit.
    pub fn upsert_many(&self, docs: &[IndexDoc]) -> Result<()> {
        let mut writer = self.lock_writer()?;
        for doc in docs {
            writer.delete_term(self.id_term(doc.id));
            writer.add_document(self.to_document(doc))?;
        }
        self.commit(&mut writer)
    }

    /// Retire la page `id` de l'index (sans effet si elle n'y est pas).
    pub fn remove(&self, id: Uuid) -> Result<()> {
        let mut writer = self.lock_writer()?;
        writer.delete_term(self.id_term(id));
        self.commit(&mut writer)
    }

    /// Efface tout l'index puis indexe `docs`, en un seul commit.
    pub fn rebuild(&self, docs: &[IndexDoc]) -> Result<()> {
        let mut writer = self.lock_writer()?;
        writer.delete_all_documents()?;
        for doc in docs {
            writer.add_document(self.to_document(doc))?;
        }
        self.commit(&mut writer)
    }

    /// Nombre de pages indexées.
    pub fn doc_count(&self) -> u64 {
        self.reader.searcher().num_docs()
    }

    /// Recherche en texte libre. Ne renvoie jamais d'erreur de syntaxe : une
    /// requête vide ou faite uniquement de ponctuation renvoie une liste vide.
    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut analyzer = analyzer::build();
        let terms = query::QueryTerms::parse(&mut analyzer, query);
        if terms.is_empty() {
            return Ok(Vec::new());
        }
        let tantivy_query =
            query::build(&terms, self.fields.title, self.fields.content, TITLE_BOOST);

        let searcher = self.reader.searcher();
        let top = searcher.search(&tantivy_query, &TopDocs::with_limit(limit).order_by_score())?;

        let mut docs = Vec::with_capacity(top.len());
        for (score, addr) in top {
            let doc: TantivyDocument = searcher.doc(addr)?;
            docs.push((score, doc));
        }

        // Termes réellement présents dans les contenus trouvés (y compris ceux
        // atteints par préfixe ou par faute) : ce sont eux que l'extrait surligne.
        let mut highlighted_terms: BTreeMap<String, f32> = BTreeMap::new();
        for (_, doc) in &docs {
            let content = self.get_str(doc, self.fields.content);
            for token in analyzer::tokens(&mut analyzer, content) {
                if let Some(weight) = terms.match_weight(&token) {
                    let entry = highlighted_terms.entry(token).or_insert(0.0);
                    *entry = entry.max(weight);
                }
            }
        }
        let snippets = SnippetGenerator::new(
            highlighted_terms,
            analyzer::build(),
            self.fields.content,
            SNIPPET_MAX_CHARS,
        );

        let mut hits = Vec::with_capacity(docs.len());
        for (score, doc) in docs {
            let id_text = self.get_str(&doc, self.fields.id);
            let id = Uuid::parse_str(id_text).map_err(|_| SearchError::CorruptDocument {
                id: id_text.to_string(),
            })?;
            let content = self.get_str(&doc, self.fields.content);
            let snippet = snippets.snippet(content);
            let (snippet, highlights) = if snippet.fragment().is_empty() {
                (leading_excerpt(content, SNIPPET_MAX_CHARS), Vec::new())
            } else {
                (
                    snippet.fragment().to_string(),
                    snippet
                        .highlighted()
                        .iter()
                        .map(|r| (r.start, r.end))
                        .collect(),
                )
            };
            hits.push(SearchHit {
                id,
                title: self.get_str(&doc, self.fields.title).to_string(),
                relative_path: self.get_str(&doc, self.fields.relative_path).to_string(),
                snippet,
                score,
                highlights,
            });
        }
        Ok(hits)
    }

    fn get_str<'a>(&self, doc: &'a TantivyDocument, field: Field) -> &'a str {
        doc.get_first(field).and_then(|v| v.as_str()).unwrap_or("")
    }

    /// `true` si l'index ne contient aucune page (par exemple juste après sa
    /// recréation) : l'appelant doit alors appeler [`SearchIndex::rebuild`].
    pub fn is_empty(&self) -> bool {
        self.doc_count() == 0
    }
}

/// Début du contenu (au plus `max_chars` caractères, coupé sur un espace).
fn leading_excerpt(content: &str, max_chars: usize) -> String {
    let trimmed = content.trim();
    match trimmed.char_indices().nth(max_chars) {
        None => trimmed.to_string(),
        Some((cut, _)) => {
            let head = &trimmed[..cut];
            let end = head.rfind(char::is_whitespace).unwrap_or(cut);
            format!("{}…", head[..end].trim_end())
        }
    }
}

#[cfg(test)]
mod tests;
