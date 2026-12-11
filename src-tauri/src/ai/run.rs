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
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime};

use uuid::Uuid;

use super::spawn::{self, Job, LaunchError};

/// Dossier des dossiers de travail : `%TEMP%\NoteApp-ai\<uuid>`.
pub const TEMP_DIR_NAME: &str = "NoteApp-ai";

/// Intervalle de [`StreamHandler::on_tick`] (regroupement des deltas).
pub const TICK: Duration = Duration::from_millis(30);

/// Morceaux de sortie en attente entre le lecteur et le superviseur (64 Kio
/// chacun au plus) : la mémoire reste bornée même si le superviseur prend du
/// retard, le lecteur attend.
pub(crate) const CHANNEL_BOUND: usize = 8;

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
    /// Ligne `result` reçue : la réponse est complète. Le processus a fini
    /// (`code`) ou a été tué après [`Limits::exit_grace`] (`None`) ; ce n'est
    /// pas une erreur.
    Completed { code: Option<i32> },
    /// Sortie standard fermée **sans** ligne `result`, puis processus terminé
    /// (`code` : code de sortie, `None` s'il a fallu le tuer).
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

/// Message envoyé au superviseur.
pub(crate) enum Msg {
    Out(Vec<u8>),
    OutEof,
    /// Réveil après une demande d'annulation (le drapeau fait foi).
    Cancel,
}

/// Canal borné lecteur → superviseur et drapeau d'annulation.
pub(crate) fn channel() -> (SyncSender<Msg>, Receiver<Msg>, Arc<AtomicBool>) {
    let (tx, rx) = mpsc::sync_channel(CHANNEL_BOUND);
    (tx, rx, Arc::new(AtomicBool::new(false)))
}

/// Requête en cours : annulable depuis n'importe quel fil.
pub struct RunHandle {
    tx: SyncSender<Msg>,
    cancel: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl RunHandle {
    pub(crate) fn new(
        tx: SyncSender<Msg>,
        cancel: Arc<AtomicBool>,
        thread: JoinHandle<()>,
    ) -> Self {
        RunHandle {
            tx,
            cancel,
            thread: Some(thread),
        }
    }

    /// Demande l'arrêt (sans attendre, sans jamais bloquer) : l'arbre de
    /// processus est tué et la fonction de fin reçoit
    /// [`StopReason::Cancelled`] (sauf si la requête était déjà finie).
    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        // Réveil immédiat si le canal a de la place ; sinon le superviseur
        // voit le drapeau au prochain message ou après TICK.
        let _ = self.tx.try_send(Msg::Cancel);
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
        LineSplitter {
            buf: Vec::new(),
            max,
            overflow: false,
        }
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
        if self.buf.is_empty() && !self.overflow {
            None
        } else {
            Some(self.take())
        }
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

/// Nature d'une ligne pour le superviseur.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LineKind {
    /// Demande d'outil : bloc `tool_use` / `server_tool_use` / `mcp_tool_use`
    /// (message `assistant` complet ou début de bloc en flux).
    ToolRequest,
    /// Ligne `result` : fin de la réponse.
    Result,
    Other,
}

/// Classe une ligne NDJSON. Le JSON est **toujours décodé** (aucun filtre
/// préalable sur la sous-chaîne brute : un `tool\u005fuse` échappé est
/// reconnu). Lecture tolérante : une ligne illisible est `Other`.
pub fn classify(line: &str) -> LineKind {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
        return LineKind::Other;
    };
    let is_tool = |b: &serde_json::Value| {
        matches!(
            b.get("type").and_then(|t| t.as_str()),
            Some("tool_use" | "server_tool_use" | "mcp_tool_use")
        )
    };
    match v.get("type").and_then(|t| t.as_str()) {
        Some("assistant")
            if v.pointer("/message/content")
                .and_then(|c| c.as_array())
                .is_some_and(|b| b.iter().any(is_tool)) =>
        {
            LineKind::ToolRequest
        }
        Some("stream_event") if v.pointer("/event/content_block").is_some_and(is_tool) => {
            LineKind::ToolRequest
        }
        Some("result") => LineKind::Result,
        _ => LineKind::Other,
    }
}

/// La ligne demande un outil ([`classify`]).
pub fn is_tool_request(line: &str) -> bool {
    classify(line) == LineKind::ToolRequest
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
        Tail {
            buf: VecDeque::new(),
            max,
        }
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
    cancel: &AtomicBool,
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

    // `Some(Ok(()))` : ligne `result` reçue ; `Some(Err(r))` : arrêt.
    let handle_lines =
        |lines: &mut VecDeque<RawLine>, handler: &mut H| -> Option<Result<(), StopReason>> {
            while let Some(l) = lines.pop_front() {
                match l {
                    RawLine::TooLong => return Some(Err(StopReason::TooLarge(TooLargeKind::Line))),
                    RawLine::Line(s) if s.trim().is_empty() => {}
                    RawLine::Line(s) => {
                        let kind = classify(&s);
                        if kind == LineKind::ToolRequest {
                            return Some(Err(StopReason::ToolRefused));
                        }
                        if let Flow::Stop(r) = handler.on_line(&s) {
                            return Some(Err(r));
                        }
                        if kind == LineKind::Result {
                            return Some(Ok(()));
                        }
                    }
                }
            }
            None
        };

    // `None` : fin du flux sans `result`.
    let end: Option<Result<(), StopReason>> = loop {
        if cancel.load(Ordering::SeqCst) {
            break Some(Err(StopReason::Cancelled));
        }
        let now = Instant::now();
        let total_at = start + limits.total;
        let idle_at = if first_byte.is_none() {
            start + limits.first_byte
        } else {
            last + limits.silence
        };
        let deadline = total_at.min(idle_at);
        if now >= deadline {
            break Some(Err(StopReason::Timeout(if now >= total_at {
                TimeoutKind::Total
            } else if first_byte.is_none() {
                TimeoutKind::FirstByte
            } else {
                TimeoutKind::Silence
            })));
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
                    break Some(Err(StopReason::TooLarge(TooLargeKind::Output)));
                }
                splitter.feed(&chunk, &mut lines);
                if let Some(end) = handle_lines(&mut lines, handler) {
                    break Some(end);
                }
            }
            Ok(Msg::OutEof) | Err(RecvTimeoutError::Disconnected) => {
                lines.extend(splitter.finish());
                break handle_lines(&mut lines, handler);
            }
            // Le drapeau d'annulation est relu en tête de boucle.
            Ok(Msg::Cancel) | Err(RecvTimeoutError::Timeout) => {}
        }
    };

    // Fin normale : attendre la sortie au plus `exit_grace`, puis tuer l'arbre
    // sans erreur (réponse complète ou flux fermé).
    let finish = |proc_: &mut dyn Proc| match proc_.wait(limits.exit_grace) {
        Some(code) => code,
        None => {
            proc_.kill();
            let _ = proc_.wait(limits.exit_grace);
            None
        }
    };
    let outcome = match end {
        Some(Err(reason)) => {
            proc_.kill();
            let _ = proc_.wait(limits.exit_grace);
            Outcome::Stopped(reason)
        }
        Some(Ok(())) => Outcome::Completed {
            code: finish(proc_),
        },
        None => Outcome::Exited {
            code: finish(proc_),
        },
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
    /// Prompt système : **constante** du code (`ai/prompt.rs`), jamais une
    /// chaîne construite : aucune donnée de l'utilisateur ne peut atteindre
    /// la ligne de commande.
    pub system_prompt: &'static str,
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
///
/// En production, seul le chemin de l'exécutable se règle ([`CliBackend::new`]) :
/// la racine des dossiers de travail est `%TEMP%\NoteApp-ai` et
/// l'environnement est celui de l'application, filtré. Le constructeur
/// [`CliBackend::for_tests`] (racine, environnement de départ, variables du
/// faux CLI) n'existe que sous `cfg(test)` ou la feature `test-hooks`.
#[derive(Clone, Debug)]
pub struct CliBackend {
    exe: PathBuf,
    temp_root: PathBuf,
    #[cfg(any(test, feature = "test-hooks"))]
    parent_env: Option<Vec<(OsString, OsString)>>,
    #[cfg(any(test, feature = "test-hooks"))]
    extra_env: Vec<(OsString, OsString)>,
}

/// `%TEMP%\NoteApp-ai`.
pub fn default_temp_root() -> PathBuf {
    std::env::temp_dir().join(TEMP_DIR_NAME)
}

/// Crée un dossier de travail vide `<root>\<uuid>` (après purge des dossiers
/// de plus de 24 h). Refus si la racine n'est pas un dossier ordinaire (lien
/// symbolique, jonction). Sert aux requêtes et à la sonde `--version`.
pub fn make_work_dir(root: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(root)?;
    if !crate::run::is_plain_dir(root) {
        return Err(std::io::Error::other(
            "dossier temporaire de l'assistant refusé (lien ou jonction)",
        ));
    }
    crate::run::purge_old(root, SystemTime::now());
    let dir = root.join(Uuid::new_v4().to_string());
    std::fs::create_dir(&dir)?;
    Ok(dir)
}

/// Supprime un dossier de travail ; quelques essais (un processus tué peut
/// tenir le dossier quelques millisecondes). Sinon : purge à 24 h.
pub fn remove_work_dir(dir: &Path) {
    for _ in 0..10 {
        if std::fs::remove_dir_all(dir).is_ok() || !dir.exists() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

impl CliBackend {
    /// Lanceur de production : `exe` vient de `ai/locate.rs`.
    pub fn new(exe: PathBuf) -> Self {
        CliBackend {
            exe,
            temp_root: default_temp_root(),
            #[cfg(any(test, feature = "test-hooks"))]
            parent_env: None,
            #[cfg(any(test, feature = "test-hooks"))]
            extra_env: Vec::new(),
        }
    }

    /// Lanceur de test : racine des dossiers de travail, environnement de
    /// départ (`None` : celui de l'application) et variables ajoutées (faux
    /// CLI : `FAKE_CLAUDE_*`). **Tests seulement.**
    #[cfg(any(test, feature = "test-hooks"))]
    pub fn for_tests(
        exe: PathBuf,
        temp_root: PathBuf,
        parent_env: Option<Vec<(OsString, OsString)>>,
        extra_env: Vec<(OsString, OsString)>,
    ) -> Self {
        CliBackend {
            exe,
            temp_root,
            parent_env,
            extra_env,
        }
    }

    /// Chemin de l'exécutable lancé.
    pub fn exe(&self) -> &Path {
        &self.exe
    }

    fn env(&self) -> Vec<(OsString, OsString)> {
        #[cfg(any(test, feature = "test-hooks"))]
        {
            let parent = self
                .parent_env
                .clone()
                .unwrap_or_else(|| std::env::vars_os().collect());
            spawn::child_env(parent, &self.extra_env)
        }
        #[cfg(not(any(test, feature = "test-hooks")))]
        {
            spawn::child_env(std::env::vars_os(), &[])
        }
    }

    /// Lance la requête ; `done` est appelée sur le fil superviseur à la fin
    /// (réponse complète, fin du flux, annulation, délai, plafond ou refus).
    pub fn start<H: StreamHandler>(
        &self,
        launch: Launch,
        mut handler: H,
        done: impl FnOnce(H, RunReport) + Send + 'static,
    ) -> Result<RunHandle, StartError> {
        let args =
            spawn::build_args(launch.model, launch.system_prompt).map_err(StartError::Invalid)?;
        let cwd = make_work_dir(&self.temp_root).map_err(StartError::Io)?;
        let env = self.env();
        let spawned = match spawn::spawn_in_job(&self.exe, &args, &cwd, &env, true) {
            Ok(s) => s,
            Err(e) => {
                remove_work_dir(&cwd);
                return Err(StartError::Io(e));
            }
        };
        let mut child = spawned.child;
        let (tx, rx, cancel) = channel();

        // Entrée standard : écrite puis fermée sur un fil à part.
        let stdin_bytes = launch.stdin.len();
        if let Some(mut stdin) = child.stdin.take() {
            let text = launch.stdin;
            std::thread::spawn(move || {
                let _ = stdin.write_all(text.as_bytes());
                // `stdin` fermé ici (drop).
            });
        }
        // Sortie standard (canal borné : le lecteur attend le superviseur).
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
        let stderr_thread = child.stderr.take().map(|mut err| {
            let tail = tail.clone();
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 8 * 1024];
                while let Ok(n) = err.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    tail.lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(&buf[..n]);
                }
            })
        });

        // `ChildProc` tue l'arbre et supprime le dossier à sa destruction :
        // aussi si le fil superviseur ne peut pas démarrer.
        let mut proc_ = ChildProc {
            child,
            job: Some(spawned.job),
            tail,
            stderr_thread,
            cwd,
            cleaned: false,
        };
        let limits = launch.limits;
        let flag = cancel.clone();
        let thread = std::thread::Builder::new()
            .name("ai-run".into())
            .spawn(move || {
                let report = supervise(rx, &flag, &mut proc_, &mut handler, limits, stdin_bytes);
                drop(proc_);
                done(handler, report);
            })
            .map_err(StartError::Io)?;
        Ok(RunHandle::new(tx, cancel, thread))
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
    stderr_thread: Option<JoinHandle<()>>,
    cwd: PathBuf,
    cleaned: bool,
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
        // Le processus est fini (ou tué) : le fil de stderr lit les derniers
        // octets puis s'arrête ; on l'attend au plus 500 ms.
        if let Some(t) = &self.stderr_thread {
            let until = Instant::now() + Duration::from_millis(500);
            while !t.is_finished() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        self.tail.lock().unwrap_or_else(|e| e.into_inner()).text()
    }

    fn cleanup(&mut self) {
        if std::mem::replace(&mut self.cleaned, true) {
            return;
        }
        // Fermer le Job tue les processus restants (petits-enfants).
        self.job.take();
        remove_work_dir(&self.cwd);
    }
}

impl Drop for ChildProc {
    fn drop(&mut self) {
        if !self.cleaned {
            self.kill();
            let _ = self.wait(Duration::from_secs(2));
        }
        self.cleanup();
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
        DeltaBatcher {
            buf: String::new(),
            last: Instant::now(),
            every,
        }
    }

    /// Ajoute un delta ; rend le lot si l'intervalle est écoulé.
    pub fn push(&mut self, text: &str) -> Option<String> {
        self.buf.push_str(text);
        self.tick()
    }

    /// Rend le lot en attente si l'intervalle est écoulé.
    pub fn tick(&mut self) -> Option<String> {
        if !self.buf.is_empty() && self.last.elapsed() >= self.every {
            self.flush()
        } else {
            None
        }
    }

    /// Rend le lot en attente, quel que soit l'intervalle.
    pub fn flush(&mut self) -> Option<String> {
        self.last = Instant::now();
        if self.buf.is_empty() {
            None
        } else {
            Some(std::mem::take(&mut self.buf))
        }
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
        assert_eq!(
            split(&[b"a\r\n\r\nb\n", b"c"], 100),
            vec![l("a"), l(""), l("b"), l("c")]
        );
        let s = "é€😀".as_bytes();
        for cut in 1..s.len() {
            let (a, b) = s.split_at(cut);
            assert_eq!(split(&[a, b, b"\n"], 100), vec![l("é€😀")]);
        }
        let long = [b'x'; 30];
        assert_eq!(
            split(&[b"ok\n", &long[..10], &long[10..], b"\nsuite\n"], 20),
            vec![l("ok"), RawLine::TooLong, l("suite")]
        );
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
        // Échappement JSON : la sous-chaîne brute « tool_use » est absente.
        // `_` (« _ ») écrit en séquence d'échappement JSON.
        let u5f: String = ['\\', 'u', '0', '0', '5', 'f'].iter().collect();
        let escaped = format!(
            r#"{{"type":"stream_event","event":{{"content_block":{{"type":"tool{u5f}use","name":"Bash"}}}}}}"#
        );
        assert!(!escaped.contains("tool_use"), "{escaped}");
        assert!(is_tool_request(&escaped));
        let u61: String = ['\\', 'u', '0', '0', '6', '1'].iter().collect();
        let escaped_type = format!(
            r#"{{"type":"assist{u61}nt","message":{{"content":[{{"type":"server{u5f}tool{u5f}use"}}]}}}}"#
        );
        assert!(!escaped_type.contains("tool_use") && !escaped_type.contains("assistant"));
        assert!(is_tool_request(&escaped_type));
        assert_eq!(classify(result), LineKind::Result);
        assert_eq!(classify(text), LineKind::Other);
    }

    #[test]
    fn stderr_is_cleaned_and_tail_bounded() {
        assert_eq!(
            clean_stderr(b"\x1b[31mErreur\x1b[0m : \x07non connect\xc3\xa9\r\n"),
            "Erreur : non connecté"
        );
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
