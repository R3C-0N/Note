//! Lecture de la sortie `--output-format stream-json --verbose
//! --include-partial-messages` du CLI Claude Code (une ligne JSON par
//! message ; formats observés au lot 0, CLI 2.1.339) et traduction en
//! événements `ai-stream`.
//!
//! Lecture **tolérante** : ordre des clés libre, champs inconnus ignorés,
//! ligne illisible (JSON invalide, tronquée) ou type inconnu ignorés et
//! comptés. Messages utiles :
//!
//! - `system/init` : modèle (journal) et source d'authentification :
//!   `apiKeySource` présent et différent de `none` (clé API, facturation à
//!   l'usage) ⇒ arrêt `apiKeyBilling` (décision Q1 : abonnement seulement) ;
//! - `stream_event` / `content_block_delta` / `text_delta` : texte en flux
//!   (les `thinking_delta` sont ignorés) ;
//! - `assistant` : texte complet, **de secours** si aucun delta n'est venu ;
//! - `rate_limit_event` : alerte de quota (≥ 90 % ou limite atteinte) ;
//! - `result` : fin (`is_error`, `api_error_status`, coût, jetons, durée) ;
//! - toute demande d'outil (`tool_use`, `server_tool_use`, `control_request`,
//!   message d'un sous-agent) ⇒ arrêt `toolRefused` (le CLI est lancé sans
//!   outils : ne doit jamais arriver).
//!
//! [`Decoder`] garantit **un seul** événement final (`done` ou `error`) ;
//! après lui, tout est ignoré. Il ne garde aucun texte de la réponse (le
//! journal n'en reçoit que des tailles).

use serde_json::Value;

use crate::dto::{AiError, AiErrorCode, AiPhase, AiQuota, AiQuotaWindow};
use crate::events::AiStreamEvent;

/// Longueur maximale d'une ligne (octets) : au-delà, `tooLarge`.
pub const MAX_LINE_BYTES: usize = 1024 * 1024;
/// Taille maximale de la sortie standard (octets). Une ligne de delta pèse
/// ~330 octets pour quelques caractères (lot 0) : 2 Mo couperaient une
/// réponse vers 30 000 caractères, d'où 16 Mo pour tenir
/// [`MAX_RESPONSE_CHARS`].
pub const MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
/// Longueur maximale de la réponse (caractères) : au-delà, `tooLarge`.
pub const MAX_RESPONSE_CHARS: usize = 200_000;
/// Seuil d'alerte de quota (part utilisée d'une fenêtre).
pub const QUOTA_ALERT_THRESHOLD: f64 = 0.9;

/// Fin d'une requête (`type: "result"`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CliResult {
    pub is_error: bool,
    pub subtype: Option<String>,
    /// Texte final (réponse, ou message d'erreur du CLI).
    pub result: Option<String>,
    pub api_error_status: Option<i64>,
    pub cost_usd: Option<f64>,
    /// Jetons d'entrée, cache compris.
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub duration_ms: Option<u64>,
}

/// Fenêtre de limite lue dans `rate_limit_event`.
#[derive(Debug, Clone, PartialEq)]
pub struct RateWindow {
    pub window: AiQuotaWindow,
    pub utilization: Option<f64>,
    pub resets_at: Option<f64>,
    /// `allowed`, `allowed_warning`, `rejected`…
    pub status: Option<String>,
}

/// Message utile d'une ligne.
#[derive(Debug, Clone, PartialEq)]
pub enum CliMessage {
    Init {
        model: Option<String>,
        api_key_source: Option<String>,
    },
    TextDelta(String),
    AssistantText(String),
    ToolUse {
        name: String,
    },
    RateLimit(Vec<RateWindow>),
    Result(CliResult),
    /// Type connu sans intérêt ou inconnu.
    Ignored,
}

/// Ligne refusée.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineError {
    TooLong,
    InvalidJson,
}

/// Analyse une ligne (sans fin de ligne).
pub fn parse_line(line: &str) -> Result<CliMessage, LineError> {
    if line.len() > MAX_LINE_BYTES {
        return Err(LineError::TooLong);
    }
    let v: Value = serde_json::from_str(line.trim()).map_err(|_| LineError::InvalidJson)?;
    let Some(obj) = v.as_object() else {
        return Err(LineError::InvalidJson);
    };
    // Message d'un sous-agent ou résultat d'outil : il y a eu un outil.
    if obj.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
        return Ok(CliMessage::ToolUse {
            name: "parent_tool_use_id".into(),
        });
    }
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
    Ok(match kind {
        "system" if str_at(&v, &["subtype"]) == Some("init") => CliMessage::Init {
            model: str_at(&v, &["model"]).map(str::to_string),
            api_key_source: str_at(&v, &["apiKeySource"]).map(str::to_string),
        },
        "stream_event" => parse_stream_event(&v["event"]),
        "assistant" => parse_assistant(&v["message"]),
        "user" => {
            let has_tool_result = v["message"]["content"]
                .as_array()
                .is_some_and(|c| c.iter().any(|b| b["type"] == "tool_result"));
            if has_tool_result {
                CliMessage::ToolUse {
                    name: "tool_result".into(),
                }
            } else {
                CliMessage::Ignored
            }
        }
        "control_request" => CliMessage::ToolUse {
            name: "control_request".into(),
        },
        "rate_limit_event" => CliMessage::RateLimit(parse_rate_limit(&v["rate_limit_info"])),
        "result" => CliMessage::Result(parse_result(&v)),
        _ => CliMessage::Ignored,
    })
}

fn str_at<'a>(v: &'a Value, path: &[&str]) -> Option<&'a str> {
    path.iter().try_fold(v, |v, k| v.get(*k))?.as_str()
}

fn is_tool_block(block: &Value) -> bool {
    matches!(
        block["type"].as_str(),
        Some("tool_use" | "server_tool_use" | "mcp_tool_use")
    )
}

fn parse_stream_event(event: &Value) -> CliMessage {
    match event["type"].as_str() {
        Some("content_block_delta") => match event["delta"]["type"].as_str() {
            Some("text_delta") => event["delta"]["text"]
                .as_str()
                .map_or(CliMessage::Ignored, |t| {
                    CliMessage::TextDelta(t.to_string())
                }),
            Some("input_json_delta") => CliMessage::ToolUse {
                name: "input_json_delta".into(),
            },
            _ => CliMessage::Ignored,
        },
        Some("content_block_start") if is_tool_block(&event["content_block"]) => {
            CliMessage::ToolUse {
                name: event["content_block"]["name"]
                    .as_str()
                    .unwrap_or("?")
                    .to_string(),
            }
        }
        _ => CliMessage::Ignored,
    }
}

fn parse_assistant(message: &Value) -> CliMessage {
    let Some(content) = message["content"].as_array() else {
        return CliMessage::Ignored;
    };
    if let Some(tool) = content.iter().find(|b| is_tool_block(b)) {
        return CliMessage::ToolUse {
            name: tool["name"].as_str().unwrap_or("?").to_string(),
        };
    }
    let text: String = content
        .iter()
        .filter(|b| b["type"] == "text")
        .filter_map(|b| b["text"].as_str())
        .collect();
    CliMessage::AssistantText(text)
}

fn window_of(name: &str) -> AiQuotaWindow {
    match name {
        "five_hour" => AiQuotaWindow::FiveHour,
        "seven_day" => AiQuotaWindow::SevenDay,
        _ => AiQuotaWindow::Other,
    }
}

fn parse_rate_limit(info: &Value) -> Vec<RateWindow> {
    let mut windows = Vec::new();
    if let Some(unified) = info["unifiedWindows"].as_object() {
        for (name, w) in unified {
            windows.push(RateWindow {
                window: window_of(name),
                utilization: w["utilization"].as_f64(),
                resets_at: w["resetsAt"].as_f64(),
                status: w["status"].as_str().map(str::to_string),
            });
        }
    }
    // Fenêtre principale (si absente de `unifiedWindows`).
    let main = window_of(info["rateLimitType"].as_str().unwrap_or(""));
    if info.is_object()
        && !windows
            .iter()
            .any(|w| w.window == main && main != AiQuotaWindow::Other)
    {
        windows.push(RateWindow {
            window: main,
            utilization: info["utilization"].as_f64(),
            resets_at: info["resetsAt"].as_f64(),
            status: info["status"].as_str().map(str::to_string),
        });
    }
    windows
}

fn parse_result(v: &Value) -> CliResult {
    let usage = &v["usage"];
    let input = [
        "input_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
    ]
    .iter()
    .filter_map(|k| usage[*k].as_u64())
    .reduce(|a, b| a + b);
    CliResult {
        is_error: v["is_error"].as_bool().unwrap_or(false),
        subtype: v["subtype"].as_str().map(str::to_string),
        result: v["result"].as_str().map(str::to_string),
        api_error_status: v["api_error_status"].as_i64(),
        cost_usd: v["total_cost_usd"].as_f64(),
        input_tokens: input,
        output_tokens: usage["output_tokens"].as_u64(),
        duration_ms: v["duration_ms"].as_u64(),
    }
}

/// Alerte à émettre pour ces fenêtres : la plus grave (limite atteinte,
/// sinon la plus utilisée au-delà du seuil), ou `None`.
pub fn quota_alert(windows: &[RateWindow]) -> Option<AiQuota> {
    windows
        .iter()
        .filter_map(|w| {
            let blocked = w.status.as_deref() == Some("rejected");
            let utilization = w.utilization.unwrap_or(if blocked { 1.0 } else { 0.0 });
            (blocked || utilization >= QUOTA_ALERT_THRESHOLD).then_some(AiQuota {
                window: w.window,
                utilization: utilization.clamp(0.0, 1.0),
                resets_at: w.resets_at,
                blocked,
            })
        })
        .max_by(|a, b| {
            (a.blocked, a.utilization)
                .partial_cmp(&(b.blocked, b.utilization))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
}

/// Code d'erreur d'une fin en échec (résultat en erreur, ou processus sorti
/// sans résultat) : non connecté, limite atteinte, sinon échec du CLI.
pub fn classify_failure(
    result: Option<&CliResult>,
    stderr_tail: &str,
    quota_blocked: bool,
) -> AiErrorCode {
    let status = result.and_then(|r| r.api_error_status);
    let text = format!(
        "{} {}",
        result.and_then(|r| r.result.as_deref()).unwrap_or(""),
        stderr_tail
    )
    .to_lowercase();
    const LOGIN: &[&str] = &[
        "not logged in",
        "/login",
        "invalid api key",
        "authentication_error",
        "authentication failed",
        "oauth token",
        "token has expired",
        "please log in",
        "login required",
        "unauthorized",
    ];
    const RATE: &[&str] = &[
        "usage limit",
        "rate limit",
        "rate_limit",
        "limit reached",
        "quota",
    ];
    if status == Some(429) || quota_blocked {
        AiErrorCode::RateLimited
    } else if status == Some(401) || LOGIN.iter().any(|p| text.contains(p)) {
        AiErrorCode::NotLoggedIn
    } else if RATE.iter().any(|p| text.contains(p)) {
        AiErrorCode::RateLimited
    } else {
        AiErrorCode::ProcessFailed
    }
}

/// Bilan pour le journal : **aucun texte**.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Summary {
    pub model: Option<String>,
    pub cost_usd: Option<f64>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    /// Durée annoncée par le CLI.
    pub cli_duration_ms: Option<u64>,
    /// Caractères de réponse transmis au front.
    pub response_chars: usize,
    /// Lignes illisibles ignorées.
    pub invalid_lines: usize,
    /// `None` : en cours ; `Some(None)` : fini normalement ; `Some(Some(code))` : en erreur.
    pub outcome: Option<Option<AiErrorCode>>,
    /// Nom de l'outil demandé (cas `toolRefused`).
    pub refused_tool: Option<String>,
}

/// Traduit les lignes du CLI en événements `ai-stream`.
#[derive(Debug, Default)]
pub struct Decoder {
    summary: Summary,
    saw_delta: bool,
    /// Texte complet de secours (messages `assistant`), si aucun delta.
    fallback: String,
    quota_blocked: bool,
    last_quota: Option<AiQuota>,
    /// Arrêt décidé par le protocole : le superviseur doit tuer le processus.
    stop: Option<AiErrorCode>,
}

impl Decoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Événement final déjà émis.
    pub fn is_finished(&self) -> bool {
        self.summary.outcome.is_some()
    }

    /// Arrêt demandé par le protocole (`toolRefused`, `tooLarge`, `apiKeyBilling`) : le
    /// superviseur doit tuer le processus. L'événement `error` est déjà émis.
    pub fn stop_requested(&self) -> Option<AiErrorCode> {
        self.stop
    }

    pub fn summary(&self) -> &Summary {
        &self.summary
    }

    fn finish(&mut self, out: &mut Vec<AiStreamEvent>, error: Option<AiError>) {
        if self.is_finished() {
            return;
        }
        self.summary.outcome = Some(error.as_ref().map(|e| e.code));
        out.push(match error {
            None => AiStreamEvent::Done,
            Some(error) => AiStreamEvent::Error { error },
        });
    }

    fn fail_and_stop(&mut self, out: &mut Vec<AiStreamEvent>, code: AiErrorCode) {
        if !self.is_finished() {
            self.stop = Some(code);
        }
        self.finish(out, Some(AiError::new(code)));
    }

    /// Texte à transmettre (plafond de réponse appliqué).
    fn push_text(&mut self, out: &mut Vec<AiStreamEvent>, text: &str) {
        if text.is_empty() {
            return;
        }
        let n = text.chars().count();
        if self.summary.response_chars + n > MAX_RESPONSE_CHARS {
            self.fail_and_stop(out, AiErrorCode::TooLarge);
            return;
        }
        if self.summary.response_chars == 0 {
            out.push(AiStreamEvent::Status {
                phase: AiPhase::Writing,
            });
        }
        self.summary.response_chars += n;
        out.push(AiStreamEvent::Delta {
            text: text.to_string(),
        });
    }

    /// Une ligne de la sortie standard (sans fin de ligne).
    pub fn on_line(&mut self, line: &str) -> Vec<AiStreamEvent> {
        let mut out = Vec::new();
        if self.is_finished() || line.trim().is_empty() {
            return out;
        }
        let message = match parse_line(line) {
            Ok(m) => m,
            Err(LineError::TooLong) => {
                self.fail_and_stop(&mut out, AiErrorCode::TooLarge);
                return out;
            }
            Err(LineError::InvalidJson) => {
                self.summary.invalid_lines += 1;
                return out;
            }
        };
        match message {
            CliMessage::Init {
                model,
                api_key_source,
            } => {
                self.summary.model = model.or(self.summary.model.take());
                if api_key_source
                    .as_deref()
                    .is_some_and(|s| !s.eq_ignore_ascii_case("none"))
                {
                    self.fail_and_stop(&mut out, AiErrorCode::ApiKeyBilling);
                }
            }
            CliMessage::TextDelta(t) => {
                self.saw_delta = true;
                self.push_text(&mut out, &t);
            }
            CliMessage::AssistantText(t) => {
                if self.fallback.len() + t.len() <= MAX_LINE_BYTES {
                    self.fallback.push_str(&t);
                }
            }
            CliMessage::ToolUse { name } => {
                self.summary.refused_tool = Some(name);
                self.fail_and_stop(&mut out, AiErrorCode::ToolRefused);
            }
            CliMessage::RateLimit(windows) => {
                if let Some(q) = quota_alert(&windows) {
                    self.quota_blocked |= q.blocked;
                    if self.last_quota.as_ref() != Some(&q) {
                        self.last_quota = Some(q.clone());
                        out.push(AiStreamEvent::Quota { quota: q });
                    }
                }
            }
            CliMessage::Result(r) => {
                self.summary.cost_usd = r.cost_usd;
                self.summary.input_tokens = r.input_tokens;
                self.summary.output_tokens = r.output_tokens;
                self.summary.cli_duration_ms = r.duration_ms;
                if r.is_error {
                    let code = classify_failure(Some(&r), "", self.quota_blocked);
                    self.finish(&mut out, Some(AiError::new(code)));
                } else {
                    if !self.saw_delta {
                        let text = if self.fallback.is_empty() {
                            r.result.clone().unwrap_or_default()
                        } else {
                            std::mem::take(&mut self.fallback)
                        };
                        self.push_text(&mut out, &text);
                    }
                    self.finish(&mut out, None);
                }
            }
            CliMessage::Ignored => {}
        }
        out
    }

    /// Arrêt par le superviseur (annulation, délai, plafond de sortie) :
    /// événement final `error` si aucun n'est encore parti.
    pub fn on_stopped(&mut self, code: AiErrorCode) -> Vec<AiStreamEvent> {
        let mut out = Vec::new();
        self.finish(&mut out, Some(AiError::new(code)));
        out
    }

    /// Fin du processus (sortie standard fermée). Sans ligne `result` :
    /// réponse gardée si le processus a réussi et qu'un texte est arrivé,
    /// sinon erreur classée d'après la fin de stderr.
    pub fn on_exit(&mut self, exit_code: Option<i32>, stderr_tail: &str) -> Vec<AiStreamEvent> {
        let mut out = Vec::new();
        if self.is_finished() {
            return out;
        }
        if exit_code == Some(0) {
            if !self.saw_delta && !self.fallback.is_empty() {
                let text = std::mem::take(&mut self.fallback);
                self.push_text(&mut out, &text);
            }
            if self.summary.response_chars > 0 {
                self.finish(&mut out, None);
                return out;
            }
        }
        let code = classify_failure(None, stderr_tail, self.quota_blocked);
        self.finish(&mut out, Some(AiError::new(code)));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    macro_rules! fixture {
        ($name:literal) => {
            include_str!(concat!("../../tests/fixtures/ai/", $name))
        };
    }

    /// Rejoue un fichier NDJSON ligne à ligne (fin de ligne Windows tolérée).
    fn replay(ndjson: &str) -> (Decoder, Vec<AiStreamEvent>) {
        let mut d = Decoder::new();
        let mut events = Vec::new();
        for line in ndjson.split('\n') {
            events.extend(d.on_line(line.trim_end_matches('\r')));
        }
        (d, events)
    }

    fn text_of(events: &[AiStreamEvent]) -> String {
        events
            .iter()
            .filter_map(|e| {
                if let AiStreamEvent::Delta { text } = e {
                    Some(text.as_str())
                } else {
                    None
                }
            })
            .collect()
    }

    fn finals(events: &[AiStreamEvent]) -> Vec<&AiStreamEvent> {
        events
            .iter()
            .filter(|e| matches!(e, AiStreamEvent::Done | AiStreamEvent::Error { .. }))
            .collect()
    }

    fn error_code(events: &[AiStreamEvent]) -> Option<AiErrorCode> {
        events.iter().find_map(|e| {
            if let AiStreamEvent::Error { error } = e {
                Some(error.code)
            } else {
                None
            }
        })
    }

    #[test]
    fn success_fixture_streams_deltas_quota_then_done() {
        let (d, events) = replay(fixture!("success.jsonl"));
        assert_eq!(
            text_of(&events),
            "Le chat dort sur le canapé, ou : sur le canapé, le chat est en train de dormir."
        );
        assert_eq!(
            events[0],
            AiStreamEvent::Status {
                phase: AiPhase::Writing
            }
        );
        assert_eq!(events.last(), Some(&AiStreamEvent::Done));
        assert_eq!(finals(&events).len(), 1);
        // rate_limit_event : five_hour à 0,9 (allowed_warning) ⇒ alerte.
        let quota = events
            .iter()
            .find_map(|e| {
                if let AiStreamEvent::Quota { quota } = e {
                    Some(quota.clone())
                } else {
                    None
                }
            })
            .unwrap();
        assert_eq!(
            quota,
            AiQuota {
                window: AiQuotaWindow::FiveHour,
                utilization: 0.9,
                resets_at: Some(1796818200.0),
                blocked: false
            }
        );
        let s = d.summary();
        assert_eq!(s.model.as_deref(), Some("claude-haiku-5-5"));
        assert_eq!(s.input_tokens, Some(2 + 1012));
        assert_eq!(s.output_tokens, Some(36));
        assert!(s.cost_usd.unwrap() > 0.0);
        assert_eq!(s.cli_duration_ms, Some(3377));
        assert_eq!(s.outcome, Some(None));
        assert_eq!(s.invalid_lines, 0);
        assert_eq!(s.response_chars, text_of(&events).chars().count());
        assert!(d.stop_requested().is_none());
    }

    #[test]
    fn assistant_text_is_the_fallback_without_deltas() {
        let (_, events) = replay(fixture!("fallback_assistant.jsonl"));
        assert_eq!(text_of(&events), "Réponse sans flux.");
        assert_eq!(events.last(), Some(&AiStreamEvent::Done));
    }

    #[test]
    fn error_result_never_shows_the_cli_text() {
        let (d, events) = replay(fixture!("not_logged_in.jsonl"));
        assert_eq!(text_of(&events), "");
        assert_eq!(error_code(&events), Some(AiErrorCode::NotLoggedIn));
        assert_eq!(finals(&events).len(), 1);
        assert_eq!(d.summary().outcome, Some(Some(AiErrorCode::NotLoggedIn)));
    }

    #[test]
    fn rejected_quota_gives_blocked_alert_and_rate_limited() {
        let (_, events) = replay(fixture!("rate_limited.jsonl"));
        let quota = events
            .iter()
            .find_map(|e| {
                if let AiStreamEvent::Quota { quota } = e {
                    Some(quota.clone())
                } else {
                    None
                }
            })
            .unwrap();
        assert!(
            quota.blocked && quota.window == AiQuotaWindow::FiveHour && quota.utilization == 1.0
        );
        assert_eq!(error_code(&events), Some(AiErrorCode::RateLimited));
    }

    #[test]
    fn tool_use_stops_with_tool_refused_and_ignores_the_rest() {
        let (d, events) = replay(fixture!("tool_use.jsonl"));
        assert_eq!(text_of(&events), "Je vais ");
        assert_eq!(error_code(&events), Some(AiErrorCode::ToolRefused));
        assert_eq!(finals(&events).len(), 1);
        assert_eq!(d.stop_requested(), Some(AiErrorCode::ToolRefused));
        assert_eq!(d.summary().refused_tool.as_deref(), Some("Bash"));
    }

    #[test]
    fn api_key_billing_stops_before_any_text() {
        let init = |src: &str| {
            format!(r#"{{"type":"system","subtype":"init","model":"m","apiKeySource":"{src}"}}"#)
        };
        for src in ["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key"] {
            let mut d = Decoder::new();
            let events = d.on_line(&init(src));
            assert_eq!(
                error_code(&events),
                Some(AiErrorCode::ApiKeyBilling),
                "{src}"
            );
            assert_eq!(d.stop_requested(), Some(AiErrorCode::ApiKeyBilling));
            assert!(d.on_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}}"#).is_empty());
        }
        // Abonnement (`none`) ou champ absent : accepté.
        for line in [
            init("none"),
            r#"{"type":"system","subtype":"init","model":"m"}"#.to_string(),
        ] {
            let mut d = Decoder::new();
            assert!(d.on_line(&line).is_empty());
            assert!(d.stop_requested().is_none());
        }
    }

    #[test]
    fn other_tool_signals_are_refused() {
        for line in [
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"a"},{"type":"tool_use","name":"Edit"}]}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"server_tool_use","name":"web_search"}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{"}}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"x"}]}}"#,
            r#"{"type":"control_request","request":{"subtype":"can_use_tool"}}"#,
            r#"{"type":"stream_event","parent_tool_use_id":"toolu_1","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}}"#,
        ] {
            let mut d = Decoder::new();
            let events = d.on_line(line);
            assert_eq!(
                error_code(&events),
                Some(AiErrorCode::ToolRefused),
                "{line}"
            );
        }
    }

    #[test]
    fn truncated_output_keeps_text_on_clean_exit_or_fails() {
        let (mut d, events) = replay(fixture!("truncated.jsonl"));
        assert_eq!(text_of(&events), "Début coupé");
        assert!(finals(&events).is_empty());
        assert_eq!(d.summary().invalid_lines, 1);
        assert_eq!(d.on_exit(Some(0), ""), vec![AiStreamEvent::Done]);
        let (mut d, _) = replay(fixture!("truncated.jsonl"));
        assert_eq!(
            error_code(&d.on_exit(Some(1), "boom")),
            Some(AiErrorCode::ProcessFailed)
        );
        // Rien reçu, sortie 0 : échec quand même.
        assert_eq!(
            error_code(&Decoder::new().on_exit(Some(0), "")),
            Some(AiErrorCode::ProcessFailed)
        );
    }

    #[test]
    fn invalid_and_unknown_lines_are_ignored() {
        let (d, events) = replay(fixture!("invalid_json.jsonl"));
        assert_eq!(text_of(&events), "Bonjour");
        assert_eq!(events.last(), Some(&AiStreamEvent::Done));
        assert_eq!(d.summary().invalid_lines, 3);
    }

    #[test]
    fn stderr_classifies_failures_without_result() {
        assert_eq!(
            error_code(&Decoder::new().on_exit(Some(1), "Error: Not logged in. Please run /login")),
            Some(AiErrorCode::NotLoggedIn)
        );
        assert_eq!(
            error_code(&Decoder::new().on_exit(Some(1), "Claude usage limit reached")),
            Some(AiErrorCode::RateLimited)
        );
        assert_eq!(
            error_code(&Decoder::new().on_exit(None, "")),
            Some(AiErrorCode::ProcessFailed)
        );
    }

    #[test]
    fn only_one_final_event() {
        let (mut d, _) = replay(fixture!("success.jsonl"));
        assert!(d.on_stopped(AiErrorCode::Cancelled).is_empty());
        assert!(d.on_exit(Some(1), "x").is_empty());
        assert!(d.on_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"après"}}}"#).is_empty());
        let mut d = Decoder::new();
        d.on_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"a"}}}"#);
        assert_eq!(
            error_code(&d.on_stopped(AiErrorCode::Cancelled)),
            Some(AiErrorCode::Cancelled)
        );
        assert!(d.stop_requested().is_none());
        assert!(
            d.on_line(fixture!("success.jsonl").lines().last().unwrap())
                .is_empty()
        );
    }

    #[test]
    fn response_and_line_caps() {
        let mut d = Decoder::new();
        let chunk = "x".repeat(MAX_RESPONSE_CHARS / 2);
        let line = |t: &str| {
            format!(
                r#"{{"type":"stream_event","event":{{"type":"content_block_delta","delta":{{"type":"text_delta","text":"{t}"}}}}}}"#
            )
        };
        assert_eq!(text_of(&d.on_line(&line(&chunk))).len(), chunk.len());
        assert_eq!(text_of(&d.on_line(&line(&chunk))).len(), chunk.len());
        let events = d.on_line(&line("y"));
        assert_eq!(error_code(&events), Some(AiErrorCode::TooLarge));
        assert_eq!(d.stop_requested(), Some(AiErrorCode::TooLarge));
        let mut d = Decoder::new();
        let long = line(&"z".repeat(MAX_LINE_BYTES));
        assert_eq!(error_code(&d.on_line(&long)), Some(AiErrorCode::TooLarge));
    }

    #[test]
    fn quota_alert_threshold_and_dedup() {
        let w = |u: f64, status: &str| RateWindow {
            window: AiQuotaWindow::SevenDay,
            utilization: Some(u),
            resets_at: None,
            status: Some(status.into()),
        };
        assert!(quota_alert(&[w(0.89, "allowed")]).is_none());
        assert_eq!(
            quota_alert(&[w(0.95, "allowed_warning")])
                .unwrap()
                .utilization,
            0.95
        );
        let mut d = Decoder::new();
        let line = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","rateLimitType":"seven_day","utilization":0.92}}"#;
        assert_eq!(d.on_line(line).len(), 1);
        assert!(d.on_line(line).is_empty());
        // Événement sans fenêtre lisible : rien.
        assert!(
            Decoder::new()
                .on_line(r#"{"type":"rate_limit_event"}"#)
                .is_empty()
        );
    }
}
