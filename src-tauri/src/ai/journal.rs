//! Journal local de l'assistant : `ai-log.jsonl` (dans le dossier de données
//! de l'application, `%LOCALAPPDATA%\com.noteapp.desktop`), une ligne JSON par
//! requête, 1 Mo puis rotation vers `ai-log.1.jsonl` (l'ancien est écrasé).
//!
//! **Jamais de texte** : ni note, ni sélection, ni question, ni réponse, ni
//! sortie d'erreur, ni nom de pièce jointe. Seulement des identifiants, des tailles, des durées, le
//! coût indicatif (décision Q18 : coût dans le journal local seulement) et un
//! code d'issue. Les champs textuels libres d'apparence (`action`, `scope`,
//! `model`, `error_code`) sont réduits à des identifiants (`[A-Za-z0-9_-]`,
//! 32 caractères au plus) avant l'écriture.
//!
//! `run::append_log_with_limit` n'est pas réutilisé : il prend un
//! `run::LogEntry` et sa rotation vise toujours `run-log.1.jsonl`.

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::run::{Outcome, RunReport, StopReason, TimeoutKind, TooLargeKind};

/// Nom du journal.
pub const LOG_FILE: &str = "ai-log.jsonl";
/// Journal précédent (rotation).
pub const LOG_FILE_OLD: &str = "ai-log.1.jsonl";
/// Taille avant rotation.
pub const MAX_LOG_BYTES: u64 = 1024 * 1024;

/// Une ligne du journal.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiLogEntry {
    /// Date locale ISO 8601.
    pub at: String,
    pub request_id: Uuid,
    pub workspace_id: Uuid,
    pub page_id: Option<Uuid>,
    /// Identifiant d'action (`rewrite`, `chat`…).
    pub action: String,
    /// Portée (`note`, `workspace`).
    pub scope: String,
    /// Alias de modèle.
    pub model: String,
    /// Octets écrits sur l'entrée standard : depuis 1.5.0, la ligne `stream-json`
    /// entière (enveloppe JSON, texte échappé et base64 des pièces jointes
    /// compris), donc nettement plus que le texte de la demande.
    pub sent_bytes: usize,
    /// Octets lus sur la sortie du CLI.
    pub received_bytes: usize,
    /// Caractères de la réponse texte.
    pub answer_chars: usize,
    pub duration_ms: u64,
    pub first_byte_ms: Option<u64>,
    pub cost_usd: Option<f64>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    /// `ok`, `error` ou `cancelled`.
    pub outcome: String,
    /// Code d'erreur (`timeout`, `toolRefused`…), sans message.
    pub error_code: Option<String>,
    pub exit_code: Option<i32>,
    /// Pièces jointes : nombre, types et octets — **jamais les noms ni le contenu**.
    #[serde(default)]
    pub attachments: super::attach::AttachmentStats,
}

/// Mesures du protocole pour le journal (aucun texte).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Usage {
    pub answer_chars: usize,
    pub cost_usd: Option<f64>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
}

/// Réduit une valeur à un identifiant (jamais de texte libre au journal).
pub fn ident(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(32)
        .collect()
}

/// Code d'erreur d'un arrêt par le superviseur (noms des `AiErrorCode` du
/// contrat, en camelCase), `None` pour une fin naturelle.
pub fn stop_code(outcome: &Outcome) -> Option<&'static str> {
    match outcome {
        Outcome::Completed { .. } | Outcome::Exited { .. } => None,
        Outcome::Stopped(r) => Some(match r {
            StopReason::Cancelled => "cancelled",
            StopReason::Timeout(_) => "timeout",
            StopReason::TooLarge(_) => "tooLarge",
            StopReason::ToolRefused => "toolRefused",
            StopReason::Protocol(_) => "processFailed",
        }),
    }
}

/// Détail technique d'un arrêt (identifiant, pour le journal).
pub fn stop_detail(outcome: &Outcome) -> Option<&'static str> {
    match outcome {
        Outcome::Stopped(StopReason::Timeout(k)) => Some(match k {
            TimeoutKind::FirstByte => "firstByte",
            TimeoutKind::Silence => "silence",
            TimeoutKind::Total => "total",
        }),
        Outcome::Stopped(StopReason::TooLarge(k)) => Some(match k {
            TooLargeKind::Line => "line",
            TooLargeKind::Output => "output",
            TooLargeKind::Text => "text",
        }),
        Outcome::Stopped(StopReason::Protocol(p)) => Some(*p),
        _ => None,
    }
}

/// Contexte de la requête pour le journal.
#[derive(Clone, Debug)]
pub struct RequestInfo<'a> {
    pub request_id: Uuid,
    pub workspace_id: Uuid,
    pub page_id: Option<Uuid>,
    pub action: &'a str,
    pub scope: &'a str,
    pub model: &'a str,
}

impl AiLogEntry {
    /// Ligne d'une requête terminée. `error_code` : code décidé par
    /// l'appelant (protocole : `notLoggedIn`, `rateLimited`…) ; à défaut, celui
    /// de l'arrêt ; à défaut, `processFailed` si le flux s'est fermé sans
    /// `result` avec un code de sortie autre que 0. Une réponse complète
    /// (`Completed`, processus éventuellement tué après le délai de grâce)
    /// n'est pas une erreur.
    pub fn from_report(
        info: &RequestInfo<'_>,
        report: &RunReport,
        usage: Usage,
        error_code: Option<&str>,
    ) -> Self {
        let exit_code = match report.outcome {
            Outcome::Completed { code } | Outcome::Exited { code } => code,
            Outcome::Stopped(_) => None,
        };
        let error_code = error_code
            .map(str::to_string)
            .or_else(|| stop_code(&report.outcome).map(str::to_string))
            .or_else(|| match report.outcome {
                Outcome::Completed { .. } | Outcome::Exited { code: Some(0) } => None,
                _ => Some("processFailed".to_string()),
            });
        let outcome = match error_code.as_deref() {
            None => "ok",
            Some("cancelled") => "cancelled",
            Some(_) => "error",
        };
        let error_code = error_code.map(|c| match stop_detail(&report.outcome) {
            Some(d) if c != "cancelled" => format!("{c}-{d}"),
            _ => c,
        });
        AiLogEntry {
            at: chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false),
            request_id: info.request_id,
            workspace_id: info.workspace_id,
            page_id: info.page_id,
            action: info.action.to_string(),
            scope: info.scope.to_string(),
            model: info.model.to_string(),
            sent_bytes: report.stdin_bytes,
            received_bytes: report.stdout_bytes,
            answer_chars: usage.answer_chars,
            duration_ms: report.duration.as_millis() as u64,
            first_byte_ms: report.first_byte.map(|d| d.as_millis() as u64),
            cost_usd: usage.cost_usd.filter(|c| c.is_finite() && *c >= 0.0),
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            outcome: outcome.to_string(),
            error_code,
            exit_code,
            attachments: super::attach::AttachmentStats::default(),
        }
    }

    /// Champs d'apparence textuelle réduits à des identifiants.
    fn sanitized(&self) -> Self {
        let mut e = self.clone();
        e.action = ident(&e.action);
        e.scope = ident(&e.scope);
        e.model = ident(&e.model);
        e.outcome = ident(&e.outcome);
        e.error_code = e.error_code.as_deref().map(ident);
        e.at =
            e.at.chars()
                .filter(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '-' | '+' | '.' | 'T'))
                .take(40)
                .collect();
        e
    }
}

/// Journal sérialisé (requêtes simultanées).
#[derive(Debug)]
pub struct Journal {
    pub path: PathBuf,
    pub max_bytes: u64,
    lock: Mutex<()>,
}

impl Journal {
    /// `ai-log.jsonl` dans `log_dir`.
    pub fn new(log_dir: &Path) -> Self {
        Journal {
            path: log_dir.join(LOG_FILE),
            max_bytes: MAX_LOG_BYTES,
            lock: Mutex::new(()),
        }
    }

    /// Ajoute une ligne (rotation au-delà de `max_bytes`). Au mieux : une
    /// erreur d'écriture ne doit pas faire échouer la requête.
    pub fn append(&self, entry: &AiLogEntry) -> std::io::Result<()> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dir) = self.path.parent() {
            fs::create_dir_all(dir)?;
        }
        if fs::metadata(&self.path).is_ok_and(|m| m.len() >= self.max_bytes) {
            let old = self.path.with_file_name(LOG_FILE_OLD);
            let _ = fs::remove_file(&old);
            fs::rename(&self.path, &old)?;
        }
        let mut line = serde_json::to_string(&entry.sanitized()).map_err(std::io::Error::other)?;
        line.push('\n');
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?
            .write_all(line.as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn report(outcome: Outcome) -> RunReport {
        RunReport {
            outcome,
            duration: Duration::from_millis(1234),
            first_byte: Some(Duration::from_millis(500)),
            stdin_bytes: 42,
            stdout_bytes: 4096,
            stderr_tail: "Secret dans stderr".into(),
        }
    }

    fn info() -> RequestInfo<'static> {
        RequestInfo {
            request_id: Uuid::nil(),
            workspace_id: Uuid::nil(),
            page_id: None,
            action: "rewrite",
            scope: "note",
            model: "haiku",
        }
    }

    #[test]
    fn codes_and_outcomes() {
        let ok = AiLogEntry::from_report(
            &info(),
            &report(Outcome::Exited { code: Some(0) }),
            Usage::default(),
            None,
        );
        assert_eq!(
            (ok.outcome.as_str(), ok.error_code.as_deref(), ok.exit_code),
            ("ok", None, Some(0))
        );
        let failed = AiLogEntry::from_report(
            &info(),
            &report(Outcome::Exited { code: Some(1) }),
            Usage::default(),
            None,
        );
        assert_eq!(
            (failed.outcome.as_str(), failed.error_code.as_deref()),
            ("error", Some("processFailed"))
        );
        let nl = AiLogEntry::from_report(
            &info(),
            &report(Outcome::Exited { code: Some(1) }),
            Usage::default(),
            Some("notLoggedIn"),
        );
        assert_eq!(nl.error_code.as_deref(), Some("notLoggedIn"));
        let c = AiLogEntry::from_report(
            &info(),
            &report(Outcome::Stopped(StopReason::Cancelled)),
            Usage::default(),
            None,
        );
        assert_eq!(
            (c.outcome.as_str(), c.error_code.as_deref()),
            ("cancelled", Some("cancelled"))
        );
        let done = AiLogEntry::from_report(
            &info(),
            &report(Outcome::Completed { code: None }),
            Usage::default(),
            None,
        );
        assert_eq!(
            (done.outcome.as_str(), done.error_code.as_deref()),
            ("ok", None)
        );
        let t = AiLogEntry::from_report(
            &info(),
            &report(Outcome::Stopped(StopReason::Timeout(TimeoutKind::Silence))),
            Usage::default(),
            None,
        );
        assert_eq!(t.error_code.as_deref(), Some("timeout-silence"));
    }

    #[test]
    fn written_lines_hold_no_text_and_rotate() {
        let dir = tempfile::tempdir().unwrap();
        let mut j = Journal::new(dir.path());
        j.max_bytes = 600;
        let e = AiLogEntry::from_report(
            &info(),
            &report(Outcome::Exited { code: Some(0) }),
            Usage {
                answer_chars: 27,
                cost_usd: Some(0.0002206),
                input_tokens: Some(2),
                output_tokens: Some(36),
            },
            None,
        );
        j.append(&e).unwrap();
        let text = fs::read_to_string(&j.path).unwrap();
        // Ni la fin de stderr, ni aucune espace (aucune phrase).
        assert!(!text.contains("Secret") && !text.contains(' '), "{text}");
        let back: AiLogEntry = serde_json::from_str(text.trim()).unwrap();
        assert_eq!(back.cost_usd, Some(0.0002206));
        assert_eq!(
            (
                back.sent_bytes,
                back.received_bytes,
                back.answer_chars,
                back.duration_ms
            ),
            (42, 4096, 27, 1234)
        );
        // Un champ détourné pour porter du texte est réduit à un identifiant.
        let mut bad = e.clone();
        bad.action = "rewrite <note>Le texte d'une note entière</note>".into();
        bad.model = "haiku
phrase"
            .into();
        j.append(&bad).unwrap();
        let last = fs::read_to_string(&j.path)
            .unwrap()
            .lines()
            .last()
            .unwrap()
            .to_string();
        let back: AiLogEntry = serde_json::from_str(&last).unwrap();
        assert!(
            back.action.len() <= 32 && !back.action.contains('<') && !back.action.contains(' '),
            "{}",
            back.action
        );
        assert_eq!(back.model, "haikuphrase");
        for _ in 0..5 {
            j.append(&e).unwrap();
        }
        assert!(dir.path().join(LOG_FILE_OLD).exists());
        assert!(fs::metadata(&j.path).unwrap().len() < 1200);
    }
}
