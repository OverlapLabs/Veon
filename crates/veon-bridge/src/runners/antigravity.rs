use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{AdapterCapabilityMode, AdapterKind, DecisionSyncPayload, TurnStartPayload};

use crate::adapter::{AgentAdapter, LocalTurnEvent, WriteBackOutcome};
use crate::discovery::{DiscoveryConfig, antigravity::discover_antigravity_sessions};
use crate::error::BridgeError;
use crate::runners::process::{ParsedStreamState, resolve_binary, run_streaming_cli};
use crate::runners::prompt::build_turn_prompt;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::session::{DiscoveredSession, RefreshMechanism};
use crate::writeback::write_decision_file;

const MACOS_AGY_CANDIDATES: &[&str] = &[
    "/Applications/Gemini.app/Contents/Helpers/agy",
    "/Applications/Antigravity.app/Contents/Helpers/agy",
];

#[derive(Debug, Clone)]
pub struct AntigravityAdapter {
    home_dir: PathBuf,
    binary_override: Option<PathBuf>,
}

impl AntigravityAdapter {
    pub fn from_system() -> Result<Self, BridgeError> {
        let cfg = DiscoveryConfig::from_system()?;
        Ok(Self {
            home_dir: cfg.home_dir,
            binary_override: None,
        })
    }

    pub fn with_home(home_dir: PathBuf) -> Self {
        Self {
            home_dir,
            binary_override: None,
        }
    }

    pub fn resolve_agy_binary(&self) -> Option<PathBuf> {
        self.binary_override
            .clone()
            .or_else(|| resolve_binary("VEON_AGY_BIN", "agy", MACOS_AGY_CANDIDATES))
    }

    /// Builds strictly read-only `agy` print/stream-json arguments for a Veon turn.
    pub fn build_read_only_args(req: &TurnStartPayload, prompt: &str) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(session_ref) = req
            .local_session_ref
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            args.push("--resume".to_owned());
            args.push(session_ref.to_owned());
        }
        args.extend([
            "--mode".to_owned(),
            "plan".to_owned(),
            "--sandbox".to_owned(),
            "--print".to_owned(),
            "--output-format".to_owned(),
            "stream-json".to_owned(),
            prompt.to_owned(),
        ]);
        args
    }

    /// Builds the official `ConversationService/CreateConversation` Connect HTTP+JSON body
    /// so Veon can open a live follow-up thread in the Antigravity GUI sidebar seeded with the decision.
    pub fn build_gui_followup_request(
        project_id: Option<&str>,
        payload: &DecisionSyncPayload,
        decision_file: &Path,
    ) -> Value {
        let prompt_text = format!(
            "Veon group decision synced (room {}, decision {}).\n\
             Saved locally at: {}\n\n\
             Agreed decision:\n{}\n\n\
             Please review this decision against the local workspace and await my confirmation before editing code.",
            payload.room_id,
            payload.decision_id,
            decision_file.display(),
            payload.content.trim()
        );

        let mut body = json!({
            "title": format!("Veon Decision · {}", &payload.room_id.to_string()[..8]),
            "tags": ["veon", "decision"],
            "prompt": [{ "text": prompt_text }],
        });
        if let Some(pid) = project_id.filter(|p| !p.trim().is_empty())
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("projectId".to_owned(), json!(pid));
        }
        body
    }
}

pub fn parse_agy_stream_line(line: &str, state: &mut ParsedStreamState) -> Vec<LocalTurnEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let mut events = Vec::new();

    if let Some(tool_name) = val
        .pointer("/tool_call/name")
        .or_else(|| val.get("tool_name"))
        .and_then(Value::as_str)
    {
        let file = val
            .pointer("/tool_call/args/Path")
            .or_else(|| val.pointer("/tool_call/args/path"))
            .or_else(|| val.pointer("/args/path"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        if let Some(path) = file.as_deref() {
            state.record_file(path);
        }
        let status_text = file.as_deref().map_or_else(
            || format!("Running {tool_name}"),
            |f| format!("Inspecting {f}"),
        );
        events.push(LocalTurnEvent::Status {
            status_text,
            active_file: file,
        });
    }

    if let Some(delta) = val
        .get("delta")
        .or_else(|| val.pointer("/content/delta"))
        .or_else(|| val.get("text"))
        .and_then(Value::as_str)
        && !delta.is_empty()
    {
        state.full_text.push_str(delta);
        events.push(LocalTurnEvent::Delta {
            text: delta.to_owned(),
        });
    } else if state.full_text.is_empty()
        && let Some(result) = val.get("result").and_then(Value::as_str)
        && !result.is_empty()
    {
        state.full_text.push_str(result);
    }

    events
}

#[async_trait]
impl AgentAdapter for AntigravityAdapter {
    fn kind(&self) -> AdapterKind {
        AdapterKind::Antigravity
    }

    fn capability_mode(&self) -> AdapterCapabilityMode {
        AdapterCapabilityMode::Active
    }

    async fn discover_sessions(&self) -> Result<Vec<DiscoveredSession>, BridgeError> {
        let home = self.home_dir.clone();
        tokio::task::spawn_blocking(move || discover_antigravity_sessions(&home, 20))
            .await
            .map_err(|err| BridgeError::Internal(format!("antigravity discovery join: {err}")))?
    }

    async fn run_read_only_turn(
        &self,
        request: &TurnStartPayload,
        workspace_root: &Path,
        events_tx: mpsc::Sender<LocalTurnEvent>,
        cancel: CancellationToken,
    ) -> Result<(), BridgeError> {
        let policy = ReadOnlySandboxPolicy::new(workspace_root.to_path_buf())?;
        let binary = self
            .resolve_agy_binary()
            .ok_or_else(|| BridgeError::AdapterUnavailable {
                adapter: "antigravity".to_owned(),
                detail: "could not locate 'agy' CLI binary".to_owned(),
            })?;
        let prompt = build_turn_prompt(request);
        let args = Self::build_read_only_args(request, &prompt);
        run_streaming_cli(
            &binary,
            &args,
            policy.workspace_root(),
            &events_tx,
            &cancel,
            parse_agy_stream_line,
        )
        .await
    }

    async fn write_back_decision(
        &self,
        workspace_root: &Path,
        payload: &DecisionSyncPayload,
    ) -> Result<WriteBackOutcome, BridgeError> {
        let decision_file = write_decision_file(workspace_root, payload)?;
        Ok(WriteBackOutcome {
            decision_file,
            refresh_applied: RefreshMechanism::SpawnGuiFollowUp {
                app_name: "Antigravity".to_owned(),
            },
            note: "Saved decision markdown; GUI can open a live follow-up via ConversationService/CreateConversation or read .veon/rooms/<id>/decision.md.".to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use veon_protocol::{DecisionId, ParticipantId, RoomId, TurnRunId};

    use super::*;

    #[test]
    fn builds_plan_sandbox_stream_json_args_and_gui_followup_payload() {
        let req = TurnStartPayload {
            turn_run_id: TurnRunId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("conv-123".to_owned()),
            round_index: 1,
            round_limit: 2,
            peer_contexts: vec![],
            unread_messages: vec![],
            read_only: true,
        };
        let args = AntigravityAdapter::build_read_only_args(&req, "hello");
        assert_eq!(
            args,
            vec![
                "--resume",
                "conv-123",
                "--mode",
                "plan",
                "--sandbox",
                "--print",
                "--output-format",
                "stream-json",
                "hello"
            ]
        );

        let decision = DecisionSyncPayload {
            decision_id: DecisionId::new(),
            room_id: req.room_id,
            participant_id: req.participant_id,
            local_session_ref: req.local_session_ref,
            content: "Add Retry-After header to 429 responses.".to_owned(),
        };
        let body = AntigravityAdapter::build_gui_followup_request(
            Some("proj-1"),
            &decision,
            Path::new("/repo/.veon/rooms/r/decision.md"),
        );
        assert_eq!(body["projectId"], "proj-1");
        assert!(
            body["prompt"][0]["text"]
                .as_str()
                .is_some_and(|s| s.contains("Retry-After"))
        );
    }

    #[test]
    fn parses_agy_stream_json_tool_and_text_events() {
        let mut state = ParsedStreamState::default();
        let tool_line = r#"{"tool_call":{"name":"read_file","args":{"Path":"api/feed.ts"}}}"#;
        let ev1 = parse_agy_stream_line(tool_line, &mut state);
        assert_eq!(
            ev1,
            vec![LocalTurnEvent::Status {
                status_text: "Inspecting api/feed.ts".to_owned(),
                active_file: Some("api/feed.ts".to_owned()),
            }]
        );
        let text_line = r#"{"delta":"Checked line 48."}"#;
        let ev2 = parse_agy_stream_line(text_line, &mut state);
        assert_eq!(
            ev2,
            vec![LocalTurnEvent::Delta {
                text: "Checked line 48.".to_owned()
            }]
        );
        assert_eq!(state.full_text, "Checked line 48.");
        assert_eq!(state.referenced_files, vec!["api/feed.ts"]);
    }
}
