use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DecisionSyncPayload, SessionAttachMode, TurnStartPayload,
};

use crate::adapter::{AgentAdapter, LocalTurnEvent, WriteBackOutcome};
use crate::discovery::{DiscoveryConfig, claude::discover_claude_sessions};
use crate::error::BridgeError;
use crate::extractor::{ContextPacketDraft, draft_from_discovered_session};
use crate::runners::process::{ParsedStreamState, resolve_binary, run_streaming_cli};
use crate::runners::prompt::build_turn_prompt;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::session::{DiscoveredSession, RefreshMechanism};
use crate::writeback::write_decision_file;

#[derive(Debug, Clone)]
pub struct ClaudeCodeAdapter {
    home_dir: PathBuf,
    binary_override: Option<PathBuf>,
}

impl ClaudeCodeAdapter {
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

    pub fn resolve_claude_binary(&self) -> Option<PathBuf> {
        self.binary_override
            .clone()
            .or_else(|| resolve_binary("VEON_CLAUDE_BIN", "claude", &[]))
    }

    pub fn build_read_only_args(req: &TurnStartPayload, prompt: &str) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(session_ref) = req
            .local_session_ref
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            args.push("--resume".to_owned());
            args.push(session_ref.to_owned());
            if req.attach_mode == SessionAttachMode::ForkNewSession {
                args.push("--fork-session".to_owned());
            }
        }
        args.extend([
            "-p".to_owned(),
            prompt.to_owned(),
            "--permission-mode".to_owned(),
            "plan".to_owned(),
            "--output-format".to_owned(),
            "stream-json".to_owned(),
            "--verbose".to_owned(),
        ]);
        args
    }
}

pub fn parse_claude_stream_line(line: &str, state: &mut ParsedStreamState) -> Vec<LocalTurnEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    let kind = val.get("type").and_then(Value::as_str).unwrap_or_default();

    if kind == "assistant"
        && let Some(items) = val.pointer("/message/content").and_then(Value::as_array)
    {
        for item in items {
            match item.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(text) = item.get("text").and_then(Value::as_str)
                        && !text.is_empty()
                    {
                        state.full_text.push_str(text);
                        events.push(LocalTurnEvent::Delta {
                            text: text.to_owned(),
                        });
                    }
                }
                Some("tool_use") => {
                    let tool = item.get("name").and_then(Value::as_str).unwrap_or("tool");
                    let file = item
                        .pointer("/input/file_path")
                        .or_else(|| item.pointer("/input/path"))
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    if let Some(path) = file.as_deref() {
                        state.record_file(path);
                    }
                    events.push(LocalTurnEvent::Status {
                        status_text: file.as_deref().map_or_else(
                            || format!("Running {tool}"),
                            |f| format!("Inspecting {f}"),
                        ),
                        active_file: file,
                    });
                }
                _ => {}
            }
        }
    } else if kind == "result"
        && state.full_text.is_empty()
        && let Some(result) = val.get("result").and_then(Value::as_str)
        && !result.is_empty()
    {
        state.full_text.push_str(result);
    }

    events
}

#[async_trait]
impl AgentAdapter for ClaudeCodeAdapter {
    fn kind(&self) -> AdapterKind {
        AdapterKind::ClaudeCode
    }

    fn capability_mode(&self) -> AdapterCapabilityMode {
        AdapterCapabilityMode::Active
    }

    async fn discover_sessions(&self) -> Result<Vec<DiscoveredSession>, BridgeError> {
        let home = self.home_dir.clone();
        tokio::task::spawn_blocking(move || discover_claude_sessions(&home, 20))
            .await
            .map_err(|err| BridgeError::Internal(format!("claude discovery join: {err}")))?
    }

    async fn extract_l0(&self, session_id: &str) -> Result<ContextPacketDraft, BridgeError> {
        let sessions = self.discover_sessions().await?;
        let found = sessions
            .into_iter()
            .find(|s| s.session_id == session_id)
            .ok_or_else(|| {
                BridgeError::SessionNotFound(format!(
                    "claude code session '{session_id}' not found"
                ))
            })?;
        Ok(draft_from_discovered_session(&found))
    }

    async fn run_read_only_turn(
        &self,
        request: &TurnStartPayload,
        workspace_root: &Path,
        events_tx: mpsc::Sender<LocalTurnEvent>,
        cancel: CancellationToken,
    ) -> Result<(), BridgeError> {
        let policy = ReadOnlySandboxPolicy::new(workspace_root.to_path_buf())?;
        let binary =
            self.resolve_claude_binary()
                .ok_or_else(|| BridgeError::AdapterUnavailable {
                    adapter: "claude_code".to_owned(),
                    detail: "could not locate 'claude' CLI binary".to_owned(),
                })?;
        let prompt = build_turn_prompt(request);
        let args = Self::build_read_only_args(request, &prompt);
        run_streaming_cli(
            &binary,
            &args,
            policy.workspace_root(),
            &events_tx,
            &cancel,
            parse_claude_stream_line,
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
            refresh_applied: RefreshMechanism::CliResumeSharedStore,
            note: "Saved decision markdown; resume via 'claude --resume <session_id>' or reload IDE panel.".to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use veon_protocol::{ParticipantId, RoomId, TurnRunId};

    use super::*;

    #[test]
    fn builds_claude_continue_and_fork_session_args() {
        let mut req = TurnStartPayload {
            turn_run_id: TurnRunId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("claude-42".to_owned()),
            attach_mode: SessionAttachMode::ContinueInPlace,
            round_index: 1,
            round_limit: 2,
            peer_contexts: vec![],
            unread_messages: vec![],
            read_only: true,
        };
        let in_place = ClaudeCodeAdapter::build_read_only_args(&req, "check cache");
        assert!(!in_place.contains(&"--fork-session".to_owned()));

        req.attach_mode = SessionAttachMode::ForkNewSession;
        let forked = ClaudeCodeAdapter::build_read_only_args(&req, "check cache");
        assert!(forked.contains(&"--resume".to_owned()));
        assert!(forked.contains(&"--fork-session".to_owned()));
    }

    #[test]
    fn parses_claude_assistant_tool_use_and_text_stream_lines() {
        let mut state = ParsedStreamState::default();
        let line = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"src/permissions.ts"}},{"type":"text","text":"Cache keys miss due to unsorted query params."}]}}"#;
        let events = parse_claude_stream_line(line, &mut state);
        assert_eq!(events.len(), 2);
        assert_eq!(state.referenced_files, vec!["src/permissions.ts"]);
        assert_eq!(
            state.full_text,
            "Cache keys miss due to unsorted query params."
        );
    }
}
