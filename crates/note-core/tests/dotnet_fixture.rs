//! Workspace reproduit tel qu'écrit par l'app .NET :
//! - pages : `FrontmatterParser.Serialize` (AppendLine = CRLF sous Windows),
//!   méta `id/icon/sortOrder/createdAt/updatedAt` (+ `isFolder: true`),
//!   dates `DateTime.ToString("O")` (FilePageRepository.cs:422-436) ;
//! - `.note/workspace.json`, `favorites.json`, `index.json` via System.Text.Json
//!   `WriteIndented = true` (non-ASCII échappé en `\uXXXX`, chemins `\`).

use std::fs;
use std::path::Path;

use note_core::frontmatter::parse;
use note_core::{FsPageStore, PageStore, Uuid, read_workspace};

const ROOT_A: &str = "aaaaaaaa-0000-4000-8000-000000000001";
const ROOT_B: &str = "aaaaaaaa-0000-4000-8000-000000000002";
const FOLDER: &str = "bbbbbbbb-0000-4000-8000-000000000001";
const CHILD1: &str = "cccccccc-0000-4000-8000-000000000001";
const CHILD2: &str = "cccccccc-0000-4000-8000-000000000002";
const SUBFOLDER: &str = "dddddddd-0000-4000-8000-000000000001";
const DEEP: &str = "eeeeeeee-0000-4000-8000-000000000001";

fn dotnet_page(id: &str, icon: &str, sort: i32, is_folder: bool, body: &str) -> String {
    let mut s = String::new();
    s.push_str("---\r\n");
    s.push_str(&format!("id: {id}\r\n"));
    s.push_str(&format!("icon: {icon}\r\n"));
    s.push_str(&format!("sortOrder: {sort}\r\n"));
    s.push_str("createdAt: 2026-05-04T08:15:30.1234567Z\r\n");
    s.push_str("updatedAt: 2026-05-05T09:00:00.0000000Z\r\n");
    if is_folder {
        s.push_str("isFolder: true\r\n");
    }
    s.push_str("---\r\n\r\n");
    s.push_str(body);
    s
}

fn write(root: &Path, rel: &str, content: &str) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, content).unwrap();
}

fn build(root: &Path) -> Vec<(String, String)> {
    let files = vec![
        // Racine : B a sortOrder 0, A a sortOrder 1 (ordre de scan alphabétique inverse).
        (
            "Alpha.md".to_string(),
            dotnet_page(
                ROOT_A,
                "\u{E8A5}",
                1,
                false,
                "# Alpha\r\n\r\nTexte été.\r\n",
            ),
        ),
        (
            "Beta.md".to_string(),
            dotnet_page(ROOT_B, "\u{1F4DD}", 0, false, ""),
        ),
        (
            "Projets/_index.md".to_string(),
            dotnet_page(FOLDER, "\u{1F4C1}", 2, true, "Contenu du dossier"),
        ),
        (
            "Projets/Tâche 1.md".to_string(),
            dotnet_page(CHILD1, "\u{E8A5}", 1, false, "un"),
        ),
        (
            "Projets/Tâche 2.md".to_string(),
            dotnet_page(CHILD2, "\u{E8A5}", 0, false, "deux"),
        ),
        (
            "Projets/Sous dossier/_index.md".to_string(),
            dotnet_page(SUBFOLDER, "\u{E8B7}", 2, true, ""),
        ),
        (
            "Projets/Sous dossier/Profond.md".to_string(),
            dotnet_page(DEEP, "\u{E8A5}", 0, false, "au fond"),
        ),
    ];
    for (rel, content) in &files {
        write(root, rel, content);
    }
    write(
        root,
        ".note/workspace.json",
        "{\r\n  \"id\": \"99999999-0000-4000-8000-000000000001\",\r\n  \"name\": \"Mes notes \\u00E9t\\u00E9\",\r\n  \"icon\": \"\\uE821\",\r\n  \"createdAt\": \"2026-05-01T10:00:00.5Z\",\r\n  \"updatedAt\": \"2026-05-01T10:00:00Z\"\r\n}",
    );
    write(
        root,
        ".note/favorites.json",
        &format!("[\r\n  \"{CHILD1}\",\r\n  \"pas-un-guid\",\r\n  \"{FOLDER}\"\r\n]"),
    );
    write(
        root,
        ".note/index.json",
        &format!(
            "[\r\n  {{\r\n    \"id\": \"{CHILD1}\",\r\n    \"relativePath\": \"Projets\\\\T\\u00E2che 1.md\",\r\n    \"title\": \"T\\u00E2che 1\",\r\n    \"contentSnippet\": \"un\"\r\n  }}\r\n]"
        ),
    );
    files
}

#[test]
fn reads_dotnet_workspace_exactly() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let files = build(root);

    let ws = read_workspace(root).unwrap();
    assert_eq!(ws.id.to_string(), "99999999-0000-4000-8000-000000000001");
    assert_eq!(ws.name, "Mes notes été");
    assert_eq!(ws.icon, "\u{E821}");

    let store = FsPageStore::open(root).unwrap();
    let id = |s: &str| Uuid::parse_str(s).unwrap();

    // Aucun fichier .md réécrit à l'ouverture (tous ont un id).
    for (rel, content) in &files {
        assert_eq!(
            &fs::read_to_string(root.join(rel)).unwrap(),
            content,
            "{rel} modifié"
        );
    }

    let tree = store.tree().unwrap();
    let titles: Vec<_> = tree.iter().map(|n| n.meta.title.as_str()).collect();
    assert_eq!(titles, ["Beta", "Alpha", "Projets"]);

    let projets = &tree[2];
    assert!(projets.meta.is_folder);
    assert_eq!(projets.meta.id, id(FOLDER));
    assert_eq!(projets.meta.relative_path, "Projets/_index.md");
    assert!(projets.meta.is_favorite);
    let kids: Vec<_> = projets
        .children
        .iter()
        .map(|n| n.meta.title.as_str())
        .collect();
    assert_eq!(kids, ["Tâche 2", "Tâche 1", "Sous dossier"]);
    let sub = &projets.children[2];
    assert_eq!(sub.meta.parent_id, Some(id(FOLDER)));
    assert_eq!(sub.children[0].meta.id, id(DEEP));
    assert_eq!(sub.children[0].meta.parent_id, Some(id(SUBFOLDER)));

    let alpha = store.get_page(id(ROOT_A)).unwrap();
    assert_eq!(alpha.content, "# Alpha\r\n\r\nTexte été.\r\n");
    assert_eq!(alpha.meta.icon, "\u{E8A5}");
    assert_eq!(
        note_core::timefmt::format_dotnet(&alpha.meta.created_at),
        "2026-05-04T08:15:30.1234567Z"
    );
    assert_eq!(store.get_page(id(ROOT_B)).unwrap().meta.icon, "\u{1F4DD}");
    assert_eq!(
        store.get_page(id(FOLDER)).unwrap().content,
        "Contenu du dossier"
    );

    let favs: Vec<_> = store
        .favorites()
        .unwrap()
        .into_iter()
        .map(|m| m.id)
        .collect();
    assert_eq!(favs, [id(FOLDER), id(CHILD1)]);

    // index.json resynchronisé : toutes les pages, chemins au format .NET.
    let idx = note_core::dotnote::read_index(root);
    assert_eq!(idx.len(), 7);
    let sep = std::path::MAIN_SEPARATOR;
    assert!(idx.iter().any(|e| e.id == id(DEEP)
        && e.relative_path == format!("Projets{sep}Sous dossier{sep}Profond.md")));

    // Une écriture produit à nouveau un fichier lisible par le parseur .NET,
    // octet pour octet identique hormis updatedAt et le corps.
    store.update_content(id(CHILD2), "deux bis").unwrap();
    let text = fs::read_to_string(root.join("Projets/Tâche 2.md")).unwrap();
    let doc = parse(&text);
    assert_eq!(doc.frontmatter.get("id"), Some(CHILD2));
    assert_eq!(doc.frontmatter.get("sortOrder"), Some("0"));
    assert_eq!(
        doc.frontmatter.get("createdAt"),
        Some("2026-05-04T08:15:30.1234567Z")
    );
    assert_eq!(doc.body, "deux bis");
    let expected_prefix = format!(
        "---\r\nid: {CHILD2}\r\nicon: \u{E8A5}\r\nsortOrder: 0\r\ncreatedAt: 2026-05-04T08:15:30.1234567Z\r\nupdatedAt: "
    );
    if cfg!(windows) {
        assert!(text.starts_with(&expected_prefix), "{text}");
        assert!(text.ends_with("Z\r\n---\r\n\r\ndeux bis"), "{text}");
    }

    // Le dossier conserve `isFolder: true`.
    store.update_icon(id(FOLDER), "\u{2B50}").unwrap();
    let doc = parse(&fs::read_to_string(root.join("Projets/_index.md")).unwrap());
    assert_eq!(doc.frontmatter.get("isFolder"), Some("true"));
    assert_eq!(doc.frontmatter.get("icon"), Some("\u{2B50}"));
}

#[test]
fn root_index_md_is_ignored_like_dotnet() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "_index.md",
        &dotnet_page(ROOT_A, "x", 0, true, ""),
    );
    write(
        dir.path(),
        "Page.md",
        &dotnet_page(ROOT_B, "x", 0, false, ""),
    );
    write(dir.path(), ".git/HEAD.md", "pas une page");
    let store = FsPageStore::open(dir.path()).unwrap();
    let pages = store.list_pages().unwrap();
    assert_eq!(pages.len(), 1);
    assert_eq!(pages[0].title, "Page");
}
