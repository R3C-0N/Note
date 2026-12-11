//! Pièces jointes côté application : protocole d'aperçu `noteatt` (images des
//! pages en mode « Riche ») et ouverture avec l'application système.
//!
//! Voir « Import de fichiers depuis l'Explorateur » dans `src-tauri/README.md`,
//! décisions 15, 16, 20 et 29.
//!
//! - Aperçu : `http://noteatt.localhost/<workspaceId>/<segment>/<segment>…`
//!   (WebView2 sert un schéma personnalisé en `http://<schéma>.localhost` ; wry
//!   rend au gestionnaire `noteatt://localhost/…`, chemin toujours encodé).
//!   Chaque segment est décodé **une seule fois** (`encodeURIComponent` côté
//!   front, `attachmentUrl` dans `ui/src/lib/attachments.ts`). Tout refus donne
//!   un 404 au corps vide, sans dire pourquoi.
//! - Ouverture / révélation : la commande reçoit un **id** de pièce jointe,
//!   jamais un chemin ; le chemin canonisé est revérifié sous la racine
//!   canonisée du workspace actif juste avant l'appel à l'[`Opener`].

use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use note_core::attachment::{
    SVG_CONTENT_TYPE, has_reserved_attributes, is_hidden_dir_name, is_hidden_file_name,
    normalized_name,
};
use note_core::dotnote::NOTE_DIR;
use note_core::{image_content_type, is_svg};
use tauri::http::{Method, Response, StatusCode, header};
use tokio::sync::{Semaphore, SemaphorePermit};
use uuid::Uuid;

/// Nom du schéma du protocole d'aperçu.
pub const SCHEME: &str = "noteatt";

/// Taille maximale d'une image servie par l'aperçu (au-delà : 404).
pub const MAX_PREVIEW_BYTES: u64 = 64 * 1024 * 1024;

/// Nombre maximal de lectures d'aperçu simultanées (chacune jusqu'à
/// [`MAX_PREVIEW_BYTES`]) : les requêtes suivantes attendent leur tour **avant**
/// d'occuper un fil bloquant.
pub const MAX_CONCURRENT_PREVIEWS: usize = 8;

static PREVIEW_PERMITS: LazyLock<Semaphore> =
    LazyLock::new(|| Semaphore::new(MAX_CONCURRENT_PREVIEWS));

/// Jeton de lecture d'aperçu ([`MAX_CONCURRENT_PREVIEWS`] au plus en vol) : à
/// garder pendant toute la lecture disque d'une requête `noteatt`.
pub async fn preview_permit() -> SemaphorePermit<'static> {
    // Le sémaphore global n'est jamais fermé : `acquire` ne peut pas échouer.
    PREVIEW_PERMITS
        .acquire()
        .await
        .expect("sémaphore d'aperçu jamais fermé")
}

/// CSP d'un SVG servi par l'aperçu : aucun script, aucune ressource externe.
pub const SVG_CSP: &str = "sandbox; default-src 'none'";

/// Ouverture d'un fichier avec l'application système et révélation dans
/// l'Explorateur. Injectée dans `AppState` (`tauri-plugin-opener` en
/// production, enregistreur en test) : rien n'est ouvert pendant les tests.
pub trait Opener: Send + Sync {
    /// Ouvre `path` avec l'application associée à son extension.
    fn open(&self, path: &Path) -> Result<(), String>;
    /// Ouvre le dossier parent dans l'Explorateur, `path` sélectionné.
    fn reveal(&self, path: &Path) -> Result<(), String>;
}

/// [`Opener`] de production : fonctions libres de `tauri-plugin-opener`
/// (appelées côté Rust seulement : le plugin n'est pas enregistré, aucune
/// permission `opener:*` n'est donnée au front).
pub struct SystemOpener;

impl Opener for SystemOpener {
    fn open(&self, path: &Path) -> Result<(), String> {
        tauri_plugin_opener::open_path(path, None::<&str>).map_err(|e| e.to_string())
    }

    fn reveal(&self, path: &Path) -> Result<(), String> {
        tauri_plugin_opener::reveal_item_in_dir(path).map_err(|e| e.to_string())
    }
}

/// Décode les `%xx` d'un segment d'URL, une seule fois. `None` si une suite
/// `%` est incomplète ou invalide, ou si le résultat n'est pas de l'UTF-8.
fn percent_decode_once(s: &str) -> Option<String> {
    fn hex(b: u8) -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = hex(*bytes.get(i + 1)?)?;
            let lo = hex(*bytes.get(i + 2)?)?;
            out.push(hi << 4 | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Segment décodé acceptable comme composant de chemin : non vide, ni `.` ni
/// `..`, sans séparateur (`/`, `\` encodés), sans `:` (lecteur, flux NTFS), sans
/// caractère de contrôle, et lu par `Path` comme un seul composant ordinaire.
fn is_plain_segment(seg: &str) -> bool {
    if seg.is_empty() || seg == "." || seg == ".." {
        return false;
    }
    if seg.chars().any(|c| {
        matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*') || c.is_control()
    }) {
        return false;
    }
    let mut comps = Path::new(seg).components();
    matches!(
        (comps.next(), comps.next()),
        (Some(Component::Normal(_)), None)
    )
}

/// Découpe le chemin d'une URL d'aperçu (`/<W>/<seg>/…`, encodé) en id de
/// workspace et segments décodés. `None` si la forme est invalide, si un
/// segment est vide, `.`, `..` (y compris `%2e%2e`), contient un séparateur ou
/// ne se décode pas.
pub fn parse_preview_path(path: &str) -> Option<(Uuid, Vec<String>)> {
    let rest = path.strip_prefix('/')?;
    let mut parts = rest.split('/');
    let ws = percent_decode_once(parts.next()?)?;
    let ws = Uuid::parse_str(&ws).ok()?;
    let segments = parts
        .map(percent_decode_once)
        .collect::<Option<Vec<String>>>()?;
    if segments.is_empty() || !segments.iter().all(|s| is_plain_segment(s)) {
        return None;
    }
    Some((ws, segments))
}

/// Nom de composant masqué : dossier (`dir`) ou fichier ([`is_hidden_dir_name`],
/// [`is_hidden_file_name`]), ou `.note` quelle que soit la casse.
fn is_masked(name: &str, dir: bool) -> bool {
    normalized_name(name) == NOTE_DIR
        || if dir {
            is_hidden_dir_name(name)
        } else {
            is_hidden_file_name(name)
        }
}

/// Refus d'un chemin de pièce jointe ([`checked_canonical`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathRefusal {
    /// Fichier absent (ou racine introuvable).
    Missing,
    /// Hors de la racine (`..`, lien symbolique, jonction), nom masqué
    /// (`.note`, caché, technique, y compris via un nom court 8.3), attribut
    /// caché / système, ou pas un fichier.
    Forbidden,
}

/// Joint `segments` (composants relatifs, sans `..`) à la racine canonisée
/// `root`, canonise le résultat et vérifie qu'il désigne un **fichier** sous
/// cette racine, dont aucun composant (relatif à la racine, après résolution
/// des liens, jonctions, casse et noms courts 8.3) n'est masqué, et qui n'a pas
/// l'attribut caché ou système. Sous Windows la racine canonique porte le
/// préfixe verbatim : les segments sont donc pris **à la lettre** (un nom à
/// point ou espace final désigne ce fichier-là, pas son homonyme raccourci).
/// Renvoie le chemin canonique : c'est **lui** qu'il faut ouvrir ou lire.
pub fn checked_canonical(root: &Path, segments: &[&str]) -> Result<PathBuf, PathRefusal> {
    if segments.iter().any(|s| !is_plain_segment(s)) {
        return Err(PathRefusal::Forbidden);
    }
    let root = std::fs::canonicalize(root).map_err(|_| PathRefusal::Missing)?;
    let candidate = segments.iter().fold(root.clone(), |p, s| p.join(s));
    let canon = std::fs::canonicalize(&candidate).map_err(|_| PathRefusal::Missing)?;
    let md = std::fs::metadata(&canon).map_err(|_| PathRefusal::Missing)?;
    check_under_root(&root, &canon, &md)?;
    Ok(canon)
}

/// Vérifie que le chemin **canonique** `canon` (métadonnées `md`) désigne un
/// fichier sous la racine canonique `root`, sans composant masqué ni attribut
/// caché / système. Commun à [`checked_canonical`] et à la revérification par
/// handle de [`read_preview`].
fn check_under_root(root: &Path, canon: &Path, md: &std::fs::Metadata) -> Result<(), PathRefusal> {
    let rel = canon
        .strip_prefix(root)
        .map_err(|_| PathRefusal::Forbidden)?;
    let comps: Vec<&std::ffi::OsStr> = rel
        .components()
        .map(|c| match c {
            Component::Normal(n) => Ok(n),
            _ => Err(PathRefusal::Forbidden),
        })
        .collect::<Result<_, _>>()?;
    let Some((file, dirs)) = comps.split_last() else {
        return Err(PathRefusal::Forbidden);
    };
    for d in dirs {
        if is_masked(&d.to_string_lossy(), true) {
            return Err(PathRefusal::Forbidden);
        }
    }
    if is_masked(&file.to_string_lossy(), false) {
        return Err(PathRefusal::Forbidden);
    }
    if !md.is_file() || has_reserved_attributes(md) {
        return Err(PathRefusal::Forbidden);
    }
    Ok(())
}

/// Chemin à passer à l'application système et à l'Explorateur : sans préfixe
/// verbatim (certains programmes refusent `\\?\`) **seulement** si la forme
/// Win32 désigne exactement le même fichier (`dunce::simplified`). Un
/// composant quelconque (dossier compris) à point ou espace final, un nom
/// réservé (`CON`, `NUL`…) ou un chemin trop long gardent le préfixe.
pub fn display_path(canon: &Path) -> PathBuf {
    dunce::simplified(canon).to_path_buf()
}

/// Chemin final (canonique, verbatim) du fichier ouvert `f`, lu sur le handle :
/// c'est le fichier **réellement** ouvert, même si le chemin a été remplacé
/// (lien, jonction, renommage) entre la vérification et l'ouverture.
#[cfg(windows)]
fn final_path(f: &std::fs::File) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_NAME_NORMALIZED, GetFinalPathNameByHandleW, VOLUME_NAME_DOS,
    };

    let mut buf = vec![0u16; 512];
    loop {
        let cap = u32::try_from(buf.len()).ok()?;
        // SAFETY : handle valide (emprunté à `f`, vivant pendant l'appel) ;
        // `buf` est un tampon inscriptible de `cap` u16.
        let n = unsafe {
            GetFinalPathNameByHandleW(
                f.as_raw_handle(),
                buf.as_mut_ptr(),
                cap,
                FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
            )
        };
        let n = usize::try_from(n).ok()?;
        if n == 0 {
            return None;
        }
        if n < buf.len() {
            buf.truncate(n);
            return Some(PathBuf::from(std::ffi::OsString::from_wide(&buf)));
        }
        // Tampon trop petit : `n` est la taille requise, zéro final compris.
        buf.resize(n, 0);
    }
}

/// Type d'une image servie par l'aperçu (liste fermée, décision 20).
fn preview_type(name: &str) -> Option<&'static str> {
    image_content_type(name).or_else(|| is_svg(name).then_some(SVG_CONTENT_TYPE))
}

/// Image prête à servir.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Preview {
    pub content_type: &'static str,
    pub bytes: Vec<u8>,
}

/// Lit l'image `segments` (déjà décodés et validés par [`parse_preview_path`])
/// sous `root`. `None` (⇒ 404) si un segment est masqué, si l'extension n'est
/// pas une image (nom demandé **et** nom canonique), si le chemin canonisé
/// sort de la racine ou vise un nom masqué, ou si le fichier dépasse
/// [`MAX_PREVIEW_BYTES`]. Seul le chemin canonique vérifié est lu ; sous
/// Windows, le chemin final du fichier **ouvert** (lu sur le handle) est
/// revérifié (racine, noms masqués, attributs, type) avant toute lecture.
pub fn read_preview(root: &Path, segments: &[String]) -> Option<Preview> {
    let (file, dirs) = segments.split_last()?;
    if !segments.iter().all(|s| is_plain_segment(s))
        || dirs.iter().any(|d| is_masked(d, true))
        || is_masked(file, false)
    {
        return None;
    }
    let requested = preview_type(file)?;
    let segs: Vec<&str> = segments.iter().map(String::as_str).collect();
    let canon = checked_canonical(root, &segs).ok()?;
    let canon_name = canon.file_name()?.to_string_lossy().into_owned();
    if preview_type(&canon_name)? != requested {
        return None;
    }
    use std::io::Read;
    let f = std::fs::File::open(&canon).ok()?;
    let md = f.metadata().ok()?;
    #[cfg(windows)]
    {
        // Le chemin a pu changer entre `checked_canonical` et `open` : on
        // revérifie ce qui a réellement été ouvert.
        let root = std::fs::canonicalize(root).ok()?;
        let opened = final_path(&f)?;
        check_under_root(&root, &opened, &md).ok()?;
        if preview_type(&opened.file_name()?.to_string_lossy())? != requested {
            return None;
        }
    }
    if md.len() > MAX_PREVIEW_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    f.take(MAX_PREVIEW_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_PREVIEW_BYTES {
        return None;
    }
    Some(Preview {
        content_type: requested,
        bytes,
    })
}

/// Traite une requête du protocole : seule la méthode `GET` est servie
/// (`preview` est appelé avec le chemin d'URL) ; toute autre méthode (`HEAD`,
/// `POST`…) donne un 404 sans lecture.
pub fn handle_request(
    method: &Method,
    uri_path: &str,
    preview: impl FnOnce(&str) -> Option<Preview>,
) -> Response<Vec<u8>> {
    let p = if method == Method::GET {
        preview(uri_path)
    } else {
        None
    };
    preview_response(p)
}

/// Réponse HTTP du protocole : 200 avec l'image, ou 404 au corps vide.
/// Toujours `X-Content-Type-Options: nosniff` et `Cache-Control: no-store` ;
/// un SVG porte en plus `Content-Security-Policy: sandbox; default-src 'none'`.
pub fn preview_response(preview: Option<Preview>) -> Response<Vec<u8>> {
    let builder = Response::builder()
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-store");
    let built = match preview {
        Some(p) => {
            let mut b = builder
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, p.content_type);
            if p.content_type == SVG_CONTENT_TYPE {
                b = b.header(header::CONTENT_SECURITY_POLICY, SVG_CSP);
            }
            b.body(p.bytes)
        }
        None => builder.status(StatusCode::NOT_FOUND).body(Vec::new()),
    };
    built.unwrap_or_else(|_| {
        let mut r = Response::new(Vec::new());
        *r.status_mut() = StatusCode::NOT_FOUND;
        r
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: &str = "6f1e8d2a-4c3b-4e7f-8a1d-2c3e4f505b0c";

    fn ws() -> Uuid {
        Uuid::parse_str(W).unwrap()
    }

    #[test]
    fn segments_are_decoded_exactly_once() {
        let (id, segs) = parse_preview_path(&format!(
            "/{W}/Images%20de%20vacances/%C3%A9t%C3%A9%20%2399.png"
        ))
        .unwrap();
        assert_eq!(id, ws());
        assert_eq!(
            segs,
            vec!["Images de vacances".to_string(), "été #99.png".to_string()]
        );
        // `%2523` = `%23` encodé : décodé une fois, il reste `%23`.
        let (_, segs) = parse_preview_path(&format!("/{W}/a%2523.png")).unwrap();
        assert_eq!(segs, vec!["a%23.png".to_string()]);
        // Workspace encodé lui aussi (`encodeURIComponent(W)`).
        assert!(parse_preview_path(&format!("/{}/a.png", W.replace('-', "%2D"))).is_some());
    }

    #[test]
    fn malformed_paths_are_refused() {
        for p in [
            "".to_string(),
            "/".to_string(),
            format!("/{W}"),
            format!("/{W}/"),
            "/pas-un-uuid/a.png".to_string(),
            format!("/{W}//a.png"),
            format!("/{W}/../a.png"),
            format!("/{W}/%2e%2e/a.png"),
            format!("/{W}/%2E%2E/a.png"),
            format!("/{W}/./a.png"),
            format!("/{W}/%2e/a.png"),
            format!("/{W}/x%2F..%2Fa.png"),
            format!("/{W}/x%5C..%5Ca.png"),
            format!("/{W}/C%3A%5Ca.png"),
            format!("/{W}/a.png%3Azone"),
            format!("/{W}/a%00.png"),
            format!("/{W}/a%zz.png"),
            format!("/{W}/a%2.png"),
            format!("/{W}/%FF.png"),
        ] {
            assert!(parse_preview_path(&p).is_none(), "{p}");
        }
    }

    #[test]
    fn response_headers() {
        let r = preview_response(Some(Preview {
            content_type: "image/png",
            bytes: vec![1, 2],
        }));
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.headers()[header::CONTENT_TYPE], "image/png");
        assert_eq!(r.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
        assert!(r.headers().get(header::CONTENT_SECURITY_POLICY).is_none());
        assert_eq!(r.body(), &vec![1, 2]);

        let r = preview_response(Some(Preview {
            content_type: SVG_CONTENT_TYPE,
            bytes: b"<svg/>".to_vec(),
        }));
        assert_eq!(r.headers()[header::CONTENT_TYPE], "image/svg+xml");
        assert_eq!(
            r.headers()[header::CONTENT_SECURITY_POLICY],
            "sandbox; default-src 'none'"
        );

        let r = preview_response(None);
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
        assert!(r.body().is_empty());
        assert!(r.headers().get(header::CONTENT_TYPE).is_none());
        assert_eq!(r.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    }

    fn segs(s: &[&str]) -> Vec<String> {
        s.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn read_preview_checks_types_and_masked_names() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join(".note")).unwrap();
        std::fs::create_dir_all(root.join("Images")).unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::write(root.join("Images/a.png"), [1u8, 2, 3]).unwrap();
        std::fs::write(root.join("Images/b.JPEG"), [4u8]).unwrap();
        std::fs::write(root.join("logo.svg"), "<svg/>").unwrap();
        std::fs::write(root.join("notes.txt"), "x").unwrap();
        std::fs::write(root.join("page.md"), "x").unwrap();
        std::fs::write(root.join(".note/x.png"), [1u8]).unwrap();
        std::fs::write(root.join(".cache.png"), [1u8]).unwrap();
        std::fs::write(root.join("~$x.png"), [1u8]).unwrap();
        std::fs::write(root.join("node_modules/n.png"), [1u8]).unwrap();

        let p = read_preview(root, &segs(&["Images", "a.png"])).unwrap();
        assert_eq!(
            p,
            Preview {
                content_type: "image/png",
                bytes: vec![1, 2, 3]
            }
        );
        assert_eq!(
            read_preview(root, &segs(&["images", "A.PNG"]))
                .unwrap()
                .content_type,
            "image/png"
        );
        assert_eq!(
            read_preview(root, &segs(&["Images", "b.JPEG"]))
                .unwrap()
                .content_type,
            "image/jpeg"
        );
        assert_eq!(
            read_preview(root, &segs(&["logo.svg"]))
                .unwrap()
                .content_type,
            SVG_CONTENT_TYPE
        );

        for s in [
            segs(&["notes.txt"]),
            segs(&["page.md"]),
            segs(&[".note", "x.png"]),
            segs(&[".NOTE", "x.png"]),
            segs(&[".cache.png"]),
            segs(&["~$x.png"]),
            segs(&["node_modules", "n.png"]),
            segs(&["Images", "absent.png"]),
            segs(&["Images"]),
            segs(&["..", "a.png"]),
        ] {
            assert!(read_preview(root, &s).is_none(), "{s:?}");
        }
    }

    /// Nom court 8.3 de `.note` (`NOTE~1`) : le nom demandé passe le filtre,
    /// le nom canonique (long) est refusé.
    #[cfg(windows)]
    #[test]
    fn short_name_of_dot_note_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join(".note")).unwrap();
        std::fs::write(root.join(".note/x.png"), [1u8]).unwrap();
        // Même si le volume ne crée pas de noms courts, le refus tient.
        assert!(read_preview(root, &segs(&["NOTE~1", "x.png"])).is_none());
        let short = root.join("NOTE~1");
        if short.exists() {
            assert_eq!(
                checked_canonical(root, &["NOTE~1", "x.png"]),
                Err(PathRefusal::Forbidden)
            );
        }
    }

    /// Jonction (Windows) ou lien symbolique (ailleurs) vers un dossier hors du
    /// workspace : refusé même si le nom demandé est anodin.
    #[test]
    fn link_leaving_the_root_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("ws");
        let outside = tmp.path().join("dehors");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.png"), [9u8]).unwrap();
        let link = root.join("lien");
        #[cfg(windows)]
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .output()
            .is_ok_and(|o| o.status.success());
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(&outside, &link).is_ok();
        if !made {
            eprintln!("jonction impossible ici : test sauté");
            return;
        }
        assert!(link.join("secret.png").exists());
        assert!(read_preview(&root, &segs(&["lien", "secret.png"])).is_none());
        assert_eq!(
            checked_canonical(&root, &["lien", "secret.png"]),
            Err(PathRefusal::Forbidden)
        );
        assert_eq!(
            checked_canonical(&root, &["..", "dehors", "secret.png"]),
            Err(PathRefusal::Forbidden)
        );
    }

    /// Seul `GET` lit : `HEAD`, `POST`… donnent un 404 sans appeler la lecture.
    #[test]
    fn only_get_is_served() {
        let ok = || {
            Some(Preview {
                content_type: "image/png",
                bytes: vec![7],
            })
        };
        let r = handle_request(&Method::GET, "/x", |p| {
            assert_eq!(p, "/x");
            ok()
        });
        assert_eq!(r.status(), StatusCode::OK);
        for m in [
            Method::HEAD,
            Method::POST,
            Method::PUT,
            Method::DELETE,
            Method::OPTIONS,
        ] {
            let r = handle_request(&m, "/x", |_| panic!("lecture pour {m}"));
            assert_eq!(r.status(), StatusCode::NOT_FOUND, "{m}");
            assert!(r.body().is_empty(), "{m}");
        }
    }

    /// Au plus `MAX_CONCURRENT_PREVIEWS` jetons en vol ; un jeton rendu libère
    /// une place.
    #[test]
    fn preview_reads_are_bounded() {
        // Seul test à utiliser le sémaphore global (le protocole n'est pas
        // monté dans les tests).
        let held: Vec<_> = (0..MAX_CONCURRENT_PREVIEWS)
            .map(|_| tauri::async_runtime::block_on(preview_permit()))
            .collect();
        assert_eq!(PREVIEW_PERMITS.available_permits(), 0);
        assert!(PREVIEW_PERMITS.try_acquire().is_err());
        drop(held);
        assert_eq!(PREVIEW_PERMITS.available_permits(), MAX_CONCURRENT_PREVIEWS);
    }

    #[test]
    fn oversized_image_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let f = std::fs::File::create(tmp.path().join("gros.png")).unwrap();
        f.set_len(MAX_PREVIEW_BYTES + 1).unwrap();
        drop(f);
        assert!(read_preview(tmp.path(), &segs(&["gros.png"])).is_none());
    }
}
