//! Lot 1a de l'import : pièces jointes (fichiers non-`.md`) dans l'arbre, mêlées
//! aux pages, réordonnables (`.note/attachments.json`), ids stables (uuid v5).

use std::fs;
use std::path::Path;

use note_core::{
    CoreError, FsPageStore, LinkKind, PageStore, TreeNode, Uuid, attachment_id, init_workspace,
    synthetic_dir_id,
};

fn setup() -> (tempfile::TempDir, FsPageStore) {
    let dir = tempfile::tempdir().unwrap();
    init_workspace(dir.path(), "Test").unwrap();
    let store = FsPageStore::open(dir.path()).unwrap();
    (dir, store)
}

fn titles(nodes: &[TreeNode]) -> Vec<String> {
    nodes.iter().map(|n| n.meta.title.clone()).collect()
}

fn find<'a>(nodes: &'a [TreeNode], title: &str) -> &'a TreeNode {
    nodes
        .iter()
        .find(|n| n.meta.title == title)
        .unwrap_or_else(|| panic!("{title} absent de {:?}", titles(nodes)))
}

/// Projection comparable d'un arbre (sans les dates).
fn shape(nodes: &[TreeNode]) -> Vec<(Uuid, String, String, Option<Uuid>, i32, usize)> {
    let mut out = Vec::new();
    for n in nodes {
        out.push((
            n.meta.id,
            n.meta.title.clone(),
            n.meta.relative_path.clone(),
            n.meta.parent_id,
            n.meta.sort_order,
            n.child_count,
        ));
        out.extend(shape(&n.children));
    }
    out
}

fn att_json(root: &Path) -> serde_json::Value {
    let text = fs::read_to_string(root.join(".note/attachments.json")).unwrap();
    serde_json::from_str(&text).unwrap()
}

#[cfg(windows)]
fn hide_system(p: &Path) {
    let st = std::process::Command::new("attrib")
        .args(["+h", "+s"])
        .arg(p)
        .status()
        .unwrap();
    assert!(st.success());
}

#[test]
fn synthetic_folder_id_is_v5_and_stable_across_reload() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("Images/Vacances")).unwrap();
    fs::write(dir.path().join("Images/Vacances/plage.jpg"), [1u8]).unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    let tree = s.tree().unwrap();
    let images = find(&tree, "Images");
    assert_eq!(images.meta.id, synthetic_dir_id("images"));
    assert_eq!(
        images.children[0].meta.id,
        synthetic_dir_id("Images/Vacances")
    );
    s.reload().unwrap();
    let again = s.tree().unwrap();
    assert_eq!(
        find(&again, "Images").meta.id,
        images.meta.id,
        "l'état déplié survit au rescan"
    );
    assert!(
        !dir.path().join("Images/_index.md").exists(),
        "le scanner n'écrit rien"
    );
}

#[test]
fn attachment_id_is_v5_of_lowercase_path() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("Docs")).unwrap();
    fs::write(dir.path().join("Docs/Photo.PNG"), [1u8]).unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    let tree = s.tree().unwrap();
    let node = &find(&tree, "Docs").children[0];
    assert_eq!(node.meta.id, attachment_id("docs/photo.png"));
    assert_eq!(node.meta.title, "Photo.PNG");
    assert_eq!(node.meta.relative_path, "Docs/Photo.PNG");
    assert_eq!(node.meta.parent_id, Some(synthetic_dir_id("docs")));
    let info = node.attachment.unwrap();
    assert!(info.can_open && info.is_image);
    let a = s.get_attachment(node.meta.id).unwrap();
    assert_eq!(a.name, "Photo.PNG");
    // Table séparée : ni page, ni résultat de recherche, ni favori.
    assert!(matches!(
        s.get_page(node.meta.id),
        Err(CoreError::NotFound(_))
    ));
    assert!(s.list_pages().unwrap().iter().all(|p| p.id != node.meta.id));
    assert!(s.toggle_favorite(node.meta.id).is_err());
    assert!(s.index_docs().unwrap().iter().all(|d| d.id != node.meta.id));
}

#[test]
fn empty_and_reserved_only_folders_stay_hidden() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("Vide")).unwrap();
    fs::create_dir_all(root.join("Verrous")).unwrap();
    fs::write(root.join("Verrous/~$Rapport.docx"), [1u8]).unwrap();
    fs::write(root.join("Verrous/.cache"), [1u8]).unwrap();
    fs::write(root.join("Verrous/.~note-1.tmp"), [1u8]).unwrap();
    fs::write(root.join("~$x.docx"), [1u8]).unwrap();
    fs::write(root.join("~$Page.md"), "x").unwrap();
    #[cfg(windows)]
    {
        fs::create_dir_all(root.join("Systeme")).unwrap();
        fs::write(root.join("Systeme/desktop.ini"), "[.ShellClassInfo]").unwrap();
        hide_system(&root.join("Systeme/desktop.ini"));
        fs::write(root.join("Thumbs.db"), [1u8]).unwrap();
        hide_system(&root.join("Thumbs.db"));
    }
    fs::write(root.join("visible.txt"), "x").unwrap();
    let s = FsPageStore::open(root).unwrap();
    let tree = s.tree().unwrap();
    assert_eq!(titles(&tree), ["visible.txt"]);
}

#[test]
fn mixed_order_is_stored_reread_and_orphans_purged_by_app_writes_only() {
    let (dir, s) = setup();
    let a = s.create_page(None, "A", false).unwrap().meta.id;
    let b = s.create_page(None, "B", false).unwrap().meta.id;
    fs::write(dir.path().join("c.png"), [1u8]).unwrap();
    s.reload().unwrap();
    let c = attachment_id("c.png");
    s.reorder(None, &[b, c, a]).unwrap();
    assert_eq!(titles(&s.tree().unwrap()), ["B", "c.png", "A"]);
    assert_eq!(att_json(dir.path())["c.png"]["sortOrder"], 1);

    // Entrée orpheline ajoutée à la main : ignorée au chargement, **pas** purgée
    // (un chargement n'écrit jamais attachments.json).
    let mut json = att_json(dir.path());
    json["disparu.pdf"] = serde_json::json!({ "sortOrder": 7 });
    fs::write(
        dir.path().join(".note/attachments.json"),
        serde_json::to_string(&json).unwrap(),
    )
    .unwrap();
    let s2 = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(
        titles(&s2.tree().unwrap()),
        ["B", "c.png", "A"],
        "ordre relu"
    );
    assert_eq!(
        att_json(dir.path())["disparu.pdf"]["sortOrder"],
        7,
        "purgée par un simple chargement"
    );
    // Purgée à la première écriture due à une opération de l'app (fichier toujours absent).
    s2.reorder(None, &[c, b, a]).unwrap();
    let after = att_json(dir.path());
    assert!(after.get("disparu.pdf").is_none(), "{after}");
    assert_eq!(after["c.png"]["sortOrder"], 0);
    s2.reorder(None, &[b, c, a]).unwrap();

    // Une pièce jointe ajoutée hors de l'app arrive avec l'ordre par défaut (0).
    fs::write(dir.path().join("d.pdf"), [1u8]).unwrap();
    s2.reload().unwrap();
    assert_eq!(titles(&s2.tree().unwrap()), ["B", "d.pdf", "c.png", "A"]);
    // `reorder` mêlé : les absents suivent.
    s2.reorder(None, &[a, attachment_id("d.pdf")]).unwrap();
    assert_eq!(titles(&s2.tree().unwrap()), ["A", "d.pdf", "B", "c.png"]);
}

#[test]
fn unreadable_order_file_is_backed_up_before_rewrite() {
    let (dir, s) = setup();
    fs::write(dir.path().join("c.png"), [1u8]).unwrap();
    fs::write(dir.path().join(".note/attachments.json"), "{ pas du json").unwrap();
    s.reload().unwrap();
    assert!(s.take_warnings().iter().any(|w| w.contains("illisible")));
    let p = s.create_page(None, "P", false).unwrap().meta.id;
    s.reorder(None, &[p, attachment_id("c.png")]).unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join(".note/attachments.json.bak")).unwrap(),
        "{ pas du json"
    );
    assert_eq!(att_json(dir.path())["c.png"]["sortOrder"], 1);
}

#[test]
fn order_write_failure_is_io_and_order_reread_from_disk() {
    let (dir, s) = setup();
    let a = s.create_page(None, "A", false).unwrap().meta.id;
    fs::write(dir.path().join("b.png"), [1u8]).unwrap();
    fs::write(dir.path().join("c.png"), [1u8]).unwrap();
    s.reload().unwrap();
    // attachments.json remplacé par un dossier : écriture impossible.
    fs::create_dir_all(dir.path().join(".note/attachments.json/bloque")).unwrap();
    let err = s
        .reorder(None, &[attachment_id("c.png"), attachment_id("b.png"), a])
        .unwrap_err();
    assert!(matches!(err, CoreError::Io { .. }), "{err:?}");
    // Cache relu depuis le disque : identique à un nouveau chargement.
    let now = titles(&s.tree().unwrap());
    let fresh = titles(&FsPageStore::open(dir.path()).unwrap().tree().unwrap());
    assert_eq!(now, fresh);
    // La page déjà renumérotée garde son nouvel ordre (2) sur le disque.
    assert!(
        fs::read_to_string(dir.path().join("A.md"))
            .unwrap()
            .contains("sortOrder: 2")
    );
}

#[test]
fn move_attachment_between_folders_renames_on_collision_and_rekeys() {
    let (dir, s) = setup();
    let f = s.create_page(None, "Dossier", true).unwrap().meta.id;
    let p = s.create_page(Some(f), "Page", false).unwrap().meta.id;
    fs::write(dir.path().join("c.png"), [1u8]).unwrap();
    fs::write(dir.path().join("Dossier/c.png"), [2u8]).unwrap();
    s.reload().unwrap();
    let c = attachment_id("c.png");
    let moved = s.move_page(c, Some(f), 0).unwrap();
    assert_eq!(moved.title, "c (2).png");
    assert_eq!(moved.relative_path, "Dossier/c (2).png");
    assert_eq!(moved.id, attachment_id("Dossier/c (2).png"));
    assert_eq!(moved.parent_id, Some(f));
    assert_eq!(
        fs::read(dir.path().join("Dossier/c (2).png")).unwrap(),
        [1u8]
    );
    assert!(!dir.path().join("c.png").exists());
    let tree = s.tree().unwrap();
    let folder = find(&tree, "Dossier");
    assert_eq!(titles(&folder.children), ["c (2).png", "c.png", "Page"]);
    let json = att_json(dir.path());
    assert!(json.get("c.png").is_none(), "{json}");
    assert_eq!(json["dossier/c (2).png"]["sortOrder"], 0);
    // Sortie à la racine, en dernière position.
    let back = s.move_page(moved.id, None, 99).unwrap();
    assert_eq!(back.id, attachment_id("c (2).png"));
    assert_eq!(titles(&s.tree().unwrap()), ["Dossier", "c (2).png"]);
    // Un dossier ne peut pas être une pièce jointe.
    assert!(matches!(
        s.move_page(p, Some(back.id), 0),
        Err(CoreError::NotAFolder(_))
    ));
}

#[test]
fn rename_attachment_takes_full_name() {
    let (dir, s) = setup();
    fs::write(dir.path().join("photo.png"), [1u8]).unwrap();
    fs::create_dir_all(dir.path().join("Image.jpg")).unwrap();
    s.reload().unwrap();
    let id = attachment_id("photo.png");
    s.reorder(None, &[id]).unwrap();
    let r = s.rename_attachment(id, "Vacances.jpeg").unwrap();
    assert_eq!(r.name, "Vacances.jpeg");
    assert_eq!(r.id, attachment_id("vacances.jpeg"));
    assert!(dir.path().join("Vacances.jpeg").is_file());
    assert!(!dir.path().join("photo.png").exists());
    assert!(att_json(dir.path()).get("vacances.jpeg").is_some());
    // Collision avec un dossier : nom rendu unique (existing_names étendu).
    let r2 = s.rename_attachment(r.id, "Image.jpg").unwrap();
    assert_eq!(r2.name, "Image (2).jpg");
    // Refus : vide, réservé, .md.
    for bad in [
        "",
        "  ",
        "...",
        ".cache",
        "~$x.docx",
        "note.md",
        "_index.md",
    ] {
        assert!(
            matches!(
                s.rename_attachment(r2.id, bad),
                Err(CoreError::InvalidName(_))
            ),
            "{bad}"
        );
    }
    assert!(matches!(
        s.rename_attachment(Uuid::new_v4(), "x.png"),
        Err(CoreError::NotFound(_))
    ));
}

#[test]
fn renaming_or_moving_a_folder_carries_attachment_keys() {
    let (dir, s) = setup();
    let f = s.create_page(None, "Dossier", true).unwrap().meta.id;
    let p = s.create_page(Some(f), "Page", false).unwrap().meta.id;
    fs::create_dir_all(dir.path().join("Dossier/Photos")).unwrap();
    fs::write(dir.path().join("Dossier/a.pdf"), [1u8]).unwrap();
    fs::write(dir.path().join("Dossier/Photos/b.png"), [1u8]).unwrap();
    s.reload().unwrap();
    let photos = synthetic_dir_id("Dossier/Photos");
    s.reorder(Some(f), &[attachment_id("Dossier/a.pdf"), photos, p])
        .unwrap();
    s.rename(f, "Archive").unwrap();
    let tree = s.tree().unwrap();
    let folder = find(&tree, "Archive");
    assert_eq!(titles(&folder.children), ["a.pdf", "Photos", "Page"]);
    assert_eq!(folder.children[0].meta.id, attachment_id("Archive/a.pdf"));
    let json = att_json(dir.path());
    assert_eq!(json["archive/a.pdf"]["sortOrder"], 0, "{json}");
    assert!(json.get("dossier/a.pdf").is_none());
    // « Photos » a reçu un _index.md à la renumérotation : id conservé.
    assert_eq!(folder.children[1].meta.id, photos);
    assert_eq!(
        folder.children[1].children[0].meta.id,
        attachment_id("Archive/Photos/b.png")
    );
    // Nouveau sous-dossier synthétique, puis déplacement du dossier parent :
    // l'id du synthétique suit son chemin, comme après un rescan.
    fs::create_dir_all(dir.path().join("Archive/Scans")).unwrap();
    fs::write(dir.path().join("Archive/Scans/s.pdf"), [1u8]).unwrap();
    s.reload().unwrap();
    let parent = s.create_page(None, "Parent", true).unwrap().meta.id;
    s.move_page(f, Some(parent), 0).unwrap();
    let before = shape(&s.tree().unwrap());
    s.reload().unwrap();
    let after_tree = s.tree().unwrap();
    assert_eq!(
        before,
        shape(&after_tree),
        "cache identique au disque après déplacement"
    );
    let scans = find(&find(&after_tree, "Parent").children[0].children, "Scans");
    assert_eq!(scans.meta.id, synthetic_dir_id("Parent/Archive/Scans"));
    // Ordre relu tel quel par une nouvelle instance.
    let s2 = FsPageStore::open(dir.path()).unwrap();
    let tree2 = s2.tree().unwrap();
    assert_eq!(
        titles(&find(&tree2, "Parent").children[0].children),
        ["a.pdf", "Scans", "Photos", "Page"]
    );
}

#[test]
fn delete_attachment_and_folder_with_attachments() {
    let (dir, s) = setup();
    let f = s.create_page(None, "Dossier", true).unwrap().meta.id;
    fs::write(dir.path().join("x.pdf"), [1u8]).unwrap();
    fs::write(dir.path().join("Dossier/y.png"), [1u8]).unwrap();
    s.reload().unwrap();
    let x = attachment_id("x.pdf");
    let y = attachment_id("Dossier/y.png");
    s.reorder(None, &[f, x]).unwrap();
    assert!(att_json(dir.path()).get("x.pdf").is_some());
    assert_eq!(s.delete_preview(x).unwrap().pages, [x]);
    assert_eq!(s.delete_preview(x).unwrap().attachments, [x]);
    s.delete_attachment(x).unwrap();
    assert!(!dir.path().join("x.pdf").exists());
    assert!(att_json(dir.path()).get("x.pdf").is_none());
    assert!(matches!(s.get_attachment(x), Err(CoreError::NotFound(_))));
    assert!(matches!(
        s.delete_attachment(x),
        Err(CoreError::NotFound(_))
    ));
    let removed = s.delete(f).unwrap();
    assert_eq!(removed, [f, y]);
    assert!(s.tree().unwrap().is_empty());
}

#[test]
fn child_count_counts_displayed_nodes() {
    let (dir, s) = setup();
    let f = s.create_page(None, "Dossier", true).unwrap().meta.id;
    s.create_page(Some(f), "Page", false).unwrap();
    fs::write(dir.path().join("Dossier/a.png"), [1u8]).unwrap();
    fs::write(dir.path().join("Dossier/b.txt"), [1u8]).unwrap();
    fs::write(dir.path().join("Dossier/.cache"), [1u8]).unwrap();
    s.reload().unwrap();
    let tree = s.tree().unwrap();
    assert_eq!(tree[0].child_count, 3);
    assert_eq!(
        s.delete_preview(f).unwrap().other_files,
        1,
        ".cache seul n'est pas affiché"
    );
}

#[test]
fn existing_names_include_every_entry() {
    let (dir, s) = setup();
    // Un dossier nommé « Plan.md » : une page « Plan » ne doit pas viser ce nom.
    fs::create_dir_all(dir.path().join("Plan.md")).unwrap();
    let p = s.create_page(None, "Plan", false).unwrap();
    assert_eq!(p.meta.relative_path, "Plan (2).md");
    // Un fichier « Notes » sans extension : un dossier « Notes » prend un autre nom.
    fs::write(dir.path().join("Notes"), [1u8]).unwrap();
    let f = s.create_page(None, "Notes", true).unwrap();
    assert_eq!(f.meta.title, "Notes (2)");
}

#[test]
fn synthetic_folder_yields_its_v5_id_to_a_real_page() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    // « A » (synthétique, rendu réel avec l'id v5) puis renommé hors de l'app en « B » ;
    // un nouveau dossier « A » à pièces jointes seules reprend le même chemin.
    let v5 = synthetic_dir_id("a");
    fs::create_dir_all(root.join("B")).unwrap();
    fs::write(
        root.join("B/_index.md"),
        format!("---\nid: {v5}\nisFolder: true\n---\n\n"),
    )
    .unwrap();
    fs::create_dir_all(root.join("A")).unwrap();
    fs::write(root.join("A/x.png"), [1u8]).unwrap();
    let s = FsPageStore::open(root).unwrap();
    let tree = s.tree().unwrap();
    assert_eq!(find(&tree, "B").meta.id, v5);
    let a = find(&tree, "A");
    assert_ne!(a.meta.id, v5);
    assert_eq!(a.children[0].meta.parent_id, Some(a.meta.id));
}

/// Point 4 de la relecture : un fichier absent un instant (Word qui enregistre via
/// un temporaire) pendant un rescan du watcher garde sa place.
#[test]
fn transiently_missing_attachment_keeps_its_place_across_reloads() {
    let (dir, s) = setup();
    let a = s.create_page(None, "A", false).unwrap().meta.id;
    fs::write(dir.path().join("rapport.docx"), [1u8]).unwrap();
    fs::write(dir.path().join("x.png"), [1u8]).unwrap();
    s.reload().unwrap();
    let doc = attachment_id("rapport.docx");
    let x = attachment_id("x.png");
    s.reorder(None, &[a, x, doc]).unwrap();
    assert_eq!(att_json(dir.path())["rapport.docx"]["sortOrder"], 2);

    // Absent pendant un rescan, puis revenu : sa place est conservée.
    fs::rename(
        dir.path().join("rapport.docx"),
        dir.path().join("~WRD0001.tmp"),
    )
    .unwrap();
    s.reload().unwrap();
    assert_eq!(
        titles(&s.tree().unwrap()),
        ["A", "x.png"],
        "temporaire Office masqué"
    );
    assert_eq!(
        att_json(dir.path())["rapport.docx"]["sortOrder"],
        2,
        "clé conservée : un rescan ne réécrit pas attachments.json"
    );
    fs::rename(
        dir.path().join("~WRD0001.tmp"),
        dir.path().join("rapport.docx"),
    )
    .unwrap();
    s.reload().unwrap();
    assert_eq!(titles(&s.tree().unwrap()), ["A", "x.png", "rapport.docx"]);
    assert_eq!(s.get_attachment(doc).unwrap().sort_order, 2);

    // Revenu sur le disque mais pas encore rescanné quand l'app écrit : gardée.
    fs::rename(
        dir.path().join("rapport.docx"),
        dir.path().join("~WRD0002.tmp"),
    )
    .unwrap();
    s.reload().unwrap();
    fs::rename(
        dir.path().join("~WRD0002.tmp"),
        dir.path().join("rapport.docx"),
    )
    .unwrap();
    s.reorder(None, &[x, a]).unwrap();
    assert_eq!(
        att_json(dir.path())["rapport.docx"]["sortOrder"],
        2,
        "fichier présent : clé gardée"
    );

    // Toujours absent lors d'une opération de l'app : purgée.
    fs::remove_file(dir.path().join("rapport.docx")).unwrap();
    s.reload().unwrap();
    s.reorder(None, &[a, x]).unwrap();
    let json = att_json(dir.path());
    assert!(json.get("rapport.docx").is_none(), "{json}");
    assert_eq!(json["x.png"]["sortOrder"], 1);
}

/// Point 1 : radical et extension séparés pour les noms Windows réservés.
#[test]
fn rename_attachment_keeps_extension_with_reserved_windows_names() {
    let (dir, s) = setup();
    fs::write(dir.path().join("photo.png"), [1u8]).unwrap();
    s.reload().unwrap();
    let mut id = attachment_id("photo.png");
    for (wanted, expected) in [
        ("con.png", "con_.png"),
        ("nul.txt", "nul_.txt"),
        ("COM1", "COM1_"),
        ("sans extension", "sans extension"),
        ("aux.tar.gz", "aux_.tar.gz"),
        ("Rapport final.pdf. ", "Rapport final.pdf"),
    ] {
        let r = s.rename_attachment(id, wanted).unwrap();
        assert_eq!(r.name, expected, "{wanted}");
        assert!(dir.path().join(expected).is_file(), "{expected}");
        id = r.id;
    }
    assert!(
        s.get_attachment(id).unwrap().info().can_open,
        "extension .pdf gardée"
    );
    // Temporaire Office : réservé, refusé (il serait masqué).
    assert!(matches!(
        s.rename_attachment(id, "~WRD0001.tmp"),
        Err(CoreError::InvalidName(_))
    ));
}

/// Point 2 : échec d'E/S simulé (`_index.md` en lecture seule) **après** le
/// renommage / déplacement physique du dossier : l'ordre de ses pièces jointes
/// survit à la relecture du disque (`recover`) et à un `reload`.
#[cfg(windows)]
#[test]
#[allow(clippy::permissions_set_readonly_false)] // remise en écriture pour le nettoyage
fn attachment_order_survives_io_failure_after_folder_rename_or_move() {
    fn set_readonly(path: &Path, ro: bool) {
        let mut perms = fs::metadata(path).unwrap().permissions();
        perms.set_readonly(ro);
        fs::set_permissions(path, perms).unwrap();
    }
    let (dir, s) = setup();
    let f = s.create_page(None, "Dossier", true).unwrap().meta.id;
    let parent = s.create_page(None, "Parent", true).unwrap().meta.id;
    fs::write(dir.path().join("Dossier/a.pdf"), [1u8]).unwrap();
    fs::write(dir.path().join("Dossier/b.png"), [1u8]).unwrap();
    fs::write(dir.path().join("Dossier/c.txt"), [1u8]).unwrap();
    s.reload().unwrap();
    s.reorder(
        Some(f),
        &[
            attachment_id("Dossier/c.txt"),
            attachment_id("Dossier/b.png"),
            attachment_id("Dossier/a.pdf"),
        ],
    )
    .unwrap();
    let expected = ["c.txt", "b.png", "a.pdf"];

    // Renommage : le dossier est renommé, puis l'écriture de `_index.md` échoue.
    set_readonly(&dir.path().join("Dossier/_index.md"), true);
    let err = s.rename(f, "Archive").unwrap_err();
    set_readonly(&dir.path().join("Archive/_index.md"), false);
    assert!(matches!(err, CoreError::Io { .. }), "{err:?}");
    assert!(
        dir.path().join("Archive").is_dir(),
        "renommage physique fait"
    );
    assert_eq!(
        titles(&find(&s.tree().unwrap(), "Archive").children),
        expected,
        "après recover"
    );
    s.reload().unwrap();
    assert_eq!(
        titles(&find(&s.tree().unwrap(), "Archive").children),
        expected,
        "après reload"
    );
    assert_eq!(att_json(dir.path())["archive/c.txt"]["sortOrder"], 0);

    // Déplacement : même échec après le déplacement physique.
    set_readonly(&dir.path().join("Archive/_index.md"), true);
    let err = s.move_page(f, Some(parent), 0).unwrap_err();
    set_readonly(&dir.path().join("Parent/Archive/_index.md"), false);
    assert!(matches!(err, CoreError::Io { .. }), "{err:?}");
    let tree = s.tree().unwrap();
    assert_eq!(
        titles(&find(&find(&tree, "Parent").children, "Archive").children),
        expected,
        "après recover"
    );
    s.reload().unwrap();
    let tree = s.tree().unwrap();
    assert_eq!(
        titles(&find(&find(&tree, "Parent").children, "Archive").children),
        expected,
        "après reload"
    );
    let json = att_json(dir.path());
    assert_eq!(json["parent/archive/b.png"]["sortOrder"], 1, "{json}");
    assert!(json.get("archive/b.png").is_none(), "{json}");
}

/// Décision de l'orchestrateur : un dossier à pièces jointes seules ne reçoit
/// jamais de `_index.md` au simple affichage, rescan, ou opération sur ses
/// pièces jointes. (Seule une renumérotation de **sa** fratrie, où il est un
/// frère, lui en écrit un : comportement gardé.)
#[test]
fn attachments_only_folder_never_gets_index_on_display_or_rescan() {
    let dir = tempfile::tempdir().unwrap();
    init_workspace(dir.path(), "Test").unwrap();
    fs::create_dir_all(dir.path().join("Images")).unwrap();
    fs::write(dir.path().join("Images/a.png"), [1u8]).unwrap();
    fs::write(dir.path().join("Images/b.png"), [1u8]).unwrap();
    fs::write(dir.path().join("c.png"), [1u8]).unwrap();
    let s = FsPageStore::open(dir.path()).unwrap();
    let images = synthetic_dir_id("images");
    s.tree().unwrap();
    s.list_pages().unwrap();
    s.reload().unwrap();
    s.invalidate();
    s.tree().unwrap();
    assert_eq!(s.refresh_path("Images/a.png").unwrap(), None);
    // Opérations sur ses seules pièces jointes.
    s.reorder(Some(images), &[attachment_id("Images/b.png")])
        .unwrap();
    let r = s
        .rename_attachment(attachment_id("Images/a.png"), "z.png")
        .unwrap();
    s.move_page(attachment_id("c.png"), Some(images), 0)
        .unwrap();
    s.delete_attachment(r.id).unwrap();
    drop(s);
    FsPageStore::open(dir.path()).unwrap().tree().unwrap();
    assert!(!dir.path().join("Images/_index.md").exists());
}

/// Point 6 : dossier synthétique pur renommé puis déplacé : id stable après
/// `reload`, enfants (pièces jointes, sous-dossier synthétique) suivis.
#[test]
fn pure_synthetic_folder_renamed_then_moved_keeps_id_and_children() {
    let (dir, s) = setup();
    fs::create_dir_all(dir.path().join("Scans/Vieux")).unwrap();
    fs::write(dir.path().join("Scans/s1.pdf"), [1u8]).unwrap();
    fs::write(dir.path().join("Scans/Vieux/s0.pdf"), [1u8]).unwrap();
    s.reload().unwrap();
    let scans = synthetic_dir_id("scans");

    let r = s.rename(scans, "Numérisations").unwrap();
    assert_eq!(r.id, scans);
    s.reload().unwrap();
    let tree = s.tree().unwrap();
    let n = find(&tree, "Numérisations");
    assert_eq!(n.meta.id, scans, "id stable après reload");
    assert_eq!(titles(&n.children), ["s1.pdf", "Vieux"]);
    assert_eq!(n.children[0].meta.id, attachment_id("Numérisations/s1.pdf"));
    assert_eq!(n.children[0].meta.parent_id, Some(scans));
    assert_eq!(
        n.children[1].meta.id,
        synthetic_dir_id("Numérisations/Vieux")
    );
    assert_eq!(
        n.children[1].children[0].meta.id,
        attachment_id("Numérisations/Vieux/s0.pdf")
    );

    let dest = s.create_page(None, "Archives", true).unwrap().meta.id;
    let m = s.move_page(scans, Some(dest), 0).unwrap();
    assert_eq!(m.id, scans);
    let before = shape(&s.tree().unwrap());
    s.reload().unwrap();
    let tree = s.tree().unwrap();
    assert_eq!(before, shape(&tree), "cache identique au disque");
    let n = find(&find(&tree, "Archives").children, "Numérisations");
    assert_eq!(n.meta.id, scans);
    assert_eq!(n.meta.parent_id, Some(dest));
    assert_eq!(titles(&n.children), ["s1.pdf", "Vieux"]);
    assert_eq!(
        n.children[0].meta.id,
        attachment_id("Archives/Numérisations/s1.pdf")
    );
    assert_eq!(
        n.children[1].meta.id,
        synthetic_dir_id("Archives/Numérisations/Vieux")
    );
    assert_eq!(
        n.children[1].children[0].meta.parent_id,
        Some(n.children[1].meta.id)
    );
    assert!(dir.path().join("Archives/Numérisations/s1.pdf").is_file());
}

/// Complément : dossiers techniques (`node_modules`, `target`, `bin`, `obj`,
/// `.git`) masqués à tout niveau, avec tout ce qu'ils contiennent ; leurs
/// fichiers comptent dans `otherFiles` quand leur parent est supprimé.
#[test]
fn technical_folders_are_hidden_with_their_content() {
    let (dir, s) = setup();
    let root = dir.path();
    for d in [
        "node_modules",
        "BIN",
        "Projet/obj",
        "Projet/Target/debug",
        ".git",
    ] {
        fs::create_dir_all(root.join(d)).unwrap();
    }
    fs::write(root.join("node_modules/x.png"), [1u8]).unwrap();
    fs::write(root.join("BIN/a.dll"), [1u8]).unwrap();
    fs::write(root.join("Projet/obj/b.pdf"), [1u8]).unwrap();
    fs::write(root.join("Projet/Target/debug/c.png"), [1u8]).unwrap();
    fs::write(root.join(".git/HEAD"), "ref").unwrap();
    fs::write(root.join("Projet/main.rs"), "fn main() {}").unwrap();
    fs::write(root.join("Projet/Note.md"), "x").unwrap();
    s.reload().unwrap();
    let tree = s.tree().unwrap();
    assert_eq!(titles(&tree), ["Projet"]);
    let projet = find(&tree, "Projet");
    assert_eq!(titles(&projet.children), ["main.rs", "Note"]);
    // Supprimés avec leur parent : comptés comme les dossiers cachés.
    assert_eq!(s.delete_preview(projet.meta.id).unwrap().other_files, 2);
}

/// `DeletePreview.attachments` : sous-ensemble de `pages` (qui reste pages +
/// pièces jointes, pour la compatibilité).
#[test]
fn delete_preview_lists_attachments_separately() {
    let (dir, s) = setup();
    let f = s.create_page(None, "Dossier", true).unwrap().meta.id;
    let p1 = s.create_page(Some(f), "Un", false).unwrap().meta.id;
    s.create_page(Some(f), "Deux", false).unwrap();
    fs::write(dir.path().join("Dossier/plan.pdf"), [1u8]).unwrap();
    s.reload().unwrap();
    let preview = s.delete_preview(f).unwrap();
    // `pages` inchangé : le dossier lui-même + 2 pages + 1 pièce jointe.
    assert_eq!(preview.pages.len(), 4, "{preview:?}");
    assert!(preview.pages.contains(&f));
    assert_eq!(preview.attachments, [attachment_id("Dossier/plan.pdf")]);
    assert!(
        preview
            .attachments
            .iter()
            .all(|a| preview.pages.contains(a))
    );
    assert!(s.delete_preview(p1).unwrap().attachments.is_empty());
}

/// Un nom produit par l'app que le scan masquerait est préfixé par `_` :
/// la page reste visible après `reload` (création comme renommage).
#[test]
fn page_and_folder_names_hidden_by_the_scan_are_prefixed() {
    let (dir, s) = setup();
    let root = dir.path();
    let created = s.create_page(None, "~$50 budget", false).unwrap();
    assert_eq!(created.meta.relative_path, "_~$50 budget.md");
    let other = s.create_page(None, "Autre", false).unwrap().meta.id;
    let renamed = s.rename(other, "~$50 budget").unwrap();
    assert_eq!(renamed.relative_path, "_~$50 budget (2).md");
    let hidden = s.create_page(None, ".cachée", false).unwrap();
    assert_eq!(hidden.meta.relative_path, "_.cachée.md");
    for d in ["node_modules", "~x.tmp", "desktop.ini"] {
        let f = s.create_page(None, d, true).unwrap();
        assert_eq!(f.meta.title, format!("_{d}"));
        assert!(root.join(format!("_{d}/_index.md")).is_file(), "{d}");
    }
    let bin = s.create_page(None, "Sortie", true).unwrap().meta.id;
    assert_eq!(s.rename(bin, "bin").unwrap().title, "_bin");
    s.reload().unwrap();
    let mut t = titles(&s.tree().unwrap());
    t.sort();
    assert_eq!(
        t,
        [
            "_.cachée",
            "_bin",
            "_desktop.ini",
            "_node_modules",
            "_~$50 budget",
            "_~$50 budget (2)",
            "_~x.tmp"
        ],
        "tous visibles après reload"
    );
}

/// Renommer une pièce jointe en nom de l'Explorateur (`desktop.ini`…) est
/// refusé, comme les autres noms masqués au scan.
#[test]
fn rename_attachment_to_shell_metadata_name_is_refused() {
    let (dir, s) = setup();
    fs::write(dir.path().join("a.txt"), "x").unwrap();
    s.reload().unwrap();
    let id = attachment_id("a.txt");
    for bad in ["desktop.ini", "Thumbs.db", "EHTHUMBS.DB", "desktop.ini. "] {
        assert!(
            matches!(s.rename_attachment(id, bad), Err(CoreError::InvalidName(_))),
            "{bad}"
        );
    }
    assert!(dir.path().join("a.txt").is_file());
    // Un fichier sans extension au nom de dossier technique reste permis.
    assert_eq!(s.rename_attachment(id, "bin").unwrap().name, "bin");
    s.reload().unwrap();
    assert_eq!(titles(&s.tree().unwrap()), ["bin"]);
}

/// `desktop.ini`, `Thumbs.db`, `ehthumbs.db` sont masqués par leur nom, même
/// sans attribut caché ou système (décision 26), ainsi que les dossiers
/// `~$x`, `~x.tmp` et `desktop.ini` avec leur contenu.
#[test]
fn shell_metadata_files_and_reserved_named_folders_are_hidden_by_name() {
    let (dir, s) = setup();
    let root = dir.path();
    for f in ["desktop.ini", "Thumbs.db", "Docs/ehthumbs.db", "Docs/a.png"] {
        fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
        fs::write(root.join(f), [1u8]).unwrap();
    }
    for d in ["~$Verrou", "~Dossier.tmp", "Docs/Desktop.ini"] {
        fs::create_dir_all(root.join(d)).unwrap();
    }
    fs::write(root.join("Docs/Desktop.ini/b.png"), [1u8]).unwrap();
    fs::write(root.join("~$Verrou/Note.md"), "x").unwrap();
    fs::write(root.join("~Dossier.tmp/x.png"), [1u8]).unwrap();
    s.reload().unwrap();
    let tree = s.tree().unwrap();
    assert_eq!(titles(&tree), ["Docs"]);
    assert_eq!(titles(&find(&tree, "Docs").children), ["a.png"]);
}

/// Décision de l'utilisateur : une page `.md` dans un dossier technique
/// (`bin/Note.md`) n'apparaît pas (dossiers techniques masqués en entier).
#[test]
fn page_inside_technical_folder_is_not_shown() {
    let (dir, s) = setup();
    let root = dir.path();
    fs::create_dir_all(root.join("bin")).unwrap();
    fs::write(root.join("bin/Note.md"), "x").unwrap();
    fs::create_dir_all(root.join("Projet/obj")).unwrap();
    fs::write(root.join("Projet/obj/Page.md"), "x").unwrap();
    fs::write(root.join("Projet/Visible.md"), "x").unwrap();
    s.reload().unwrap();
    let tree = s.tree().unwrap();
    assert_eq!(titles(&tree), ["Projet"]);
    assert_eq!(titles(&find(&tree, "Projet").children), ["Visible"]);
    assert!(
        s.search("Note", 10).unwrap().is_empty(),
        "ni dans la recherche"
    );
}

// ---------------------------------------------------------------- lot 2 : liens

fn body(s: &FsPageStore, id: Uuid) -> String {
    s.get_page(id).unwrap().content
}

#[test]
fn links_to_attachment_follow_its_rename_and_move() {
    let (dir, s) = setup();
    let f = s.create_page(None, "Dossier", true).unwrap().meta.id;
    let src = s.create_page(None, "Source", false).unwrap().meta.id;
    fs::create_dir_all(dir.path().join("Images")).unwrap();
    fs::write(dir.path().join("Images/a.png"), [1u8]).unwrap();
    s.reload().unwrap();
    let a = attachment_id("Images/a.png");
    s.update_content(
        src,
        "![i](<Images/a.png>) [doc](images/A.png#x) [ext](https://e.x/Images/a.png) [[a.png]] `[c](Images/a.png)`",
    )
    .unwrap();
    let out = s.outgoing_links(src).unwrap();
    let kinds: Vec<(LinkKind, Option<Uuid>)> = out.iter().map(|l| (l.kind, l.target)).collect();
    assert_eq!(
        kinds,
        [
            (LinkKind::Attachment, Some(a)),
            (LinkKind::Attachment, Some(a)),
            (LinkKind::Wiki, None)
        ]
    );
    s.take_changed_pages();

    // Renommage : `!`, `<…>`, ancre et lien externe conservés ; `<…>` pris pour une espace.
    let r = s.rename_attachment(a, "b c.png").unwrap();
    assert_eq!(
        body(&s, src),
        "![i](<Images/b c.png>) [doc](<Images/b c.png#x>) [ext](https://e.x/Images/a.png) [[a.png]] `[c](Images/a.png)`"
    );
    assert_eq!(s.take_changed_pages(), [src]);
    assert!(
        s.outgoing_links(src).unwrap()[..2]
            .iter()
            .all(|l| l.target == Some(r.id))
    );

    // Déplacement dans un autre dossier (nouvel id).
    let moved = s.move_page(r.id, Some(f), 0).unwrap();
    assert_eq!(moved.id, attachment_id("Dossier/b c.png"));
    assert_eq!(
        body(&s, src),
        "![i](<Dossier/b c.png>) [doc](<Dossier/b c.png#x>) [ext](https://e.x/Images/a.png) [[a.png]] `[c](Images/a.png)`"
    );
    assert_eq!(s.take_changed_pages(), [src]);
    // Les liens entrants d'une page ne voient pas les liens vers la pièce jointe.
    assert!(s.backlinks(f).unwrap().is_empty());
    // Relu par une nouvelle instance : liens résolus vers le nouvel id.
    let s2 = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(s2.outgoing_links(src).unwrap()[0].target, Some(moved.id));
}

#[test]
fn links_to_attachment_follow_folder_rename_and_move() {
    let (dir, s) = setup();
    let f = s.create_page(None, "Dossier", true).unwrap().meta.id;
    let inner = s.create_page(Some(f), "Dedans", false).unwrap().meta.id;
    let src = s.create_page(None, "Source", false).unwrap().meta.id;
    fs::write(dir.path().join("Dossier/plan.pdf"), [1u8]).unwrap();
    s.reload().unwrap();
    s.update_content(src, "[p](Dossier/plan.pdf) et ![q](/Dossier/plan.pdf)")
        .unwrap();
    // Lien relatif depuis une page du même dossier : intact quand le dossier bouge.
    s.update_content(inner, "[p](plan.pdf)").unwrap();
    s.take_changed_pages();

    s.rename(f, "Archive").unwrap();
    assert_eq!(
        body(&s, src),
        "[p](Archive/plan.pdf) et ![q](Archive/plan.pdf)"
    );
    assert_eq!(body(&s, inner), "[p](plan.pdf)");
    assert_eq!(s.take_changed_pages(), [src]);

    let parent = s.create_page(None, "Parent", true).unwrap().meta.id;
    s.move_page(f, Some(parent), 0).unwrap();
    assert_eq!(
        body(&s, src),
        "[p](Parent/Archive/plan.pdf) et ![q](Parent/Archive/plan.pdf)"
    );
    assert_eq!(body(&s, inner), "[p](plan.pdf)");
    let id = attachment_id("Parent/Archive/plan.pdf");
    assert!(
        s.outgoing_links(inner)
            .unwrap()
            .iter()
            .all(|l| l.target == Some(id))
    );
}

#[test]
fn moving_the_source_page_rewrites_its_relative_attachment_links() {
    let (dir, s) = setup();
    let f = s.create_page(None, "Dossier", true).unwrap().meta.id;
    let src = s.create_page(None, "Source", false).unwrap().meta.id;
    fs::write(dir.path().join("photo (1).jpg"), [1u8]).unwrap();
    s.reload().unwrap();
    s.update_content(src, "![x](photo%20%281%29.jpg) [y](/photo%20%281%29.jpg)")
        .unwrap();
    s.take_changed_pages();
    let moved = s.move_page(src, Some(f), 0).unwrap();
    // Relatif réécrit (`<…>` pour l'espace) ; depuis la racine, toujours valide.
    assert_eq!(
        body(&s, moved.id),
        "![x](<../photo (1).jpg>) [y](/photo%20%281%29.jpg)"
    );
    assert_eq!(
        s.outgoing_links(moved.id).unwrap()[0].target,
        Some(attachment_id("photo (1).jpg"))
    );
}

#[test]
fn resolve_link_returns_attachment_ids() {
    let (dir, s) = setup();
    let src = s.create_page(None, "Source", false).unwrap().meta.id;
    fs::write(dir.path().join("a b.png"), [1u8]).unwrap();
    s.reload().unwrap();
    let a = attachment_id("a b.png");
    for raw in [
        "a b.png",
        "a%20b.png",
        "<a b.png>",
        "[t](<a b.png>)",
        "![t](a%20b.png)",
        "A B.PNG#x",
    ] {
        assert_eq!(s.resolve_link(src, raw).unwrap(), Some(a), "{raw}");
    }
    // Pas de `[[…]]` vers une pièce jointe.
    assert_eq!(s.resolve_link(src, "[[a b.png]]").unwrap(), None);
}
