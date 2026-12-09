//! Assistant IA : le CLI Claude Code (`claude.exe`, abonnement de
//! l'utilisateur) lancé en sous-processus, **sans aucun outil**.
//!
//! - [`prompt`] : consignes (prompts système) **constantes** par action et
//!   mise en forme du message envoyé sur l'entrée standard (contexte borné,
//!   délimiteurs neutralisés) ;
//! - [`protocol`] : lecture tolérante de la sortie `stream-json` du CLI et
//!   traduction en événements `ai-stream` ;
//! - `locate`, `spawn`, `run`, `journal`, `testing` : recherche du CLI,
//!   lancement (arguments constants, environnement filtré, Job Object),
//!   supervision (délais, plafonds, annulation), journal sans texte, doublures.
//!
//! Le front n'envoie qu'une [`AiAction`] et des paramètres bornés
//! ([`AiRequest`]) : il ne peut jamais fabriquer de consigne.

pub mod journal;
pub mod locate;
pub mod prompt;
pub mod protocol;
pub mod run;
pub mod spawn;
#[cfg(any(test, feature = "test-hooks"))]
pub mod testing;

use uuid::Uuid;

pub use crate::dto::{
    AiAction, AiError, AiErrorCode, AiLanguage, AiModel, AiModels, AiPhase, AiQuota, AiQuotaWindow, AiRequest, AiRole, AiScope, AiSource, AiTurn,
};
pub use crate::events::{AiStream, AiStreamEvent};

impl AiModel {
    /// Alias passé à `--model` (liste fermée = `spawn::MODEL_ALIASES`).
    pub fn cli_alias(self) -> &'static str {
        match self {
            Self::Haiku => "haiku",
            Self::Sonnet => "sonnet",
            Self::Opus => "opus",
        }
    }
}

impl AiAction {
    pub const ALL: [AiAction; 11] = [
        Self::Chat,
        Self::Explain,
        Self::Rewrite,
        Self::Shorten,
        Self::Expand,
        Self::Translate,
        Self::Write,
        Self::Continue,
        Self::Summarize,
        Self::Chart,
        Self::SuggestEmoji,
    ];

    /// Réponse affichée dans le panneau (`chat`, `explain`) ; sinon dans
    /// l'éditeur (pilule, slash, extras).
    pub fn in_panel(self) -> bool {
        matches!(self, Self::Chat | Self::Explain)
    }

    /// Nom court (journal).
    pub fn id(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::Explain => "explain",
            Self::Rewrite => "rewrite",
            Self::Shorten => "shorten",
            Self::Expand => "expand",
            Self::Translate => "translate",
            Self::Write => "write",
            Self::Continue => "continue",
            Self::Summarize => "summarize",
            Self::Chart => "chart",
            Self::SuggestEmoji => "suggestEmoji",
        }
    }
}

impl AiErrorCode {
    pub const ALL: [AiErrorCode; 12] = [
        Self::CliMissing,
        Self::CliVersion,
        Self::NotLoggedIn,
        Self::RateLimited,
        Self::Timeout,
        Self::Cancelled,
        Self::ProcessFailed,
        Self::TooLarge,
        Self::ToolRefused,
        Self::WorkspaceChanged,
        Self::Busy,
        Self::Disabled,
    ];

    /// Nom camelCase (= sérialisation, = code du journal).
    pub fn id(self) -> &'static str {
        match self {
            Self::CliMissing => "cliMissing",
            Self::CliVersion => "cliVersion",
            Self::NotLoggedIn => "notLoggedIn",
            Self::RateLimited => "rateLimited",
            Self::Timeout => "timeout",
            Self::Cancelled => "cancelled",
            Self::ProcessFailed => "processFailed",
            Self::TooLarge => "tooLarge",
            Self::ToolRefused => "toolRefused",
            Self::WorkspaceChanged => "workspaceChanged",
            Self::Busy => "busy",
            Self::Disabled => "disabled",
        }
    }
}

impl AiModels {
    /// Modèle d'une action : panneau ou édition.
    pub fn for_action(self, action: AiAction) -> AiModel {
        if action.in_panel() { self.panel } else { self.inline }
    }
}

/// Note lue côté Rust pour la portée « Tout l'espace » (recherche + notes
/// liées), numérotée comme les `[n]` attendus dans la réponse.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextNote {
    pub n: u32,
    pub page_id: Uuid,
    pub title: String,
    pub content: String,
}

/// Demande prête à partir vers le CLI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedRequest {
    pub request_id: Uuid,
    pub workspace_id: Uuid,
    pub page_id: Uuid,
    pub action: AiAction,
    pub scope: AiScope,
    pub model: AiModel,
    /// Constante du code (passée à `--system-prompt`) : aucune donnée de
    /// l'utilisateur.
    pub system_prompt: &'static str,
    /// Message de l'utilisateur, écrit sur l'entrée standard (jamais sur la
    /// ligne de commande).
    pub user_prompt: String,
    /// Notes réellement incluses (portée « Tout l'espace ») : événement `sources`.
    pub sources: Vec<AiSource>,
}

/// Refus de préparation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrepareError {
    /// Champ requis absent ou vide, valeur incohérente : `invalidInput`.
    Invalid(String),
    /// Texte trop long (sélection, question…) : `refused` / `tooLarge`.
    TooLarge(String),
}

impl std::fmt::Display for PrepareError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(m) | Self::TooLarge(m) => f.write_str(m),
        }
    }
}

impl PrepareError {
    /// Refus à renvoyer dans `AiStart::Refused` (`tooLarge`), ou `None` pour
    /// une erreur de commande (`invalidInput`).
    pub fn as_ai_error(&self) -> Option<AiError> {
        match self {
            Self::TooLarge(m) => Some(AiError::with_message(AiErrorCode::TooLarge, m.clone())),
            Self::Invalid(_) => None,
        }
    }
}

/// Prépare la demande : consigne de l'action (constante), message borné,
/// modèle selon l'action. `title` : titre de la page lu côté Rust ;
/// `context` : notes de l'espace (ignorées hors `chat` en portée `workspace`).
pub fn prepare(workspace_id: Uuid, request: &AiRequest, title: &str, context: &[ContextNote], models: AiModels) -> Result<PreparedRequest, PrepareError> {
    let built = prompt::build_user_prompt(request, title, context)?;
    Ok(PreparedRequest {
        request_id: request.request_id,
        workspace_id,
        page_id: request.page_id,
        action: request.action,
        scope: if request.action == AiAction::Chat { request.scope } else { AiScope::Note },
        model: models.for_action(request.action),
        system_prompt: prompt::system_prompt(request.action),
        user_prompt: built.text,
        sources: built.sources,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(action: AiAction) -> AiRequest {
        AiRequest {
            request_id: Uuid::from_u128(1),
            action,
            page_id: Uuid::from_u128(2),
            scope: AiScope::Workspace,
            note_text: "Texte de la note.".into(),
            cursor: None,
            selection: Some("Bonjour".into()),
            before: None,
            after: None,
            question: Some("Quoi ?".into()),
            instruction: Some("Une liste".into()),
            target_lang: Some(AiLanguage::En),
            history: vec![],
        }
    }

    #[test]
    fn models_follow_the_surface() {
        let m = AiModels::default();
        assert_eq!(m.for_action(AiAction::Chat), AiModel::Sonnet);
        assert_eq!(m.for_action(AiAction::Explain), AiModel::Sonnet);
        for a in AiAction::ALL.into_iter().filter(|a| !a.in_panel()) {
            assert_eq!(m.for_action(a), AiModel::Haiku, "{a:?}");
        }
        assert_eq!(AiModel::Opus.cli_alias(), "opus");
    }

    #[test]
    fn model_aliases_match_the_launcher_list() {
        for m in [AiModel::Haiku, AiModel::Sonnet, AiModel::Opus] {
            assert!(spawn::MODEL_ALIASES.contains(&m.cli_alias()), "{m:?}");
        }
        assert_eq!(spawn::MODEL_ALIASES.len(), 3);
    }

    #[test]
    fn error_ids_match_serialization_and_journal_codes() {
        use run::{Outcome, StopReason, TimeoutKind, TooLargeKind};
        for c in AiErrorCode::ALL {
            assert_eq!(serde_json::to_value(c).unwrap(), serde_json::json!(c.id()));
        }
        for r in [
            StopReason::Cancelled,
            StopReason::Timeout(TimeoutKind::Total),
            StopReason::TooLarge(TooLargeKind::Output),
            StopReason::ToolRefused,
            StopReason::Protocol("x"),
        ] {
            let code = journal::stop_code(&Outcome::Stopped(r)).unwrap();
            assert!(AiErrorCode::ALL.iter().any(|c| c.id() == code), "{code}");
        }
    }

    #[test]
    fn prepare_uses_constant_system_prompt_and_note_scope_outside_chat() {
        let ctx = [ContextNote { n: 1, page_id: Uuid::from_u128(9), title: "Autre".into(), content: "x".into() }];
        let p = prepare(Uuid::nil(), &request(AiAction::Rewrite), "Titre", &ctx, AiModels::default()).unwrap();
        assert_eq!(p.scope, AiScope::Note);
        assert!(p.sources.is_empty());
        assert_eq!(p.system_prompt, prompt::system_prompt(AiAction::Rewrite));
        assert_eq!(p.model, AiModel::Haiku);
        let p = prepare(Uuid::nil(), &request(AiAction::Chat), "Titre", &ctx, AiModels::default()).unwrap();
        assert_eq!(p.scope, AiScope::Workspace);
        assert_eq!(p.sources, vec![AiSource { n: 1, page_id: Uuid::from_u128(9), title: "Autre".into() }]);
    }

    #[test]
    fn too_large_maps_to_refusal() {
        let mut r = request(AiAction::Rewrite);
        r.selection = Some("a".repeat(prompt::MAX_SELECTION_CHARS + 1));
        let e = prepare(Uuid::nil(), &r, "T", &[], AiModels::default()).unwrap_err();
        assert_eq!(e.as_ai_error().unwrap().code, AiErrorCode::TooLarge);
        r.selection = None;
        let e = prepare(Uuid::nil(), &r, "T", &[], AiModels::default()).unwrap_err();
        assert!(matches!(e, PrepareError::Invalid(_)) && e.as_ai_error().is_none());
    }
}
