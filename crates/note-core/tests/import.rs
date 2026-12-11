//! Lot 3 de l'import : fichiers et dossiers déposés depuis l'Explorateur
//! (`FsPageStore::import`). Tout se passe dans des dossiers temporaires : un
//! workspace `ws` et des sources `src` à côté.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use note_core::{
    CoreError, FsPageStore, ImportControl, ImportDest, ImportMode, ImportReport, ImportedKind,
    PageStore, TreeNode, Uuid, WARN_SOURCE_KEPT, WatchOptions, attachment_id, init_workspace,
};

struct Env {
    _tmp: tempfile::TempDir,
    ws: PathBuf,
    src: PathBuf,
    store: Arc<FsPageStore>,
}

fn env() -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("ws");
    let src = tmp.path().join("src");
    fs::create_dir_all(&ws).unwrap();
    fs::create_dir_all(&src).unwrap();
    init_workspace(&ws, "Test").unwrap();
    let store = Arc::new(FsPageStore::open(&ws).unwrap());
    Env {
        _tmp: tmp,
        ws,
        src,
        store,
    }
}

const ROOT: ImportDest = ImportDest::Tree {
    parent: None,
    index: usize::MAX,
};

fn import(
    store: &FsPageStore,
    sources: &[PathBuf],
    dest: ImportDest,
    mode: ImportMode,
) -> ImportReport {
    let cancel = AtomicBool::new(false);
    let progress = |_: &str, _: u64, _: u64| {};
    store
        .import(
            sources,
            dest,
            mode,
            &ImportControl {
                cancel: &cancel,
                progress: &progress,
            },
        )
        .unwrap()
}

/// Contenu pseudo-aléatoire déterministe (octets non textuels compris).
fn bytes(len: usize, seed: u32) -> Vec<u8> {
    let mut x = seed.wrapping_mul(2_654_435_761).wrapping_add(1);
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            (x & 0xFF) as u8
        })
        .collect()
}

fn imported(r: &ImportReport) -> Vec<(String, ImportedKind)> {
    r.imported
        .iter()
        .map(|i| (i.name.clone(), i.kind))
        .collect()
}

fn failed(r: &ImportReport) -> Vec<String> {
    r.failed.iter().map(|f| f.name.clone()).collect()
}

fn all_invalid_import(r: &ImportReport) -> bool {
    r.failed
        .iter()
        .all(|f| matches!(f.error, CoreError::InvalidImport(_)))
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

/// Temporaires `.~note-*` restant sous `dir` (dossiers cachés compris).
fn temp_files(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in fs::read_dir(&d).unwrap().flatten() {
            if e.file_type().unwrap().is_dir() {
                stack.push(e.path());
            } else if e.file_name().to_string_lossy().starts_with(".~note-") {
                out.push(e.path());
            }
        }
    }
    out
}

#[test]
fn copy_is_byte_exact_and_md_becomes_page() {
    let e = env();
    let data = bytes(2 * 1024 * 1024 + 12_345, 1);
    fs::write(e.src.join("photo.bin"), &data).unwrap();
    fs::write(e.src.join("Notes.md"), "# Titre\n\nCorps [[Notes]]\n").unwrap();
    let r = import(
        &e.store,
        &[e.src.join("photo.bin"), e.src.join("Notes.md")],
        ROOT,
        ImportMode::Copy,
    );
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert!(!r.cancelled);
    assert_eq!(
        imported(&r),
        vec![
            ("photo.bin".into(), ImportedKind::Attachment),
            ("Notes.md".into(), ImportedKind::Page)
        ]
    );
    assert!(
        r.links.is_empty(),
        "liens seulement pour un dépôt sur l'éditeur"
    );
    assert!(r.imported.iter().all(|i| i.warning.is_none()));
    // Octets intacts, sources gardées (copie).
    assert_eq!(fs::read(e.ws.join("photo.bin")).unwrap(), data);
    assert!(e.src.join("photo.bin").exists() && e.src.join("Notes.md").exists());
    assert_eq!(r.imported[0].id, attachment_id("photo.bin"));
    // Page : en-tête complété, corps gardé.
    let page = e.store.get_page(r.imported[1].id).unwrap();
    assert_eq!(page.meta.title, "Notes");
    assert_eq!(page.content, "# Titre\n\nCorps [[Notes]]\n");
    let text = fs::read_to_string(e.ws.join("Notes.md")).unwrap();
    assert!(text.starts_with("---"), "{text}");
    assert!(text.contains(&format!("id: {}", page.meta.id)));
    // Arbre : dans l'ordre du dépôt ; `attachments.json` et `index.json` écrits.
    let tree = e.store.tree().unwrap();
    assert_eq!(titles(&tree), vec!["photo.bin", "Notes"]);
    let att: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(e.ws.join(".note/attachments.json")).unwrap())
            .unwrap();
    assert_eq!(att["photo.bin"]["sortOrder"], 0);
    assert!(
        fs::read_to_string(e.ws.join(".note/index.json"))
            .unwrap()
            .contains(&page.meta.id.to_string())
    );
    assert!(temp_files(&e.ws).is_empty());
    // Un rechargement redonne le même arbre.
    let before: Vec<_> = tree
        .iter()
        .map(|n| (n.meta.id, n.meta.sort_order))
        .collect();
    e.store.reload().unwrap();
    let after: Vec<_> = e
        .store
        .tree()
        .unwrap()
        .iter()
        .map(|n| (n.meta.id, n.meta.sort_order))
        .collect();
    assert_eq!(before, after);
}

#[test]
fn dropped_items_are_inserted_at_index_in_drop_order() {
    let e = env();
    let a = e.store.create_page(None, "A", false).unwrap();
    let b = e.store.create_page(None, "B", false).unwrap();
    fs::write(e.src.join("x.png"), b"x").unwrap();
    fs::write(e.src.join("y.md"), "y").unwrap();
    let r = import(
        &e.store,
        &[e.src.join("x.png"), e.src.join("y.md")],
        ImportDest::Tree {
            parent: None,
            index: 1,
        },
        ImportMode::Copy,
    );
    assert!(r.failed.is_empty());
    let tree = e.store.tree().unwrap();
    assert_eq!(titles(&tree), vec!["A", "x.png", "y", "B"]);
    assert_eq!(
        tree.iter().map(|n| n.meta.sort_order).collect::<Vec<_>>(),
        vec![0, 1, 2, 3]
    );
    assert_eq!(tree[0].meta.id, a.meta.id);
    assert_eq!(tree[3].meta.id, b.meta.id);
    // Persisté : relu identique.
    e.store.reload().unwrap();
    assert_eq!(
        titles(&e.store.tree().unwrap()),
        vec!["A", "x.png", "y", "B"]
    );
    // Parent qui n'est pas un dossier : toute la commande échoue.
    let cancel = AtomicBool::new(false);
    let progress = |_: &str, _: u64, _: u64| {};
    let ctl = ImportControl {
        cancel: &cancel,
        progress: &progress,
    };
    let err = e.store.import(
        &[e.src.join("x.png")],
        ImportDest::Tree {
            parent: Some(a.meta.id),
            index: 0,
        },
        ImportMode::Copy,
        &ctl,
    );
    assert!(matches!(err, Err(CoreError::NotAFolder(_))), "{err:?}");
}

#[test]
fn move_removes_sources_after_import() {
    let e = env();
    let data = bytes(300_000, 2);
    fs::write(e.src.join("doc.pdf"), &data).unwrap();
    fs::write(e.src.join("Page.md"), "texte").unwrap();
    let r = import(
        &e.store,
        &[e.src.join("doc.pdf"), e.src.join("Page.md")],
        ROOT,
        ImportMode::Move,
    );
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert!(
        r.imported.iter().all(|i| i.warning.is_none()),
        "{:?}",
        r.imported
    );
    assert_eq!(fs::read(e.ws.join("doc.pdf")).unwrap(), data);
    assert_eq!(e.store.get_page(r.imported[1].id).unwrap().content, "texte");
    assert!(!e.src.join("doc.pdf").exists());
    assert!(!e.src.join("Page.md").exists());
}

/// Source tenue ouverte sans partage d'écriture ni de suppression : la copie
/// réussit (lecture permise) mais la source ne peut pas être supprimée.
#[cfg(windows)]
#[test]
fn locked_source_is_imported_with_warning() {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ: u32 = 1;
    let e = env();
    let data = bytes(1024 * 1024 + 7, 3);
    let p = e.src.join("verrou.bin");
    fs::write(&p, &data).unwrap();
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&p)
        .unwrap();
    let r = import(&e.store, std::slice::from_ref(&p), ROOT, ImportMode::Move);
    assert!(r.failed.is_empty(), "jamais dans failed : {:?}", r.failed);
    assert_eq!(r.imported.len(), 1);
    assert_eq!(r.imported[0].warning.as_deref(), Some(WARN_SOURCE_KEPT));
    assert_eq!(fs::read(e.ws.join("verrou.bin")).unwrap(), data);
    drop(held);
    assert!(p.exists(), "source gardée");
    assert!(temp_files(&e.ws).is_empty());
}

#[test]
fn collisions_get_suffix_case_insensitive_even_against_folders() {
    let e = env();
    fs::write(e.ws.join("photo.PNG"), b"existant").unwrap();
    fs::create_dir(e.ws.join("data.bin")).unwrap();
    fs::write(e.ws.join("Page.md"), "existante").unwrap();
    e.store.reload().unwrap();
    fs::write(e.src.join("Photo.png"), b"neuf").unwrap();
    fs::write(e.src.join("DATA.bin"), b"neuf").unwrap();
    fs::write(e.src.join("PAGE.md"), "neuve").unwrap();
    let srcs = [
        e.src.join("Photo.png"),
        e.src.join("DATA.bin"),
        e.src.join("PAGE.md"),
    ];
    let r = import(&e.store, &srcs, ROOT, ImportMode::Copy);
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    let names: Vec<_> = r.imported.iter().map(|i| i.name.as_str()).collect();
    assert_eq!(names, vec!["Photo (2).png", "DATA (2).bin", "PAGE (2).md"]);
    assert_eq!(
        fs::read(e.ws.join("photo.PNG")).unwrap(),
        b"existant",
        "rien d'écrasé"
    );
    assert_eq!(fs::read(e.ws.join("Photo (2).png")).unwrap(), b"neuf");
    assert!(e.ws.join("data.bin").is_dir());
    assert_eq!(
        e.store.get_page(r.imported[2].id).unwrap().meta.title,
        "PAGE (2)"
    );
}

#[test]
fn index_md_dropped_directly_is_a_renamed_page() {
    let e = env();
    let folder = e.store.create_page(None, "Dossier", true).unwrap();
    e.store
        .update_content(folder.meta.id, "texte du dossier")
        .unwrap();
    fs::write(e.src.join("_index.md"), "contenu déposé").unwrap();
    let dest = ImportDest::Tree {
        parent: Some(folder.meta.id),
        index: 0,
    };
    let r = import(&e.store, &[e.src.join("_index.md")], dest, ImportMode::Copy);
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(
        imported(&r),
        vec![("_index (2).md".into(), ImportedKind::Page)]
    );
    assert_eq!(
        e.store.get_page(folder.meta.id).unwrap().content,
        "texte du dossier",
        "dossier intact"
    );
    let page = e.store.get_page(r.imported[0].id).unwrap();
    assert_eq!(page.content, "contenu déposé");
    assert_eq!(page.meta.parent_id, Some(folder.meta.id));
    // Même à la racine (pas de `_index.md` en collision) : renommé.
    let r = import(&e.store, &[e.src.join("_index.md")], ROOT, ImportMode::Copy);
    assert_eq!(
        imported(&r),
        vec![("_index (2).md".into(), ImportedKind::Page)]
    );
}

#[test]
fn hidden_names_dropped_directly_are_refused() {
    let e = env();
    let mut srcs = Vec::new();
    for n in ["~$rapport.docx", ".env", "desktop.ini", "~WRD0001.tmp"] {
        fs::write(e.src.join(n), b"x").unwrap();
        srcs.push(e.src.join(n));
    }
    fs::create_dir(e.src.join("node_modules")).unwrap();
    srcs.push(e.src.join("node_modules"));
    let r = import(&e.store, &srcs, ROOT, ImportMode::Move);
    assert!(r.imported.is_empty(), "{:?}", r.imported);
    assert_eq!(
        failed(&r),
        vec![
            "~$rapport.docx",
            ".env",
            "desktop.ini",
            "~WRD0001.tmp",
            "node_modules"
        ]
    );
    assert!(all_invalid_import(&r));
    assert!(srcs.iter().all(|s| s.exists()), "rien supprimé");
}

/// Jonction (`mklink /J`) : refusée en dépôt direct et dans un dossier déposé.
/// Sautée si la jonction ne peut pas être créée.
#[cfg(windows)]
#[test]
fn junctions_are_refused() {
    let e = env();
    let target = e.src.join("cible");
    fs::create_dir(&target).unwrap();
    fs::write(target.join("secret.txt"), b"x").unwrap();
    let folder = e.src.join("Dossier");
    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("ok.txt"), b"ok").unwrap();
    let junction = e.src.join("jonction");
    let inner = folder.join("lien");
    for (link, tgt) in [(&junction, &target), (&inner, &target)] {
        let st = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(tgt)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !st {
            eprintln!("jonction impossible à créer : test sauté");
            return;
        }
    }
    let r = import(
        &e.store,
        &[junction.clone(), folder.clone()],
        ROOT,
        ImportMode::Move,
    );
    assert_eq!(failed(&r), vec!["jonction", "Dossier/lien"]);
    assert!(all_invalid_import(&r));
    assert_eq!(
        imported(&r),
        vec![
            ("Dossier".into(), ImportedKind::Folder),
            ("ok.txt".into(), ImportedKind::Attachment)
        ]
    );
    assert!(!e.ws.join("Dossier").join("lien").exists());
    assert!(!e.ws.join("Dossier").join("secret.txt").exists());
    // Maj : la jonction reste en place, donc le dossier source aussi ; la cible est intacte.
    assert!(inner.exists() && !folder.join("ok.txt").exists());
    assert!(target.join("secret.txt").exists());
    // Nettoyage de la jonction seule (jamais la cible).
    fs::remove_dir(&inner).unwrap();
    fs::remove_dir(&junction).unwrap();
}

#[test]
fn workspace_its_parent_and_inner_items_are_refused() {
    let e = env();
    let page = e.store.create_page(None, "Dedans", false).unwrap();
    fs::create_dir(e.ws.join("Sous")).unwrap();
    fs::write(e.ws.join("Sous").join("a.png"), b"a").unwrap();
    let srcs = [
        e.ws.clone(),
        e.ws.parent().unwrap().to_path_buf(),
        e.ws.join(&page.meta.relative_path),
        e.ws.join("Sous"),
        e.ws.join("Sous").join("a.png"),
    ];
    let r = import(&e.store, &srcs, ROOT, ImportMode::Move);
    assert!(r.imported.is_empty(), "{:?}", r.imported);
    assert_eq!(r.failed.len(), 5);
    assert!(all_invalid_import(&r), "{:?}", r.failed);
    let msgs: Vec<String> = r.failed.iter().map(|f| f.error.to_string()).collect();
    assert!(msgs[0].contains("workspace lui-même"), "{msgs:?}");
    assert!(msgs[1].contains("contient le workspace"), "{msgs:?}");
    assert!(msgs[2].contains("déjà dans le workspace"), "{msgs:?}");
    assert!(
        e.ws.join("Sous").join("a.png").exists() && e.ws.join(&page.meta.relative_path).exists()
    );
}

#[test]
fn folder_is_imported_recursively() {
    let e = env();
    let existing = e.store.create_page(None, "Existante", false).unwrap();
    let p = e.src.join("Projet");
    fs::create_dir_all(p.join("Sous")).unwrap();
    fs::create_dir_all(p.join(".git")).unwrap();
    fs::create_dir_all(p.join("node_modules")).unwrap();
    fs::create_dir_all(p.join("Vide")).unwrap();
    fs::write(
        p.join("_index.md"),
        format!(
            "---\nid: {}\nicon: 🚀\nauteur: moi\n---\n\nTexte du projet\n",
            existing.meta.id
        ),
    )
    .unwrap();
    let kept = Uuid::new_v4();
    fs::write(p.join("a.md"), format!("---\nid: {kept}\n---\n\nA")).unwrap();
    fs::write(p.join("img.png"), bytes(5000, 4)).unwrap();
    fs::write(p.join("Sous").join("b.md"), "B").unwrap();
    fs::write(p.join(".git").join("HEAD"), b"x").unwrap();
    fs::write(p.join("node_modules").join("m.js"), b"x").unwrap();
    fs::write(p.join("~$verrou.docx"), b"x").unwrap();
    fs::write(p.join("desktop.ini"), b"x").unwrap();
    let r = import(&e.store, std::slice::from_ref(&p), ROOT, ImportMode::Copy);
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(
        imported(&r),
        vec![
            ("Projet".into(), ImportedKind::Folder),
            ("a.md".into(), ImportedKind::Page),
            ("img.png".into(), ImportedKind::Attachment),
            ("Sous".into(), ImportedKind::Folder),
            ("b.md".into(), ImportedKind::Page),
            ("Vide".into(), ImportedKind::Folder),
        ]
    );
    // `_index.md` repris : texte, en-tête relu, id déjà utilisé remplacé.
    let folder = e.store.get_page(r.imported[0].id).unwrap();
    assert_ne!(folder.meta.id, existing.meta.id);
    assert!(folder.meta.is_folder);
    assert_eq!(folder.content, "Texte du projet\n");
    assert_eq!(folder.meta.icon, "🚀");
    let index = fs::read_to_string(e.ws.join("Projet").join("_index.md")).unwrap();
    assert!(
        index.contains("auteur: moi") && index.contains("isFolder: true"),
        "{index}"
    );
    assert_eq!(
        e.store.get_page(existing.meta.id).unwrap().meta.title,
        "Existante"
    );
    // Id libre gardé.
    assert_eq!(r.imported[1].id, kept);
    // Arbre : contenu sous le dossier, noms réservés et dossiers techniques ignorés.
    let tree = e.store.tree().unwrap();
    let node = find(&tree, "Projet");
    assert_eq!(titles(&node.children), vec!["a", "img.png", "Sous", "Vide"]);
    assert_eq!(titles(&find(&node.children, "Sous").children), vec!["b"]);
    assert!(!e.ws.join("Projet").join(".git").exists());
    assert!(!e.ws.join("Projet").join("node_modules").exists());
    assert!(!e.ws.join("Projet").join("~$verrou.docx").exists());
    assert!(!e.ws.join("Projet").join("desktop.ini").exists());
    assert!(e.ws.join("Projet").join("Vide").join("_index.md").is_file());
    assert_eq!(
        fs::read(e.ws.join("Projet").join("img.png")).unwrap(),
        bytes(5000, 4)
    );
}

#[test]
fn move_of_folder_prunes_only_what_was_imported() {
    let e = env();
    let p = e.src.join("Dossier");
    fs::create_dir_all(p.join("Fini")).unwrap();
    fs::create_dir_all(p.join("Reste")).unwrap();
    fs::write(p.join("_index.md"), "dossier").unwrap();
    fs::write(p.join("a.txt"), b"a").unwrap();
    fs::write(p.join("Fini").join("b.txt"), b"b").unwrap();
    fs::write(p.join("Reste").join("c.txt"), b"c").unwrap();
    // Nom réservé : ignoré, donc jamais supprimé.
    fs::write(p.join("Reste").join("~$verrou.docx"), b"v").unwrap();
    // Encodage non réécrivable : échec, donc gardé.
    fs::write(p.join("latin.md"), b"caf\xe9").unwrap();
    let r = import(&e.store, std::slice::from_ref(&p), ROOT, ImportMode::Move);
    assert_eq!(failed(&r), vec!["Dossier/latin.md"]);
    assert!(matches!(r.failed[0].error, CoreError::UnsafeWrite(_)));
    assert!(
        r.imported.iter().all(|i| i.warning.is_none()),
        "{:?}",
        r.imported
    );
    // Fichiers importés supprimés un par un ; dossiers vides élagués.
    assert!(!p.join("_index.md").exists() && !p.join("a.txt").exists());
    assert!(!p.join("Fini").exists(), "dossier vidé : élagué");
    assert!(!p.join("Reste").join("c.txt").exists());
    assert!(
        p.join("Reste").join("~$verrou.docx").exists(),
        "nom réservé laissé en place"
    );
    assert!(p.join("latin.md").exists(), "échec laissé en place");
    assert!(p.is_dir() && p.join("Reste").is_dir());
    assert_eq!(
        e.store.get_page(r.imported[0].id).unwrap().content,
        "dossier"
    );
    assert_eq!(
        fs::read(e.ws.join("Dossier").join("Reste").join("c.txt")).unwrap(),
        b"c"
    );
}

#[test]
fn partial_failure_keeps_the_others() {
    let e = env();
    fs::write(e.src.join("a.txt"), b"a").unwrap();
    fs::write(e.src.join("latin.md"), b"caf\xe9").unwrap();
    fs::write(e.src.join("c.txt"), b"c").unwrap();
    let srcs = [
        e.src.join("a.txt"),
        e.src.join("absent.txt"),
        e.src.join("latin.md"),
        e.src.join("c.txt"),
    ];
    let r = import(&e.store, &srcs, ROOT, ImportMode::Copy);
    assert_eq!(
        imported(&r),
        vec![
            ("a.txt".into(), ImportedKind::Attachment),
            ("c.txt".into(), ImportedKind::Attachment)
        ]
    );
    assert_eq!(failed(&r), vec!["absent.txt", "latin.md"]);
    assert!(matches!(r.failed[0].error, CoreError::Io { .. }));
    assert!(matches!(r.failed[1].error, CoreError::UnsafeWrite(_)));
    assert!(!r.cancelled);
    assert_eq!(titles(&e.store.tree().unwrap()), vec!["a.txt", "c.txt"]);
}

#[test]
fn encoding_of_dropped_page_is_kept() {
    let e = env();
    let mut utf16 = vec![0xFF, 0xFE];
    "Été 😀"
        .encode_utf16()
        .for_each(|u| utf16.extend_from_slice(&u.to_le_bytes()));
    fs::write(e.src.join("u16.md"), &utf16).unwrap();
    let r = import(&e.store, &[e.src.join("u16.md")], ROOT, ImportMode::Copy);
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(
        e.store.get_page(r.imported[0].id).unwrap().content,
        "Été 😀"
    );
    assert_eq!(
        &fs::read(e.ws.join("u16.md")).unwrap()[..2],
        &[0xFF, 0xFE],
        "BOM UTF-16 LE gardé"
    );
}

/// Annulation levée par le rappel de progression au milieu d'un gros fichier.
fn cancel_during(
    e: &Env,
    mode: ImportMode,
    srcs: &[PathBuf],
) -> (ImportReport, Vec<(String, u64, u64)>) {
    let cancel = AtomicBool::new(false);
    let seen = Mutex::new(Vec::new());
    let progress = |file: &str, done: u64, total: u64| {
        seen.lock().unwrap().push((file.to_string(), done, total));
        if file == "gros.bin" && done >= 1024 * 1024 {
            cancel.store(true, Ordering::SeqCst);
        }
    };
    let r = e
        .store
        .import(
            srcs,
            ROOT,
            mode,
            &ImportControl {
                cancel: &cancel,
                progress: &progress,
            },
        )
        .unwrap();
    (r, seen.into_inner().unwrap())
}

#[test]
fn cancel_during_copy_keeps_previous_files_and_leaves_no_temp() {
    let e = env();
    fs::write(e.src.join("avant.txt"), b"avant").unwrap();
    fs::write(e.src.join("gros.bin"), bytes(3 * 1024 * 1024, 5)).unwrap();
    fs::write(e.src.join("apres.txt"), b"apres").unwrap();
    let srcs = [
        e.src.join("avant.txt"),
        e.src.join("gros.bin"),
        e.src.join("apres.txt"),
    ];
    let (r, seen) = cancel_during(&e, ImportMode::Copy, &srcs);
    assert!(r.cancelled);
    assert_eq!(
        imported(&r),
        vec![("avant.txt".into(), ImportedKind::Attachment)]
    );
    assert!(
        r.failed.is_empty(),
        "annulé n'est pas un échec : {:?}",
        r.failed
    );
    assert!(
        seen.iter()
            .any(|(f, d, _)| f == "gros.bin" && *d >= 1024 * 1024)
    );
    assert!(
        !seen.iter().any(|(f, _, _)| f == "apres.txt"),
        "fichier suivant jamais commencé"
    );
    assert!(temp_files(&e.ws).is_empty(), "{:?}", temp_files(&e.ws));
    assert!(!e.ws.join("gros.bin").exists() && !e.ws.join("apres.txt").exists());
    assert_eq!(titles(&e.store.tree().unwrap()), vec!["avant.txt"]);
    assert!(srcs.iter().all(|s| s.exists()));
}

/// Maj : la source verrouillée force la copie par blocs (pas de `rename`), on
/// annule pendant celle-ci : aucune source n'est supprimée après l'annulation.
#[cfg(windows)]
#[test]
fn cancel_during_move_deletes_no_source_afterwards() {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ: u32 = 1;
    let e = env();
    fs::write(e.src.join("avant.txt"), b"avant").unwrap();
    fs::write(e.src.join("gros.bin"), bytes(3 * 1024 * 1024, 6)).unwrap();
    fs::write(e.src.join("apres.txt"), b"apres").unwrap();
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(e.src.join("gros.bin"))
        .unwrap();
    let srcs = [
        e.src.join("avant.txt"),
        e.src.join("gros.bin"),
        e.src.join("apres.txt"),
    ];
    let (r, _) = cancel_during(&e, ImportMode::Move, &srcs);
    drop(held);
    assert!(r.cancelled);
    assert_eq!(
        imported(&r),
        vec![("avant.txt".into(), ImportedKind::Attachment)]
    );
    assert!(
        !e.src.join("avant.txt").exists(),
        "déplacé avant l'annulation"
    );
    assert!(e.src.join("gros.bin").exists() && e.src.join("apres.txt").exists());
    assert!(temp_files(&e.ws).is_empty());
}

#[test]
fn progress_is_increasing_and_ends_at_total() {
    let e = env();
    let len = 2 * 1024 * 1024 + 500;
    fs::write(e.src.join("gros.bin"), bytes(len, 7)).unwrap();
    fs::write(e.src.join("vide.bin"), b"").unwrap();
    let cancel = AtomicBool::new(false);
    let seen = Mutex::new(Vec::new());
    let progress = |file: &str, done: u64, total: u64| {
        seen.lock().unwrap().push((file.to_string(), done, total))
    };
    let srcs = [e.src.join("gros.bin"), e.src.join("vide.bin")];
    let r = e
        .store
        .import(
            &srcs,
            ROOT,
            ImportMode::Copy,
            &ImportControl {
                cancel: &cancel,
                progress: &progress,
            },
        )
        .unwrap();
    assert_eq!(r.imported.len(), 2);
    let seen = seen.into_inner().unwrap();
    let big: Vec<_> = seen.iter().filter(|(f, _, _)| f == "gros.bin").collect();
    assert!(big.len() >= 4, "un appel par bloc : {big:?}");
    assert!(
        big.windows(2).all(|w| w[0].1 <= w[1].1),
        "croissante : {big:?}"
    );
    assert!(big.iter().all(|(_, _, t)| *t == len as u64));
    assert_eq!(big.last().unwrap().1, len as u64);
    assert_eq!(seen.last().unwrap(), &("vide.bin".to_string(), 0, 0));
}

#[test]
fn beside_simple_page_gives_links_and_sibling_page() {
    let e = env();
    let folder = e.store.create_page(None, "Notes", true).unwrap();
    let page = e
        .store
        .create_page(Some(folder.meta.id), "Ma page", false)
        .unwrap();
    let other = e
        .store
        .create_page(Some(folder.meta.id), "Avant", false)
        .unwrap();
    fs::write(e.src.join("vue (1).png"), b"img").unwrap();
    fs::write(e.src.join("doc.pdf"), b"pdf").unwrap();
    fs::write(e.src.join("Autre.md"), "autre").unwrap();
    fs::create_dir(e.src.join("Dossier")).unwrap();
    let srcs = [
        e.src.join("vue (1).png"),
        e.src.join("Dossier"),
        e.src.join("doc.pdf"),
        e.src.join("Autre.md"),
    ];
    let r = import(
        &e.store,
        &srcs,
        ImportDest::Beside { page: page.meta.id },
        ImportMode::Copy,
    );
    assert_eq!(
        failed(&r),
        vec!["Dossier"],
        "un dossier se dépose dans l'arbre"
    );
    assert!(all_invalid_import(&r));
    assert_eq!(
        r.links,
        vec![
            "![vue (1).png](<vue (1).png>)",
            "[doc.pdf](<doc.pdf>)",
            "[[Autre]]"
        ]
    );
    // Fichiers dans le dossier du `.md` de la page ; page sœur, en dernier.
    assert!(e.ws.join("Notes").join("vue (1).png").is_file());
    assert!(e.ws.join("Notes").join("doc.pdf").is_file());
    let autre = e.store.get_page(r.imported[2].id).unwrap();
    assert_eq!(autre.meta.parent_id, Some(folder.meta.id));
    let tree = e.store.tree().unwrap();
    assert_eq!(
        titles(&find(&tree, "Notes").children),
        vec!["Ma page", "Avant", "vue (1).png", "doc.pdf", "Autre"]
    );
    assert!(other.meta.sort_order < autre.meta.sort_order);
    // Les liens insérés se résolvent vers les éléments importés.
    e.store
        .update_content(page.meta.id, &r.links.join("\n"))
        .unwrap();
    let targets: Vec<_> = e
        .store
        .outgoing_links(page.meta.id)
        .unwrap()
        .iter()
        .map(|l| l.target)
        .collect();
    assert_eq!(
        targets,
        vec![
            Some(r.imported[0].id),
            Some(r.imported[1].id),
            Some(autre.meta.id)
        ]
    );
}

#[test]
fn beside_folder_page_puts_files_inside_the_folder() {
    let e = env();
    let folder = e.store.create_page(None, "Projet", true).unwrap();
    fs::write(e.src.join("plan #2.png"), b"img").unwrap();
    fs::write(e.src.join("Sous-page.md"), "sous").unwrap();
    let srcs = [e.src.join("plan #2.png"), e.src.join("Sous-page.md")];
    let r = import(
        &e.store,
        &srcs,
        ImportDest::Beside {
            page: folder.meta.id,
        },
        ImportMode::Copy,
    );
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(
        r.links,
        vec!["![plan #2.png](<plan %232.png>)", "[[Sous-page]]"]
    );
    assert!(e.ws.join("Projet").join("plan #2.png").is_file());
    let sub = e.store.get_page(r.imported[1].id).unwrap();
    assert_eq!(sub.meta.parent_id, Some(folder.meta.id));
    assert_eq!(sub.meta.relative_path, "Projet/Sous-page.md");
    e.store
        .update_content(folder.meta.id, &r.links.join("\n"))
        .unwrap();
    let targets: Vec<_> = e
        .store
        .outgoing_links(folder.meta.id)
        .unwrap()
        .iter()
        .map(|l| l.target)
        .collect();
    assert_eq!(
        targets,
        vec![Some(attachment_id("Projet/plan #2.png")), Some(sub.meta.id)]
    );
}

#[test]
fn beside_page_with_ambiguous_title_gets_path_link() {
    let e = env();
    let folder = e.store.create_page(None, "A", true).unwrap();
    let page = e
        .store
        .create_page(Some(folder.meta.id), "Ici", false)
        .unwrap();
    e.store.create_page(None, "Doublon", false).unwrap();
    fs::write(e.src.join("Doublon.md"), "x").unwrap();
    let r = import(
        &e.store,
        &[e.src.join("Doublon.md")],
        ImportDest::Beside { page: page.meta.id },
        ImportMode::Copy,
    );
    assert_eq!(r.links.len(), 1);
    e.store.update_content(page.meta.id, &r.links[0]).unwrap();
    assert_eq!(
        e.store.outgoing_links(page.meta.id).unwrap()[0].target,
        Some(r.imported[0].id),
        "{:?}",
        r.links
    );
}

fn drain(
    rx: &mpsc::Receiver<Vec<note_core::WatchEvent>>,
    window: Duration,
) -> Vec<note_core::WatchEvent> {
    let deadline = Instant::now() + window;
    let mut all = Vec::new();
    while let Some(left) = deadline.checked_duration_since(Instant::now()) {
        match rx.recv_timeout(left) {
            Ok(batch) => all.extend(batch),
            Err(_) => break,
        }
    }
    all
}

#[test]
fn import_writes_are_silent_for_the_watcher() {
    let e = env();
    let folder = e.store.create_page(None, "Cible", true).unwrap();
    let (tx, rx) = mpsc::channel();
    let options = WatchOptions {
        debounce: Duration::from_millis(150),
        max_delay: Duration::from_secs(1),
    };
    let _watcher = e
        .store
        .watch(options, move |batch| {
            let _ = tx.send(batch);
        })
        .unwrap();
    drain(&rx, Duration::from_millis(400));
    let p = e.src.join("Lot");
    fs::create_dir_all(p.join("Sous")).unwrap();
    fs::write(p.join("_index.md"), "lot").unwrap();
    fs::write(p.join("Sous").join("x.png"), bytes(1024 * 1024 + 3, 8)).unwrap();
    fs::write(e.src.join("seul.md"), "seul").unwrap();
    fs::write(e.src.join("deplace.txt"), b"d").unwrap();
    let dest = ImportDest::Tree {
        parent: Some(folder.meta.id),
        index: 0,
    };
    let r = import(
        &e.store,
        &[p.clone(), e.src.join("seul.md")],
        dest,
        ImportMode::Copy,
    );
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    let r = import(
        &e.store,
        &[e.src.join("deplace.txt")],
        ROOT,
        ImportMode::Move,
    );
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    let noise = drain(&rx, Duration::from_millis(1500));
    assert!(
        noise.is_empty(),
        "écritures de l'import remontées : {noise:?}"
    );
}

#[test]
fn deleting_an_attachment_unlinks_it() {
    let e = env();
    fs::write(e.ws.join("a.png"), b"a").unwrap();
    e.store.reload().unwrap();
    let page = e.store.create_page(None, "Source", false).unwrap();
    e.store.update_content(page.meta.id, "![a](a.png)").unwrap();
    let id = attachment_id("a.png");
    assert_eq!(
        e.store.outgoing_links(page.meta.id).unwrap()[0].target,
        Some(id)
    );
    e.store.delete_attachment(id).unwrap();
    assert_eq!(
        e.store.outgoing_links(page.meta.id).unwrap()[0].target,
        None,
        "lien vers un id mort"
    );
}

// ------------------------------------------------- Maj : copie puis suppression

/// Écrit `patch` au début du fichier ouvert `f` (taille inchangée).
fn overwrite_start(f: &mut fs::File, patch: &[u8]) {
    use std::io::{Seek, SeekFrom, Write};
    f.seek(SeekFrom::Start(0)).unwrap();
    f.write_all(patch).unwrap();
    f.sync_all().unwrap();
}

/// Import en Maj d'un seul fichier par le chemin « copie puis suppression »
/// (sans `rename` direct) ; `on_copied` est appelé une fois, au premier rappel
/// de progression qui suit la lecture d'un bloc.
fn move_by_copy(e: &Env, src: &Path, on_copied: impl Fn()) -> ImportReport {
    e.store.set_import_move_by_copy(true);
    let cancel = AtomicBool::new(false);
    let fired = AtomicBool::new(false);
    let progress = |_: &str, done: u64, _: u64| {
        if done > 0 && !fired.swap(true, Ordering::SeqCst) {
            on_copied();
        }
    };
    let srcs = [src.to_path_buf()];
    let r = e
        .store
        .import(
            &srcs,
            ROOT,
            ImportMode::Move,
            &ImportControl {
                cancel: &cancel,
                progress: &progress,
            },
        )
        .unwrap();
    e.store.set_import_move_by_copy(false);
    r
}

/// S5 : copie puis suppression d'une source non modifiée : copie exacte,
/// source supprimée, aucun avertissement.
#[test]
fn move_by_copy_removes_unmodified_source() {
    let e = env();
    let data = bytes(500 * 1024, 11);
    let p = e.src.join("doc.bin");
    fs::write(&p, &data).unwrap();
    let r = move_by_copy(&e, &p, || {});
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(r.imported.len(), 1);
    assert_eq!(r.imported[0].warning, None);
    assert_eq!(fs::read(e.ws.join("doc.bin")).unwrap(), data);
    assert!(!p.exists(), "source supprimée");
    assert!(temp_files(&e.ws).is_empty());
}

/// B1 (sonde de la relecture) : 7 octets réécrits à taille égale pendant la
/// copie. Sous Windows, la source est tenue sans partage d'écriture : la
/// réécriture est refusée (rien n'est perdu, rien n'a été écrit). Si
/// l'écriture passe (hors Windows), la source modifiée est gardée.
#[test]
fn move_by_copy_never_loses_a_write_made_during_the_copy() {
    let e = env();
    let data = bytes(500 * 1024, 12);
    let p = e.src.join("source.bin");
    fs::write(&p, &data).unwrap();
    let wrote = Mutex::new(None);
    let r = move_by_copy(&e, &p, || {
        let res = fs::OpenOptions::new()
            .write(true)
            .open(&p)
            .map(|mut f| overwrite_start(&mut f, b"MODIFIE"));
        *wrote.lock().unwrap() = Some(res.is_ok());
    });
    let wrote = wrote
        .into_inner()
        .unwrap()
        .expect("rappel appelé pendant la copie");
    if wrote {
        let mut modified = data.clone();
        modified[..7].copy_from_slice(b"MODIFIE");
        assert_eq!(
            fs::read(&p).unwrap(),
            modified,
            "source modifiée gardée intacte"
        );
        let kept = r
            .imported
            .iter()
            .all(|i| i.warning.as_deref() == Some(WARN_SOURCE_KEPT));
        assert!(
            kept || failed(&r) == vec!["source.bin".to_string()],
            "{:?} / {:?}",
            r.imported,
            r.failed
        );
    } else {
        // Écriture refusée pendant la copie : la source copiée est exactement
        // celle qui est supprimée.
        assert!(r.failed.is_empty(), "{:?}", r.failed);
        assert_eq!(fs::read(e.ws.join("source.bin")).unwrap(), data);
        assert!(!p.exists());
    }
    #[cfg(windows)]
    assert!(
        !wrote,
        "Windows : source tenue sans partage d'écriture pendant la copie"
    );
    assert!(temp_files(&e.ws).is_empty());
}

/// B1 : source déjà ouverte en écriture ailleurs (pas de verrou possible) et
/// réécrite à taille égale pendant la copie : copiée ou refusée, mais jamais
/// supprimée ; la modification reste dans la source.
#[test]
fn move_by_copy_keeps_a_source_open_for_writing_elsewhere() {
    let e = env();
    let data = bytes(500 * 1024, 13);
    let p = e.src.join("ouvert.bin");
    fs::write(&p, &data).unwrap();
    let writer = Mutex::new(fs::OpenOptions::new().write(true).open(&p).unwrap());
    let r = move_by_copy(&e, &p, || {
        overwrite_start(&mut writer.lock().unwrap(), b"CHANGE!")
    });
    drop(writer);
    let mut modified = data.clone();
    modified[..7].copy_from_slice(b"CHANGE!");
    assert_eq!(
        fs::read(&p).unwrap(),
        modified,
        "source et modification gardées"
    );
    let kept = r.imported.len() == 1 && r.imported[0].warning.as_deref() == Some(WARN_SOURCE_KEPT);
    assert!(
        kept || failed(&r) == vec!["ouvert.bin".to_string()],
        "{:?} / {:?}",
        r.imported,
        r.failed
    );
    assert!(temp_files(&e.ws).is_empty());
}

/// B1 : même règle pour une page `.md` (lue par un handle tenu jusqu'à sa
/// suppression) : déjà ouverte en écriture ailleurs, elle est importée et gardée.
#[cfg(windows)]
#[test]
fn moved_page_open_for_writing_elsewhere_is_kept() {
    let e = env();
    let p = e.src.join("Note.md");
    fs::write(&p, "texte").unwrap();
    let writer = fs::OpenOptions::new().append(true).open(&p).unwrap();
    let r = import(&e.store, std::slice::from_ref(&p), ROOT, ImportMode::Move);
    drop(writer);
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(r.imported[0].warning.as_deref(), Some(WARN_SOURCE_KEPT));
    assert!(p.exists());
}

/// Vrai changement de volume (si la cible de build et le dossier temporaire
/// sont sur deux volumes) : le `rename` échoue, copie puis suppression.
#[test]
fn move_across_volumes_copies_then_removes_source() {
    let other = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let e = env();
    let volume = |p: &Path| {
        p.components()
            .next()
            .map(|c| c.as_os_str().to_ascii_lowercase())
    };
    if volume(other.path()) == volume(&e.ws) {
        eprintln!("un seul volume : test inter-volumes sauté");
        return;
    }
    let data = bytes(1024 * 1024 + 3, 14);
    let p = other.path().join("loin.bin");
    fs::write(&p, &data).unwrap();
    let r = import(&e.store, std::slice::from_ref(&p), ROOT, ImportMode::Move);
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(r.imported[0].warning, None);
    assert_eq!(fs::read(e.ws.join("loin.bin")).unwrap(), data);
    assert!(!p.exists());
    assert!(temp_files(&e.ws).is_empty());
}

/// S2 : un fichier en lecture seule déplacé par `rename` perd l'attribut dans
/// le workspace (sinon l'app ne pourrait plus le supprimer).
#[cfg(windows)]
#[test]
fn moved_readonly_file_is_writable_in_workspace() {
    let e = env();
    let p = e.src.join("ro.txt");
    fs::write(&p, b"ro").unwrap();
    let mut perms = fs::metadata(&p).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&p, perms).unwrap();
    let r = import(&e.store, std::slice::from_ref(&p), ROOT, ImportMode::Move);
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert!(!p.exists(), "déplacé par rename");
    assert!(
        !fs::metadata(e.ws.join("ro.txt"))
            .unwrap()
            .permissions()
            .readonly()
    );
    e.store.delete_attachment(attachment_id("ro.txt")).unwrap();
}

/// S1 : un fichier apparu sous le nom choisi pendant la copie n'est jamais
/// écrasé (nouveau nom).
#[test]
fn name_taken_during_copy_is_never_overwritten() {
    let e = env();
    let data = bytes(1024 * 1024 + 9, 15);
    let p = e.src.join("pris.bin");
    fs::write(&p, &data).unwrap();
    let cancel = AtomicBool::new(false);
    let fired = AtomicBool::new(false);
    let progress = |_: &str, done: u64, _: u64| {
        if done > 0 && !fired.swap(true, Ordering::SeqCst) {
            fs::write(e.ws.join("pris.bin"), b"autre").unwrap();
        }
    };
    let srcs = [p.clone()];
    let r = e
        .store
        .import(
            &srcs,
            ROOT,
            ImportMode::Copy,
            &ImportControl {
                cancel: &cancel,
                progress: &progress,
            },
        )
        .unwrap();
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(r.imported[0].name, "pris (2).bin");
    assert_eq!(fs::read(e.ws.join("pris.bin")).unwrap(), b"autre");
    assert_eq!(fs::read(e.ws.join("pris (2).bin")).unwrap(), data);
}

// ------------------------------------------- C1 : destination qui bouge

/// Import de trois éléments dans `Dest`, `during` étant appelé pendant la
/// copie du premier (gros) fichier.
fn import_into_moving_dest(
    e: &Env,
    mode: ImportMode,
    during: impl Fn(Uuid),
) -> (Uuid, Vec<PathBuf>, ImportReport) {
    let dest = e.store.create_page(None, "Dest", true).unwrap().meta.id;
    fs::write(e.src.join("a.bin"), bytes(1024 * 1024 + 5, 16)).unwrap();
    fs::write(e.src.join("b.txt"), b"b").unwrap();
    fs::write(e.src.join("c.md"), "c").unwrap();
    let srcs = vec![e.src.join("a.bin"), e.src.join("b.txt"), e.src.join("c.md")];
    let cancel = AtomicBool::new(false);
    let fired = AtomicBool::new(false);
    let progress = |file: &str, done: u64, _: u64| {
        if file == "a.bin" && done > 0 && !fired.swap(true, Ordering::SeqCst) {
            during(dest);
        }
    };
    let ctl = ImportControl {
        cancel: &cancel,
        progress: &progress,
    };
    let r = e
        .store
        .import(
            &srcs,
            ImportDest::Tree {
                parent: Some(dest),
                index: 0,
            },
            mode,
            &ctl,
        )
        .unwrap();
    (dest, srcs, r)
}

/// C1 : dossier visé renommé pendant l'import : les fichiers suivants vont
/// dans le dossier renommé, l'ancien n'est jamais recréé.
#[test]
fn destination_renamed_during_import_is_followed() {
    let e = env();
    let renamed = Mutex::new(None);
    let (dest, _, r) = import_into_moving_dest(&e, ImportMode::Copy, |dest| {
        *renamed.lock().unwrap() = Some(e.store.rename(dest, "Renomme").map(|_| ()));
    });
    renamed
        .into_inner()
        .unwrap()
        .expect("rappel appelé")
        .expect("dossier renommé pendant la copie");
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert_eq!(r.imported.len(), 3);
    assert!(!e.ws.join("Dest").exists(), "ancien dossier jamais recréé");
    for f in ["a.bin", "b.txt", "c.md"] {
        assert!(e.ws.join("Renomme").join(f).is_file(), "{f}");
    }
    let tree = e.store.tree().unwrap();
    assert_eq!(find(&tree, "Renomme").meta.id, dest);
    assert_eq!(find(&tree, "Renomme").children.len(), 3);
    assert!(temp_files(&e.ws).is_empty());
}

/// C1 : dossier visé supprimé pendant l'import (Maj) : l'import s'arrête, les
/// éléments restants sont dans `failed`, aucune source supprimée, le dossier
/// n'est pas recréé.
#[test]
fn destination_deleted_during_import_stops_and_keeps_sources() {
    let e = env();
    // Pas de `rename` direct : le gros fichier passe par la copie.
    e.store.set_import_move_by_copy(true);
    let deleted = Mutex::new(None);
    let (_, srcs, r) = import_into_moving_dest(&e, ImportMode::Move, |dest| {
        *deleted.lock().unwrap() = Some(e.store.delete(dest).map(|_| ()));
    });
    deleted
        .into_inner()
        .unwrap()
        .expect("rappel appelé")
        .expect("dossier supprimé pendant la copie");
    assert!(r.imported.is_empty(), "{:?}", r.imported);
    assert_eq!(failed(&r), vec!["a.bin", "b.txt", "c.md"]);
    assert!(all_invalid_import(&r), "{:?}", r.failed);
    assert!(srcs.iter().all(|s| s.exists()), "aucune source supprimée");
    assert!(!e.ws.join("Dest").exists(), "jamais recréé");
    assert!(temp_files(&e.ws).is_empty());
}
