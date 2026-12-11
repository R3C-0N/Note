//! Crochets de test de l'assistant (**absents du binaire livré** : module
//! compilé sous `cfg(test)` ou la feature `test-hooks`).
//!
//! - [`Scenario`] : format commun au faux CLI (`src/bin/fake-claude.rs`) et à
//!   [`ScriptedBackend`]. Une ligne par étape ; les lignes NDJSON sont émises
//!   telles quelles, les directives commencent par `#` :
//!   `#sleep <ms>`, `#hang` (ne répond plus jamais), `#exit <code>`,
//!   `#stderr <texte>`, `#flood <octets>` (deltas de texte jusqu'à cette
//!   taille), `#longline <octets>` (une ligne de cette taille), `#child`
//!   (faux CLI seulement : lance un petit-enfant qui ne finit jamais et écrit
//!   `{"type":"fake_child","pid":N}`) ; `##` en tête = commentaire.
//! - [`ScriptedBackend`] : rejoue un scénario **sans processus**, à travers le
//!   même superviseur que le vrai CLI (délais, plafonds, refus d'outil).
//! - [`SUCCESS`], [`TOOL_USE`], [`ERROR`]… : scénarios prêts à l'emploi,
//!   tirés de la sortie réelle du lot 0 (`scratchpad\lot0\appel.jsonl`).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::Duration;
use std::time::Instant;

use super::run::{
    Backend, Done, Launch, Msg, Proc, RunHandle, RunReport, StartError, StreamHandler, channel,
    supervise,
};
use super::spawn;

/// Une étape de scénario.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// Ligne écrite sur la sortie standard (suivie de `\n`).
    Line(String),
    Sleep(Duration),
    Hang,
    Exit(i32),
    Stderr(String),
    Flood(usize),
    LongLine(usize),
    Child,
}

/// Scénario analysé.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Scenario(pub Vec<Step>);

impl Scenario {
    /// Analyse tolérante : directive inconnue ou valeur illisible ignorée.
    pub fn parse(text: &str) -> Scenario {
        let mut steps = Vec::new();
        for raw in text.lines() {
            let line = raw.trim_end_matches('\r');
            if line.trim().is_empty() || line.starts_with("##") {
                continue;
            }
            let Some(d) = line.strip_prefix('#') else {
                steps.push(Step::Line(line.to_string()));
                continue;
            };
            let (name, arg) = d.split_once(' ').unwrap_or((d, ""));
            let num = || arg.trim().parse::<u64>().ok();
            match name {
                "sleep" => steps.extend(num().map(|ms| Step::Sleep(Duration::from_millis(ms)))),
                "hang" => steps.push(Step::Hang),
                "exit" => steps.extend(arg.trim().parse::<i32>().ok().map(Step::Exit)),
                "stderr" => steps.push(Step::Stderr(arg.to_string())),
                "flood" => steps.extend(num().map(|n| Step::Flood(n as usize))),
                "longline" => steps.extend(num().map(|n| Step::LongLine(n as usize))),
                "child" => steps.push(Step::Child),
                _ => {}
            }
        }
        Scenario(steps)
    }
}

/// Ligne `stream_event` d'un delta de texte.
pub fn text_delta(text: &str) -> String {
    serde_json::json!({
        "type": "stream_event",
        "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}}
    })
    .to_string()
}

/// Réponse réussie (forme de la sortie réelle du lot 0, abrégée).
pub const SUCCESS: &str = r#"{"type":"system","subtype":"init","cwd":"C:\\tmp","session_id":"d6d0d7f9-69cf-49a3-b08f-8b55a9070b0e","tools":[],"mcp_servers":[],"model":"claude-haiku-5-5","permissionMode":"dontAsk","slash_commands":[],"apiKeySource":"none","claude_code_version":"2.1.339"}
{"type":"system","subtype":"status","status":"requesting","session_id":"d6d0d7f9-69cf-49a3-b08f-8b55a9070b0e"}
{"type":"stream_event","event":{"type":"message_start","message":{"model":"claude-haiku-5-5","id":"msg_1","type":"message","role":"assistant","content":[]}}}
{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Le chat dort"}}}
#sleep 20
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" sur le canapé."}}}
{"type":"assistant","message":{"model":"claude-haiku-5-5","id":"msg_1","type":"message","role":"assistant","content":[{"type":"text","text":"Le chat dort sur le canapé."}]}}
{"type":"stream_event","event":{"type":"content_block_stop","index":0}}
{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":2,"output_tokens":36}}}
{"type":"stream_event","event":{"type":"message_stop"}}
{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","rateLimitType":"five_hour","utilization":0.2}}
{"type":"result","subtype":"success","is_error":false,"duration_ms":3377,"num_turns":1,"result":"Le chat dort sur le canapé.","total_cost_usd":0.0002206,"usage":{"input_tokens":2,"cache_creation_input_tokens":1012,"cache_read_input_tokens":0,"output_tokens":36},"permission_denials":[],"terminal_reason":"completed","api_error_status":null}
"#;

/// Tentative d'outil, puis plus rien (si l'arrêt n'avait pas lieu, le délai
/// de silence tomberait).
pub const TOOL_USE: &str = r#"{"type":"system","subtype":"init","tools":[],"model":"claude-haiku-5-5"}
{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"Bash","input":{}}}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"del /s C:\\"}}]}}
#hang
"#;

/// Réponse en erreur et code de sortie 1.
pub const ERROR: &str = r#"{"type":"system","subtype":"init","tools":[],"model":"claude-haiku-5-5"}
#stderr Erreur : non connecté
{"type":"result","subtype":"error_during_execution","is_error":true,"api_error_status":401,"result":"Invalid API key · Please run /login","total_cost_usd":0}
#exit 1
"#;

/// Ne répond jamais.
pub const HANG: &str = "#hang\n";

/// Init puis silence.
pub const SILENT_AFTER_INIT: &str =
    "{\"type\":\"system\",\"subtype\":\"init\",\"tools\":[]}\n#hang\n";

/// [`Backend`] qui rejoue un scénario sans processus. `#child` est ignoré.
#[derive(Clone, Debug)]
pub struct ScriptedBackend {
    pub scenario: Scenario,
}

impl ScriptedBackend {
    pub fn new(text: &str) -> Self {
        ScriptedBackend {
            scenario: Scenario::parse(text),
        }
    }

    /// Même contrôle des arguments que le vrai CLI, puis rejeu.
    pub fn start<H: StreamHandler>(
        &self,
        launch: Launch,
        mut handler: H,
        done: impl FnOnce(H, RunReport) + Send + 'static,
    ) -> Result<RunHandle, StartError> {
        spawn::build_args(launch.model, launch.system_prompt).map_err(StartError::Invalid)?;
        let (tx, rx, cancel) = channel();
        let stop = Arc::new(AtomicBool::new(false));
        let shared = Arc::new(std::sync::Mutex::new(ScriptState::default()));
        {
            let tx = tx.clone();
            let stop = stop.clone();
            let shared = shared.clone();
            let steps = self.scenario.0.clone();
            std::thread::spawn(move || play(steps, tx, stop, shared));
        }
        let mut proc_ = ScriptProc { stop, shared };
        let stdin_bytes = launch.stdin.len();
        let limits = launch.limits;
        let flag = cancel.clone();
        let thread = std::thread::Builder::new()
            .name("ai-script".into())
            .spawn(move || {
                let report = supervise(rx, &flag, &mut proc_, &mut handler, limits, stdin_bytes);
                done(handler, report);
            })
            .map_err(StartError::Io)?;
        Ok(RunHandle::new(tx, cancel, thread))
    }
}

impl Backend for ScriptedBackend {
    fn start_boxed(
        &self,
        launch: Launch,
        handler: Box<dyn StreamHandler>,
        done: Done<Box<dyn StreamHandler>>,
    ) -> Result<RunHandle, StartError> {
        self.start(launch, handler, done)
    }
}

#[derive(Default)]
struct ScriptState {
    exit: Option<i32>,
    stderr: String,
}

/// Sommeil interrompu par l'arrêt ; `false` si arrêté.
fn sleep_unless(stop: &AtomicBool, d: Duration) -> bool {
    let step = Duration::from_millis(5);
    let mut left = d;
    while !left.is_zero() {
        if stop.load(Ordering::SeqCst) {
            return false;
        }
        let s = left.min(step);
        std::thread::sleep(s);
        left -= s;
    }
    !stop.load(Ordering::SeqCst)
}

fn play(
    steps: Vec<Step>,
    tx: mpsc::SyncSender<Msg>,
    stop: Arc<AtomicBool>,
    shared: Arc<std::sync::Mutex<ScriptState>>,
) {
    let send = |bytes: Vec<u8>| tx.send(Msg::Out(bytes)).is_ok();
    let mut code = 0;
    for step in steps {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        let ok = match step {
            Step::Line(l) => send(format!("{l}\n").into_bytes()),
            Step::Sleep(d) => sleep_unless(&stop, d),
            Step::Hang => {
                while sleep_unless(&stop, Duration::from_secs(1)) {}
                return;
            }
            Step::Exit(c) => {
                code = c;
                break;
            }
            Step::Stderr(s) => {
                let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
                st.stderr.push_str(&s);
                st.stderr.push('\n');
                true
            }
            Step::Flood(n) => {
                let line = format!("{}\n", text_delta(&"x".repeat(1000)));
                let mut sent = 0;
                let mut ok = true;
                while ok && sent < n && !stop.load(Ordering::SeqCst) {
                    ok = send(line.clone().into_bytes());
                    sent += line.len();
                }
                ok
            }
            Step::LongLine(n) => send({
                let mut v = vec![b'x'; n];
                v.push(b'\n');
                v
            }),
            Step::Child => true,
        };
        if !ok {
            return;
        }
    }
    shared.lock().unwrap_or_else(|e| e.into_inner()).exit = Some(code);
    let _ = tx.send(Msg::OutEof);
}

/// Processus simulé.
struct ScriptProc {
    stop: Arc<AtomicBool>,
    shared: Arc<std::sync::Mutex<ScriptState>>,
}

impl Proc for ScriptProc {
    fn kill(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    /// Fin du scénario (`#exit` ou dernière étape) attendue au plus `grace` ;
    /// arrêté : fini sans code.
    fn wait(&mut self, grace: Duration) -> Option<Option<i32>> {
        let until = Instant::now() + grace;
        loop {
            if self.stop.load(Ordering::SeqCst) {
                return Some(None);
            }
            if let Some(code) = self.shared.lock().unwrap_or_else(|e| e.into_inner()).exit {
                return Some(Some(code));
            }
            if Instant::now() >= until {
                return None;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn stderr_tail(&self) -> String {
        super::run::clean_stderr(
            self.shared
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .stderr
                .as_bytes(),
        )
    }
}

/// [`StreamHandler`] de test : garde les lignes reçues et le texte des deltas
/// (protocole minimal), s'arrête en [`super::run::TooLargeKind::Text`] au-delà
/// de `max_text` caractères.
#[derive(Debug, Default)]
pub struct Recorder {
    pub lines: Vec<String>,
    pub text: String,
    pub ticks: usize,
    pub max_text: Option<usize>,
}

impl StreamHandler for Recorder {
    fn on_line(&mut self, line: &str) -> super::run::Flow {
        use super::run::{Flow, StopReason, TooLargeKind};
        self.lines.push(line.to_string());
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line)
            && let Some(t) = v.pointer("/event/delta/text").and_then(|t| t.as_str())
        {
            self.text.push_str(t);
        }
        match self.max_text {
            Some(max) if self.text.chars().count() > max => {
                Flow::Stop(StopReason::TooLarge(TooLargeKind::Text))
            }
            _ => Flow::Continue,
        }
    }

    fn on_tick(&mut self) {
        self.ticks += 1;
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::channel;

    use super::super::run::{Limits, Outcome, StopReason, TimeoutKind, TooLargeKind};
    use super::*;

    fn launch(limits: Limits) -> Launch {
        Launch {
            model: "haiku",
            system_prompt: "Réécris.",
            stdin: "Le chat".into(),
            limits,
        }
    }

    fn run(text: &str, limits: Limits, rec: Recorder) -> (Recorder, RunReport) {
        let (tx, rx) = channel();
        let h = ScriptedBackend::new(text)
            .start(launch(limits), rec, move |h, r| {
                let _ = tx.send((h, r));
            })
            .unwrap();
        let out = rx.recv_timeout(Duration::from_secs(20)).expect("fin");
        h.join();
        out
    }

    fn fast() -> Limits {
        Limits {
            first_byte: Duration::from_millis(300),
            silence: Duration::from_millis(300),
            total: Duration::from_secs(10),
            ..Limits::default()
        }
    }

    #[test]
    fn parse_directives() {
        let s = Scenario::parse(
            "## c\n{\"a\":1}\r\n#sleep 5\n#exit 2\n#stderr x y\n#flood 10\n#longline 3\n#child\n#hang\n#bad\n#sleep z\n",
        );
        assert_eq!(
            s.0,
            vec![
                Step::Line("{\"a\":1}".into()),
                Step::Sleep(Duration::from_millis(5)),
                Step::Exit(2),
                Step::Stderr("x y".into()),
                Step::Flood(10),
                Step::LongLine(3),
                Step::Child,
                Step::Hang,
            ]
        );
    }

    #[test]
    fn success_streams_lines() {
        let (rec, r) = run(SUCCESS, Limits::default(), Recorder::default());
        assert_eq!(r.outcome, Outcome::Completed { code: Some(0) });
        assert_eq!(rec.text, "Le chat dort sur le canapé.");
        assert_eq!(rec.lines.len(), 12);
        assert_eq!(r.stdin_bytes, "Le chat".len());
        assert!(r.first_byte.is_some());
    }

    #[test]
    fn tool_use_is_refused() {
        let (rec, r) = run(TOOL_USE, fast(), Recorder::default());
        assert_eq!(r.outcome, Outcome::Stopped(StopReason::ToolRefused));
        // La ligne refusée n'atteint pas le protocole.
        assert_eq!(rec.lines.len(), 1);
    }

    #[test]
    fn error_keeps_exit_code_and_stderr() {
        let (_, r) = run(ERROR, fast(), Recorder::default());
        assert_eq!(r.outcome, Outcome::Completed { code: Some(1) });
        assert_eq!(r.stderr_tail, "Erreur : non connecté");
    }

    #[test]
    fn timeouts() {
        let (_, r) = run(HANG, fast(), Recorder::default());
        assert_eq!(
            r.outcome,
            Outcome::Stopped(StopReason::Timeout(TimeoutKind::FirstByte))
        );
        let (_, r) = run(SILENT_AFTER_INIT, fast(), Recorder::default());
        assert_eq!(
            r.outcome,
            Outcome::Stopped(StopReason::Timeout(TimeoutKind::Silence))
        );
        let chatty = format!("{}\n#sleep 100\n", text_delta("a")).repeat(50);
        let (_, r) = run(
            &chatty,
            Limits {
                total: Duration::from_millis(500),
                ..fast()
            },
            Recorder::default(),
        );
        assert_eq!(
            r.outcome,
            Outcome::Stopped(StopReason::Timeout(TimeoutKind::Total))
        );
        assert!(r.duration < Duration::from_secs(3));
    }

    #[test]
    fn caps() {
        let small = Limits {
            max_output_bytes: 50_000,
            max_line_bytes: 10_000,
            ..fast()
        };
        let (_, r) = run("#flood 200000\n", small, Recorder::default());
        assert_eq!(
            r.outcome,
            Outcome::Stopped(StopReason::TooLarge(TooLargeKind::Output))
        );
        assert!(r.stdout_bytes <= 50_000 + 64 * 1024);
        let (_, r) = run("#longline 20000\n", small, Recorder::default());
        assert_eq!(
            r.outcome,
            Outcome::Stopped(StopReason::TooLarge(TooLargeKind::Line))
        );
        let (_, r) = run(
            "#flood 5000\n",
            fast(),
            Recorder {
                max_text: Some(1500),
                ..Recorder::default()
            },
        );
        assert_eq!(
            r.outcome,
            Outcome::Stopped(StopReason::TooLarge(TooLargeKind::Text))
        );
    }

    #[test]
    fn cancel_stops_a_hanging_script() {
        let (tx, rx) = channel();
        let h = ScriptedBackend::new(SILENT_AFTER_INIT)
            .start(
                launch(Limits::default()),
                Recorder::default(),
                move |_, r| {
                    let _ = tx.send(r);
                },
            )
            .unwrap();
        std::thread::sleep(Duration::from_millis(100));
        h.cancel();
        let r = rx.recv_timeout(Duration::from_secs(5)).expect("fin");
        assert_eq!(r.outcome, Outcome::Stopped(StopReason::Cancelled));
        h.join();
    }

    #[test]
    fn invalid_model_or_system_prompt_is_refused_before_running() {
        let l = Launch {
            model: "haiku",
            system_prompt: "-x",
            stdin: String::new(),
            limits: Limits::default(),
        };
        assert!(matches!(
            ScriptedBackend::new(SUCCESS).start(l, Recorder::default(), |_, _| {}),
            Err(StartError::Invalid(_))
        ));
        let l = Launch {
            model: "Haiku",
            system_prompt: "Réécris.",
            stdin: String::new(),
            limits: Limits::default(),
        };
        assert!(matches!(
            ScriptedBackend::new(SUCCESS).start(l, Recorder::default(), |_, _| {}),
            Err(StartError::Invalid(_))
        ));
    }

    #[test]
    fn result_then_hang_completes_without_error() {
        // `result` reçu puis plus rien : pas de délai de silence, arrêt sans
        // erreur après `exit_grace`.
        let text = format!(
            "{SUCCESS}#hang
"
        );
        let limits = Limits {
            silence: Duration::from_secs(30),
            exit_grace: Duration::from_millis(200),
            ..Limits::default()
        };
        let (rec, r) = run(&text, limits, Recorder::default());
        assert_eq!(r.outcome, Outcome::Completed { code: None });
        assert_eq!(rec.text, "Le chat dort sur le canapé.");
        assert!(r.duration < Duration::from_secs(5));
    }

    #[test]
    fn cancel_never_blocks_on_a_full_channel() {
        // Le superviseur traite lentement ; le lecteur remplit le canal borné.
        struct Slow;
        impl StreamHandler for Slow {
            fn on_line(&mut self, _: &str) -> super::super::run::Flow {
                std::thread::sleep(Duration::from_millis(20));
                super::super::run::Flow::Continue
            }
        }
        let (tx, rx) = channel();
        let h = ScriptedBackend::new(
            "#flood 10000000
",
        )
        .start(launch(Limits::default()), Slow, move |_, r| {
            let _ = tx.send(r);
        })
        .unwrap();
        std::thread::sleep(Duration::from_millis(200));
        let t = Instant::now();
        h.cancel();
        assert!(t.elapsed() < Duration::from_millis(50), "cancel() a bloqué");
        let r = rx.recv_timeout(Duration::from_secs(10)).expect("fin");
        assert_eq!(r.outcome, Outcome::Stopped(StopReason::Cancelled));
        h.join();
    }
}
