//! Non-régression des points de la relecture indépendante (B1…S8).

use std::fs;
use std::path::Path;

use note_core::links::line_context;
use note_core::{CoreError, FsPageStore, PageStore, Uuid, init_workspace, parse_links};

fn setup() -> (tempfile::TempDir, FsPageStore) {
    let dir = tempfile::tempdir().unwrap();
    init_workspace(dir.path(), "Test").unwrap();
    let store = FsPageStore::open(dir.path()).unwrap();
    (dir, store)
}

fn content(s: &FsPageStore, id: Uuid) -> String {
    s.get_page(id).unwrap().content
}

fn id_of(s: &FsPageStore, title: &str) -> Uuid {
    s.list_pages()
        .unwrap()
        .into_iter()
        .find(|p| p.title == title)
        .unwrap()
        .id
}

// ---------------------------------------------------------------- B1

#[test]
fn b1_overlapping_wiki_and_markdown_links_do_not_panic() {
    let c = "[t](<[[w]].md>) fin";
    let links = parse_links(c);
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].raw, "[[w]]");
    // Le workspace contenant cette page s'ouvre.
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("P.md"), c).unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(s.list_pages().unwrap().len(), 1);
}

#[test]
fn b1_fuzz_parse_links_and_context_never_panic() {
    const TOKENS: [&str; 30] = [
        "[[", "]]", "[", "]", "](", "(", ")", "<", ">", "`", "```", "~~~", "\n", "\r\n", "    ",
        "\t", "é", "😀", "#", "|", ".md", "%", "%2", "%C3%A9", "!", "\\", "a", " ", "-",
        "http://x",
    ];
    let mut seed: u64 = 0x2545_F491_4F6C_DD1D;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    for _ in 0..20_000 {
        let len = (next() % 40) as usize;
        let s: String = (0..len)
            .map(|_| TOKENS[(next() % TOKENS.len() as u64) as usize])
            .collect();
        let links = parse_links(&s);
        let mut last = 0;
        for l in &links {
            assert!(
                l.start >= last && l.start <= l.end && l.end <= s.len(),
                "{s:?}"
            );
            assert_eq!(s.get(l.start..l.end), Some(l.raw.as_str()), "{s:?}");
            last = l.end;
            let _ = line_context(&s, l);
        }
        // Offsets périmés (autre contenu) : jamais de panique.
        for l in &links {
            let _ = line_context("é", l);
            let _ = line_context("", l);
        }
    }
}

// ---------------------------------------------------------------- B2

#[test]
fn b2a_horizontal_rules_are_not_eaten() {
    let dir = tempfile::tempdir().unwrap();
    let src = "---\nTexte entre deux règles\n---\nSuite\n";
    fs::write(dir.path().join("Regle.md"), src).unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    let id = id_of(&s, "Regle");
    assert_eq!(content(&s, id), src);
    let disk = fs::read_to_string(dir.path().join("Regle.md")).unwrap();
    assert!(disk.contains("Texte entre deux règles"), "{disk}");
    let again = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(again.get_page(id).unwrap().content, src);
}

#[test]
fn b2b_yaml_lists_survive_open_and_edits() {
    let dir = tempfile::tempdir().unwrap();
    let src = "---\ntitle: Note\ntags:\n  - a\n  - b\n---\n\ncorps";
    fs::write(dir.path().join("Yaml.md"), src).unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    let id = id_of(&s, "Yaml");
    let check = |what: &str, path: &str| {
        let disk = fs::read_to_string(dir.path().join(path)).unwrap();
        assert!(
            disk.contains("  - a") && disk.contains("  - b") && disk.contains("title: Note"),
            "{what}: {disk}"
        );
    };
    check("ouverture", "Yaml.md");
    s.update_content(id, "nouveau corps").unwrap();
    check("update_content", "Yaml.md");
    s.update_icon(id, "X").unwrap();
    check("update_icon", "Yaml.md");
    s.rename(id, "Yaml2").unwrap();
    check("rename", "Yaml2.md");
}

#[test]
fn b2c_undecodable_files_are_never_rewritten() {
    let dir = tempfile::tempdir().unwrap();
    let latin1 = b"Caf\xe9 cr\xe8me\n".to_vec();
    fs::write(dir.path().join("Latin.md"), &latin1).unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(
        fs::read(dir.path().join("Latin.md")).unwrap(),
        latin1,
        "réécrit à l'ouverture"
    );
    let id = id_of(&s, "Latin");
    assert!(content(&s, id).contains('\u{FFFD}'));
    assert!(matches!(
        s.update_content(id, "x"),
        Err(CoreError::UnsafeWrite(_))
    ));
    assert!(matches!(
        s.update_icon(id, "x"),
        Err(CoreError::UnsafeWrite(_))
    ));
    assert_eq!(fs::read(dir.path().join("Latin.md")).unwrap(), latin1);
    assert!(s.take_warnings().iter().any(|w| w.contains("Latin.md")));
    // Le renommage déplace le fichier sans le réécrire.
    s.rename(id, "Latin2").unwrap();
    assert_eq!(fs::read(dir.path().join("Latin2.md")).unwrap(), latin1);
}

#[test]
fn b2c_utf16_and_bom_are_kept() {
    let dir = tempfile::tempdir().unwrap();
    let mut utf16 = vec![0xFF, 0xFE];
    "Été 😀\n"
        .encode_utf16()
        .for_each(|u| utf16.extend_from_slice(&u.to_le_bytes()));
    fs::write(dir.path().join("U16.md"), &utf16).unwrap();
    let mut bom = vec![0xEF, 0xBB, 0xBF];
    bom.extend_from_slice("avec BOM".as_bytes());
    fs::write(dir.path().join("Bom.md"), &bom).unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    let u = id_of(&s, "U16");
    assert_eq!(content(&s, u), "Été 😀\n");
    let bytes = fs::read(dir.path().join("U16.md")).unwrap();
    assert_eq!(&bytes[..2], &[0xFF, 0xFE], "encodage UTF-16 conservé");
    s.update_content(u, "modifié é").unwrap();
    let again = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(again.get_page(u).unwrap().content, "modifié é");
    assert!(
        fs::read(dir.path().join("Bom.md"))
            .unwrap()
            .starts_with(&[0xEF, 0xBB, 0xBF])
    );
    assert_eq!(
        again.get_page(id_of(&again, "Bom")).unwrap().content,
        "avec BOM"
    );
}

#[test]
fn b2_lossy_rewrite_is_not_persisted_at_open() {
    let dir = tempfile::tempdir().unwrap();
    let src = "\n\nCommence par des lignes vides";
    fs::write(dir.path().join("Vide.md"), src).unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(fs::read_to_string(dir.path().join("Vide.md")).unwrap(), src);
    assert!(s.take_warnings().iter().any(|w| w.contains("Vide.md")));
}

// ---------------------------------------------------------------- A1

#[test]
fn a1_index_json_failure_keeps_cache_consistent() {
    let (dir, s) = setup();
    let t = s.create_page(None, "Cible", false).unwrap().meta.id;
    let src = s.create_page(None, "Src", false).unwrap().meta.id;
    s.update_content(src, "un texte assez long avant [[Cible]]")
        .unwrap();
    let idx = dir.path().join(".note/index.json");
    fs::remove_file(&idx).unwrap();
    fs::create_dir(&idx).unwrap();
    // Contenu raccourci : les anciens offsets dépasseraient la fin.
    s.update_content(src, "[[Cible]]").unwrap();
    assert!(s.take_warnings().iter().any(|w| w.contains("index.json")));
    let bl = s.backlinks(t).unwrap();
    assert_eq!(bl.len(), 1);
    assert_eq!(bl[0].context, "[[Cible]]");
    s.rename(t, "Autre").unwrap();
    assert_eq!(content(&s, src), "[[Autre]]");
    s.refresh_path("Src.md").unwrap();
    assert_eq!(s.backlinks(t).unwrap().len(), 1);
}

// ---------------------------------------------------------------- A2

#[test]
fn a2_reload_and_refresh_never_write() {
    let (dir, s) = setup();
    let p = dir.path().join("Externe.md");
    fs::write(&p, "en cours d'écri").unwrap();
    s.reload().unwrap();
    assert_eq!(fs::read_to_string(&p).unwrap(), "en cours d'écri");
    fs::write(&p, "").unwrap();
    s.refresh_path("Externe.md").unwrap();
    assert_eq!(fs::read_to_string(&p).unwrap(), "");
    s.invalidate();
    s.list_pages().unwrap();
    assert_eq!(fs::read_to_string(&p).unwrap(), "");
    // Première mutation via l'app : l'id est écrit.
    let id = id_of(&s, "Externe");
    s.update_content(id, "fini").unwrap();
    assert!(fs::read_to_string(&p).unwrap().contains(&id.to_string()));
}

// ---------------------------------------------------------------- A4

#[test]
#[allow(clippy::permissions_set_readonly_false)] // remise en écriture pour le nettoyage
fn a4_readonly_file_without_id_does_not_block_open() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("Lecture seule.md");
    fs::write(&p, "contenu").unwrap();
    let mut perm = fs::metadata(&p).unwrap().permissions();
    perm.set_readonly(true);
    fs::set_permissions(&p, perm.clone()).unwrap();
    let res = FsPageStore::open(dir.path());
    perm.set_readonly(false);
    fs::set_permissions(&p, perm).unwrap();
    let s = res.expect("l'ouverture ne doit pas échouer");
    assert_eq!(s.list_pages().unwrap().len(), 1);
    if cfg!(windows) {
        assert!(
            s.take_warnings()
                .iter()
                .any(|w| w.contains("Lecture seule.md"))
        );
    }
}

// ---------------------------------------------------------------- A5

// Lot 1a (pièces jointes, décision 13) : un dossier qui ne contient que des
// pièces jointes est désormais affiché (avant : masqué) ; un dossier vide reste masqué.
#[test]
fn a5_attachment_only_folders_are_shown_and_untouched() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("images")).unwrap();
    fs::write(dir.path().join("images/a.png"), [0u8, 1, 2]).unwrap();
    fs::create_dir_all(dir.path().join("vide")).unwrap();
    fs::create_dir_all(dir.path().join("Projets/2026")).unwrap();
    fs::write(dir.path().join("Projets/2026/Plan.md"), "x").unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    let titles: Vec<_> = s
        .list_pages()
        .unwrap()
        .into_iter()
        .map(|p| p.title)
        .collect();
    assert_eq!(titles, ["images", "Projets", "2026", "Plan"]);
    let tree = s.tree().unwrap();
    assert_eq!(tree[0].children.len(), 1);
    assert_eq!(tree[0].children[0].meta.title, "a.png");
    assert!(tree[0].children[0].attachment.is_some());
    assert!(!dir.path().join("images/_index.md").exists());
    assert!(!dir.path().join("Projets/_index.md").exists());
    assert!(!dir.path().join("Projets/2026/_index.md").exists());
}

// ---------------------------------------------------------------- A6

#[test]
fn a6_unsafe_titles_leave_wiki_links_unchanged() {
    let (_d, s) = setup();
    let plan = s.create_page(None, "Plan", false).unwrap().meta.id;
    let notes = s.create_page(None, "Notes", false).unwrap().meta.id;
    let src = s.create_page(None, "Src", false).unwrap().meta.id;
    s.update_content(src, "[[Plan]] [p](Plan.md) [[Notes|n]]")
        .unwrap();
    s.rename(plan, "Plan [v2]").unwrap();
    // Wiki laissé tel quel (forme impossible), Markdown réécrit et valide.
    assert_eq!(content(&s, src), "[[Plan]] [p](Plan%20[v2].md) [[Notes|n]]");
    assert_eq!(s.outgoing_links(src).unwrap()[1].target, Some(plan));
    s.rename(notes, "Notes #1").unwrap();
    assert!(
        content(&s, src).ends_with("[[Notes|n]]"),
        "{}",
        content(&s, src)
    );
}

#[test]
fn a6_indented_code_blocks_are_ignored() {
    let (_d, s) = setup();
    let old = s.create_page(None, "Old", false).unwrap().meta.id;
    let src = s.create_page(None, "Src", false).unwrap().meta.id;
    let body = "Exemple :\n\n    [[Old]]\n\tet [[Old]]\n\nVrai lien [[Old]]\n- liste\n    [[Old]] dans la liste";
    s.update_content(src, body).unwrap();
    assert_eq!(s.outgoing_links(src).unwrap().len(), 2);
    s.rename(old, "New").unwrap();
    assert_eq!(
        content(&s, src),
        "Exemple :\n\n    [[Old]]\n\tet [[Old]]\n\nVrai lien [[New]]\n- liste\n    [[New]] dans la liste"
    );
}

// ---------------------------------------------------------------- A7

#[test]
fn a7_file_wins_over_same_named_folder_deterministically() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("A.md"),
        "---\nid: 11111111-1111-4111-8111-111111111111\n---\n\npage",
    )
    .unwrap();
    fs::create_dir(dir.path().join("A")).unwrap();
    fs::write(
        dir.path().join("A/_index.md"),
        "---\nid: 22222222-2222-4222-8222-222222222222\nisFolder: true\n---\n\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("Src.md"),
        "---\nid: 33333333-3333-4333-8333-333333333333\n---\n\n[[A]] [[a]]",
    )
    .unwrap();
    let page = Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();
    let src = Uuid::parse_str("33333333-3333-4333-8333-333333333333").unwrap();
    for _ in 0..10 {
        let s = FsPageStore::open(dir.path()).unwrap();
        let links = s.outgoing_links(src).unwrap();
        assert!(links.iter().all(|l| l.target == Some(page)), "{links:?}");
        assert_eq!(s.resolve_link(src, "A").unwrap(), Some(page));
    }
}

// ---------------------------------------------------------------- A8

#[test]
fn a8_delete_preview_counts_other_files() {
    let (dir, s) = setup();
    let f = s.create_page(None, "Dossier", true).unwrap().meta.id;
    let p = s.create_page(Some(f), "Page", false).unwrap().meta.id;
    let sub = s.create_page(Some(f), "Sub", true).unwrap().meta.id;
    fs::write(dir.path().join("Dossier/image.png"), [1u8]).unwrap();
    fs::create_dir_all(dir.path().join("Dossier/Sub/.cache")).unwrap();
    fs::write(dir.path().join("Dossier/Sub/.cache/x"), [1u8]).unwrap();
    fs::write(dir.path().join("Dossier/Sub/doc.pdf"), [1u8]).unwrap();
    // Lot 1a (décision 13) : une fois relus, image.png et doc.pdf sont des pièces
    // jointes affichées, listées comme noeuds supprimés ; seul le fichier du
    // dossier caché reste « autre fichier » (avant : 3).
    s.reload().unwrap();
    let png = note_core::attachment_id("Dossier/image.png");
    let pdf = note_core::attachment_id("Dossier/Sub/doc.pdf");
    let preview = s.delete_preview(f).unwrap();
    let mut expected = vec![f, p, sub, png, pdf];
    expected.sort();
    let mut got = preview.pages.clone();
    got.sort();
    assert_eq!(got, expected);
    assert_eq!(preview.other_files, 1);
    assert_eq!(s.delete_preview(p).unwrap().other_files, 0);
    let json = serde_json::to_value(&preview).unwrap();
    assert_eq!(json["otherFiles"], 1);
}

#[cfg(windows)]
#[test]
fn a8_partial_delete_failure_resyncs_cache() {
    let (dir, s) = setup();
    let f = s.create_page(None, "Dossier", true).unwrap().meta.id;
    for t in ["A", "B", "C"] {
        s.create_page(Some(f), t, false).unwrap();
    }
    use std::os::windows::fs::OpenOptionsExt;
    // Handle ouvert sans partage : la suppression de B.md échoue (violation de partage).
    let locked = dir.path().join("Dossier/B.md");
    let handle = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&locked)
        .unwrap();
    let res = s.delete(f);
    drop(handle);
    assert!(
        res.is_err(),
        "la suppression aurait dû échouer partiellement"
    );
    assert!(locked.exists());
    // Le cache a été resynchronisé : aucune entrée pour un fichier supprimé.
    for p in s.list_pages().unwrap() {
        let path = dir.path().join(&p.relative_path);
        assert!(
            path.exists() || (p.is_folder && path.parent().unwrap().is_dir()),
            "{p:?}"
        );
    }
    // B.md était illisible pendant le rescan (verrou) ; après libération il revient.
    s.reload().unwrap();
    let pages = s.list_pages().unwrap();
    assert!(pages.iter().any(|p| p.title == "B"));
    for t in ["A", "C"] {
        let exists = dir.path().join(format!("Dossier/{t}.md")).exists();
        assert_eq!(pages.iter().any(|p| p.title == t), exists, "{t}");
    }
}

// ---------------------------------------------------------------- A10

#[test]
fn a10_prefix_rewrite_with_case_changing_length() {
    let (dir, s) = setup();
    let f = s.create_page(None, "İstanbul", true).unwrap().meta.id;
    let child = s.create_page(Some(f), "Note", false).unwrap().meta.id;
    s.rename(f, "Ankara").unwrap();
    assert_eq!(
        s.get_page(child).unwrap().meta.relative_path,
        "Ankara/Note.md"
    );
    assert!(dir.path().join("Ankara/Note.md").is_file());
    s.rename(f, "İzmir").unwrap();
    assert_eq!(
        s.get_page(child).unwrap().meta.relative_path,
        "İzmir/Note.md"
    );
}

// ---------------------------------------------------------------- S4

#[test]
fn s4_hidden_md_files_are_not_pages() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join(".cache.md"), "x").unwrap();
    fs::write(dir.path().join("Visible.md"), "x").unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    let titles: Vec<_> = s
        .list_pages()
        .unwrap()
        .into_iter()
        .map(|p| p.title)
        .collect();
    assert_eq!(titles, ["Visible"]);
    assert_eq!(
        fs::read_to_string(dir.path().join(".cache.md")).unwrap(),
        "x"
    );
}

// ---------------------------------------------------------------- S5

#[cfg(windows)]
#[test]
fn s5_too_long_paths_are_rejected_clearly() {
    let (_d, s) = setup();
    let f = s.create_page(None, &"d".repeat(120), true).unwrap().meta.id;
    let err = s.create_page(Some(f), &"p".repeat(150), false).unwrap_err();
    assert!(matches!(err, CoreError::PathTooLong(_)), "{err}");
    assert_eq!(s.list_pages().unwrap().len(), 1);
}

// ---------------------------------------------------------------- S6

#[test]
fn s6_orphan_temp_files_are_cleaned_at_open() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join(".note")).unwrap();
    let old = dir.path().join(".note/.~note-vieux.tmp");
    let fresh = dir.path().join(".~note-frais.tmp");
    fs::write(&old, "x").unwrap();
    fs::write(&fresh, "x").unwrap();
    let f = fs::File::options().write(true).open(&old).unwrap();
    f.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(600))
        .unwrap();
    drop(f);
    FsPageStore::open(dir.path()).unwrap();
    assert!(!old.exists());
    assert!(
        fresh.exists(),
        "un temporaire récent (écriture en cours ?) est conservé"
    );
}

// ---------------------------------------------------------------- S8

#[test]
fn s8_unreadable_favorites_are_backed_up_not_erased() {
    let (dir, s) = setup();
    let p = s.create_page(None, "P", false).unwrap().meta.id;
    drop(s);
    let fav = dir.path().join(".note/favorites.json");
    fs::write(&fav, "{ pas du json").unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(
        fs::read_to_string(&fav).unwrap(),
        "{ pas du json",
        "écrasé à l'ouverture"
    );
    assert!(s.take_warnings().iter().any(|w| w.contains("favoris")));
    s.toggle_favorite(p).unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join(".note/favorites.json.bak")).unwrap(),
        "{ pas du json"
    );
    assert_eq!(s.favorites().unwrap().len(), 1);
    // Même règle pour recent.json.
    fs::write(dir.path().join(".note/recent.json"), "[{").unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    s.mark_opened(p).unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join(".note/recent.json.bak")).unwrap(),
        "[{"
    );
}

#[test]
fn path_helper_is_component_based() {
    // Garde-fou : un dossier "Foo" ne capture pas "Foobar".
    let (dir, s) = setup();
    let foo = s.create_page(None, "Foo", true).unwrap().meta.id;
    let foobar = s.create_page(None, "Foobar", true).unwrap().meta.id;
    let child = s.create_page(Some(foobar), "C", false).unwrap().meta.id;
    s.rename(foo, "Baz").unwrap();
    assert_eq!(s.get_page(child).unwrap().meta.relative_path, "Foobar/C.md");
    assert!(Path::new(&dir.path().join("Foobar/C.md")).is_file());
    s.delete(foo).unwrap();
    assert!(s.get_page(child).is_ok());
}

// ---------------------------------------------------------------- W3 : page disparue

/// `update_content` sur une page dont le fichier a disparu (cache encore à jour) :
/// pas de recréation, `NotFound`, cache resynchronisé.
#[test]
fn w3_update_content_on_vanished_file_is_not_found_and_not_recreated() {
    let (dir, s) = setup();
    let p = s.create_page(None, "Mixeur", false).unwrap();
    let file = dir.path().join("Mixeur.md");
    fs::remove_file(&file).unwrap();
    let err = s.update_content(p.meta.id, "frappe tardive").unwrap_err();
    assert!(
        matches!(err, CoreError::NotFound(id) if id == p.meta.id),
        "{err:?}"
    );
    assert!(!file.exists(), "fichier recréé");
    assert!(s.get_page(p.meta.id).is_err(), "page encore dans le cache");
    assert!(matches!(
        s.update_icon(p.meta.id, "x"),
        Err(CoreError::NotFound(_))
    ));
    assert!(!file.exists());
}

/// Cas légitimes conservés : page renommée hors de l'app (même id) ⇒ écriture au
/// nouvel emplacement ; dossier-page sans `_index.md` (dossier présent) ⇒ recréé ;
/// dossier-page dont le répertoire a disparu ⇒ `NotFound`.
#[test]
fn w3_update_content_follows_external_rename_and_keeps_folder_pages() {
    let (dir, s) = setup();
    let p = s.create_page(None, "Avant", false).unwrap();
    fs::rename(dir.path().join("Avant.md"), dir.path().join("Après.md")).unwrap();
    s.update_content(p.meta.id, "suivi").unwrap();
    assert!(!dir.path().join("Avant.md").exists());
    assert!(
        fs::read_to_string(dir.path().join("Après.md"))
            .unwrap()
            .contains("suivi")
    );

    let f = s.create_page(None, "Dossier", true).unwrap();
    fs::remove_file(dir.path().join("Dossier").join("_index.md")).unwrap();
    s.update_content(f.meta.id, "contenu du dossier").unwrap();
    assert!(
        fs::read_to_string(dir.path().join("Dossier").join("_index.md"))
            .unwrap()
            .contains("contenu du dossier")
    );

    let g = s.create_page(None, "Parti", true).unwrap();
    fs::remove_dir_all(dir.path().join("Parti")).unwrap();
    assert!(matches!(
        s.update_content(g.meta.id, "x"),
        Err(CoreError::NotFound(_))
    ));
    assert!(!dir.path().join("Parti").exists());

    // Création : le fichier n'existe pas encore par construction.
    let n = s.create_page(None, "Neuve", false).unwrap();
    s.update_content(n.meta.id, "ok").unwrap();
    assert_eq!(content(&s, n.meta.id), "ok");
}

/// W4 : les écritures de fond (réécriture des liens après un renommage) ne
/// recréent jamais un fichier supprimé hors de l'app et n'écrasent jamais un
/// fichier modifié hors de l'app depuis sa lecture.
#[test]
fn w4_background_link_rewrite_never_recreates_nor_overwrites() {
    let (dir, s) = setup();
    let cible = s.create_page(None, "Cible", false).unwrap();
    let gone = s.create_page(None, "Partie", false).unwrap();
    let edited = s.create_page(None, "Editee", false).unwrap();
    s.update_content(gone.meta.id, "voir [[Cible]]").unwrap();
    s.update_content(edited.meta.id, "voir [[Cible]]").unwrap();
    s.take_warnings();

    let gone_file = dir.path().join("Partie.md");
    let edited_file = dir.path().join("Editee.md");
    fs::remove_file(&gone_file).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    let external = fs::read_to_string(&edited_file).unwrap() + "\najout externe\n";
    fs::write(&edited_file, &external).unwrap();

    s.rename(cible.meta.id, "Cible 2").unwrap();
    assert!(
        !gone_file.exists(),
        "fichier supprimé recréé par la réécriture des liens"
    );
    assert_eq!(
        fs::read_to_string(&edited_file).unwrap(),
        external,
        "modification externe écrasée"
    );
    let w = s.take_warnings();
    // S2 : un seul avertissement pour l'opération, qui cite les deux pages.
    assert_eq!(w.len(), 1, "{w:?}");
    assert!(
        w[0].contains("Partie.md") && w[0].contains("Editee.md"),
        "{w:?}"
    );
}

/// S2 : empreinte périmée mais contenu identique (fichier réécrit à l'identique
/// hors de l'app, événement manqué) : la réécriture des liens se fait, sans
/// avertissement.
#[test]
fn s2_stale_fingerprint_with_same_content_is_rewritten_without_warning() {
    let (dir, s) = setup();
    let cible = s.create_page(None, "Cible", false).unwrap();
    let src = s.create_page(None, "Source", false).unwrap();
    s.update_content(src.meta.id, "voir [[Cible]]").unwrap();
    s.take_warnings();
    let f = dir.path().join("Source.md");
    let same = fs::read(&f).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(30));
    fs::write(&f, &same).unwrap(); // même contenu, date de modification nouvelle
    s.rename(cible.meta.id, "Cible 2").unwrap();
    let txt = fs::read_to_string(&f).unwrap();
    assert!(
        txt.contains("[[Cible 2]]"),
        "{txt}
{:?}",
        s.take_warnings()
    );
    assert!(s.take_warnings().is_empty());
}

#[cfg(windows)]
fn set_readonly(path: &Path, ro: bool) {
    let mut perms = fs::metadata(path).unwrap().permissions();
    perms.set_readonly(ro);
    fs::set_permissions(path, perms).unwrap();
}

/// K1 (a) : page renommée hors de l'app *pendant* l'écriture (entre deux
/// tentatives, fichier en lecture seule) : l'écriture est refaite au nouvel
/// emplacement (même id), pas de `NotFound`, pas de recréation de l'ancien chemin.
/// Windows : le remplacement d'un fichier en lecture seule y est refusé.
#[cfg(windows)]
#[test]
fn k1a_page_renamed_outside_during_write_is_written_at_new_location() {
    let (dir, s) = setup();
    let p = s.create_page(None, "Avant", false).unwrap();
    let old = dir.path().join("Avant.md");
    let new = dir.path().join("Après.md");
    set_readonly(&old, true);
    let (o, n) = (old.clone(), new.clone());
    s.self_write_tracker()
        .set_retry_hook(Some(std::sync::Arc::new(move |_: &Path, attempt: u32| {
            if attempt == 0 {
                fs::rename(&o, &n).unwrap();
                set_readonly(&n, false);
            }
        })));
    let r = s.update_content(p.meta.id, "écrit après renommage");
    s.self_write_tracker().set_retry_hook(None);
    let meta = r.unwrap();
    assert_eq!(meta.relative_path, "Après.md");
    assert!(!old.exists(), "ancien chemin recréé");
    assert!(
        fs::read_to_string(&new)
            .unwrap()
            .contains("écrit après renommage")
    );
}

/// K1 (b) : le fichier *temporaire* disparaît (antivirus) alors que la cible est
/// toujours là : erreur d'E/S ordinaire, pas `NotFound` (la page existe).
#[cfg(windows)]
#[test]
fn k1b_vanished_temp_file_is_not_reported_as_missing_page() {
    let (dir, s) = setup();
    let p = s.create_page(None, "Gardée", false).unwrap();
    let file = dir.path().join("Gardée.md");
    set_readonly(&file, true);
    let root = dir.path().to_path_buf();
    s.self_write_tracker()
        .set_retry_hook(Some(std::sync::Arc::new(move |_: &Path, _: u32| {
            for entry in fs::read_dir(&root).unwrap().flatten() {
                if entry.file_name().to_string_lossy().starts_with(".~note-") {
                    let _ = fs::remove_file(entry.path());
                }
            }
        })));
    let err = s.update_content(p.meta.id, "x").unwrap_err();
    s.self_write_tracker().set_retry_hook(None);
    set_readonly(&file, false);
    assert!(matches!(err, CoreError::Io { .. }), "{err:?}");
    assert!(file.exists());
    assert!(s.get_page(p.meta.id).is_ok(), "page retirée du cache");
}

/// Ouvre `path` en exclusif (aucun partage) : échoue si un handle, de n'importe
/// quel processus, est ouvert sur le fichier. Renvoie le délai avant succès.
#[cfg(windows)]
fn exclusive_open_delay(path: &Path, max: std::time::Duration) -> Option<std::time::Duration> {
    use std::os::windows::fs::OpenOptionsExt;
    let start = std::time::Instant::now();
    while start.elapsed() < max {
        if fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(path)
            .is_ok()
        {
            return Some(start.elapsed());
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    None
}

/// H1 : après une écriture refusée (lecture seule) puis retour en écriture, le
/// store ne garde aucun handle sur le fichier : ouverture exclusive immédiate,
/// et une suppression fait disparaître le nom aussitôt.
#[cfg(windows)]
#[test]
fn h1_refused_write_leaves_no_handle_on_target() {
    let (dir, s) = setup();
    let p = s.create_page(None, "Mixeur", false).unwrap();
    let file = dir.path().join("Mixeur.md");
    let control = exclusive_open_delay(&file, std::time::Duration::from_secs(3));
    set_readonly(&file, true);
    assert!(s.update_content(p.meta.id, "refusé").is_err());
    set_readonly(&file, false);
    let after = exclusive_open_delay(&file, std::time::Duration::from_secs(3));
    eprintln!("ouverture exclusive : témoin {control:?}, après écriture refusée {after:?}");
    assert!(
        after.is_some_and(|d| d < std::time::Duration::from_millis(50)),
        "handle encore ouvert : {after:?}"
    );
    fs::remove_file(&file).unwrap();
    assert!(
        !file.exists(),
        "nom encore présent après suppression (delete pending)"
    );
}
