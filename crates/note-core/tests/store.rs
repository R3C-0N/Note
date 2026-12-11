use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use note_core::dotnote::{read_favorites, read_index};
use note_core::frontmatter::parse;
use note_core::{
    CoreError, FsPageStore, IndexDoc, NEW_FOLDER_ICON, PageStore, SearchHit, SearchIndexer,
    StoreOptions, Uuid, init_workspace,
};

fn setup() -> (tempfile::TempDir, FsPageStore) {
    let dir = tempfile::tempdir().unwrap();
    init_workspace(dir.path(), "Test").unwrap();
    let store = FsPageStore::open(dir.path()).unwrap();
    (dir, store)
}

fn read(root: &Path, rel: &str) -> String {
    fs::read_to_string(root.join(rel)).unwrap()
}

#[test]
fn create_and_read_page() {
    let (dir, store) = setup();
    let p = store.create_page(None, "Ma page", false).unwrap();
    assert_eq!(p.meta.title, "Ma page");
    assert_eq!(p.meta.relative_path, "Ma page.md");
    assert_eq!(p.meta.sort_order, 0);
    let text = read(dir.path(), "Ma page.md");
    let doc = parse(&text);
    assert_eq!(
        doc.frontmatter.get("id"),
        Some(p.meta.id.to_string().as_str())
    );
    assert_eq!(doc.frontmatter.get("sortOrder"), Some("0"));
    assert!(doc.frontmatter.get("isFolder").is_none());
    // Format de date .NET "O".
    let created = doc.frontmatter.get("createdAt").unwrap();
    assert!(created.ends_with('Z') && created.len() == 28, "{created}");

    let second = store.create_page(None, "Ma page", false).unwrap();
    assert_eq!(second.meta.relative_path, "Ma page (2).md");
    assert_eq!(second.meta.title, "Ma page (2)");
    assert_eq!(second.meta.sort_order, 1);

    store
        .update_content(p.meta.id, "# Bonjour\n\ntexte")
        .unwrap();
    let reopened = FsPageStore::open(dir.path()).unwrap();
    let got = reopened.get_page(p.meta.id).unwrap();
    assert_eq!(got.content, "# Bonjour\n\ntexte");
    assert_eq!(got.meta.title, "Ma page");
}

#[test]
fn folders_rename_and_move() {
    let (dir, store) = setup();
    let folder = store.create_page(None, "Projets", true).unwrap();
    assert_eq!(folder.meta.relative_path, "Projets/_index.md");
    assert_eq!(folder.meta.icon, NEW_FOLDER_ICON);
    assert!(
        parse(&read(dir.path(), "Projets/_index.md"))
            .frontmatter
            .get("isFolder")
            == Some("true")
    );
    let child = store
        .create_page(Some(folder.meta.id), "Tâche", false)
        .unwrap();
    assert_eq!(child.meta.relative_path, "Projets/Tâche.md");
    let sub = store
        .create_page(Some(folder.meta.id), "Sous", true)
        .unwrap();
    let deep = store
        .create_page(Some(sub.meta.id), "Profond", false)
        .unwrap();

    // Création sous une page simple : refusée.
    assert!(matches!(
        store.create_page(Some(child.meta.id), "x", false),
        Err(CoreError::NotAFolder(_))
    ));

    // Renommage du dossier : chemins des descendants réécrits.
    let renamed = store.rename(folder.meta.id, "Archives").unwrap();
    assert_eq!(renamed.title, "Archives");
    assert!(dir.path().join("Archives/Sous/Profond.md").is_file());
    assert!(!dir.path().join("Projets").exists());
    assert_eq!(
        store.get_page(deep.meta.id).unwrap().meta.relative_path,
        "Archives/Sous/Profond.md"
    );

    // Renommage d'une page, avec collision.
    store
        .create_page(Some(folder.meta.id), "Doublon", false)
        .unwrap();
    let r = store.rename(child.meta.id, "doublon").unwrap();
    assert_eq!(r.title, "doublon (2)");
    // Changement de casse seul.
    let r = store.rename(child.meta.id, "Doublon (2)").unwrap();
    assert_eq!(r.relative_path, "Archives/Doublon (2).md");
    assert!(dir.path().join("Archives/Doublon (2).md").is_file());

    // Déplacement d'un dossier à la racine, en tête.
    let root_page = store.create_page(None, "Racine", false).unwrap();
    let moved = store.move_page(sub.meta.id, None, 0).unwrap();
    assert_eq!(moved.parent_id, None);
    assert_eq!(moved.sort_order, 0);
    assert!(dir.path().join("Sous/Profond.md").is_file());
    assert_eq!(
        store.get_page(deep.meta.id).unwrap().meta.relative_path,
        "Sous/Profond.md"
    );
    assert_eq!(
        store.get_page(deep.meta.id).unwrap().meta.parent_id,
        Some(sub.meta.id)
    );
    let roots: Vec<_> = store
        .tree()
        .unwrap()
        .into_iter()
        .map(|n| n.meta.id)
        .collect();
    assert_eq!(roots[0], sub.meta.id);
    assert!(roots.contains(&root_page.meta.id));

    // Déplacement d'une page dans un dossier.
    let m = store
        .move_page(root_page.meta.id, Some(sub.meta.id), 5)
        .unwrap();
    assert_eq!(m.relative_path, "Sous/Racine.md");
    assert_eq!(m.sort_order, 1);

    // Interdit : dossier dans son propre descendant.
    let inner_folder = store.create_page(Some(sub.meta.id), "Inner", true).unwrap();
    assert!(matches!(
        store.move_page(sub.meta.id, Some(inner_folder.meta.id), 0),
        Err(CoreError::InvalidMove(_))
    ));
    assert!(matches!(
        store.move_page(sub.meta.id, Some(sub.meta.id), 0),
        Err(CoreError::InvalidMove(_))
    ));

    // Tout est relu identique après réouverture.
    let reopened = FsPageStore::open(dir.path()).unwrap();
    let before: Vec<_> = store.list_pages().unwrap();
    let after: Vec<_> = reopened.list_pages().unwrap();
    let key = |v: &Vec<note_core::PageMeta>| {
        let mut k: Vec<_> = v
            .iter()
            .map(|m| (m.id, m.relative_path.clone(), m.parent_id, m.sort_order))
            .collect();
        k.sort();
        k
    };
    assert_eq!(key(&before), key(&after));
}

#[test]
fn reorder_and_sort_order_persisted() {
    let (dir, store) = setup();
    let a = store.create_page(None, "A", false).unwrap();
    let b = store.create_page(None, "B", false).unwrap();
    let c = store.create_page(None, "C", false).unwrap();
    store.reorder(None, &[c.meta.id, a.meta.id]).unwrap();
    let reopened = FsPageStore::open(dir.path()).unwrap();
    let order: Vec<_> = reopened
        .tree()
        .unwrap()
        .into_iter()
        .map(|n| n.meta.title)
        .collect();
    assert_eq!(order, ["C", "A", "B"]);
    assert_eq!(
        parse(&read(dir.path(), "B.md"))
            .frontmatter
            .get("sortOrder"),
        Some("2")
    );
    store.move_page(b.meta.id, None, 0).unwrap();
    let order: Vec<_> = store
        .tree()
        .unwrap()
        .into_iter()
        .map(|n| n.meta.title)
        .collect();
    assert_eq!(order, ["B", "C", "A"]);
    assert!(store.reorder(None, &[Uuid::new_v4()]).is_err());
}

#[test]
fn delete_recursive_updates_everything() {
    let (dir, store) = setup();
    let f = store.create_page(None, "Dossier", true).unwrap();
    let c1 = store.create_page(Some(f.meta.id), "Enfant", false).unwrap();
    let sub = store.create_page(Some(f.meta.id), "Sub", true).unwrap();
    let c2 = store
        .create_page(Some(sub.meta.id), "Petit", false)
        .unwrap();
    let keep = store.create_page(None, "Dossier2", false).unwrap();
    store.toggle_favorite(c2.meta.id).unwrap();
    store.toggle_favorite(keep.meta.id).unwrap();

    let mut removed = store.delete(f.meta.id).unwrap();
    removed.sort();
    let mut expected = vec![f.meta.id, c1.meta.id, sub.meta.id, c2.meta.id];
    expected.sort();
    assert_eq!(removed, expected);
    assert!(!dir.path().join("Dossier").exists());
    assert!(dir.path().join("Dossier2.md").exists());
    assert_eq!(read_favorites(dir.path()).unwrap(), vec![keep.meta.id]);
    let idx = read_index(dir.path());
    assert_eq!(idx.len(), 1);
    assert_eq!(idx[0].id, keep.meta.id);
    assert!(matches!(
        store.get_page(c2.meta.id),
        Err(CoreError::NotFound(_))
    ));

    store.delete(keep.meta.id).unwrap();
    assert!(!dir.path().join("Dossier2.md").exists());
    assert!(read_index(dir.path()).is_empty());
}

#[test]
fn favorites_toggle_and_order() {
    let (dir, store) = setup();
    let z = store.create_page(None, "Zèbre", false).unwrap();
    let a = store.create_page(None, "abeille", false).unwrap();
    assert!(store.toggle_favorite(z.meta.id).unwrap());
    assert!(store.toggle_favorite(a.meta.id).unwrap());
    let favs: Vec<_> = store
        .favorites()
        .unwrap()
        .into_iter()
        .map(|m| m.title)
        .collect();
    assert_eq!(favs, ["abeille", "Zèbre"]);
    assert!(store.get_page(z.meta.id).unwrap().meta.is_favorite);
    let on_disk = fs::read_to_string(dir.path().join(".note/favorites.json")).unwrap();
    assert!(on_disk.contains(&z.meta.id.to_string()));
    assert!(!store.toggle_favorite(z.meta.id).unwrap());
    assert_eq!(read_favorites(dir.path()).unwrap(), vec![a.meta.id]);
    let reopened = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(reopened.favorites().unwrap().len(), 1);
}

#[test]
fn index_json_and_fallback_search() {
    let (dir, store) = setup();
    let f = store.create_page(None, "Cuisine", true).unwrap();
    let p = store.create_page(Some(f.meta.id), "Crêpes", false).unwrap();
    let long = format!("Farine, OEUFS et lait. {}", "x".repeat(400));
    store.update_content(p.meta.id, &long).unwrap();

    let idx = read_index(dir.path());
    let e = idx.iter().find(|e| e.id == p.meta.id).unwrap();
    assert_eq!(e.title, "Crêpes");
    assert_eq!(e.content_snippet.chars().count(), 200);
    let sep = std::path::MAIN_SEPARATOR;
    assert_eq!(e.relative_path, format!("Cuisine{sep}Crêpes.md"));
    let raw = fs::read_to_string(dir.path().join(".note/index.json")).unwrap();
    assert!(raw.contains("\"contentSnippet\"") && raw.contains("\"relativePath\""));

    let hits = store.search("oeufs", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, p.meta.id);
    assert!(hits[0].snippet.contains("OEUFS"));
    assert_eq!(store.search("CUISINE", 10).unwrap()[0].id, f.meta.id);
    assert!(store.search("   ", 10).unwrap().is_empty());

    store.rename(p.meta.id, "Galettes").unwrap();
    let idx = read_index(dir.path());
    assert!(idx.iter().any(|e| e.title == "Galettes"));
    assert!(!idx.iter().any(|e| e.title == "Crêpes"));

    let docs = store.index_docs().unwrap();
    assert_eq!(docs.len(), 2);
    assert!(
        docs.iter()
            .any(|d| d.relative_path == "Cuisine/Galettes.md" && d.content == long)
    );
}

#[derive(Default)]
struct RecordingIndexer {
    log: Mutex<Vec<String>>,
}

impl SearchIndexer for RecordingIndexer {
    fn upsert(&self, doc: &IndexDoc) -> Result<(), CoreError> {
        self.log
            .lock()
            .unwrap()
            .push(format!("upsert {}", doc.relative_path));
        Ok(())
    }
    fn remove(&self, id: Uuid) -> Result<(), CoreError> {
        self.log.lock().unwrap().push(format!("remove {id}"));
        Ok(())
    }
    fn rebuild(&self, docs: &[IndexDoc]) -> Result<(), CoreError> {
        self.log
            .lock()
            .unwrap()
            .push(format!("rebuild {}", docs.len()));
        Ok(())
    }
    fn search(&self, query: &str, _limit: usize) -> Result<Vec<SearchHit>, CoreError> {
        if query == "boom" {
            return Err(CoreError::Search("index HS".into()));
        }
        Ok(vec![SearchHit {
            id: Uuid::nil(),
            title: query.into(),
            relative_path: String::new(),
            snippet: String::new(),
            score: 1.0,
        }])
    }
}

#[test]
fn indexer_receives_mutations_and_search_delegates() {
    let dir = tempfile::tempdir().unwrap();
    let ix = Arc::new(RecordingIndexer::default());
    let opts = StoreOptions {
        indexer: Some(ix.clone()),
        ..StoreOptions::default()
    };
    let store = FsPageStore::open_with(dir.path(), opts).unwrap();
    let f = store.create_page(None, "F", true).unwrap();
    let p = store.create_page(Some(f.meta.id), "P", false).unwrap();
    store.update_content(p.meta.id, "x").unwrap();
    store.rename(f.meta.id, "G").unwrap();
    store.delete(p.meta.id).unwrap();
    let log = ix.log.lock().unwrap().clone();
    assert_eq!(log[0], "rebuild 0");
    assert!(log.contains(&"upsert F/P.md".to_string()));
    assert!(log.contains(&"upsert G/P.md".to_string()), "{log:?}");
    assert!(log.contains(&format!("remove {}", p.meta.id)));
    assert_eq!(store.search("abc", 5).unwrap()[0].title, "abc");
    assert!(matches!(store.search("boom", 5), Err(CoreError::Search(_))));
    assert!(store.take_indexer_error().is_none());
}

#[test]
fn files_without_frontmatter_get_persisted_ids() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("Brut.md"), "# Sans frontmatter\n").unwrap();
    fs::create_dir(dir.path().join("Sans index")).unwrap();
    fs::write(dir.path().join("Sans index/Note.md"), "contenu").unwrap();
    let store = FsPageStore::open(dir.path()).unwrap();
    let pages = store.list_pages().unwrap();
    assert_eq!(pages.len(), 3);
    let brut = pages.iter().find(|p| p.title == "Brut").unwrap();
    let folder = pages.iter().find(|p| p.title == "Sans index").unwrap();
    assert!(folder.is_folder);
    // A5 : pas de `_index.md` créé à l'ouverture pour un dossier synthétique.
    assert!(!dir.path().join("Sans index/_index.md").exists());
    let text = read(dir.path(), "Brut.md");
    assert!(text.starts_with("---"));
    assert!(text.ends_with("# Sans frontmatter\n"));
    let again = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(
        again.get_page(brut.id).unwrap().content,
        "# Sans frontmatter\n"
    );
    // Première mutation via l'app : `_index.md` créé, id désormais stable.
    let folder_id = again
        .list_pages()
        .unwrap()
        .into_iter()
        .find(|p| p.title == "Sans index")
        .unwrap()
        .id;
    again.update_icon(folder_id, "X").unwrap();
    assert!(dir.path().join("Sans index/_index.md").is_file());
    let third = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(third.get_page(folder_id).unwrap().meta.title, "Sans index");

    // Option désactivée : comportement .NET (ids non persistés).
    let dir2 = tempfile::tempdir().unwrap();
    fs::write(dir2.path().join("Brut.md"), "x").unwrap();
    let opts = StoreOptions {
        persist_missing_ids: false,
        ..StoreOptions::default()
    };
    FsPageStore::open_with(dir2.path(), opts).unwrap();
    assert_eq!(read(dir2.path(), "Brut.md"), "x");
}

#[test]
fn duplicate_ids_are_split() {
    let dir = tempfile::tempdir().unwrap();
    let body = "---\nid: 11111111-2222-4333-8444-555555555555\n---\n\ncopie";
    fs::write(dir.path().join("A.md"), body).unwrap();
    fs::write(dir.path().join("B.md"), body).unwrap();
    let store = FsPageStore::open(dir.path()).unwrap();
    let pages = store.list_pages().unwrap();
    assert_eq!(pages.len(), 2);
    assert_ne!(pages[0].id, pages[1].id);
    let reopened = FsPageStore::open(dir.path()).unwrap();
    let mut a: Vec<_> = pages.iter().map(|p| p.id).collect();
    let mut b: Vec<_> = reopened
        .list_pages()
        .unwrap()
        .iter()
        .map(|p| p.id)
        .collect();
    a.sort();
    b.sort();
    assert_eq!(a, b);
}

#[test]
fn unknown_frontmatter_keys_survive_updates() {
    let dir = tempfile::tempdir().unwrap();
    let src = "---\ntags: perso\nid: 11111111-2222-4333-8444-555555555555\nicon: X\nsortOrder: 4\ncreatedAt: 2025-01-01T00:00:00+02:00\nupdatedAt: 2025-01-01T00:00:00.0000000Z\n---\n\nAvant";
    fs::write(dir.path().join("P.md"), src).unwrap();
    let store = FsPageStore::open(dir.path()).unwrap();
    let id = Uuid::parse_str("11111111-2222-4333-8444-555555555555").unwrap();
    store.update_content(id, "Après").unwrap();
    let doc = parse(&read(dir.path(), "P.md"));
    let keys: Vec<_> = doc
        .frontmatter
        .entries()
        .iter()
        .map(|(k, _)| k.clone())
        .collect();
    assert_eq!(
        keys,
        ["tags", "id", "icon", "sortOrder", "createdAt", "updatedAt"]
    );
    assert_eq!(doc.frontmatter.get("tags"), Some("perso"));
    // createdAt d'origine conservé tel quel (même instant).
    assert_eq!(
        doc.frontmatter.get("createdAt"),
        Some("2025-01-01T00:00:00+02:00")
    );
    assert_ne!(
        doc.frontmatter.get("updatedAt"),
        Some("2025-01-01T00:00:00.0000000Z")
    );
    assert_eq!(doc.body, "Après");
}

#[test]
fn external_edit_refresh_and_reload() {
    let (dir, store) = setup();
    let p = store.create_page(None, "Ext", false).unwrap();
    // Corps vide : le fichier se termine par la ligne vide après `---`.
    let text = read(dir.path(), "Ext.md") + "modifié ailleurs";
    fs::write(dir.path().join("Ext.md"), &text).unwrap();
    assert_eq!(store.refresh_path("Ext.md").unwrap(), Some(p.meta.id));
    assert!(
        store
            .get_page(p.meta.id)
            .unwrap()
            .content
            .starts_with("modifié ailleurs")
    );
    fs::write(dir.path().join("Nouveau.md"), "neuf").unwrap();
    assert!(store.id_for_path("Nouveau.md").unwrap().is_none());
    store.invalidate();
    assert!(store.id_for_path("Nouveau.md").unwrap().is_some());
}

#[test]
fn page_dir_is_the_folder_of_the_page() {
    let (dir, store) = setup();
    let root_page = store.create_page(None, "Racine", false).unwrap();
    let folder = store.create_page(None, "Projet", true).unwrap();
    let child = store
        .create_page(Some(folder.meta.id), "Script", false)
        .unwrap();
    let sub = store
        .create_page(Some(folder.meta.id), "Sous dossier", true)
        .unwrap();
    assert_eq!(store.page_dir(root_page.meta.id).unwrap(), dir.path());
    assert_eq!(
        store.page_dir(folder.meta.id).unwrap(),
        dir.path().join("Projet")
    );
    assert_eq!(
        store.page_dir(child.meta.id).unwrap(),
        dir.path().join("Projet")
    );
    assert_eq!(
        store.page_dir(sub.meta.id).unwrap(),
        dir.path().join("Projet").join("Sous dossier")
    );
    assert!(dir.path().join("Projet").join("Sous dossier").is_dir());

    // Pièce jointe et id inconnu : pas une page.
    fs::write(dir.path().join("Projet").join("doc.pdf"), b"%PDF").unwrap();
    store.reload().unwrap();
    let att = note_core::attachment_id("Projet/doc.pdf");
    assert!(store.get_attachment(att).is_ok());
    assert!(matches!(store.page_dir(att), Err(CoreError::NotFound(_))));
    assert!(matches!(
        store.page_dir(Uuid::new_v4()),
        Err(CoreError::NotFound(_))
    ));
}
