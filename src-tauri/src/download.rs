//! Téléchargement des images web d'un collage (décisions du 27/11/2026,
//! section 8, `docs/decisions-2026-11-27.md`) : une sélection web
//! collée contient des `<img src="https://…">` qui ne sont qu'une adresse ;
//! après confirmation (front), l'image est téléchargée **par Rust** (pas
//! d'élargissement de la CSP de la WebView) puis écrite comme une image
//! collée (`import_bytes` : nom horodaté, jeton d'annulation).
//!
//! Règles (requête forgée par une page web : la cible n'est pas de confiance) :
//! - schémas `http` / `https` seulement, aucun identifiant dans l'adresse,
//!   au plus [`MAX_URL_LEN`] octets ;
//! - résolution DNS faite ici, **toutes** les adresses doivent être publiques
//!   ([`is_public_ip`]) : refus du bouclage, des réseaux privés, link-local,
//!   CGNAT, multicast, adresses non spécifiées ou réservées, en IPv4 comme en
//!   IPv6 (toute la plage `::/8`, adresses IPv4 encapsulées comprises) ;
//! - connexion vers les adresses vérifiées seulement ([`PinnedResolver`] :
//!   ureq ne refait pas de résolution, pas de « DNS rebinding ») ;
//! - redirections suivies ici, au plus [`MAX_REDIRECTS`], chaque saut contrôlé
//!   comme la première adresse (nouvelle résolution comprise) ; https → http
//!   refusé ;
//! - aucun proxy (il résoudrait lui-même les noms, hors contrôle), aucun
//!   cookie, `User-Agent` générique ;
//! - délais : 10 s pour la connexion, 30 s par adresse (redirections et
//!   lecture comprises), [`COMMAND_TIMEOUT`] pour toute la commande ;
//! - lecture plafonnée à 256 Mo ([`MAX_PASTE_BYTES`]), arrêtée dès le
//!   dépassement (même si `Content-Length` ment ou manque) ; signature
//!   d'image vérifiée dès les premiers octets ([`sniff_image`]), puis à
//!   nouveau par note-core ;
//! - au plus [`MAX_CONCURRENT_DOWNLOADS`] téléchargements à la fois dans toute
//!   l'application ; aucun verrou du store ni `with_active` tenu pendant le
//!   réseau.
//!
//! **Mémoire** : l'image est gardée en mémoire jusqu'à son écriture (le jeton
//! de [`download_permit`] couvre téléchargement ET écriture : au plus
//! [`MAX_CONCURRENT_DOWNLOADS`] tampons vivants). Avec `Content-Length`, le
//! tampon est réservé d'emblée à `min(taille annoncée, 256 Mo)` (pas de
//! réallocation) : 256 Mo au plus par téléchargement, même pour une taille
//! annoncée mensongère. Sans `Content-Length`, il double à chaque manque, borné
//! au plafond : pendant la dernière réallocation (128 → 256 Mo) l'ancien et le
//! nouveau coexistent, **384 Mo au plus**. Pic réel : 4 × 384 Mo ≈ 1,5 Go
//! dans le pire cas (quatre images de 256 Mo sans taille annoncée), 1 Go avec
//! tailles annoncées.

use std::fmt;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex, mpsc};
use std::time::{Duration, Instant};

use note_core::paste::{MAX_PASTE_BYTES, sniff_image};
use ureq::Agent;
use ureq::config::Config;
use ureq::http::Uri;
use ureq::tls::{RootCerts, TlsConfig};
use ureq::unversioned::resolver::{ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{DefaultConnector, NextTimeout};
use url::{Host, Url};

use crate::dto::{DownloadFailCode as Code, DownloadFailure};

/// Adresses au plus par appel de `downloadImages`.
pub const MAX_DOWNLOAD_URLS: usize = 50;
/// Longueur maximale d'une adresse (octets).
pub const MAX_URL_LEN: usize = 8 * 1024;
/// Téléchargements simultanés au plus, toutes commandes confondues.
pub const MAX_CONCURRENT_DOWNLOADS: usize = 4;
/// Redirections suivies au plus.
pub const MAX_REDIRECTS: u32 = 3;
/// Durée maximale d'une commande `downloadImages` : les adresses pas encore
/// commencées au-delà sont abandonnées (`timeout`).
pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
/// Octets lus avant de vérifier la signature (AVIF : marques jusqu'à 256 octets).
const SNIFF_PREFIX: usize = 256;
/// Réserve initiale sans `Content-Length`.
const INITIAL_CAPACITY: usize = 64 * 1024;
/// `User-Agent` envoyé : générique, sans version ni donnée de la machine.
pub const USER_AGENT: &str = "Mozilla/5.0 (compatible; NoteApp)";

/// Résolution DNS de remplacement (**tests uniquement**).
#[cfg(any(test, feature = "test-hooks"))]
pub type Lookup = std::sync::Arc<dyn Fn(&str) -> std::io::Result<Vec<IpAddr>> + Send + Sync>;

/// Réglages d'un téléchargement. [`Default`] : valeurs de production.
#[derive(Clone)]
pub struct DownloadPolicy {
    pub connect_timeout: Duration,
    /// Budget d'une adresse, redirections et lecture comprises.
    pub total_timeout: Duration,
    /// Budget de toute la commande (voir [`COMMAND_TIMEOUT`]).
    pub command_timeout: Duration,
    pub max_bytes: u64,
    pub max_redirects: u32,
    /// **Tests uniquement** (feature `test-hooks`) : accepte aussi les
    /// adresses de bouclage (serveur HTTP local des tests).
    #[cfg(any(test, feature = "test-hooks"))]
    pub allow_loopback: bool,
    /// **Tests uniquement** (feature `test-hooks`) : remplace la résolution
    /// DNS du système (nom → adresses), pour simuler un domaine piégé.
    #[cfg(any(test, feature = "test-hooks"))]
    pub lookup: Option<Lookup>,
}

impl Default for DownloadPolicy {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(10),
            total_timeout: Duration::from_secs(30),
            command_timeout: COMMAND_TIMEOUT,
            max_bytes: MAX_PASTE_BYTES,
            max_redirects: MAX_REDIRECTS,
            #[cfg(any(test, feature = "test-hooks"))]
            allow_loopback: false,
            #[cfg(any(test, feature = "test-hooks"))]
            lookup: None,
        }
    }
}

impl fmt::Debug for DownloadPolicy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DownloadPolicy")
            .field("connect_timeout", &self.connect_timeout)
            .field("total_timeout", &self.total_timeout)
            .field("command_timeout", &self.command_timeout)
            .field("max_bytes", &self.max_bytes)
            .field("max_redirects", &self.max_redirects)
            .finish_non_exhaustive()
    }
}

impl DownloadPolicy {
    fn loopback_allowed(&self) -> bool {
        #[cfg(any(test, feature = "test-hooks"))]
        {
            self.allow_loopback
        }
        #[cfg(not(any(test, feature = "test-hooks")))]
        {
            false
        }
    }
}

fn fail(code: Code, message: impl Into<String>) -> DownloadFailure {
    DownloadFailure::new(code, message)
}

/// Échec « annulé » (bascule, fermeture, page supprimée…).
pub fn cancelled(why: impl Into<String>) -> DownloadFailure {
    fail(Code::Cancelled, why)
}

// ------------------------------------------------------------- règles pures

/// Adresse analysée et acceptée : `http`/`https`, hôte présent, sans
/// identifiants, au plus [`MAX_URL_LEN`] octets ; fragment retiré (jamais envoyé).
pub fn check_url(raw: &str) -> Result<Url, DownloadFailure> {
    if raw.len() > MAX_URL_LEN {
        return Err(fail(
            Code::InvalidUrl,
            format!("adresse trop longue (au plus {} Kio)", MAX_URL_LEN / 1024),
        ));
    }
    let url = Url::parse(raw.trim())
        .map_err(|e| fail(Code::InvalidUrl, format!("adresse invalide : {e}")))?;
    check_parsed(url)
}

fn check_parsed(mut url: Url) -> Result<Url, DownloadFailure> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(fail(
            Code::InvalidUrl,
            format!(
                "schéma « {} » refusé (http ou https seulement)",
                url.scheme()
            ),
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(fail(Code::InvalidUrl, "adresse avec identifiants refusée"));
    }
    if url.host().is_none() {
        return Err(fail(Code::InvalidUrl, "adresse sans hôte"));
    }
    url.set_fragment(None);
    if url.as_str().len() > MAX_URL_LEN {
        return Err(fail(
            Code::InvalidUrl,
            format!("adresse trop longue (au plus {} Kio)", MAX_URL_LEN / 1024),
        ));
    }
    Ok(url)
}

/// `true` si l'adresse IPv4 est publique (ni « ce réseau » 0/8, ni privée
/// 10/8, 172.16/12, 192.168/16, ni CGNAT 100.64/10, ni bouclage 127/8, ni
/// link-local 169.254/16, ni 192.0.0/24, documentation 192.0.2/24,
/// 198.51.100/24, 203.0.113/24, relais 6to4 192.88.99/24, banc d'essai
/// 198.18/15, ni multicast 224/4, ni réservée 240/4 et diffusion).
pub fn is_public_v4(a: Ipv4Addr) -> bool {
    let [o0, o1, o2, _] = a.octets();
    !(o0 == 0
        || o0 == 10
        || o0 == 127
        || (o0 == 100 && (o1 & 0xC0) == 64)
        || (o0 == 169 && o1 == 254)
        || (o0 == 172 && (o1 & 0xF0) == 16)
        || (o0 == 192 && o1 == 168)
        || (o0 == 192 && o1 == 0 && (o2 == 0 || o2 == 2))
        || (o0 == 192 && o1 == 88 && o2 == 99)
        || (o0 == 198 && (o1 & 0xFE) == 18)
        || (o0 == 198 && o1 == 51 && o2 == 100)
        || (o0 == 203 && o1 == 0 && o2 == 113)
        || o0 >= 224)
}

/// Adresse IPv4 portée par une adresse IPv6 routable qui la traduit : NAT64
/// `64:ff9b::/96`, 6to4 `2002::/16` (les formes `::/8`, mappées ou
/// « compatibles », sont refusées d'office par [`is_public_v6`]).
pub fn embedded_v4(a: Ipv6Addr) -> Option<Ipv4Addr> {
    let s = a.segments();
    let v4 = |hi: u16, lo: u16| Ipv4Addr::new((hi >> 8) as u8, hi as u8, (lo >> 8) as u8, lo as u8);
    if s[0] == 0x64 && s[1] == 0xFF9B && s[2..6] == [0; 4] {
        return Some(v4(s[6], s[7]));
    }
    if s[0] == 0x2002 {
        return Some(v4(s[1], s[2]));
    }
    None
}

/// `true` si l'adresse IPv6 est publique : NAT64 et 6to4 jugées sur l'IPv4
/// qu'elles portent ; refus de toute la plage `::/8` (non spécifiée,
/// bouclage, IPv4 mappées ou « compatibles », traductions), link-local
/// `fe80::/10`, site-local `fec0::/10`, unique-local `fc00::/7`, multicast
/// `ff00::/8`, documentation `2001:db8::/32` et `3fff::/20`, Teredo
/// `2001::/32`, banc d'essai `2001:2::/48`, rebut `100::/64`, NAT64 local
/// `64:ff9b:1::/48`.
pub fn is_public_v6(a: Ipv6Addr) -> bool {
    if let Some(v4) = embedded_v4(a) {
        return is_public_v4(v4);
    }
    let s = a.segments();
    !((s[0] & 0xFF00) == 0
        || (s[0] & 0xFFC0) == 0xFE80
        || (s[0] & 0xFFC0) == 0xFEC0
        || (s[0] & 0xFE00) == 0xFC00
        || (s[0] & 0xFF00) == 0xFF00
        || (s[0] == 0x2001 && s[1] == 0x0DB8)
        || (s[0] == 0x3FFF && (s[1] & 0xF000) == 0)
        || (s[0] == 0x2001 && s[1] == 0)
        || (s[0] == 0x2001 && s[1] == 2 && s[2] == 0)
        || (s[0] == 0x0100 && s[1..4] == [0; 3])
        || (s[0] == 0x64 && s[1] == 0xFF9B && s[2] == 1))
}

/// `true` si l'adresse est publique (voir [`is_public_v4`], [`is_public_v6`]).
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => is_public_v4(a),
        IpAddr::V6(a) => is_public_v6(a),
    }
}

fn is_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => a.is_loopback(),
        IpAddr::V6(a) => a.is_loopback() || a.to_ipv4_mapped().is_some_and(|v| v.is_loopback()),
    }
}

/// Adresse autorisée comme cible de connexion.
pub fn ip_allowed(ip: IpAddr, policy: &DownloadPolicy) -> bool {
    is_public_ip(ip) || (policy.loopback_allowed() && is_loopback(ip))
}

/// Destination d'une redirection depuis `current` : `Location` relative ou
/// absolue, au plus [`MAX_URL_LEN`] octets, mêmes règles que la première
/// adresse ([`check_url`]) ; https → http refusé (`blocked`).
pub fn redirect_target(current: &Url, location: &str) -> Result<Url, DownloadFailure> {
    if location.len() > MAX_URL_LEN {
        return Err(fail(
            Code::InvalidUrl,
            format!(
                "redirection trop longue (au plus {} Kio)",
                MAX_URL_LEN / 1024
            ),
        ));
    }
    let next = current
        .join(location)
        .map_err(|e| fail(Code::InvalidUrl, format!("redirection invalide : {e}")))?;
    let next = check_parsed(next)?;
    if current.scheme() == "https" && next.scheme() == "http" {
        return Err(fail(
            Code::Blocked,
            "redirection de https vers http refusée",
        ));
    }
    Ok(next)
}

/// Redirection HTTP suivie.
fn is_redirect(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

// ------------------------------------------------------------ résolution

/// Résout l'hôte de `url` (dans le délai `timeout`) ; **toutes** les adresses
/// doivent être autorisées ([`ip_allowed`]), sinon refus.
fn resolve(
    url: &Url,
    policy: &DownloadPolicy,
    timeout: Duration,
) -> Result<Vec<IpAddr>, DownloadFailure> {
    let host = url.host_str().unwrap_or_default().to_owned();
    let ips: Vec<IpAddr> = match url.host() {
        Some(Host::Ipv4(a)) => vec![IpAddr::V4(a)],
        Some(Host::Ipv6(a)) => vec![IpAddr::V6(a)],
        Some(Host::Domain(d)) => lookup(d, timeout, policy)?,
        None => return Err(fail(Code::InvalidUrl, "adresse sans hôte")),
    };
    if ips.is_empty() {
        return Err(fail(Code::Unresolved, format!("« {host} » introuvable")));
    }
    if let Some(bad) = ips.iter().find(|ip| !ip_allowed(**ip, policy)) {
        return Err(fail(
            Code::Blocked,
            format!("« {host} » désigne une adresse non publique ({bad}) : téléchargement refusé"),
        ));
    }
    Ok(ips)
}

/// Résolution DNS système, abandonnée après `timeout` (le fil de résolution
/// finit seul).
fn lookup(
    domain: &str,
    timeout: Duration,
    policy: &DownloadPolicy,
) -> Result<Vec<IpAddr>, DownloadFailure> {
    #[cfg(any(test, feature = "test-hooks"))]
    if let Some(hook) = &policy.lookup {
        return hook(domain)
            .map_err(|e| fail(Code::Unresolved, format!("« {domain} » introuvable : {e}")));
    }
    let _ = policy;
    let (tx, rx) = mpsc::sync_channel(1);
    let name = format!("{domain}:0");
    std::thread::Builder::new()
        .name("note-dns".into())
        .spawn(move || {
            let _ = tx.send(
                name.to_socket_addrs()
                    .map(|it| it.map(|a| a.ip()).collect::<Vec<_>>()),
            );
        })
        .map_err(|e| fail(Code::Network, format!("résolution impossible : {e}")))?;
    match rx.recv_timeout(timeout) {
        Ok(Ok(ips)) => Ok(ips),
        Ok(Err(e)) => Err(fail(
            Code::Unresolved,
            format!("« {domain} » introuvable : {e}"),
        )),
        Err(_) => Err(fail(
            Code::Timeout,
            format!("« {domain} » : délai de résolution dépassé"),
        )),
    }
}

/// Résolveur ureq qui ne résout rien : il rend les adresses déjà vérifiées
/// pour l'hôte attendu (connexion à l'adresse contrôlée, pas de second DNS) ;
/// tout autre hôte est refusé.
#[derive(Debug)]
pub struct PinnedResolver {
    host: String,
    addrs: Vec<IpAddr>,
}

impl PinnedResolver {
    pub fn new(host: &str, addrs: Vec<IpAddr>) -> Self {
        Self {
            host: bare_host(host),
            addrs,
        }
    }
}

fn bare_host(h: &str) -> String {
    h.trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase()
}

impl Resolver for PinnedResolver {
    fn resolve(
        &self,
        uri: &Uri,
        _config: &Config,
        _timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        if uri.host().map(bare_host).as_deref() != Some(self.host.as_str()) {
            return Err(ureq::Error::HostNotFound);
        }
        let port = uri
            .port_u16()
            .unwrap_or(if uri.scheme_str() == Some("https") {
                443
            } else {
                80
            });
        let mut out = self.empty();
        for ip in self.addrs.iter().take(16) {
            out.push(SocketAddr::new(*ip, port));
        }
        if out.is_empty() {
            Err(ureq::Error::HostNotFound)
        } else {
            Ok(out)
        }
    }
}

// ----------------------------------------------------------- téléchargement

fn agent(policy: &DownloadPolicy, url: &Url, addrs: Vec<IpAddr>) -> Agent {
    let config = Agent::config_builder()
        // Pas de proxy : il résoudrait lui-même les noms (adresse non contrôlée).
        .proxy(None)
        // Redirections suivies par `fetch`, chaque saut contrôlé.
        .max_redirects(0)
        .http_status_as_error(false)
        .user_agent(USER_AGENT)
        .accept("image/avif,image/webp,image/png,image/jpeg,image/gif,image/bmp,image/*;q=0.8")
        .accept_encoding("identity")
        .timeout_connect(Some(policy.connect_timeout))
        .max_idle_connections(0)
        // Magasin de certificats du système, comme le navigateur qui affichait l'image.
        .tls_config(
            TlsConfig::builder()
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .build();
    let resolver = PinnedResolver::new(url.host_str().unwrap_or_default(), addrs);
    Agent::with_parts(config, DefaultConnector::new(), resolver)
}

fn is_timeout(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::TimedOut
        || e.get_ref()
            .and_then(|i| i.downcast_ref::<ureq::Error>())
            .is_some_and(|u| matches!(u, ureq::Error::Timeout(_)))
}

fn map_ureq(e: ureq::Error) -> DownloadFailure {
    match e {
        ureq::Error::Timeout(t) => fail(Code::Timeout, format!("délai dépassé ({t})")),
        ureq::Error::Io(io) if is_timeout(&io) => {
            fail(Code::Timeout, format!("délai dépassé : {io}"))
        }
        ureq::Error::BadUri(m) => fail(Code::InvalidUrl, format!("adresse invalide : {m}")),
        ureq::Error::HostNotFound => fail(Code::Unresolved, "hôte introuvable"),
        ureq::Error::TooManyRedirects => fail(Code::TooManyRedirects, "trop de redirections"),
        other => fail(Code::Network, format!("échec du téléchargement : {other}")),
    }
}

fn too_large(max: u64) -> DownloadFailure {
    fail(
        Code::TooLarge,
        format!("image trop volumineuse (au plus {} Mo)", max >> 20),
    )
}

fn not_image() -> DownloadFailure {
    fail(
        Code::NotImage,
        "le contenu n'est pas une image reconnue (PNG, JPEG, GIF, WebP, BMP, AVIF)",
    )
}

/// Lit le corps, au plus `max` octets (arrêt dès le dépassement), signature
/// d'image vérifiée dès les [`SNIFF_PREFIX`] premiers octets ; `cancel` levé :
/// arrêt au bloc suivant. Réserve : `min(announced, max)` si la taille est
/// annoncée, sinon doublement borné à `max` (voir la note « Mémoire » du module).
pub fn read_image_body(
    mut r: impl Read,
    max: u64,
    announced: Option<u64>,
    cancel: &AtomicBool,
) -> Result<Vec<u8>, DownloadFailure> {
    let max_len = usize::try_from(max).unwrap_or(usize::MAX);
    let initial = announced.map_or(INITIAL_CAPACITY.min(max_len), |n| {
        usize::try_from(n.min(max)).unwrap_or(max_len)
    });
    let mut data: Vec<u8> = Vec::with_capacity(initial);
    let mut buf = vec![0u8; 64 * 1024];
    let mut sniffed = false;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled(
                "téléchargement annulé (bascule ou fermeture du workspace)",
            ));
        }
        let n = match r.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) if is_timeout(&e) => {
                return Err(fail(Code::Timeout, format!("délai dépassé : {e}")));
            }
            Err(e) => return Err(fail(Code::Network, format!("lecture interrompue : {e}"))),
        };
        let need = data.len() + n;
        if need as u64 > max {
            return Err(too_large(max));
        }
        if need > data.capacity() {
            // Doublement borné au plafond (jamais au-delà de `max`).
            let target = data.capacity().saturating_mul(2).max(need).min(max_len);
            data.reserve_exact(target - data.len());
        }
        data.extend_from_slice(&buf[..n]);
        if !sniffed && data.len() >= SNIFF_PREFIX {
            if sniff_image(&data).is_none() {
                return Err(not_image());
            }
            sniffed = true;
        }
    }
    if data.is_empty() || (!sniffed && sniff_image(&data).is_none()) {
        return Err(not_image());
    }
    Ok(data)
}

/// Télécharge l'image de `raw` selon `policy` (voir l'en-tête du module).
/// Bloquant : à appeler hors du runtime async, sans verrou tenu.
pub fn fetch(raw: &str, policy: &DownloadPolicy) -> Result<Vec<u8>, DownloadFailure> {
    fetch_with(raw, policy, &AtomicBool::new(false), None)
}

/// [`fetch`] interruptible (`cancel`, vérifié avant chaque saut et à chaque
/// bloc lu) et borné par l'échéance de la commande `until`.
pub fn fetch_with(
    raw: &str,
    policy: &DownloadPolicy,
    cancel: &AtomicBool,
    until: Option<Instant>,
) -> Result<Vec<u8>, DownloadFailure> {
    let own = Instant::now() + policy.total_timeout;
    let deadline = until.map_or(own, |u| u.min(own));
    let mut url = check_url(raw)?;
    let mut redirects = 0;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled(
                "téléchargement annulé (bascule ou fermeture du workspace)",
            ));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(fail(Code::Timeout, "délai dépassé"));
        }
        let addrs = resolve(&url, policy, remaining.min(policy.connect_timeout))?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        let response = agent(policy, &url, addrs)
            .get(url.as_str())
            .config()
            .timeout_global(Some(remaining.max(Duration::from_millis(1))))
            .build()
            .call()
            .map_err(map_ureq)?;
        let status = response.status().as_u16();
        if is_redirect(status) {
            if redirects >= policy.max_redirects {
                return Err(fail(
                    Code::TooManyRedirects,
                    format!("plus de {} redirections", policy.max_redirects),
                ));
            }
            redirects += 1;
            let location = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| {
                    fail(
                        Code::HttpStatus,
                        format!("redirection {status} sans destination"),
                    )
                })?;
            url = redirect_target(&url, location)?;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(fail(Code::HttpStatus, format!("réponse HTTP {status}")));
        }
        let announced = response
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok());
        if announced.is_some_and(|n| n > policy.max_bytes) {
            return Err(too_large(policy.max_bytes));
        }
        return read_image_body(
            response.into_body().into_reader(),
            policy.max_bytes,
            announced,
            cancel,
        );
    }
}

// --------------------------------------------------------------- concurrence

/// Sémaphore de l'application : au plus [`MAX_CONCURRENT_DOWNLOADS`]
/// téléchargements (et leurs tampons) en cours.
struct Permits {
    used: Mutex<usize>,
    freed: Condvar,
}

static PERMITS: Permits = Permits {
    used: Mutex::new(0),
    freed: Condvar::new(),
};

/// Jeton de téléchargement (rendu quand il est lâché, panique comprise). À
/// garder jusqu'à la fin de l'écriture : il borne aussi la mémoire.
pub struct DownloadPermit(());

/// Attend un jeton de téléchargement (bloquant).
pub fn download_permit() -> DownloadPermit {
    let mut used = PERMITS.used.lock().unwrap_or_else(|e| e.into_inner());
    while *used >= MAX_CONCURRENT_DOWNLOADS {
        used = PERMITS.freed.wait(used).unwrap_or_else(|e| e.into_inner());
    }
    *used += 1;
    DownloadPermit(())
}

impl Drop for DownloadPermit {
    fn drop(&mut self) {
        let mut used = PERMITS.used.lock().unwrap_or_else(|e| e.into_inner());
        *used -= 1;
        PERMITS.freed.notify_one();
    }
}

/// Applique `f` à `0..n` sur au plus [`MAX_CONCURRENT_DOWNLOADS`] fils ;
/// résultats dans l'ordre des indices.
pub fn run_bounded<T: Send>(n: usize, f: impl Fn(usize) -> T + Sync) -> Vec<T> {
    let next = AtomicUsize::new(0);
    let out: Mutex<Vec<Option<T>>> = Mutex::new((0..n).map(|_| None).collect());
    std::thread::scope(|s| {
        for _ in 0..n.min(MAX_CONCURRENT_DOWNLOADS) {
            s.spawn(|| {
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= n {
                        break;
                    }
                    let r = f(i);
                    out.lock().unwrap_or_else(|e| e.into_inner())[i] = Some(r);
                }
            });
        }
    });
    out.into_inner()
        .unwrap_or_else(|e| e.into_inner())
        .into_iter()
        .map(|r| r.expect("résultat de chaque indice"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn public(s: &str) -> bool {
        is_public_ip(s.parse().unwrap())
    }

    #[test]
    fn ipv4_rules() {
        for ok in [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "100.63.255.255",
            "100.128.0.0",
            "172.15.255.255",
            "172.32.0.0",
            "198.17.0.1",
            "198.20.0.1",
            "223.255.255.255",
            "192.0.1.1",
            "169.253.0.1",
            "192.88.98.1",
            "192.88.100.1",
        ] {
            assert!(public(ok), "{ok} devrait être publique");
        }
        for bad in [
            "0.0.0.0",
            "0.1.2.3",
            "10.0.0.1",
            "127.0.0.1",
            "127.255.255.254",
            "100.64.0.1",
            "100.127.255.255",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "192.0.0.1",
            "192.0.2.1",
            "192.88.99.1",
            "198.18.0.1",
            "198.19.255.255",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "239.255.255.250",
            "240.0.0.1",
            "255.255.255.255",
        ] {
            assert!(!public(bad), "{bad} devrait être refusée");
        }
    }

    #[test]
    fn ipv6_rules() {
        for ok in [
            "2606:4700:4700::1111",
            "2a00:1450:4007:80f::200e",
            "64:ff9b::808:808",
            "2002:808:808::1",
            "3fff:1000::1",
            "2001:3::1",
            "2001:2:1::1",
        ] {
            assert!(public(ok), "{ok} devrait être publique");
        }
        for bad in [
            "::",
            "::1",
            // Toute la plage ::/8, même pour une IPv4 publique.
            "::ffff:8.8.8.8",
            "::8.8.8.8",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "::127.0.0.1",
            "::ffff:0:7f00:1",
            "ff:1::1",
            "64:ff9b::7f00:1",
            "64:ff9b::a00:1",
            "64:ff9b::c058:6301",
            "64:ff9b:1::1",
            "2002:7f00:1::1",
            "2002:c0a8:101::1",
            "fe80::1",
            "febf::1",
            "fec0::1",
            "fc00::1",
            "fd12:3456::1",
            "ff02::1",
            "ff05::2",
            "2001:db8::1",
            "3fff::1",
            "3fff:fff::1",
            "2001:0:4136:e378::1",
            "2001:2::1",
            "2001:2:0:ffff::1",
            "100::1",
        ] {
            assert!(!public(bad), "{bad} devrait être refusée");
        }
    }

    #[test]
    fn loopback_only_with_test_hook() {
        let prod = DownloadPolicy::default();
        let test = DownloadPolicy {
            allow_loopback: true,
            ..DownloadPolicy::default()
        };
        for ip in ["127.0.0.1", "::1", "::ffff:127.0.0.1"] {
            let ip: IpAddr = ip.parse().unwrap();
            assert!(!ip_allowed(ip, &prod));
            assert!(ip_allowed(ip, &test));
        }
        // Le crochet n'ouvre que le bouclage.
        for ip in [
            "10.0.0.1",
            "192.168.0.1",
            "169.254.169.254",
            "fe80::1",
            "0.0.0.0",
            "::",
        ] {
            assert!(!ip_allowed(ip.parse().unwrap(), &test), "{ip}");
        }
    }

    #[test]
    fn url_rules() {
        assert!(check_url("https://example.com/a.png").is_ok());
        assert!(check_url("http://example.com:8080/a.png").is_ok());
        assert_eq!(
            check_url("https://example.com/a.png#x").unwrap().as_str(),
            "https://example.com/a.png"
        );
        for bad in [
            "ftp://example.com/a.png",
            "file:///C:/a.png",
            "data:image/png;base64,AAAA",
            "javascript:alert(1)",
            "https://user:pw@example.com/a.png",
            "https://user@example.com/a.png",
            "pas une adresse",
            "noteatt://x/y",
        ] {
            assert_eq!(check_url(bad).unwrap_err().code, Code::InvalidUrl, "{bad}");
        }
        let long = format!("https://example.com/{}", "a".repeat(MAX_URL_LEN));
        let e = check_url(&long).unwrap_err();
        assert_eq!(e.code, Code::InvalidUrl);
        assert!(e.message.contains("trop longue"), "{}", e.message);
        let fits = format!("https://example.com/{}", "a".repeat(MAX_URL_LEN - 40));
        assert!(check_url(&fits).is_ok());
    }

    #[test]
    fn literal_and_local_hosts_are_blocked_before_any_connection() {
        let p = DownloadPolicy::default();
        for raw in [
            "http://127.0.0.1/a.png",
            "http://[::1]/a.png",
            "http://10.1.2.3/a.png",
            "http://169.254.169.254/latest",
            "http://[::ffff:7f00:1]/",
            "http://[::ffff:8.8.8.8]/",
            "http://0x7f000001/",
            "http://2130706433/",
            "http://localhost/a.png",
        ] {
            let e = fetch(raw, &p).unwrap_err();
            assert_eq!(e.code, Code::Blocked, "{raw} : {e:?}");
        }
    }

    fn hooked(map: &'static [(&'static str, &'static [&'static str])]) -> DownloadPolicy {
        DownloadPolicy {
            lookup: Some(std::sync::Arc::new(move |name: &str| {
                map.iter()
                    .find(|(n, _)| *n == name)
                    .map(|(_, ips)| ips.iter().map(|ip| ip.parse().unwrap()).collect())
                    .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "inconnu"))
            })),
            ..DownloadPolicy::default()
        }
    }

    #[test]
    fn one_private_address_among_several_blocks_the_name() {
        let p = hooked(&[
            ("mixte.test", &["93.184.216.34", "10.0.0.1"]),
            ("mixte6.test", &["2606:4700::1", "fd00::1"]),
            ("rien.test", &[]),
        ]);
        for raw in ["http://mixte.test/a.png", "https://mixte6.test/a.png"] {
            let e = fetch(raw, &p).unwrap_err();
            assert_eq!(e.code, Code::Blocked, "{raw} : {e:?}");
        }
        assert_eq!(
            fetch("http://rien.test/a.png", &p).unwrap_err().code,
            Code::Unresolved
        );
        assert_eq!(
            fetch("http://absent.test/a.png", &p).unwrap_err().code,
            Code::Unresolved
        );
    }

    fn pinned(r: &PinnedResolver, uri: &str) -> Result<Vec<SocketAddr>, ureq::Error> {
        let uri: Uri = uri.parse().unwrap();
        r.resolve(&uri, &Config::default(), NextTimeout::default())
            .map(|a| a.iter().copied().collect())
    }

    #[test]
    fn pinned_resolver_serves_only_the_checked_host() {
        let ip: IpAddr = "93.184.216.34".parse().unwrap();
        let r = PinnedResolver::new("Example.COM", vec![ip]);
        assert_eq!(
            pinned(&r, "https://example.com/a.png").unwrap(),
            vec![SocketAddr::new(ip, 443)]
        );
        assert_eq!(
            pinned(&r, "http://EXAMPLE.com:8080/a.png").unwrap(),
            vec![SocketAddr::new(ip, 8080)]
        );
        assert!(matches!(
            pinned(&r, "https://autre.example/a.png"),
            Err(ureq::Error::HostNotFound)
        ));
        assert!(matches!(
            pinned(&r, "https://example.com.evil.test/a.png"),
            Err(ureq::Error::HostNotFound)
        ));
        // IPv6 : hôte entre crochets dans l'adresse, comparé sans.
        let v6: IpAddr = "2606:4700::1111".parse().unwrap();
        let r6 = PinnedResolver::new("[2606:4700::1111]", vec![v6]);
        assert_eq!(
            pinned(&r6, "http://[2606:4700::1111]/a.png").unwrap(),
            vec![SocketAddr::new(v6, 80)]
        );
        assert_eq!(
            pinned(&r6, "https://[2606:4700::1111]:8443/a.png").unwrap(),
            vec![SocketAddr::new(v6, 8443)]
        );
        assert!(matches!(
            pinned(&r6, "http://[2606:4700::1]/a.png"),
            Err(ureq::Error::HostNotFound)
        ));
        assert!(matches!(
            pinned(&PinnedResolver::new("x.test", vec![]), "http://x.test/"),
            Err(ureq::Error::HostNotFound)
        ));
    }

    #[test]
    fn redirect_targets() {
        let https = Url::parse("https://a.example/img/x.png").unwrap();
        let http = Url::parse("http://a.example/img/x.png").unwrap();
        assert_eq!(
            redirect_target(&https, "y.png").unwrap().as_str(),
            "https://a.example/img/y.png"
        );
        assert_eq!(
            redirect_target(&https, "//cdn.example/z.png#f")
                .unwrap()
                .as_str(),
            "https://cdn.example/z.png"
        );
        assert_eq!(
            redirect_target(&http, "https://b.example/")
                .unwrap()
                .as_str(),
            "https://b.example/"
        );
        assert_eq!(
            redirect_target(&http, "http://b.example/")
                .unwrap()
                .as_str(),
            "http://b.example/"
        );
        // https → http : refusé, absolu ou relatif au schéma.
        assert_eq!(
            redirect_target(&https, "http://a.example/x.png")
                .unwrap_err()
                .code,
            Code::Blocked
        );
        for bad in [
            "ftp://a.example/x",
            "https://u:p@a.example/x",
            "file:///C:/x",
        ] {
            assert_eq!(
                redirect_target(&https, bad).unwrap_err().code,
                Code::InvalidUrl,
                "{bad}"
            );
        }
        let long = format!("/{}", "a".repeat(MAX_URL_LEN));
        assert_eq!(
            redirect_target(&https, &long).unwrap_err().code,
            Code::InvalidUrl
        );
    }

    #[test]
    fn redirect_statuses() {
        for s in [301, 302, 303, 307, 308] {
            assert!(is_redirect(s));
        }
        for s in [200, 204, 300, 304, 305, 400] {
            assert!(!is_redirect(s));
        }
    }

    fn png(len: usize) -> Vec<u8> {
        let mut v = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        v.resize(len, 7);
        v
    }

    #[test]
    fn body_reading_rules() {
        let no = AtomicBool::new(false);
        let png = png(1008);
        assert_eq!(read_image_body(&png[..], 2000, None, &no).unwrap(), png);
        assert_eq!(
            read_image_body(&png[..], 1007, None, &no).unwrap_err().code,
            Code::TooLarge
        );
        assert_eq!(
            read_image_body(&b"<html>"[..], 2000, None, &no)
                .unwrap_err()
                .code,
            Code::NotImage
        );
        assert_eq!(
            read_image_body(&b""[..], 2000, None, &no).unwrap_err().code,
            Code::NotImage
        );
        // Annulé : arrêt avant toute lecture.
        assert_eq!(
            read_image_body(&png[..], 2000, None, &AtomicBool::new(true))
                .unwrap_err()
                .code,
            Code::Cancelled
        );
        // HTML long : refusé dès les premiers octets, sans tout lire.
        struct Endless(usize);
        impl Read for Endless {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.0 += buf.len();
                assert!(self.0 < 1 << 20, "lecture non interrompue");
                buf.fill(b'<');
                Ok(buf.len())
            }
        }
        assert_eq!(
            read_image_body(Endless(0), u64::MAX, None, &no)
                .unwrap_err()
                .code,
            Code::NotImage
        );
    }

    /// Lecteur qui rend des blocs de 1000 octets d'une image PNG.
    struct Chunks(Vec<u8>, usize);
    impl Read for Chunks {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = (self.0.len() - self.1).min(1000).min(buf.len());
            buf[..n].copy_from_slice(&self.0[self.1..self.1 + n]);
            self.1 += n;
            Ok(n)
        }
    }

    #[test]
    fn buffer_reservation_is_bounded() {
        let no = AtomicBool::new(false);
        // Taille annoncée : réserve exacte, aucune réallocation.
        let data = read_image_body(Chunks(png(50_000), 0), 1 << 20, Some(50_000), &no).unwrap();
        assert_eq!(data.len(), 50_000);
        assert_eq!(data.capacity(), 50_000);
        // Taille annoncée mensongère (plus grande) : réserve bornée au plafond.
        let data = read_image_body(Chunks(png(500), 0), 100_000, Some(u64::MAX), &no).unwrap();
        assert!(data.capacity() <= 100_000, "{}", data.capacity());
        // Sans taille : doublement, jamais au-delà du plafond.
        let max = 300_000;
        let data = read_image_body(Chunks(png(max as usize), 0), max, None, &no).unwrap();
        assert_eq!(data.len(), max as usize);
        assert!(
            data.capacity() <= max as usize,
            "{} > {max}",
            data.capacity()
        );
    }

    #[test]
    fn bounded_runner_keeps_order_and_limit() {
        let live = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let out = run_bounded(20, |i| {
            let now = live.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(now, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(5));
            live.fetch_sub(1, Ordering::SeqCst);
            i * 2
        });
        assert_eq!(out, (0..20).map(|i| i * 2).collect::<Vec<_>>());
        assert!(peak.load(Ordering::SeqCst) <= MAX_CONCURRENT_DOWNLOADS);
    }
}
