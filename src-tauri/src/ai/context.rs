//! Contexte de la portée « Tout l'espace » (question du panneau) : notes de
//! l'espace lues **côté Rust** (le front n'envoie que la note ouverte).
//!
//! - recherche tantivy sur la question : les mots utiles de la question (mots
//!   vides retirés, au plus [`MAX_KEYWORDS`]) sont cherchés ensemble puis un
//!   par un (la recherche exige tous les termes : une phrase entière ne
//!   trouverait presque rien), scores additionnés, [`SEARCH_HITS`] meilleures ;
//! - notes liées à la note ouverte : liens sortants (pages seulement, jamais
//!   une pièce jointe) puis rétroliens ;
//! - les deux listes sont **alternées** (recherche, lien, recherche, lien…)
//!   pour qu'aucune ne chasse l'autre du plafond, sans doublon ni la note
//!   ouverte, au plus [`crate::ai::prompt::MAX_SOURCES`] notes numérotées
//!   à partir de 1 (les `[n]` de la réponse) ;
//! - contenu coupé à [`crate::ai::prompt::MAX_SOURCE_CHARS`] ; le plafond
//!   total (~40 000 caractères) est appliqué à la mise en forme
//!   (`prompt::push_sources`), qui renvoie les sources réellement incluses.
//!
//! Jamais envoyés : chemins, nom du workspace, pièces jointes, `.note/`.

use std::collections::{HashMap, HashSet};

use uuid::Uuid;

use super::ContextNote;
use super::prompt::{MAX_SOURCE_CHARS, MAX_SOURCES, head_chars};

/// Notes retenues par la recherche.
pub const SEARCH_HITS: usize = 6;
/// Mots de la question cherchés au plus.
pub const MAX_KEYWORDS: usize = 8;
/// Bonus des notes qui contiennent **tous** les mots.
const ALL_TERMS_WEIGHT: f32 = 2.0;

/// Accès en lecture à l'espace (le workspace actif, sous son verrou de lecture).
pub trait ContextSource {
    /// Recherche plein texte : `(page, score)`, meilleur d'abord.
    fn search(&self, query: &str, limit: usize) -> Vec<(Uuid, f32)>;
    /// Pages ciblées par les liens de `page` (pièces jointes exclues), dans l'ordre du texte.
    fn outgoing(&self, page: Uuid) -> Vec<Uuid>;
    /// Pages qui renvoient vers `page`.
    fn backlinks(&self, page: Uuid) -> Vec<Uuid>;
    /// `(titre, contenu)` d'une page ; `None` si inconnue ou pièce jointe.
    fn read(&self, page: Uuid) -> Option<(String, String)>;
}

const STOPWORDS: &[&str] = &[
    // français
    "les", "des", "une", "est", "sont", "que", "qui", "quoi", "quel", "quelle", "quels", "quelles",
    "dans", "pour", "par", "sur", "avec", "sans", "aux", "du", "de", "la", "le", "un", "et", "ou",
    "où", "mais", "donc", "car", "pas", "plus", "moins", "tout", "tous", "toute", "toutes", "ces",
    "ses", "mes", "tes", "nos", "vos", "leur", "leurs", "cette", "cet", "ce", "ça", "cela", "il",
    "elle", "ils", "elles", "nous", "vous", "je", "tu", "on", "me", "te", "se", "en", "y", "a",
    "à", "été", "être", "avoir", "fait", "faire", "comment", "pourquoi", "quand", "combien", "dit",
    "dis", "moi", "mon", "ma", "notes", "note", "selon", "entre", "comme", "aussi", "très", "peux",
    "peut", "veux", "dont", "lors", "ont", "était", "suis", // anglais
    "the", "and", "for", "are", "what", "which", "who", "how", "why", "when", "where", "with",
    "from", "this", "that", "these", "those", "about", "into", "does", "did", "can", "you", "your",
    "was", "were", "has", "have", "had", "not", "all", "any", "my",
];

/// Mots utiles de la question : minuscules, 3 caractères au moins (chiffres
/// acceptés dès 2 : « Q3 », « 42 »), sans mots vides ni doublons.
pub fn keywords(question: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    question
        .split(|c: char| !c.is_alphanumeric())
        .map(str::to_lowercase)
        .filter(|w| {
            let n = w.chars().count();
            (n >= 3 || (n >= 2 && w.chars().any(|c| c.is_ascii_digit())))
                && !STOPWORDS.contains(&w.as_str())
        })
        .filter(|w| seen.insert(w.clone()))
        .take(MAX_KEYWORDS)
        .collect()
}

/// Pages trouvées pour la question (hors `exclude`), meilleures d'abord.
pub fn search_pages(src: &dyn ContextSource, question: &str, exclude: Uuid) -> Vec<Uuid> {
    let words = keywords(question);
    let mut scores: HashMap<Uuid, f32> = HashMap::new();
    let mut order: Vec<Uuid> = Vec::new();
    let mut add = |hits: Vec<(Uuid, f32)>, weight: f32| {
        for (id, score) in hits {
            if id == exclude {
                continue;
            }
            let s = scores.entry(id).or_insert_with(|| {
                order.push(id);
                0.0
            });
            *s += score.max(0.0) * weight;
        }
    };
    // Aucun mot utile (« ? », « "a », « et ou ») : rien n'est cherché. La
    // question brute n'est jamais passée à tantivy (syntaxe de requête :
    // guillemets, `:`, `-`… ⇒ erreur et avertissement « recherche simplifiée ») ;
    // les mots retenus ne contiennent que des lettres et des chiffres.
    if words.is_empty() {
        return Vec::new();
    }
    add(
        src.search(&words.join(" "), SEARCH_HITS + 1),
        ALL_TERMS_WEIGHT,
    );
    if words.len() > 1 {
        for w in &words {
            add(src.search(w, SEARCH_HITS + 1), 1.0);
        }
    }
    // Tri stable : à score égal, ordre de première apparition.
    let mut ranked: Vec<(usize, Uuid)> = order.iter().copied().enumerate().collect();
    ranked.sort_by(|(ia, a), (ib, b)| {
        scores[b]
            .partial_cmp(&scores[a])
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(ia.cmp(ib))
    });
    ranked
        .into_iter()
        .map(|(_, id)| id)
        .take(SEARCH_HITS)
        .collect()
}

/// Notes de l'espace pour une question posée depuis `page`.
pub fn gather(src: &dyn ContextSource, page: Uuid, question: &str) -> Vec<ContextNote> {
    let found = search_pages(src, question, page);
    let mut linked = src.outgoing(page);
    linked.extend(src.backlinks(page));

    let mut seen: HashSet<Uuid> = HashSet::from([page]);
    let mut notes = Vec::new();
    let (mut a, mut b) = (found.into_iter(), linked.into_iter());
    let mut from_search = true;
    while notes.len() < MAX_SOURCES {
        let next = if from_search {
            a.next().or_else(|| b.next())
        } else {
            b.next().or_else(|| a.next())
        };
        let Some(id) = next else { break };
        if !seen.insert(id) {
            continue;
        }
        if let Some((title, content)) = src.read(id) {
            notes.push(ContextNote {
                n: notes.len() as u32 + 1,
                page_id: id,
                title,
                content: head_chars(&content, MAX_SOURCE_CHARS),
            });
            // L'autre liste prend la main après chaque note retenue.
            from_search = !from_search;
        }
    }
    notes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Fake {
        pages: HashMap<Uuid, (String, String)>,
        links: HashMap<Uuid, Vec<Uuid>>,
        back: HashMap<Uuid, Vec<Uuid>>,
        queries: std::cell::RefCell<Vec<String>>,
    }

    impl ContextSource for Fake {
        fn search(&self, query: &str, limit: usize) -> Vec<(Uuid, f32)> {
            self.queries.borrow_mut().push(query.to_string());
            let terms: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
            let mut hits: Vec<(Uuid, f32)> = self
                .pages
                .iter()
                .filter(|(_, (t, c))| {
                    let text = format!("{t} {c}").to_lowercase();
                    terms.iter().all(|w| text.contains(w.as_str()))
                })
                .map(|(id, (_, c))| (*id, c.len() as f32))
                .collect();
            hits.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap().then(a.0.cmp(&b.0)));
            hits.truncate(limit);
            hits
        }
        fn outgoing(&self, page: Uuid) -> Vec<Uuid> {
            self.links.get(&page).cloned().unwrap_or_default()
        }
        fn backlinks(&self, page: Uuid) -> Vec<Uuid> {
            self.back.get(&page).cloned().unwrap_or_default()
        }
        fn read(&self, page: Uuid) -> Option<(String, String)> {
            self.pages.get(&page).cloned()
        }
    }

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }

    #[test]
    fn keywords_drop_stopwords_and_short_words() {
        assert_eq!(
            keywords("Quelles sont les dates du projet Atlas ?"),
            ["dates", "projet", "atlas"]
        );
        assert_eq!(
            keywords("What is the budget for Q3, Q3 ?"),
            ["budget", "q3"]
        );
        assert!(keywords("et ou ?").is_empty());
        assert_eq!(
            keywords("mot a1 b2 c3 d4 e5 f6 g7 h8 i9").len(),
            MAX_KEYWORDS
        );
    }

    #[test]
    fn words_are_searched_together_then_alone() {
        let mut f = Fake::default();
        f.pages
            .insert(id(1), ("Atlas".into(), "projet atlas, dates : mars".into()));
        f.pages
            .insert(id(2), ("Budget".into(), "dates de paiement".into()));
        f.pages
            .insert(id(3), ("Courante".into(), "atlas dates".into()));
        let found = search_pages(&f, "Quelles dates pour Atlas ?", id(3));
        // id(1) contient les deux mots (bonus), id(2) un seul ; la note ouverte est exclue.
        assert_eq!(found, [id(1), id(2)]);
        assert_eq!(
            f.queries.borrow().as_slice(),
            ["dates atlas", "dates", "atlas"]
        );
    }

    /// Question sans mot utile : rien n'est cherché (la question brute ne part
    /// jamais à tantivy, dont la syntaxe ferait échouer `"a` ou `?`) ; les
    /// notes liées restent proposées. Mots retenus : lettres et chiffres seulement.
    #[test]
    fn question_without_useful_words_searches_nothing() {
        let mut f = Fake::default();
        f.pages
            .insert(id(1), ("Atlas".into(), "et ou ? \"a".into()));
        f.pages.insert(id(2), ("Liée".into(), "texte".into()));
        f.links.insert(id(9), vec![id(2)]);
        for q in ["?", "\"a", "et ou", "  ", "a:b -c", "(", "\"\""] {
            assert!(search_pages(&f, q, id(9)).is_empty(), "{q}");
        }
        assert!(f.queries.borrow().is_empty(), "{:?}", f.queries.borrow());
        let notes = gather(&f, id(9), "?");
        assert_eq!(notes.iter().map(|n| n.page_id).collect::<Vec<_>>(), [id(2)]);
        search_pages(&f, "projet:\"Atlas\" -(budget) OR 2026*", id(9));
        for q in f.queries.borrow().iter() {
            assert!(q.chars().all(|c| c.is_alphanumeric() || c == ' '), "{q}");
        }
    }

    #[test]
    fn search_and_links_alternate_without_duplicates_or_attachments() {
        let mut f = Fake::default();
        let cur = id(100);
        f.pages.insert(cur, ("Courante".into(), "x".into()));
        for n in 1..=8 {
            f.pages.insert(
                id(n),
                (format!("S{n}"), format!("{} zèbre", "y".repeat(n as usize))),
            );
        }
        for n in 20..=22 {
            f.pages.insert(id(n), (format!("L{n}"), "lié".into()));
        }
        // Lien vers une pièce jointe (illisible) et vers une note déjà trouvée.
        f.links.insert(cur, vec![id(20), id(999), id(8), id(21)]);
        f.back.insert(cur, vec![id(22), cur]);
        let notes = gather(&f, cur, "zèbre");
        let titles: Vec<&str> = notes.iter().map(|n| n.title.as_str()).collect();
        assert_eq!(
            titles,
            ["S8", "L20", "S7", "L21", "S6", "L22", "S5", "S4", "S3"]
        );
        assert_eq!(
            notes.iter().map(|n| n.n).collect::<Vec<_>>(),
            (1..=9).collect::<Vec<_>>()
        );
        assert!(notes.iter().all(|n| n.page_id != cur));
    }

    #[test]
    fn at_most_max_sources_and_contents_are_cut() {
        let mut f = Fake::default();
        let cur = id(100);
        for n in 1..=30 {
            f.pages
                .insert(id(n), (format!("N{n}"), "§".repeat(MAX_SOURCE_CHARS * 2)));
        }
        f.links.insert(cur, (1..=30).map(id).collect());
        let notes = gather(&f, cur, "rien");
        assert_eq!(notes.len(), MAX_SOURCES);
        assert!(
            notes
                .iter()
                .all(|n| n.content.chars().count() == MAX_SOURCE_CHARS)
        );
    }
}
