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
    ParsedStreamState, flush_thought_buffer, push_thought_delta, resolve_binary_with_home,
    run_streaming_cli, summarize_thought_text,
};
use crate::runners::prompt::build_turn_prompt;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::session::{DiscoveredSession, RefreshMechanism};
use crate::writeback::write_decision_file;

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
                Some("thinking") => {
                    let raw = item
                        .get("thinking")
                        .or_else(|| item.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let status_text =
                        summarize_thought_text(raw).unwrap_or_else(|| "思考中…".to_owned());
                    events.push(LocalTurnEvent::Status {
                        status_text,
                        active_file: None,
                    });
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
                    let status_text = format_claude_tool_status(tool, file.as_deref(), item);
                    events.push(LocalTurnEvent::Status {
                        status_text,
                        active_file: file,
                    });
                }
                _ => {}
            }
        }
    } else if kind == "stream_event"
        && let Some(ev) = val.get("event")
    {
        parse_claude_stream_event(ev, state, &mut events);
    } else if kind == "result"
        && state.full_text.is_empty()
        && let Some(result) = val.get("result").and_then(Value::as_str)
        && !result.is_empty()
    {
        state.full_text.push_str(result);
    }

    events
}

fn format_claude_tool_status(tool: &str, file: Option<&str>, item: &Value) -> String {
    if let Some(path) = file {
        return format!("Inspecting {path}");
    }
    if let Some(cmd) = item
        .pointer("/input/command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("Inspecting via: {cmd}");
    }
    if let Some(pattern) = item
        .pointer("/input/pattern")
        .or_else(|| item.pointer("/input/query"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("Searching: {pattern}");
    }
    format!("Running {tool}")
}

fn push_thought_status(events: &mut Vec<LocalTurnEvent>, status: Option<String>) {
    if let Some(status_text) = status {
        events.push(LocalTurnEvent::Status {
            status_text,
            active_file: None,
        });
    }
}

fn parse_claude_stream_event(
    ev: &Value,
    state: &mut ParsedStreamState,
    events: &mut Vec<LocalTurnEvent>,
) {
    match ev.get("type").and_then(Value::as_str).unwrap_or_default() {
        "content_block_start" => {
            if ev.pointer("/content_block/type").and_then(Value::as_str) == Some("thinking") {
                state.thought_buffer.clear();
                state.thought_emitted_len = 0;
                push_thought_status(events, Some("思考中…".to_owned()));
            }
        }
        "content_block_delta" => {
            let delta = ev.get("delta").unwrap_or(&Value::Null);
            match delta.get("type").and_then(Value::as_str) {
                Some("thinking_delta") => {
                    if let Some(thought) = delta.get("thinking").and_then(Value::as_str) {
                        push_thought_status(events, push_thought_delta(state, thought));
                    }
                }
                Some("text_delta") => {
                    push_thought_status(events, flush_thought_buffer(state));
                    if let Some(text) = delta.get("text").and_then(Value::as_str)
                        && !text.is_empty()
                    {
                        state.full_text.push_str(text);
                        events.push(LocalTurnEvent::Delta {
                            text: text.to_owned(),
                        });
                    }
                }
                _ => {}
            }
        }
        "content_block_stop" => push_thought_status(events, flush_thought_buffer(state)),
        _ => {}
    }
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
    }

    #[test]
    fn parses_claude_assistant_tool_use_and_text_stream_lines() {
        let mut state = ParsedStreamState::default();
        let line = r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"Checking cache key normalization across routes."},{"type":"tool_use","name":"Read","input":{"file_path":"src/permissions.ts"}},{"type":"text","text":"Cache keys miss due to unsorted query params."}]}}"#;
        let events = parse_claude_stream_line(line, &mut state);
        assert_eq!(events.len(), 3);
        assert_eq!(
            events[0],
            LocalTurnEvent::Status {
                status_text: "思考：Checking cache key normalization across routes.".to_owned(),
                active_file: None,
            }
        );
        assert_eq!(state.referenced_files, vec!["src/permissions.ts"]);
        assert_eq!(
            state.full_text,
            "Cache keys miss due to unsorted query params."
        );
    }

    #[test]
    fn buffers_claude_thinking_deltas_and_flushes_on_boundary_and_stop() {
        let mut state = ParsedStreamState::default();

        let start = r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"thinking"}}}"#;
        assert_eq!(
            parse_claude_stream_line(start, &mut state),
            vec![LocalTurnEvent::Status {
                status_text: "思考中…".to_owned(),
                active_file: None,
            }]
        );

        let d1 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Checking "}}}"#;
        let d2 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"cache keys"}}}"#;
        assert_eq!(parse_claude_stream_line(d1, &mut state), Vec::new());
        assert_eq!(parse_claude_stream_line(d2, &mut state), Vec::new());

        let d3 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":" across routes."}}}"#;
        assert_eq!(
            parse_claude_stream_line(d3, &mut state),
            vec![LocalTurnEvent::Status {
                status_text: "思考：Checking cache keys across routes.".to_owned(),
                active_file: None,
            }]
        );

        let d4 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"\nNext checking auth"}}}"#;
        assert_eq!(
            parse_claude_stream_line(d4, &mut state),
            vec![LocalTurnEvent::Status {
                status_text: "思考：Next checking auth".to_owned(),
                active_file: None,
            }]
        );

        let d5 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":" middleware"}}}"#;
        assert_eq!(parse_claude_stream_line(d5, &mut state), Vec::new());

        let stop = r#"{"type":"stream_event","event":{"type":"content_block_stop"}}"#;
        assert_eq!(
            parse_claude_stream_line(stop, &mut state),
            vec![LocalTurnEvent::Status {
                status_text: "思考：Next checking auth middleware".to_owned(),
                active_file: None,
            }]
        );

        // Trailing buffered thought before text_delta (without block_stop) also flushes cleanly.
        let d6 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Final check"}}}"#;
        assert_eq!(parse_claude_stream_line(d6, &mut state), Vec::new());
        let text = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"All set."}}}"#;
        assert_eq!(
            parse_claude_stream_line(text, &mut state),
            vec![
                LocalTurnEvent::Status {
                    status_text: "思考：Final check".to_owned(),
                    active_file: None,
                },
                LocalTurnEvent::Delta {
                    text: "All set.".to_owned(),
                },
            ]
        );
    }
}
