use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DecisionSyncPayload, SessionAttachMode, TurnStartPayload,
};

use crate::adapter::{AdapterCliStatus, AgentAdapter, LocalTurnEvent, WriteBackOutcome};
use crate::discovery::{DiscoveryConfig, claude::discover_claude_sessions};
use crate::error::BridgeError;
use crate::extractor::{ContextPacketDraft, draft_from_discovered_session};
use crate::runners::process::{
    DECISION_FOLLOWUP_TIMEOUT, ParsedStreamState, resolve_binary_with_home, run_one_shot_cli,
    run_streaming_cli,
};
use crate::runners::prompt::prepare_turn_prompt;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::session::{DiscoveredSession, RefreshMechanism};
use crate::writeback::{decision_followup_prompt, write_decision_file};

const CLAUDE_INSTALL_HINT: &str = "npm install -g @anthropic-ai/claude-code";

#[derive(Debug, Clone)]
pub struct ClaudeCodeAdapter {
    home_dir: PathBuf,
    binary_override: Arc<RwLock<Option<PathBuf>>>,
}

impl ClaudeCodeAdapter {
    pub fn from_system() -> Result<Self, BridgeError> {
        let cfg = DiscoveryConfig::from_system()?;
        Ok(Self::with_home(cfg.home_dir))
    }

    pub fn with_home(home_dir: PathBuf) -> Self {
        Self {
            home_dir,
            binary_override: Arc::new(RwLock::new(None)),
        }
    }

    fn configured_override(&self) -> Option<PathBuf> {
        self.binary_override
            .read()
            .ok()
            .and_then(|guard| guard.clone())
    }

    pub fn resolve_claude_binary(&self) -> Option<PathBuf> {
        let configured = self.configured_override();
        resolve_binary_with_home(
            configured.as_deref(),
            "VEON_CLAUDE_BIN",
            "claude",
            Some(&self.home_dir),
            &[],
        )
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
        if let Some(model) = req.model.as_deref().filter(|s| !s.trim().is_empty()) {
            args.push("--model".to_owned());
            args.push(model.to_owned());
        }
        if let Some(effort) = req
            .reasoning_effort
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            args.push("--effort".to_owned());
            args.push(effort.to_owned());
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

    pub fn build_decision_followup_args(session_ref: &str, prompt: &str) -> Vec<String> {
        vec![
            "--resume".to_owned(),
            session_ref.to_owned(),
            "-p".to_owned(),
            prompt.to_owned(),
            "--permission-mode".to_owned(),
            "plan".to_owned(),
            "--output-format".to_owned(),
            "stream-json".to_owned(),
            "--verbose".to_owned(),
        ]
    }
}

pub fn parse_claude_stream_line(line: &str, state: &mut ParsedStreamState) -> Vec<LocalTurnEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    if state.session_id.is_none()
        && let Some(sid) = val
            .get("session_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        state.session_id = Some(sid.to_owned());
        events.push(LocalTurnEvent::SessionBound {
            session_id: sid.to_owned(),
        });
    }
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

    fn cli_status(&self) -> AdapterCliStatus {
        let configured = self.configured_override();
        let resolved = self.resolve_claude_binary();
        AdapterCliStatus {
            adapter_kind: AdapterKind::ClaudeCode,
            cli_name: "claude".to_owned(),
            available: resolved.is_some(),
            resolved_path: resolved.map(|p| p.display().to_string()),
            configured_path: configured.map(|p| p.display().to_string()),
            install_hint: Some(CLAUDE_INSTALL_HINT.to_owned()),
        }
    }

    fn set_binary_override(&self, path: Option<PathBuf>) {
        if let Ok(mut guard) = self.binary_override.write() {
            *guard = path;
        }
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
        let prepared = prepare_turn_prompt(request, policy.workspace_root())?;
        let args = Self::build_read_only_args(request, &prepared.prompt);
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
        let target_session = payload
            .local_session_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                payload
                    .runtime_session_ref
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        if let Some(session_ref) = target_session {
            let binary =
                self.resolve_claude_binary()
                    .ok_or_else(|| BridgeError::AdapterUnavailable {
                        adapter: "claude_code".to_owned(),
                        detail: "could not locate 'claude' CLI binary for decision follow-up"
                            .to_owned(),
                    })?;
            let args = Self::build_decision_followup_args(
                session_ref,
                &decision_followup_prompt(payload, &decision_file),
            );
            run_one_shot_cli(&binary, &args, workspace_root, DECISION_FOLLOWUP_TIMEOUT).await?;
            return Ok(WriteBackOutcome {
                decision_file,
                refresh_applied: RefreshMechanism::CliResumeSharedStore,
                note: format!(
                    "Decision was sent to the original Claude Code session ({session_ref}) with --resume."
                ),
            });
        }
        Ok(WriteBackOutcome {
            decision_file,
            refresh_applied: RefreshMechanism::WorkspaceFileAndMcp,
            note: "Saved decision markdown because no original Claude Code session was attached."
                .to_owned(),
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
            runtime_session_ref: None,
            attach_mode: SessionAttachMode::ContinueInPlace,
            model: None,
            reasoning_effort: None,
            round_index: 1,
            round_limit: 2,
            trigger_seq: None,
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

        let followup = ClaudeCodeAdapter::build_decision_followup_args("claude-42", "confirmed");
        assert_eq!(followup[0..4], ["--resume", "claude-42", "-p", "confirmed"]);
        assert!(followup.contains(&"plan".to_owned()));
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
