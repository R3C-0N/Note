//! Lot 5a de l'import : protocole d'aperçu `noteatt` (refus, types, en-têtes,
//! décodage des segments) et ouverture / révélation d'une pièce jointe avec un
//! `Opener` simulé (rien n'est réellement ouvert).

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use note_app_lib::attachments::{Opener, preview_response};
use note_app_lib::error::ErrorKind;
use note_app_lib::events::NoopSink;
use note_app_lib::paths::strip_verbatim;
use note_app_lib::state::AppCore;
use note_core::attachment_id;
use tauri::http::{StatusCode, header};
use uuid::Uuid;

/// Opener simulé : enregistre les appels.
#[derive(Default)]
struct RecordingOpener(Mutex<Vec<(&'static str, PathBuf)>>);

impl RecordingOpener {
    fn calls(&self) -> Vec<(&'static str, PathBuf)> {
        self.0.lock().unwrap().clone()
    }
}

impl Opener for RecordingOpener {
    fn open(&self, path: &Path) -> Result<(), String> {
        self.0.lock().unwrap().push(("open", path.to_path_buf()));
        Ok(())
    }
    fn reveal(&self, path: &Path) -> Result<(), String> {
        self.0.lock().unwrap().push(("reveal", path.to_path_buf()));
        Ok(())
    }
}

struct Env {
    _tmp: tempfile::TempDir,
    base: PathBuf,
    core: Arc<AppCore>,
}

fn env() -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("workspaces");
    std::fs::create_dir_all(&base).unwrap();
    let core = Arc::new(AppCore::new(tmp.path().join("config"), Arc::new(NoopSink)));
    Env {
        _tmp: tmp,
        base,
        core,
    }
}

impl Env {
    /// Crée le workspace `name`, y écrit `files` (chemin relatif, contenu), sans l'activer.
    fn workspace(&self, name: &str, files: &[(&str, &[u8])]) -> (Uuid, PathBuf) {
        let ws = self
            .core
            .create_workspace(&self.base.join(name).to_string_lossy(), name)
            .unwrap();
        let root = PathBuf::from(&ws.root);
        for (rel, bytes) in files {
            let p = root.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, bytes).unwrap();
        }
        (ws.id, root)
    }
}

const PNG: &[u8] = &[0x89, b'P', b'N', b'G'];

/// Chemin d'URL tel que le produit `attachmentUrl` (`encodeURIComponent` par segment).
fn url_path(ws: Uuid, encoded_segments: &str) -> String {
    format!("/{ws}/{encoded_segments}")
}

fn serve(core: &AppCore, path: &str) -> tauri::http::Response<Vec<u8>> {
    preview_response(core.preview_attachment(path))
}

fn assert_404(core: &AppCore, path: &str) {
    let r = serve(core, path);
    assert_eq!(r.status(), StatusCode::NOT_FOUND, "{path}");
    assert!(r.body().is_empty(), "{path}");
    assert!(r.headers().get(header::CONTENT_TYPE).is_none(), "{path}");
}

#[test]
fn preview_serves_images_with_closed_types_and_headers() {
    let e = env();
    let (w, _) = e.workspace(
        "A",
        &[
            ("Images/photo.png", PNG),
            ("Images/vue.JPG", b"jpeg"),
            ("logo.svg", b"<svg xmlns='http://www.w3.org/2000/svg'/>"),
            ("anim.gif", b"gif"),
        ],
    );
    e.core.set_active_workspace(w).unwrap();

    let r = serve(&e.core, &url_path(w, "Images/photo.png"));
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(r.body().as_slice(), PNG);
    assert_eq!(r.headers()[header::CONTENT_TYPE], "image/png");
    assert_eq!(r.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
    assert!(r.headers().get(header::CONTENT_SECURITY_POLICY).is_none());

    let r = serve(&e.core, &url_path(w, "Images/vue.JPG"));
    assert_eq!(r.headers()[header::CONTENT_TYPE], "image/jpeg");

    let r = serve(&e.core, &url_path(w, "logo.svg"));
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(r.headers()[header::CONTENT_TYPE], "image/svg+xml");
    assert_eq!(
        r.headers()[header::CONTENT_SECURITY_POLICY],
        "sandbox; default-src 'none'"
    );
    assert_eq!(r.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");

    assert_eq!(
        serve(&e.core, &url_path(w, "anim.gif")).headers()[header::CONTENT_TYPE],
        "image/gif"
    );
    // Casse indifférente (système de fichiers Windows), type tiré du nom réel.
    #[cfg(windows)]
    assert_eq!(
        serve(&e.core, &url_path(w, "images/PHOTO.PNG")).status(),
        StatusCode::OK
    );
    e.core.shutdown();
}

#[test]
fn preview_decodes_each_segment_once() {
    let e = env();
    let (w, _) = e.workspace(
        "A",
        &[("Été 2024/photo #1.png", PNG), ("a%23.png", b"litteral")],
    );
    e.core.set_active_workspace(w).unwrap();
    // encodeURIComponent("Été 2024") / encodeURIComponent("photo #1.png").
    let r = serve(
        &e.core,
        &url_path(w, "%C3%89t%C3%A9%202024/photo%20%231.png"),
    );
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(r.body().as_slice(), PNG);
    // `%2523` décodé une fois donne le nom littéral `a%23.png` (pas `a#.png`).
    assert_eq!(
        serve(&e.core, &url_path(w, "a%2523.png")).body().as_slice(),
        b"litteral"
    );
    assert_404(&e.core, &url_path(w, "a%23.png"));
    e.core.shutdown();
}

#[test]
fn preview_refusals_are_404() {
    let e = env();
    let (a, root_a) = e.workspace(
        "A",
        &[
            ("photo.png", PNG),
            ("notes.txt", b"texte"),
            ("page.md", b"# page"),
            ("script.html", b"<script></script>"),
            (".cache/x.png", PNG),
            ("~$verrou.png", PNG),
            ("Thumbs.db", PNG),
            ("node_modules/n.png", PNG),
            ("Dossier/.cache.png", PNG),
        ],
    );
    let (b, _) = e.workspace("B", &[("photo.png", PNG), ("secret.png", PNG)]);
    std::fs::write(root_a.join(".note").join("x.png"), PNG).unwrap();
    e.core.set_active_workspace(a).unwrap();
    assert_eq!(
        serve(&e.core, &url_path(a, "photo.png")).status(),
        StatusCode::OK
    );

    for p in [
        // Autre workspace (même fichier présent chez lui), id inconnu, pas un uuid.
        url_path(b, "photo.png"),
        url_path(Uuid::nil(), "photo.png"),
        "/pas-un-uuid/photo.png".to_string(),
        // Sortie de la racine, décodée ou non.
        url_path(a, "../B/secret.png"),
        url_path(a, "%2e%2e/B/secret.png"),
        url_path(a, "%2E%2E%2FB%2Fsecret.png"),
        url_path(a, "..%5CB%5Csecret.png"),
        url_path(a, "./photo.png"),
        url_path(a, "%2e/photo.png"),
        // Chemin absolu, lecteur, flux NTFS, segment vide.
        url_path(a, "C%3A%5CWindows%5Cwin.png"),
        url_path(a, "photo.png%3A%24DATA"),
        url_path(a, "/photo.png"),
        url_path(a, ""),
        // `.note`, cachés, réservés, techniques.
        url_path(a, ".note/x.png"),
        url_path(a, ".NOTE/x.png"),
        url_path(a, ".cache/x.png"),
        url_path(a, "~%24verrou.png"),
        url_path(a, "Thumbs.db"),
        url_path(a, "node_modules/n.png"),
        url_path(a, "Dossier/.cache.png"),
        // Pas une image (liste fermée).
        url_path(a, "notes.txt"),
        url_path(a, "page.md"),
        url_path(a, "script.html"),
        // Absent, dossier, encodage invalide.
        url_path(a, "absent.png"),
        url_path(a, "Dossier"),
        url_path(a, "photo%zz.png"),
    ] {
        assert_404(&e.core, &p);
    }

    // Après bascule : l'ancien workspace n'est plus servi.
    e.core.set_active_workspace(b).unwrap();
    assert_404(&e.core, &url_path(a, "photo.png"));
    assert_eq!(
        serve(&e.core, &url_path(b, "photo.png")).status(),
        StatusCode::OK
    );
    // Après fermeture : plus rien.
    e.core.shutdown();
    assert_404(&e.core, &url_path(b, "photo.png"));
}

/// Jonction vers un dossier hors du workspace (Windows : `mklink /J`, sans droit
/// administrateur) : refusée par le protocole et par l'ouverture.
#[cfg(windows)]
#[test]
fn junction_leaving_the_workspace_is_refused() {
    let e = env();
    let outside = e.base.join("dehors");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.png"), PNG).unwrap();
    let (w, root) = e.workspace("A", &[("photo.png", PNG)]);
    let ok = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(root.join("lien"))
        .arg(&outside)
        .output()
        .is_ok_and(|o| o.status.success());
    if !ok {
        eprintln!("jonction impossible ici : test sauté");
        return;
    }
    e.core.set_active_workspace(w).unwrap();
    assert!(root.join("lien").join("secret.png").exists());
    assert_404(&e.core, &url_path(w, "lien/secret.png"));
    e.core.shutdown();
}

fn canon(p: &Path) -> PathBuf {
    strip_verbatim(&std::fs::canonicalize(p).unwrap())
}

#[test]
fn open_and_reveal_go_through_the_opener_by_id() {
    let e = env();
    let (w, root) = e.workspace(
        "A",
        &[
            ("Docs/rapport.PDF", b"%PDF"),
            ("Docs/outil.exe", b"MZ"),
            ("dessin.svg", b"<svg/>"),
            ("page.md", b"# x"),
        ],
    );
    e.core.set_active_workspace(w).unwrap();
    let opener = RecordingOpener::default();
    let pdf = attachment_id("Docs/rapport.PDF");
    let exe = attachment_id("Docs/outil.exe");
    let svg = attachment_id("dessin.svg");

    e.core.open_attachment(w, pdf, &opener).unwrap();
    e.core.reveal_attachment(w, pdf, &opener).unwrap();
    let expected = canon(&root.join("Docs").join("rapport.PDF"));
    assert_eq!(
        opener.calls(),
        vec![("open", expected.clone()), ("reveal", expected)]
    );

    // Hors liste blanche : jamais ouvert, mais révélable.
    for id in [exe, svg] {
        let err = e.core.open_attachment(w, id, &opener).unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput, "{err:?}");
    }
    assert_eq!(opener.calls().len(), 2);
    e.core.reveal_attachment(w, exe, &opener).unwrap();
    assert_eq!(
        opener.calls()[2],
        ("reveal", canon(&root.join("Docs").join("outil.exe")))
    );

    // Id inconnu, id d'une page (pas une pièce jointe), autre workspace.
    let page = e
        .core
        .tree(w)
        .unwrap()
        .into_iter()
        .find(|n| n.meta.title == "page")
        .unwrap()
        .meta
        .id;
    for id in [Uuid::nil(), page] {
        assert_eq!(
            e.core.open_attachment(w, id, &opener).unwrap_err().kind,
            ErrorKind::NotFound
        );
        assert_eq!(
            e.core.reveal_attachment(w, id, &opener).unwrap_err().kind,
            ErrorKind::NotFound
        );
    }
    assert_eq!(
        e.core
            .open_attachment(Uuid::nil(), pdf, &opener)
            .unwrap_err()
            .kind,
        ErrorKind::WorkspaceChanged
    );

    // Fichier supprimé hors de l'app (cache pas encore relu) : notFound, rien d'appelé.
    std::fs::remove_file(root.join("Docs").join("rapport.PDF")).unwrap();
    assert_eq!(
        e.core.open_attachment(w, pdf, &opener).unwrap_err().kind,
        ErrorKind::NotFound
    );
    assert_eq!(opener.calls().len(), 3);
    e.core.shutdown();
}

/// Noms à point ou espace final (créés par chemin verbatim) : le nom est
/// normalisé avant le test de la liste blanche (`x.exe.` refusé, `x.PDF `
/// accepté) et le chemin transmis désigne bien ce fichier-là.
#[cfg(windows)]
#[test]
fn trailing_dot_and_space_names_are_normalized() {
    let e = env();
    let (w, root) = e.workspace("A", &[]);
    let verbatim = std::fs::canonicalize(&root).unwrap();
    std::fs::write(verbatim.join("x.exe."), b"MZ").unwrap();
    std::fs::write(verbatim.join("x.PDF "), b"%PDF").unwrap();
    e.core.set_active_workspace(w).unwrap();
    let names: Vec<String> = e
        .core
        .tree(w)
        .unwrap()
        .into_iter()
        .map(|n| n.meta.title)
        .collect();
    assert!(
        names.contains(&"x.exe.".to_string()) && names.contains(&"x.PDF ".to_string()),
        "{names:?}"
    );

    let opener = RecordingOpener::default();
    let err = e
        .core
        .open_attachment(w, attachment_id("x.exe."), &opener)
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(opener.calls().is_empty());
    e.core
        .open_attachment(w, attachment_id("x.PDF "), &opener)
        .unwrap();
    let calls = opener.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].0, "open");
    assert!(
        calls[0].1.to_string_lossy().ends_with(r"\x.PDF "),
        "{calls:?}"
    );
    assert!(
        calls[0].1.to_string_lossy().starts_with(r"\\?\"),
        "chemin littéral attendu : {calls:?}"
    );
    e.core.shutdown();
}

/// Dossier `D.` (créé par chemin verbatim, hors Win32) voisin d'un dossier `D` :
/// la forme Win32 `…\D.\x.pdf` désignerait `…\D\x.pdf`. Le chemin transmis à
/// l'`Opener` doit désigner le fichier de `D.` (préfixe `\\?\` conservé).
#[cfg(windows)]
#[test]
fn folder_with_trailing_dot_keeps_the_literal_path() {
    let e = env();
    let (w, root) = e.workspace("A", &[("D/x.pdf", b"%PDF-sans-point")]);
    let verbatim = std::fs::canonicalize(&root).unwrap();
    let dotted = verbatim.join("D.");
    std::fs::create_dir(&dotted).unwrap();
    std::fs::write(dotted.join("x.pdf"), b"%PDF-avec-point").unwrap();
    e.core.set_active_workspace(w).unwrap();

    let opener = RecordingOpener::default();
    let id = attachment_id("D./x.pdf");
    let listed = e.core.open_attachment(w, id, &opener);
    let path = match listed {
        // Le scanner liste `D.` : on passe par la commande, comme le front.
        Ok(()) => {
            e.core.reveal_attachment(w, id, &opener).unwrap();
            let calls = opener.calls();
            assert_eq!(calls.len(), 2, "{calls:?}");
            assert_eq!(calls[0].1, calls[1].1);
            calls[0].1.clone()
        }
        // Sinon : même chaîne au niveau des fonctions (`checked_canonical` → `display_path`).
        Err(err) => {
            eprintln!("`D./x.pdf` non listé ({err:?}) : vérification au niveau des fonctions");
            let canon =
                note_app_lib::attachments::checked_canonical(&root, &["D.", "x.pdf"]).unwrap();
            note_app_lib::attachments::display_path(&canon)
        }
    };
    assert!(
        path.to_string_lossy().starts_with(r"\\?\"),
        "chemin littéral attendu : {path:?}"
    );
    assert_eq!(
        std::fs::read(&path).unwrap(),
        b"%PDF-avec-point",
        "{path:?}"
    );
    // Un dossier ordinaire perd bien le préfixe.
    let canon = note_app_lib::attachments::checked_canonical(&root, &["D", "x.pdf"]).unwrap();
    let plain = note_app_lib::attachments::display_path(&canon);
    assert!(!plain.to_string_lossy().starts_with(r"\\?\"), "{plain:?}");
    assert_eq!(std::fs::read(&plain).unwrap(), b"%PDF-sans-point");
    e.core.shutdown();
    std::fs::remove_dir_all(&dotted).unwrap();
}

/// Fichier image à l'attribut caché (ou système) : refusé par le protocole
/// comme par l'ouverture, même si son nom est anodin.
#[cfg(windows)]
#[test]
fn hidden_attribute_file_is_refused_by_the_protocol() {
    let e = env();
    let (w, root) = e.workspace(
        "A",
        &[
            ("visible.png", PNG),
            ("cache.png", PNG),
            ("systeme.png", PNG),
        ],
    );
    for (flag, name) in [("+h", "cache.png"), ("+s", "systeme.png")] {
        let ok = std::process::Command::new("attrib")
            .arg(flag)
            .arg(root.join(name))
            .output()
            .is_ok_and(|o| o.status.success());
        assert!(ok, "attrib {flag} {name}");
    }
    e.core.set_active_workspace(w).unwrap();
    assert_eq!(
        serve(&e.core, &url_path(w, "visible.png")).status(),
        StatusCode::OK
    );
    assert_404(&e.core, &url_path(w, "cache.png"));
    assert_404(&e.core, &url_path(w, "systeme.png"));
    let opener = RecordingOpener::default();
    // Non listé (notFound) ou refusé (invalidInput) : jamais transmis.
    assert!(
        e.core
            .reveal_attachment(w, attachment_id("cache.png"), &opener)
            .is_err()
    );
    assert!(opener.calls().is_empty());
    e.core.shutdown();
}
