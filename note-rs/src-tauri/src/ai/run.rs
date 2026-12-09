//! Exécution d'une requête : un processus `claude.exe` par requête (V1).
//!
//! Un fil superviseur par requête :
//!
//! - écrit le prompt sur l'entrée standard **puis la ferme** (fil d'écriture :
//!   un gros prompt ne bloque jamais la lecture) ;
//! - lit la sortie standard (fil lecteur), la découpe en lignes **sur les
//!   octets** (un caractère UTF-8 coupé entre deux lectures est recollé) et
//!   passe chaque ligne au [`StreamHandler`] (le protocole, `ai/protocol.rs`) ;
//! - garde la fin de la sortie d'erreur ([`Limits::stderr_tail_bytes`],
//!   caractères de contrôle retirés) pour le message d'erreur ;
//! - applique les délais (premier octet, silence, total), les plafonds (ligne,
//!   sortie totale) et refuse toute demande d'outil (`tool_use`, défense en
//!   profondeur : le CLI est lancé sans outils) ;
//! - sur arrêt (annulation, délai, plafond, refus) : tue **tout l'arbre** par
//!   le Job Object, puis supprime le dossier de travail temporaire.
//!
//! Le même superviseur pilote le [`crate::ai::testing::ScriptedBackend`] (aucun
//! processus) : délais, plafonds et refus d'outil s'y testent à l'identique.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime};

use uuid::Uuid;

use super::spawn::{self, Job, LaunchError};

/// Dossier des dossiers de travail : `%TEMP%\NoteApp-ai\<uuid>`.
pub const TEMP_DIR_NAME: &str = "NoteApp-ai";

/// Intervalle de [`StreamHandler::on_tick`] (regroupement des deltas).
pub const TICK: Duration = Duration::from_millis(30);

/// Délais et plafonds d'une requête.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// Délai avant le premier octet de la sortie standard.
    pub first_byte: Duration,
    /// Silence maximal entre deux lectures, une fois le premier octet reçu.
    pub silence: Duration,
    /// Durée totale maximale.
    pub total: Duration,
    /// Longueur maximale d'une ligne (octets, fin de ligne exclue).
    pub max_line_bytes: usize,
    /// Taille maximale de toute la sortie standard (octets).
    pub max_output_bytes: usize,
    /// Fin de la sortie d'erreur gardée (octets).
    pub stderr_tail_bytes: usize,
    /// Attente de la fin du processus après la fermeture de sa sortie.
    pub exit_grace: Duration,
}

impl Default for Limits {
    /// Plan 1.2 : premier octet 90 s, silence 60 s, total 5 min ; ligne 1 Mo
    /// (`protocol::MAX_LINE_BYTES`) ; sortie 16 Mo (`protocol::MAX_OUTPUT_BYTES` :
    /// une ligne de flux pèse ≈ 330 octets pour quelques caractères, 2 Mo
    /// couperaient une réponse vers 30 000 caractères) ; 4 Kio de fin de stderr.
    fn default() -> Self {
        Limits {
            first_byte: Duration::from_secs(90),
            silence: Duration::from_secs(60),
            total: Duration::from_secs(5 * 60),
            max_line_bytes: super::protocol::MAX_LINE_BYTES,
            max_output_bytes: super::protocol::MAX_OUTPUT_BYTES,
            stderr_tail_bytes: 4 * 1024,
            exit_grace: Duration::from_secs(5),
        }
    }
}

/// Délai dépassé.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TimeoutKind {
    FirstByte,
    Silence,
    Total,
}

/// Plafond dépassé.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TooLargeKind {
    /// Une ligne au-delà de [`Limits::max_line_bytes`].
    Line,
    /// Sortie au-delà de [`Limits::max_output_bytes`].
    Output,
    /// Réponse texte au-delà du plafond du protocole (décidé par le
    /// [`StreamHandler`]).
    Text,
}

/// Raison d'un arrêt avant la fin naturelle du processus.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StopReason {
    Cancelled,
    Timeout(TimeoutKind),
    TooLarge(TooLargeKind),
    /// Demande d'outil reçue (ne doit jamais arriver : aucun outil).
    ToolRefused,
    /// Arrêt demandé par le protocole (code d'erreur interne, sans texte).
    Protocol(&'static str),
}

/// Issue d'une requête.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Sortie standard fermée puis processus terminé (`code` : code de sortie,
    /// `None` s'il a fallu le tuer).
    Exited { code: Option<i32> },
    /// Arrêté par le superviseur (arbre tué).
    Stopped(StopReason),
}

/// Bilan d'une requête : **aucun texte** de la conversation (le protocole le
/// garde lui-même), seulement des tailles, des durées et la fin de stderr.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunReport {
    pub outcome: Outcome,
    pub duration: Duration,
    /// Délai du premier octet de la sortie standard.
    pub first_byte: Option<Duration>,
    /// Octets écrits sur l'entrée standard.
    pub stdin_bytes: usize,
    /// Octets lus sur la sortie standard.
    pub stdout_bytes: usize,
    /// Fin de la sortie d'erreur (contrôles retirés) : pour le message
    /// d'erreur affiché, **jamais** pour le journal.
    pub stderr_tail: String,
}

/// Suite donnée par le protocole après une ligne.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Flow {
    Continue,
    Stop(StopReason),
}

/// Consommateur des lignes de la sortie standard (le protocole NDJSON).
pub trait StreamHandler: Send + 'static {
    /// Une ligne non vide (sans fin de ligne).
    fn on_line(&mut self, line: &str) -> Flow;
    /// Appelé environ toutes les [`TICK`] tant que la requête court (vider un
    /// lot de deltas regroupés, par exemple).
    fn on_tick(&mut self) {}
}

/// Commande envoyée au superviseur.
pub(crate) enum Msg {
    Out(Vec<u8>),
    OutEof,
    Cancel,
}

/// Requête en cours : annulable depuis n'importe quel fil.
pub struct RunHandle {
    tx: Sender<Msg>,
    thread: Option<JoinHandle<()>>,
}

impl RunHandle {
    pub(crate) fn new(tx: Sender<Msg>, thread: JoinHandle<()>) -> Self {
        RunHandle { tx, thread: Some(thread) }
    }

    /// Demande l'arrêt (sans attendre) : l'arbre de processus est tué et la
    /// fonction de fin reçoit [`StopReason::Cancelled`] (sauf si la requête
    /// était déjà finie).
    pub fn cancel(&self) {
        let _ = self.tx.send(Msg::Cancel);
    }

    /// Le superviseur a fini (fonction de fin appelée).
    pub fn is_finished(&self) -> bool {
        self.thread.as_ref().is_none_or(|t| t.is_finished())
    }

    /// Attend la fin du superviseur (tests, arrêt de l'application).
    pub fn join(mut self) {
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Ce que le superviseur sait faire du processus (vrai ou simulé).
pub(crate) trait Proc: Send {
    /// Tue l'arbre (sans attendre).
    fn kill(&mut self);
    /// Attend la fin au plus `grace` ; `None` si toujours vivant.
    fn wait(&mut self, grace: Duration) -> Option<Option<i32>>;
    /// Fin de stderr.
    fn stderr_tail(&self) -> String;
    /// Nettoyage final (dossier temporaire).
    fn cleanup(&mut self) {}
}

// ------------------------------------------------------------------ lignes

/// Une ligne lue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawLine {
    Line(String),
    /// Ligne au-delà du plafond (taille vue au moment du dépassement).
    TooLong,
}

/// Découpe d'un flux d'octets en lignes (`\n` ou `\r\n`), décodage UTF-8 avec
/// remplacement sur la ligne complète, plafond de longueur.
#[derive(Debug)]
pub struct LineSplitter {
    buf: Vec<u8>,
    max: usize,
    overflow: bool,
}

impl LineSplitter {
    pub fn new(max: usize) -> Self {
        LineSplitter { buf: Vec::new(), max, overflow: false }
    }

    /// Consomme un morceau ; ajoute à `out` les lignes qu'il termine.
    pub fn feed(&mut self, mut chunk: &[u8], out: &mut VecDeque<RawLine>) {
        while let Some(i) = chunk.iter().position(|&b| b == b'\n') {
            self.append(&chunk[..i]);
            out.push_back(self.take());
            chunk = &chunk[i + 1..];
        }
        self.append(chunk);
    }

    /// Fin du flux : dernière ligne sans `\n`.
    pub fn finish(&mut self) -> Option<RawLine> {
        if self.buf.is_empty() && !self.overflow { None } else { Some(self.take()) }
    }

    fn append(&mut self, bytes: &[u8]) {
        if self.overflow {
            return;
        }
        // `\r` final retiré à la prise : compté dans le plafond (1 octet).
        if self.buf.len() + bytes.len() > self.max + 1 {
            self.overflow = true;
            self.buf = Vec::new();
        } else {
            self.buf.extend_from_slice(bytes);
        }
    }

    fn take(&mut self) -> RawLine {
        if std::mem::take(&mut self.overflow) {
            return RawLine::TooLong;
        }
        let mut b = std::mem::take(&mut self.buf);
        if b.last() == Some(&b'\r') {
            b.pop();
        }
        if b.len() > self.max {
            return RawLine::TooLong;
        }
        RawLine::Line(match String::from_utf8(b) {
            Ok(s) => s,
            Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
        })
    }
}

/// La ligne NDJSON demande un outil : bloc `tool_use` / `server_tool_use`
/// (message `assistant` complet ou début de bloc en flux). Lecture tolérante :
/// une ligne illisible n'est pas une demande d'outil.
pub fn is_tool_request(line: &str) -> bool {
    if !line.contains("tool_use") {
        return false;
    }
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { return false };
    let is_tool = |b: &serde_json::Value| {
        matches!(b.get("type").and_then(|t| t.as_str()), Some("tool_use" | "server_tool_use" | "mcp_tool_use"))
    };
    match v.get("type").and_then(|t| t.as_str()) {
        Some("assistant") => v
            .pointer("/message/content")
            .and_then(|c| c.as_array())
            .is_some_and(|blocks| blocks.iter().any(is_tool)),
        Some("stream_event") => v.pointer("/event/content_block").is_some_and(is_tool),
        _ => false,
    }
}

/// Fin de stderr : contrôles (hors saut de ligne) et séquences ANSI retirés.
pub fn clean_stderr(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes);
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // CSI : ESC [ … lettre finale.
            if chars.peek() == Some(&'[') {
                chars.next();
                for d in chars.by_ref() {
                    if ('@'..='~').contains(&d) {
                        break;
                    }
                }
            }
            continue;
        }
        if c == '\n' || c == '\t' || !c.is_control() {
            out.push(c);
        }
    }
    out.trim().to_string()
}

/// Tampon circulaire de la fin de stderr.
#[derive(Default)]
pub(crate) struct Tail {
    buf: VecDeque<u8>,
    max: usize,
}

impl Tail {
    pub(crate) fn new(max: usize) -> Self {
        Tail { buf: VecDeque::new(), max }
    }

    fn push(&mut self, bytes: &[u8]) {
        self.buf.extend(bytes);
        let excess = self.buf.len().saturating_sub(self.max);
        self.buf.drain(..excess);
    }

    pub(crate) fn text(&self) -> String {
        let (a, b) = self.buf.as_slices();
        let mut v = a.to_vec();
        v.extend_from_slice(b);
        // Début éventuellement coupé au milieu d'un caractère : remplacé.
        clean_stderr(&v)
    }
}

// ------------------------------------------------------------- superviseur

/// Boucle du superviseur, commune au vrai processus et au scénario.
pub(crate) fn supervise<H: StreamHandler>(
    rx: Receiver<Msg>,
    proc_: &mut dyn Proc,
    handler: &mut H,
    limits: Limits,
    stdin_bytes: usize,
) -> RunReport {
    let start = Instant::now();
    let mut last = start;
    let mut first_byte: Option<Duration> = None;
    let mut stdout_bytes = 0usize;
    let mut splitter = LineSplitter::new(limits.max_line_bytes);
    let mut lines = VecDeque::new();
    let mut next_tick = start + TICK;

    let handle_lines = |lines: &mut VecDeque<RawLine>, handler: &mut H| -> Option<StopReason> {
        while let Some(l) = lines.pop_front() {
            match l {
                RawLine::TooLong => return Some(StopReason::TooLarge(TooLargeKind::Line)),
                RawLine::Line(s) if s.trim().is_empty() => {}
                RawLine::Line(s) => {
                    if is_tool_request(&s) {
                        return Some(StopReason::ToolRefused);
                    }
                    if let Flow::Stop(r) = handler.on_line(&s) {
                        return Some(r);
                    }
                }
            }
        }
        None
    };

    let stop: Option<StopReason> = loop {
        let now = Instant::now();
        let total_at = start + limits.total;
        let idle_at = if first_byte.is_none() { start + limits.first_byte } else { last + limits.silence };
        let deadline = total_at.min(idle_at);
        if now >= deadline {
            break Some(StopReason::Timeout(if now >= total_at {
                TimeoutKind::Total
            } else if first_byte.is_none() {
                TimeoutKind::FirstByte
            } else {
                TimeoutKind::Silence
            }));
        }
        if now >= next_tick {
            handler.on_tick();
            next_tick = now + TICK;
        }
        let wait = deadline.min(next_tick).saturating_duration_since(now);
        match rx.recv_timeout(wait) {
            Ok(Msg::Out(chunk)) => {
                let now = Instant::now();
                first_byte.get_or_insert(now - start);
                last = now;
                stdout_bytes += chunk.len();
                if stdout_bytes > limits.max_output_bytes {
                    break Some(StopReason::TooLarge(TooLargeKind::Output));
                }
                splitter.feed(&chunk, &mut lines);
                if let Some(r) = handle_lines(&mut lines, handler) {
                    break Some(r);
                }
            }
            Ok(Msg::OutEof) | Err(RecvTimeoutError::Disconnected) => {
                lines.extend(splitter.finish());
                break handle_lines(&mut lines, handler);
            }
            Ok(Msg::Cancel) => break Some(StopReason::Cancelled),
            Err(RecvTimeoutError::Timeout) => {}
        }
    };

    let outcome = match stop {
        Some(reason) => {
            proc_.kill();
            let _ = proc_.wait(limits.exit_grace);
            Outcome::Stopped(reason)
        }
        None => {
            let code = match proc_.wait(limits.exit_grace) {
                Some(code) => code,
                None => {
                    proc_.kill();
                    let _ = proc_.wait(limits.exit_grace);
                    None
                }
            };
            Outcome::Exited { code }
        }
    };
    handler.on_tick();
    let report = RunReport {
        outcome,
        duration: start.elapsed(),
        first_byte,
        stdin_bytes,
        stdout_bytes,
        stderr_tail: proc_.stderr_tail(),
    };
    proc_.cleanup();
    report
}

// ------------------------------------------------------------- vrai CLI

/// Requête prête à lancer : tout est déjà validé et borné par l'appelant
/// (`ai/prompt.rs`), sauf le modèle et le prompt système, revérifiés ici.
#[derive(Clone, Debug)]
pub struct Launch {
    /// Alias de modèle (`spawn::MODEL_ALIASES`).
    pub model: &'static str,
    /// Prompt système (constante du code).
    pub system_prompt: String,
    /// Texte envoyé sur l'entrée standard (notes, question…).
    pub stdin: String,
    pub limits: Limits,
}

/// Erreur au lancement (rien n'a tourné).
#[derive(Debug)]
pub enum StartError {
    /// Argument refusé.
    Invalid(LaunchError),
    /// Dossier temporaire ou lancement impossible.
    Io(std::io::Error),
}

impl std::fmt::Display for StartError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StartError::Invalid(e) => e.fmt(f),
            StartError::Io(e) => write!(f, "lancement de Claude Code impossible : {e}"),
        }
    }
}

impl std::error::Error for StartError {}

/// Fonction appelée une fois la requête finie (fil du superviseur).
pub type Done<H> = Box<dyn FnOnce(H, RunReport) + Send + 'static>;

/// Lanceur de requêtes : `CliBackend` (production) ou
/// `testing::ScriptedBackend` (tests, aucun processus).
pub trait Backend: Send + Sync {
    fn start_boxed(
        &self,
        launch: Launch,
        handler: Box<dyn StreamHandler>,
        done: Done<Box<dyn StreamHandler>>,
    ) -> Result<RunHandle, StartError>;
}

impl StreamHandler for Box<dyn StreamHandler> {
    fn on_line(&mut self, line: &str) -> Flow {
        (**self).on_line(line)
    }
    fn on_tick(&mut self) {
        (**self).on_tick()
    }
}

/// `claude.exe` réel.
#[derive(Clone, Debug)]
pub struct CliBackend {
    /// Chemin de `claude.exe` (`ai/locate.rs`).
    pub exe: PathBuf,
    /// Racine des dossiers de travail (`%TEMP%\NoteApp-ai`).
    pub temp_root: PathBuf,
    /// Environnement de départ, filtré par `spawn::child_env` (par défaut
    /// celui de l'application, lu à chaque lancement).
    pub parent_env: Option<Vec<(OsString, OsString)>>,
    /// Variables ajoutées (faux CLI : `FAKE_CLAUDE_*`). **Tests seulement.**
    #[cfg(any(test, feature = "test-hooks"))]
    pub extra_env: Vec<(OsString, OsString)>,
}

/// `%TEMP%\NoteApp-ai`.
pub fn default_temp_root() -> PathBuf {
    std::env::temp_dir().join(TEMP_DIR_NAME)
}

impl CliBackend {
    pub fn new(exe: PathBuf) -> Self {
        CliBackend {
            exe,
            temp_root: default_temp_root(),
            parent_env: None,
            #[cfg(any(test, feature = "test-hooks"))]
            extra_env: Vec::new(),
        }
    }

    fn env(&self) -> Vec<(OsString, OsString)> {
        let parent = self.parent_env.clone().unwrap_or_else(|| std::env::vars_os().collect());
        #[cfg(any(test, feature = "test-hooks"))]
        let extra = self.extra_env.as_slice();
        #[cfg(not(any(test, feature = "test-hooks")))]
        let extra: &[(OsString, OsString)] = &[];
        spawn::child_env(parent, extra)
    }

    /// Crée le dossier de travail vide `<temp_root>\<uuid>` (après purge des
    /// dossiers de plus de 24 h). Refus si la racine n'est pas un dossier
    /// ordinaire (lien, jonction).
    pub fn make_cwd(&self) -> std::io::Result<PathBuf> {
        std::fs::create_dir_all(&self.temp_root)?;
        if !crate::run::is_plain_dir(&self.temp_root) {
            return Err(std::io::Error::other("dossier temporaire de l'assistant refusé (lien ou jonction)"));
        }
        crate::run::purge_old(&self.temp_root, SystemTime::now());
        let dir = self.temp_root.join(Uuid::new_v4().to_string());
        std::fs::create_dir(&dir)?;
        Ok(dir)
    }

    /// Lance la requête ; `done` est appelée sur le fil superviseur à la fin
    /// (fin naturelle, annulation, délai, plafond ou refus).
    pub fn start<H: StreamHandler>(
        &self,
        launch: Launch,
        mut handler: H,
        done: impl FnOnce(H, RunReport) + Send + 'static,
    ) -> Result<RunHandle, StartError> {
        let args = spawn::build_args(launch.model, &launch.system_prompt).map_err(StartError::Invalid)?;
        let cwd = self.make_cwd().map_err(StartError::Io)?;
        let env = self.env();
        let spawned = match spawn::spawn_in_job(&self.exe, &args, &cwd, &env, true) {
            Ok(s) => s,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&cwd);
                return Err(StartError::Io(e));
            }
        };
        let mut child = spawned.child;
        let (tx, rx) = mpsc::channel();

        // Entrée standard : écrite puis fermée sur un fil à part.
        let stdin_bytes = launch.stdin.len();
        if let Some(mut stdin) = child.stdin.take() {
            let text = launch.stdin;
            std::thread::spawn(move || {
                let _ = stdin.write_all(text.as_bytes());
                // `stdin` fermé ici (drop).
            });
        }
        // Sortie standard.
        if let Some(mut out) = child.stdout.take() {
            let tx = tx.clone();
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match out.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if tx.send(Msg::Out(buf[..n].to_vec())).is_err() {
                                return;
                            }
                        }
                    }
                }
                let _ = tx.send(Msg::OutEof);
            });
        }
        // Fin de la sortie d'erreur.
        let tail = Arc::new(Mutex::new(Tail::new(launch.limits.stderr_tail_bytes)));
        if let Some(mut err) = child.stderr.take() {
            let tail = tail.clone();
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 8 * 1024];
                while let Ok(n) = err.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    tail.lock().unwrap_or_else(|e| e.into_inner()).push(&buf[..n]);
                }
            });
        }

        let mut proc_ = ChildProc { child, job: Some(spawned.job), tail, cwd };
        let limits = launch.limits;
        let thread = std::thread::Builder::new()
            .name("ai-run".into())
            .spawn(move || {
                let report = supervise(rx, &mut proc_, &mut handler, limits, stdin_bytes);
                done(handler, report);
            })
            .map_err(StartError::Io)?;
        Ok(RunHandle::new(tx, thread))
    }
}

impl Backend for CliBackend {
    fn start_boxed(
        &self,
        launch: Launch,
        handler: Box<dyn StreamHandler>,
        done: Done<Box<dyn StreamHandler>>,
    ) -> Result<RunHandle, StartError> {
        self.start(launch, handler, done)
    }
}

/// Processus réel : enfant + Job + dossier de travail.
struct ChildProc {
    child: std::process::Child,
    job: Option<Job>,
    tail: Arc<Mutex<Tail>>,
    cwd: PathBuf,
}

impl Proc for ChildProc {
    fn kill(&mut self) {
        if let Some(job) = &self.job {
            job.terminate();
        }
        let _ = self.child.kill();
    }

    fn wait(&mut self, grace: Duration) -> Option<Option<i32>> {
        let until = Instant::now() + grace;
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => return Some(status.code()),
                Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(10)),
                Ok(None) => return None,
                Err(_) => return Some(None),
            }
        }
    }

    fn stderr_tail(&self) -> String {
        // Laisse au fil de stderr le temps de lire les derniers octets.
        std::thread::sleep(Duration::from_millis(20));
        self.tail.lock().unwrap_or_else(|e| e.into_inner()).text()
    }

    fn cleanup(&mut self) {
        // Fermer le Job tue les processus restants (petits-enfants).
        self.job.take();
        remove_dir_retry(&self.cwd);
    }
}

/// Supprime le dossier de travail ; quelques essais (un processus tué peut
/// tenir le dossier quelques millisecondes). Sinon : purge à 24 h.
fn remove_dir_retry(dir: &Path) {
    for _ in 0..10 {
        if std::fs::remove_dir_all(dir).is_ok() || !dir.exists() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

// --------------------------------------------------------------- deltas

/// Regroupe les deltas de texte en lots (≈ [`TICK`]) avant émission.
#[derive(Debug)]
pub struct DeltaBatcher {
    buf: String,
    last: Instant,
    every: Duration,
}

impl DeltaBatcher {
    pub fn new(every: Duration) -> Self {
        DeltaBatcher { buf: String::new(), last: Instant::now(), every }
    }

    /// Ajoute un delta ; rend le lot si l'intervalle est écoulé.
    pub fn push(&mut self, text: &str) -> Option<String> {
        self.buf.push_str(text);
        self.tick()
    }

    /// Rend le lot en attente si l'intervalle est écoulé.
    pub fn tick(&mut self) -> Option<String> {
        if !self.buf.is_empty() && self.last.elapsed() >= self.every { self.flush() } else { None }
    }

    /// Rend le lot en attente, quel que soit l'intervalle.
    pub fn flush(&mut self) -> Option<String> {
        self.last = Instant::now();
        if self.buf.is_empty() { None } else { Some(std::mem::take(&mut self.buf)) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn split(parts: &[&[u8]], max: usize) -> Vec<RawLine> {
        let mut s = LineSplitter::new(max);
        let mut out = VecDeque::new();
        for p in parts {
            s.feed(p, &mut out);
        }
        out.extend(s.finish());
        out.into()
    }

    fn l(s: &str) -> RawLine {
        RawLine::Line(s.into())
    }

    #[test]
    fn splitter_handles_crlf_utf8_and_caps() {
        assert_eq!(split(&[b"a\r\n\r\nb\n", b"c"], 100), vec![l("a"), l(""), l("b"), l("c")]);
        let s = "é€😀".as_bytes();
        for cut in 1..s.len() {
            let (a, b) = s.split_at(cut);
            assert_eq!(split(&[a, b, b"\n"], 100), vec![l("é€😀")]);
        }
        let long = [b'x'; 30];
        assert_eq!(split(&[b"ok\n", &long[..10], &long[10..], b"\nsuite\n"], 20), vec![l("ok"), RawLine::TooLong, l("suite")]);
        assert_eq!(split(&[&long[..20], b"\r\n"], 20), vec![l(&"x".repeat(20))]);
        assert_eq!(split(&[&long[..21], b"\n"], 20), vec![RawLine::TooLong]);
    }

    #[test]
    fn tool_requests_are_detected() {
        let a = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"x"},{"type":"tool_use","id":"t","name":"Bash","input":{}}]}}"#;
        let s = r#"{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t","name":"Read"}}}"#;
        let text = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"tool_use"}}}"#;
        let result = r#"{"type":"result","subtype":"success","result":"un tool_use","permission_denials":[]}"#;
        assert!(is_tool_request(a));
        assert!(is_tool_request(s));
        assert!(!is_tool_request(text));
        assert!(!is_tool_request(result));
        assert!(!is_tool_request("tool_use {"));
    }

    #[test]
    fn stderr_is_cleaned_and_tail_bounded() {
        assert_eq!(clean_stderr(b"\x1b[31mErreur\x1b[0m : \x07non connect\xc3\xa9\r\n"), "Erreur : non connecté");
        let mut t = Tail::new(8);
        t.push(b"0123456789");
        t.push(b"ab");
        assert_eq!(t.text(), "456789ab");
    }

    #[test]
    fn batcher_groups_deltas() {
        let mut b = DeltaBatcher::new(Duration::from_secs(3600));
        b.last = Instant::now();
        assert_eq!(b.push("a"), None);
        assert_eq!(b.push("b"), None);
        assert_eq!(b.flush().as_deref(), Some("ab"));
        assert_eq!(b.flush(), None);
        let mut b = DeltaBatcher::new(Duration::ZERO);
        assert_eq!(b.push("x").as_deref(), Some("x"));
    }
}
