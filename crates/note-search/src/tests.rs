use super::*;

fn page(title: &str, content: &str) -> IndexDoc {
    IndexDoc {
        id: Uuid::new_v4(),
        title: title.to_string(),
        relative_path: format!("{title}.md"),
        content: content.to_string(),
    }
}

fn ids(hits: &[SearchHit]) -> Vec<Uuid> {
    hits.iter().map(|h| h.id).collect()
}

#[test]
fn is_send_and_sync() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<SearchIndex>();
}

#[test]
fn upsert_then_search() {
    let index = SearchIndex::open_in_ram().unwrap();
    let doc = page("Courses", "Acheter du pain et des pommes.");
    index.upsert(&doc).unwrap();
    assert_eq!(index.doc_count(), 1);

    let hits = index.search("pommes", 10).unwrap();
    assert_eq!(hits.len(), 1);
    let hit = &hits[0];
    assert_eq!(hit.id, doc.id);
    assert_eq!(hit.title, "Courses");
    assert_eq!(hit.relative_path, "Courses.md");
    assert!(hit.score > 0.0);
    assert!(hit.snippet.contains("pommes"), "extrait : {}", hit.snippet);
    assert!(
        !hit.snippet.contains('<'),
        "extrait en texte brut : {}",
        hit.snippet
    );
    let (start, end) = hit.highlights[0];
    assert_eq!(&hit.snippet[start..end], "pommes");
}

#[test]
fn update_replaces_old_content() {
    let index = SearchIndex::open_in_ram().unwrap();
    let mut doc = page("Note", "ancien texte girafe");
    index.upsert(&doc).unwrap();
    doc.content = "nouveau texte zèbre".to_string();
    index.upsert(&doc).unwrap();

    assert_eq!(index.doc_count(), 1);
    assert!(index.search("girafe", 10).unwrap().is_empty());
    assert_eq!(ids(&index.search("zebre", 10).unwrap()), vec![doc.id]);
}

#[test]
fn remove_deletes_page() {
    let index = SearchIndex::open_in_ram().unwrap();
    let a = page("Alpha", "contenu commun");
    let b = page("Beta", "contenu commun");
    index.upsert_many(&[a.clone(), b.clone()]).unwrap();
    index.remove(a.id).unwrap();
    index.remove(Uuid::new_v4()).unwrap(); // id inconnu : sans effet

    assert_eq!(index.doc_count(), 1);
    assert_eq!(ids(&index.search("commun", 10).unwrap()), vec![b.id]);
}

#[test]
fn rebuild_replaces_everything() {
    let index = SearchIndex::open_in_ram().unwrap();
    index.upsert(&page("Vieux", "obsolete")).unwrap();
    let fresh = vec![page("Un", "frais"), page("Deux", "frais aussi")];
    index.rebuild(&fresh).unwrap();

    assert_eq!(index.doc_count(), 2);
    assert!(index.search("obsolete", 10).unwrap().is_empty());
    assert_eq!(index.search("frais", 10).unwrap().len(), 2);
}

#[test]
fn accents_and_case_are_ignored() {
    let index = SearchIndex::open_in_ram().unwrap();
    let doc = page("Réunion", "L'Élève a présenté son exposé.");
    index.upsert(&doc).unwrap();

    assert_eq!(ids(&index.search("eleve", 10).unwrap()), vec![doc.id]);
    assert_eq!(ids(&index.search("ÉLÈVE", 10).unwrap()), vec![doc.id]);
    assert_eq!(ids(&index.search("reunion", 10).unwrap()), vec![doc.id]);
    let hit = &index.search("expose", 10).unwrap()[0];
    let (start, end) = hit.highlights[0];
    assert_eq!(&hit.snippet[start..end], "exposé");
}

#[test]
fn last_term_is_a_prefix() {
    let index = SearchIndex::open_in_ram().unwrap();
    let doc = page("Syntaxe", "Guide Markdown complet");
    index.upsert(&doc).unwrap();

    assert_eq!(ids(&index.search("mark", 10).unwrap()), vec![doc.id]);
    assert_eq!(ids(&index.search("guide mar", 10).unwrap()), vec![doc.id]);
    let hit = &index.search("mark", 10).unwrap()[0];
    let (start, end) = hit.highlights[0];
    assert_eq!(&hit.snippet[start..end], "Markdown");
    // Seul le dernier terme est un préfixe.
    assert!(index.search("gui markdown", 10).unwrap().is_empty());
}

#[test]
fn tolerates_one_typo() {
    let index = SearchIndex::open_in_ram().unwrap();
    let doc = page("Syntaxe", "Guide Markdown complet");
    index.upsert(&doc).unwrap();

    assert_eq!(ids(&index.search("markdwn", 10).unwrap()), vec![doc.id]);
    assert_eq!(
        ids(&index.search("giude markdown", 10).unwrap()),
        vec![doc.id]
    );
    // Pas de tolérance sous 4 caractères ni au-delà d'une faute.
    assert!(index.search("mrkdwn guide", 10).unwrap().is_empty());
}

#[test]
fn all_terms_are_required() {
    let index = SearchIndex::open_in_ram().unwrap();
    let a = page("A", "pommes poires");
    let b = page("B", "pommes cerises");
    index.upsert_many(&[a.clone(), b]).unwrap();

    assert_eq!(ids(&index.search("pommes poires", 10).unwrap()), vec![a.id]);
}

#[test]
fn special_characters_never_fail() {
    let index = SearchIndex::open_in_ram().unwrap();
    let doc = page("Code", "fonction main ouverte");
    index.upsert(&doc).unwrap();

    for q in [
        "\"(:*",
        "",
        "   ",
        "AND OR NOT",
        "title:",
        "+-~^",
        "[1 TO 2]",
        "\\",
        "*main*",
        "main\"",
        "(main",
        "main)",
        "\u{0}",
    ] {
        index
            .search(q, 10)
            .unwrap_or_else(|e| panic!("requête {q:?} en erreur : {e}"));
    }
    assert_eq!(ids(&index.search("(main:", 10).unwrap()), vec![doc.id]);
    assert!(index.search("\"(:*", 10).unwrap().is_empty());
    assert!(index.search("main", 0).unwrap().is_empty());
}

#[test]
fn title_ranks_above_content() {
    let index = SearchIndex::open_in_ram().unwrap();
    let in_content = page(
        "Divers",
        "Quelques notes sur le jardinage et autres sujets variés.",
    );
    let in_title = page(
        "Jardinage",
        "Quelques notes sur les plantes et autres sujets variés.",
    );
    index
        .upsert_many(&[in_content.clone(), in_title.clone()])
        .unwrap();

    let hits = index.search("jardinage", 10).unwrap();
    assert_eq!(ids(&hits), vec![in_title.id, in_content.id]);
    assert!(hits[0].score > hits[1].score);
    // Correspondance dans le titre seulement : l'extrait est le début du contenu.
    assert!(hits[0].snippet.starts_with("Quelques notes"));
    assert!(hits[0].highlights.is_empty());
}

#[test]
fn exact_match_ranks_above_typo_match() {
    let index = SearchIndex::open_in_ram().unwrap();
    let exact = page("A", "chanson");
    let typo = page("B", "chansin");
    index.upsert_many(&[typo.clone(), exact.clone()]).unwrap();

    assert_eq!(
        ids(&index.search("chanson", 10).unwrap()),
        vec![exact.id, typo.id]
    );
}

#[test]
fn long_content_snippet_is_bounded() {
    let index = SearchIndex::open_in_ram().unwrap();
    let filler = "lorem ipsum dolor sit amet ".repeat(40);
    let doc = page("Long", &format!("{filler} aiguille {filler}"));
    index.upsert(&doc).unwrap();

    let hit = &index.search("aiguille", 10).unwrap()[0];
    assert!(hit.snippet.chars().count() <= SNIPPET_MAX_CHARS + 1);
    assert!(hit.snippet.contains("aiguille"));
}

#[test]
fn persists_after_reopen() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join(".note").join("search-index");
    let doc = page("Persistant", "survit à la réouverture");
    {
        let index = SearchIndex::open(&dir).unwrap();
        assert_eq!(index.dir(), Some(dir.as_path()));
        index.upsert(&doc).unwrap();
    }
    let index = SearchIndex::open(&dir).unwrap();
    assert_eq!(index.doc_count(), 1);
    assert_eq!(ids(&index.search("reouverture", 10).unwrap()), vec![doc.id]);
}

#[test]
fn second_writer_reports_lock() {
    let tmp = tempfile::tempdir().unwrap();
    let first = SearchIndex::open(tmp.path()).unwrap();
    let err = SearchIndex::open(tmp.path()).unwrap_err();
    assert!(matches!(err, SearchError::Locked { .. }), "{err:?}");
    assert!(err.to_string().contains("verrouillé"));
    drop(first);
    SearchIndex::open(tmp.path()).unwrap();
}

#[test]
fn other_schema_version_is_recreated() {
    let tmp = tempfile::tempdir().unwrap();
    {
        let index = SearchIndex::open(tmp.path()).unwrap();
        index.upsert(&page("Ancien", "contenu")).unwrap();
    }
    fs::write(tmp.path().join(SCHEMA_VERSION_FILE), "0").unwrap();

    let index = SearchIndex::open(tmp.path()).unwrap();
    assert!(index.is_empty());
    let version = fs::read_to_string(tmp.path().join(SCHEMA_VERSION_FILE)).unwrap();
    assert_eq!(version, SCHEMA_VERSION.to_string());
}

#[test]
fn corrupt_index_is_recreated() {
    let tmp = tempfile::tempdir().unwrap();
    {
        let index = SearchIndex::open(tmp.path()).unwrap();
        index.upsert(&page("Ancien", "contenu")).unwrap();
    }
    fs::write(tmp.path().join("meta.json"), "{ pas du json").unwrap();

    let index = SearchIndex::open(tmp.path()).unwrap();
    assert!(index.is_empty());
    let doc = page("Nouveau", "contenu neuf");
    index.upsert(&doc).unwrap();
    assert_eq!(ids(&index.search("neuf", 10).unwrap()), vec![doc.id]);
}
