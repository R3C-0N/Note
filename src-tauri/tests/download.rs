//! Téléchargement des images web d'un collage (décisions du 27/11/2026,
//! section 8) contre un serveur HTTP local : cas nominal, redirections
//! (rebinding compris), taille (corps « chunked » compris), type, délais
//! (serveur muet, goutte-à-goutte), adresses refusées, puis bout en bout
//! (`AppCore` : écriture, annulation, bascule et page supprimée en cours ;
//! IPC simulé). Le serveur local écoute en bouclage : les tests posent les
//! crochets `allow_loopback` / `lookup` (feature `test-hooks`, jamais dans le
//! binaire livré).

use std::io::{Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use note_app_lib::commands::{AppState, FolderPicker};
use note_app_lib::download::{DownloadPolicy, fetch};
use note_app_lib::dto::{DownloadFailCode, DownloadedImage};
use note_app_lib::error::ErrorKind;
use note_app_lib::events::NoopSink;
use note_app_lib::paste::Discard;
use note_app_lib::run::testing::recording_runner;
use note_app_lib::state::AppCore;
use serde_json::{Value, json};
use tauri::Manager;
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, MockRuntime, mock_builder, mock_context, noop_assets};
use tauri::webview::InvokeRequest;
use uuid::Uuid;

fn png(len: usize) -> Vec<u8> {
    let mut v = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    v.resize(len.max(8), 7);
    v
}

/// Réponse du serveur de test pour un chemin.
enum Reply {
    /// Statut, en-têtes en plus, corps ; `Content-Length` ajouté si `length`.
    Http {
        status: u16,
        headers: Vec<(&'static str, String)>,
        body: Vec<u8>,
        length: bool,
    },
    /// Corps en `Transfer-Encoding: chunked` : `count` blocs de `size` octets (PNG).
    Chunked { size: usize, count: usize },
    /// En-têtes, puis un octet toutes les `every` (image sans fin).
    Drip { every: Duration },
    /// Connexion acceptée, puis plus rien pendant ce délai.
    Stall(Duration),
}

fn ok(body: Vec<u8>) -> Reply {
    Reply::Http {
        status: 200,
        headers: vec![("Content-Type", "image/png".into())],
        body,
        length: true,
    }
}

fn redirect(to: &str) -> Reply {
    Reply::Http {
        status: 302,
        headers: vec![("Location", to.into())],
        body: Vec::new(),
        length: true,
    }
}

fn not_found() -> Reply {
    Reply::Http {
        status: 404,
        headers: vec![],
        body: vec![],
        length: true,
    }
}

/// Serveur HTTP/1.1 minimal (une requête par connexion). Les en-têtes de
/// chaque requête sont gardés : [`Server::assert_clean_headers`] les vérifie
/// dans le fil du test (assertion bloquante).
struct Server {
    base: String,
    port: u16,
    heads: Arc<Mutex<Vec<String>>>,
}

impl Server {
    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    fn requests(&self) -> usize {
        self.heads.lock().unwrap().len()
    }

    /// Aucun cookie ni identifiant envoyé ; `User-Agent` générique.
    fn assert_clean_headers(&self) {
        let heads = self.heads.lock().unwrap();
        assert!(!heads.is_empty(), "aucune requête reçue");
        for h in heads.iter() {
            let lower = h.to_ascii_lowercase();
            assert!(!lower.contains("\r\ncookie:"), "cookie envoyé : {h}");
            assert!(
                !lower.contains("\r\nauthorization:")
                    && !lower.contains("\r\nproxy-authorization:"),
                "identifiant envoyé : {h}"
            );
            assert!(
                lower.contains("\r\nuser-agent: mozilla/5.0 (compatible; noteapp)\r\n"),
                "user-agent inattendu : {h}"
            );
        }
    }
}

fn serve(route: impl Fn(&str) -> Reply + Send + Sync + 'static) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let heads = Arc::new(Mutex::new(Vec::new()));
    let route = Arc::new(route);
    let seen = Arc::clone(&heads);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let route = Arc::clone(&route);
            let seen = Arc::clone(&seen);
            std::thread::spawn(move || handle(stream, &*route, &seen));
        }
    });
    Server {
        base: format!("http://127.0.0.1:{port}"),
        port,
        heads,
    }
}

fn handle(mut stream: TcpStream, route: &dyn Fn(&str) -> Reply, seen: &Mutex<Vec<String>>) {
    let mut req = Vec::new();
    let mut buf = [0u8; 1024];
    while !req.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => req.extend_from_slice(&buf[..n]),
        }
    }
    let text = String::from_utf8_lossy(&req).into_owned();
    let path = text.split_whitespace().nth(1).unwrap_or("/").to_string();
    seen.lock().unwrap().push(text);
    let head = |status: u16, extra: &str| {
        format!("HTTP/1.1 {status} X\r\nConnection: close\r\n{extra}\r\n")
    };
    match route(&path) {
        Reply::Stall(d) => std::thread::sleep(d),
        Reply::Http {
            status,
            headers,
            body,
            length,
        } => {
            let mut extra = String::new();
            for (k, v) in headers {
                extra.push_str(&format!("{k}: {v}\r\n"));
            }
            if length {
                extra.push_str(&format!("Content-Length: {}\r\n", body.len()));
            }
            let _ = stream.write_all(head(status, &extra).as_bytes());
            let _ = stream.write_all(&body);
        }
        Reply::Chunked { size, count } => {
            let _ = stream.write_all(head(200, "Transfer-Encoding: chunked\r\n").as_bytes());
            let block = png(size);
            for _ in 0..count {
                if stream
                    .write_all(format!("{size:x}\r\n").as_bytes())
                    .is_err()
                    || stream.write_all(&block).is_err()
                    || stream.write_all(b"\r\n").is_err()
                {
                    return;
                }
            }
            let _ = stream.write_all(b"0\r\n\r\n");
        }
        Reply::Drip { every } => {
            let _ = stream.write_all(head(200, "").as_bytes());
            let _ = stream.write_all(&png(300));
            for _ in 0..200 {
                std::thread::sleep(every);
                if stream.write_all(b"x").and_then(|_| stream.flush()).is_err() {
                    return;
                }
            }
        }
    }
    let _ = stream.flush();
}

fn test_policy() -> DownloadPolicy {
    DownloadPolicy {
        allow_loopback: true,
        ..DownloadPolicy::default()
    }
}

fn code(raw: &str, policy: &DownloadPolicy) -> DownloadFailCode {
    fetch(raw, policy).unwrap_err().code
}

#[test]
fn nominal_download_returns_the_image_bytes() {
    let img = png(5000);
    let body = img.clone();
    let srv = serve(move |p| {
        if p == "/a.png" {
            ok(body.clone())
        } else {
            not_found()
        }
    });
    assert_eq!(fetch(&srv.url("/a.png"), &test_policy()).unwrap(), img);
    assert_eq!(
        code(&srv.url("/absente.png"), &test_policy()),
        DownloadFailCode::HttpStatus
    );
    srv.assert_clean_headers();
}

#[test]
fn loopback_is_refused_without_the_test_hook() {
    let srv = serve(|_| ok(png(100)));
    let e = fetch(&srv.url("/a.png"), &DownloadPolicy::default()).unwrap_err();
    assert_eq!(e.code, DownloadFailCode::Blocked, "{e:?}");
    assert_eq!(
        srv.requests(),
        0,
        "aucune connexion vers une adresse refusée"
    );
}

#[test]
fn redirects_are_followed_up_to_three_and_checked_at_each_hop() {
    let img = png(300);
    let body = img.clone();
    let srv = serve(move |p| match p {
        "/r1" => redirect("/r2"),
        "/r2" => redirect("/r3"),
        "/r3" => redirect("/img.png"),
        "/img.png" => ok(body.clone()),
        "/loop" => redirect("/loop"),
        "/to-private" => redirect("http://10.0.0.1/img.png"),
        "/to-metadata" => redirect("http://169.254.169.254/latest/meta-data/"),
        "/to-ftp" => redirect("ftp://example.com/a.png"),
        "/to-creds" => redirect("http://user:pw@127.0.0.1/img.png"),
        "/no-location" => Reply::Http {
            status: 302,
            headers: vec![],
            body: vec![],
            length: true,
        },
        _ => not_found(),
    });
    let p = test_policy();
    // 3 redirections : suivies.
    assert_eq!(fetch(&srv.url("/r1"), &p).unwrap(), img);
    // Une de plus : refus.
    assert_eq!(
        code(&srv.url("/loop"), &p),
        DownloadFailCode::TooManyRedirects
    );
    let p2 = DownloadPolicy {
        max_redirects: 2,
        ..test_policy()
    };
    assert_eq!(
        code(&srv.url("/r1"), &p2),
        DownloadFailCode::TooManyRedirects
    );
    // Chaque saut contrôlé comme la première adresse.
    assert_eq!(code(&srv.url("/to-private"), &p), DownloadFailCode::Blocked);
    assert_eq!(
        code(&srv.url("/to-metadata"), &p),
        DownloadFailCode::Blocked
    );
    assert_eq!(code(&srv.url("/to-ftp"), &p), DownloadFailCode::InvalidUrl);
    assert_eq!(
        code(&srv.url("/to-creds"), &p),
        DownloadFailCode::InvalidUrl
    );
    assert_eq!(
        code(&srv.url("/no-location"), &p),
        DownloadFailCode::HttpStatus
    );
    srv.assert_clean_headers();
}

/// Redirection vers un NOM d'hôte dont la seconde résolution désigne une
/// adresse privée (DNS rebinding) : refus, sans connexion à cette adresse.
#[test]
fn redirect_to_a_name_that_rebinds_to_a_private_address_is_refused() {
    // Le serveur redirige vers un NOM (`rebind.test`) sur son propre port.
    let port = Arc::new(Mutex::new(0u16));
    let p = Arc::clone(&port);
    let srv = serve(move |path| match path {
        "/start" => redirect(&format!("http://rebind.test:{}/img.png", p.lock().unwrap())),
        _ => ok(png(300)),
    });
    *port.lock().unwrap() = srv.port;
    let calls = Arc::new(AtomicUsize::new(0));
    let c = Arc::clone(&calls);
    let policy = DownloadPolicy {
        lookup: Some(Arc::new(move |name: &str| {
            assert_eq!(name, "rebind.test");
            // 1re résolution : le serveur local ; 2e (après la redirection) : une adresse privée.
            let ip: IpAddr = if c.fetch_add(1, Ordering::SeqCst) == 0 {
                "127.0.0.1".parse().unwrap()
            } else {
                "10.0.0.1".parse().unwrap()
            };
            Ok(vec![ip])
        })),
        ..test_policy()
    };
    let e = fetch(&format!("http://rebind.test:{}/start", srv.port), &policy).unwrap_err();
    assert_eq!(e.code, DownloadFailCode::Blocked, "{e:?}");
    assert!(e.message.contains("10.0.0.1"), "{}", e.message);
    assert_eq!(calls.load(Ordering::SeqCst), 2, "une résolution par saut");
    assert_eq!(
        srv.requests(),
        1,
        "seule la première adresse a été contactée"
    );
    srv.assert_clean_headers();

    // Résolution stable vers le serveur local : la redirection est suivie ;
    // l'en-tête Host porte le nom, la connexion vise l'adresse vérifiée.
    let stable = DownloadPolicy {
        lookup: Some(Arc::new(|_: &str| {
            Ok(vec!["127.0.0.1".parse::<IpAddr>().unwrap()])
        })),
        ..test_policy()
    };
    let srv2 = serve(|path| {
        if path == "/start" {
            redirect("/img.png")
        } else {
            ok(png(300))
        }
    });
    assert_eq!(
        fetch(&format!("http://stable.test:{}/start", srv2.port), &stable)
            .unwrap()
            .len(),
        300
    );
    srv2.assert_clean_headers();
    let host = format!("\r\nhost: stable.test:{}\r\n", srv2.port);
    let heads = srv2.heads.lock().unwrap();
    assert_eq!(heads.len(), 2);
    assert!(
        heads.iter().all(|h| h.to_ascii_lowercase().contains(&host)),
        "{heads:?}"
    );
}

#[test]
fn size_cap_stops_reading_even_without_or_with_a_lying_length() {
    let srv = serve(|p| match p {
        // Taille annoncée au-delà du plafond : refus avant lecture.
        "/announced" => ok(png(5000)),
        // Pas de Content-Length (fin à la fermeture) : arrêt dès le dépassement.
        "/unannounced" => Reply::Http {
            status: 200,
            headers: vec![],
            body: png(5000),
            length: false,
        },
        // Content-Length qui ment (plus grand que le plafond, corps plus court) : refus.
        "/lying" => Reply::Http {
            status: 200,
            headers: vec![("Content-Length", "999999999999".into())],
            body: png(100),
            length: false,
        },
        // Corps « chunked » (sans taille) de 20 × 4000 octets : arrêt au plafond.
        "/chunked" => Reply::Chunked {
            size: 4000,
            count: 20,
        },
        "/chunked-small" => Reply::Chunked {
            size: 300,
            count: 2,
        },
        _ => ok(png(500)),
    });
    let p = DownloadPolicy {
        max_bytes: 10_000,
        ..test_policy()
    };
    let small = DownloadPolicy {
        max_bytes: 1000,
        ..test_policy()
    };
    assert_eq!(
        code(&srv.url("/announced"), &small),
        DownloadFailCode::TooLarge
    );
    assert_eq!(
        code(&srv.url("/unannounced"), &small),
        DownloadFailCode::TooLarge
    );
    assert_eq!(code(&srv.url("/lying"), &small), DownloadFailCode::TooLarge);
    assert_eq!(code(&srv.url("/chunked"), &p), DownloadFailCode::TooLarge);
    assert_eq!(fetch(&srv.url("/chunked-small"), &p).unwrap().len(), 600);
    assert_eq!(fetch(&srv.url("/small"), &small).unwrap().len(), 500);
    srv.assert_clean_headers();
}

#[test]
fn content_must_be_a_known_image_whatever_its_declared_type() {
    let srv = serve(|p| match p {
        "/html" => Reply::Http {
            status: 200,
            headers: vec![("Content-Type", "image/png".into())],
            body: b"<html>pas une image</html>".to_vec(),
            length: true,
        },
        "/svg" => Reply::Http {
            status: 200,
            headers: vec![("Content-Type", "image/svg+xml".into())],
            body: br#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#
                .to_vec(),
            length: true,
        },
        "/empty" => Reply::Http {
            status: 200,
            headers: vec![],
            body: vec![],
            length: true,
        },
        // Mauvais type annoncé, vraie image : acceptée (la signature fait foi).
        _ => Reply::Http {
            status: 200,
            headers: vec![("Content-Type", "text/plain".into())],
            body: png(300),
            length: true,
        },
    });
    let p = test_policy();
    assert_eq!(code(&srv.url("/html"), &p), DownloadFailCode::NotImage);
    assert_eq!(code(&srv.url("/svg"), &p), DownloadFailCode::NotImage);
    assert_eq!(code(&srv.url("/empty"), &p), DownloadFailCode::NotImage);
    assert_eq!(fetch(&srv.url("/mislabelled"), &p).unwrap().len(), 300);
    srv.assert_clean_headers();
}

#[test]
fn stalled_or_dripping_server_hits_the_total_timeout() {
    let srv = serve(|p| match p {
        "/drip" => Reply::Drip {
            every: Duration::from_millis(50),
        },
        _ => Reply::Stall(Duration::from_secs(10)),
    });
    let p = DownloadPolicy {
        total_timeout: Duration::from_millis(800),
        ..test_policy()
    };
    for path in ["/lent.png", "/drip"] {
        let start = Instant::now();
        let e = fetch(&srv.url(path), &p).unwrap_err();
        assert_eq!(e.code, DownloadFailCode::Timeout, "{path} : {e:?}");
        let took = start.elapsed();
        assert!(
            took >= Duration::from_millis(700) && took < Duration::from_secs(5),
            "{path} : délai non respecté ({took:?})"
        );
    }
}

// ------------------------------------------------------------ bout en bout

fn discard() -> Discard {
    Arc::new(|p: &Path| std::fs::remove_file(p))
}

struct NoOpener;
impl note_app_lib::attachments::Opener for NoOpener {
    fn open(&self, _: &Path) -> Result<(), String> {
        Ok(())
    }
    fn reveal(&self, _: &Path) -> Result<(), String> {
        Ok(())
    }
}

struct Env {
    tmp: tempfile::TempDir,
    core: Arc<AppCore>,
    ws: Uuid,
    page: Uuid,
    /// Tenu jusqu'à la fin du test (déclaré en dernier : lâché en dernier).
    _permits: std::sync::MutexGuard<'static, ()>,
}

/// Les jetons de téléchargement (`download::PERMITS`, 4 au plus) sont communs
/// au process : deux tests `download_images` en parallèle se les disputent, et
/// les décomptes de requêtes de l'un (`change_during_download` : requêtes
/// « en vol » relevées avant la bascule) dépendraient du rythme de l'autre.
/// Ces tests passent donc un par un.
static PERMITS_OWNER: Mutex<()> = Mutex::new(());

fn env() -> Env {
    let permits = PERMITS_OWNER.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let core = Arc::new(AppCore::new(tmp.path().join("config"), Arc::new(NoopSink)));
    core.set_discard(discard());
    core.set_download_policy(test_policy());
    let ws = core
        .create_workspace(&tmp.path().join("WS").to_string_lossy(), "WS")
        .unwrap();
    core.set_active_workspace(ws.id).unwrap();
    let page = core.create_page(ws.id, None, "P").unwrap().meta.id;
    Env {
        tmp,
        core,
        ws: ws.id,
        page,
        _permits: permits,
    }
}

#[test]
fn download_images_writes_pasted_images_with_undo_tokens() {
    let Env {
        tmp,
        core,
        ws,
        page,
        _permits,
    } = env();
    let srv = serve(|p| match p {
        "/a.png" => ok(png(400)),
        "/b.png" => ok(png(500)),
        _ => Reply::Http {
            status: 200,
            headers: vec![],
            body: b"<html>".to_vec(),
            length: true,
        },
    });
    let urls = vec![
        srv.url("/a.png"),
        srv.url("/page.html"),
        "ftp://example.com/x.png".to_string(),
        srv.url("/b.png"),
    ];
    let out = core.download_images(ws, page, &urls).unwrap();
    assert_eq!(out.len(), 4);
    assert_eq!(
        out.iter().map(|r| r.url.clone()).collect::<Vec<_>>(),
        urls,
        "ordre de la demande"
    );
    let a = out[0].pasted.as_ref().expect("a.png écrite");
    let b = out[3].pasted.as_ref().expect("b.png écrite");
    assert!(
        a.name.starts_with("Image collée ") && a.name.ends_with(".png"),
        "{}",
        a.name
    );
    assert!(a.link.starts_with("![") && a.undo_token.is_some());
    assert_ne!(a.name, b.name, "noms distincts (suffixe en cas de doublon)");
    assert_eq!(
        out[1].failure.as_ref().unwrap().code,
        DownloadFailCode::NotImage
    );
    assert!(out[1].pasted.is_none());
    assert_eq!(
        out[2].failure.as_ref().unwrap().code,
        DownloadFailCode::InvalidUrl
    );
    let root = tmp.path().join("WS");
    assert_eq!(std::fs::read(root.join(&a.name)).unwrap().len(), 400);
    // Même annulation qu'un collage : fichier mis de côté puis remis.
    let undone = core.undo_paste(ws, &[a.undo_token.unwrap()]).unwrap();
    assert_eq!(undone.done, vec![a.undo_token.unwrap()]);
    assert!(!root.join(&a.name).exists());
    let redone = core.redo_paste(ws, &[a.undo_token.unwrap()]).unwrap();
    assert_eq!(redone.done, vec![a.undo_token.unwrap()]);
    assert!(root.join(&a.name).exists());
    srv.assert_clean_headers();

    // Erreurs globales, avant tout téléchargement.
    let before = srv.requests();
    let e = core
        .download_images(Uuid::new_v4(), page, &urls)
        .unwrap_err();
    assert_eq!(e.kind, ErrorKind::WorkspaceChanged);
    let e = core.download_images(ws, Uuid::new_v4(), &urls).unwrap_err();
    assert_eq!(e.kind, ErrorKind::NotFound);
    let many = vec![srv.url("/a.png"); 51];
    assert_eq!(
        core.download_images(ws, page, &many).unwrap_err().kind,
        ErrorKind::InvalidInput
    );
    assert_eq!(
        srv.requests(),
        before,
        "aucun réseau sur une erreur globale"
    );
}

/// Porte que le serveur attend avant de répondre ; le test l'ouvre.
#[derive(Default)]
struct Gate {
    open: Mutex<bool>,
    cv: Condvar,
    arrived: AtomicUsize,
}

impl Gate {
    fn wait(&self) {
        self.arrived.fetch_add(1, Ordering::SeqCst);
        let mut open = self.open.lock().unwrap();
        while !*open {
            open = self.cv.wait(open).unwrap();
        }
    }

    fn release(&self) {
        *self.open.lock().unwrap() = true;
        self.cv.notify_all();
    }

    fn wait_arrivals(&self, n: usize) {
        let start = Instant::now();
        while self.arrived.load(Ordering::SeqCst) < n {
            assert!(
                start.elapsed() < Duration::from_secs(10),
                "requêtes attendues non reçues"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// Lance `download_images` sur 8 adresses bloquées par une porte, applique
/// `change` une fois au moins une requête arrivée, ouvre la porte.
fn change_during_download(change: impl FnOnce(&Env)) -> (Vec<DownloadedImage>, usize, usize, Env) {
    let env = env();
    let gate = Arc::new(Gate::default());
    let g = Arc::clone(&gate);
    let srv = serve(move |_| {
        g.wait();
        ok(png(300))
    });
    let urls: Vec<String> = (0..8).map(|i| srv.url(&format!("/{i}.png"))).collect();
    let core = Arc::clone(&env.core);
    let (ws, page) = (env.ws, env.page);
    let run = std::thread::spawn(move || core.download_images(ws, page, &urls).unwrap());
    gate.wait_arrivals(1);
    // Laisse les autres fils atteindre le serveur (au plus 4 en même temps).
    std::thread::sleep(Duration::from_millis(200));
    let in_flight = srv.requests();
    change(&env);
    gate.release();
    let out = run.join().unwrap();
    (out, in_flight, srv.requests(), env)
}

#[test]
fn deleting_the_page_during_download_cancels_the_rest() {
    let (out, in_flight, total, env) = change_during_download(|e| {
        e.core.delete_page(e.ws, e.page).unwrap();
    });
    assert_eq!(out.len(), 8);
    assert!(
        in_flight <= 4,
        "au plus 4 téléchargements simultanés ({in_flight})"
    );
    assert_eq!(total, in_flight, "aucune requête après la suppression");
    for r in &out {
        let f = r
            .failure
            .as_ref()
            .unwrap_or_else(|| panic!("{} écrite malgré la page supprimée", r.url));
        assert_eq!(f.code, DownloadFailCode::Cancelled, "{}: {f:?}", r.url);
        assert!(r.pasted.is_none());
    }
    // Aucun fichier écrit dans le workspace.
    let pngs = walk_pngs(&env.tmp.path().join("WS"));
    assert!(pngs.is_empty(), "{pngs:?}");
}

#[test]
fn switching_workspace_during_download_cancels_the_rest() {
    let (out, in_flight, total, env) = change_during_download(|e| {
        let other = e
            .core
            .create_workspace(&e.tmp.path().join("WS2").to_string_lossy(), "WS2")
            .unwrap();
        e.core.set_active_workspace(other.id).unwrap();
    });
    assert_eq!(out.len(), 8);
    assert_eq!(total, in_flight, "aucune requête après la bascule");
    for r in &out {
        let f = r
            .failure
            .as_ref()
            .unwrap_or_else(|| panic!("{} écrite malgré la bascule", r.url));
        assert_eq!(f.code, DownloadFailCode::Cancelled, "{}: {f:?}", r.url);
    }
    assert!(walk_pngs(&env.tmp.path().join("WS")).is_empty());
    assert!(walk_pngs(&env.tmp.path().join("WS2")).is_empty());
}

fn walk_pngs(dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else {
        return out;
    };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            if p.file_name().is_some_and(|n| n != ".note") {
                out.extend(walk_pngs(&p));
            }
        } else if p.extension().is_some_and(|x| x == "png") {
            out.push(p.to_string_lossy().into_owned());
        }
    }
    out
}

#[test]
fn command_deadline_abandons_the_remaining_urls() {
    let env = env();
    env.core.set_download_policy(DownloadPolicy {
        command_timeout: Duration::from_millis(600),
        ..test_policy()
    });
    let srv = serve(|_| {
        std::thread::sleep(Duration::from_millis(400));
        ok(png(300))
    });
    let urls: Vec<String> = (0..12).map(|i| srv.url(&format!("/{i}.png"))).collect();
    let start = Instant::now();
    let out = env.core.download_images(env.ws, env.page, &urls).unwrap();
    assert!(
        start.elapsed() < Duration::from_secs(5),
        "{:?}",
        start.elapsed()
    );
    let timeouts = out
        .iter()
        .filter(|r| {
            r.failure
                .as_ref()
                .is_some_and(|f| f.code == DownloadFailCode::Timeout)
        })
        .count();
    assert!(timeouts > 0, "aucune adresse abandonnée : {out:?}");
    assert!(
        srv.requests() < urls.len(),
        "adresses abandonnées sans réseau ({} requêtes)",
        srv.requests()
    );
}

#[test]
fn download_images_command_is_served_over_ipc() {
    // Pas d'`env()` ici : jetons de téléchargement réservés à la main (voir `PERMITS_OWNER`).
    let _permits = PERMITS_OWNER.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let app = mock_builder()
        .invoke_handler(note_app_lib::invoke_handler(
            note_app_lib::specta_builder::<MockRuntime>().invoke_handler(),
        ))
        .build(mock_context(noop_assets()))
        .unwrap();
    let core = Arc::new(AppCore::new(tmp.path().join("config"), Arc::new(NoopSink)));
    core.set_discard(discard());
    core.set_download_policy(test_policy());
    let picker: FolderPicker = Arc::new(|| None);
    app.manage(AppState::new(
        Arc::clone(&core),
        picker,
        Arc::new(NoOpener),
        Arc::new(recording_runner(&tmp.path().join("exec")).0),
    ));
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let ws = core
        .create_workspace(&tmp.path().join("WS").to_string_lossy(), "WS")
        .unwrap();
    core.set_active_workspace(ws.id).unwrap();
    let page = core.create_page(ws.id, None, "P").unwrap();
    let srv = serve(|_| ok(png(64)));
    let res = tauri::test::get_ipc_response(
        &webview,
        InvokeRequest {
            cmd: "download_images".into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "http://tauri.localhost".parse().unwrap(),
            body: InvokeBody::Json(json!({
                "expectedWorkspaceId": ws.id,
                "pageId": page.meta.id,
                "urls": [srv.url("/a.png"), "http://127.0.0.1:1/nope.png#frag", "https://user@example.com/x.png"],
            })),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
    .map(|b| b.deserialize::<Value>().unwrap())
    .unwrap();
    let list = res.as_array().unwrap();
    assert_eq!(list.len(), 3);
    assert!(
        list[0]["pasted"]["link"]
            .as_str()
            .unwrap()
            .starts_with("![Image collée ")
    );
    assert!(list[0]["pasted"]["undoToken"].is_string());
    assert!(list[0]["failure"].is_null());
    assert_eq!(list[1]["failure"]["code"], "network");
    assert_eq!(list[2]["failure"]["code"], "invalidUrl");
    srv.assert_clean_headers();
}
