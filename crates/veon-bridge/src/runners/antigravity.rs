use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DecisionSyncPayload, SessionAttachMode, TurnStartPayload,
};

use crate::adapter::{AgentAdapter, LocalTurnEvent, OutboundReviewPolicy, WriteBackOutcome};
use crate::discovery::{DiscoveryConfig, antigravity::discover_antigravity_sessions};
use crate::error::BridgeError;
use crate::runners::process::{ParsedStreamState, resolve_binary, run_streaming_cli_with_policy};
use crate::runners::prompt::build_turn_prompt;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::session::{DiscoveredSession, RefreshMechanism, SessionSurface};
use crate::writeback::write_decision_file;

const MACOS_AGY_CANDIDATES: &[&str] = &[
    "/Applications/Gemini.app/Contents/Helpers/agy",
    "/Applications/Antigravity.app/Contents/Helpers/agy",
];

/// Ephemeral per-session `agy --settings` policy for strictly read-only Veon group turns.
///
/// - Pins `agentMode` to default (`""`) and pairs with `--disable-slash-commands` so headless runs
///   do not expand `/plan` artifact prompts or fall into `auto` file-edit mode.
/// - Enforces read-only via `permissions.deny` (`write_file(*)`, web/browser, MCP) plus `--sandbox`.
/// - Pre-approves safe read-only inspection commands under `toolPermission: "request-review"` so
///   headless print mode does not soft-deny and cancel the turn when the model inspects the repo.
const READ_ONLY_AGY_SETTINGS: &str = r#"{"agentMode":"","toolPermission":"request-review","artifactReviewPolicy":"always-proceed","allowNonWorkspaceAccess":false,"permissions":{"allow":["command(ls)","command(cat)","command(head)","command(tail)","command(wc)","command(rg)","command(grep)","command(pwd)","command(tree)","command(stat)","command(file)","command(git status)","command(git diff)","command(git log)","command(git show)","command(git rev-parse)","command(git ls-files)","command(git grep)"],"deny":["write_file(*)","read_url(*)","execute_url(*)","download_url(*)","mcp(*)"]}}"#;

#[derive(Debug, Clone)]
pub struct AntigravityAdapter {
    home_dir: PathBuf,
    binary_override: Option<PathBuf>,
    effort: Option<String>,
    review_policy: OutboundReviewPolicy,
}

impl AntigravityAdapter {
    pub fn from_system() -> Result<Self, BridgeError> {
        let cfg = DiscoveryConfig::from_system()?;
        Ok(Self {
            home_dir: cfg.home_dir,
            binary_override: None,
            effort: None,
            review_policy: OutboundReviewPolicy::AutoBlock,
        })
    }

    pub fn with_home(home_dir: PathBuf) -> Self {
        Self {
            home_dir,
            binary_override: None,
            effort: None,
            review_policy: OutboundReviewPolicy::AutoBlock,
        }
    }

    pub fn with_effort(mut self, effort: impl Into<String>) -> Self {
        self.effort = Some(effort.into());
        self
    }

    pub fn with_review_policy(mut self, policy: OutboundReviewPolicy) -> Self {
        self.review_policy = policy;
        self
    }

    pub fn resolve_agy_binary(&self) -> Option<PathBuf> {
        self.binary_override
            .clone()
            .or_else(|| resolve_binary("VEON_AGY_BIN", "agy", MACOS_AGY_CANDIDATES))
    }

    /// Builds strictly read-only `agy` `stream-json` arguments verified against `agy 1.6.4`.
    ///
    /// Important verified behaviors:
    /// - `--print` takes the prompt string directly as its flag argument, so `--output-format
    ///   stream-json` MUST precede `--print <prompt>`.
    /// - Ephemeral `--settings` denies all file writes/network/MCP while allowing safe read-only
    ///   shell commands inside `--sandbox` so headless print mode does not cancel on `Bash` review.
    /// - `agy --resume <id>` can only resume trajectories stored in `~/.gemini/antigravity-cli/`.
    ///   Passing an Antigravity GUI conversation ID returns `not_found: trajectory not found`;
    ///   for GUI sessions, Veon runs a workspace-scoped read-only `agy` shadow thread seeded with
    ///   the approved L0 summary and resumes *that* CLI thread ID on follow-up turns.
    pub fn build_read_only_args(
        resume_cli_session_id: Option<&str>,
        effort: Option<&str>,
        prompt: &str,
    ) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(session_ref) = resume_cli_session_id.filter(|s| !s.trim().is_empty()) {
            args.push("--resume".to_owned());
            args.push(session_ref.to_owned());
        }
        args.extend([
            "--sandbox".to_owned(),
            "--disable-slash-commands".to_owned(),
            "--settings".to_owned(),
            READ_ONLY_AGY_SETTINGS.to_owned(),
        ]);
        if let Some(level) = effort.filter(|s| !s.trim().is_empty()) {
            args.push("--effort".to_owned());
            args.push(level.to_owned());
        }
        args.extend([
            "--output-format".to_owned(),
            "stream-json".to_owned(),
            "--print".to_owned(),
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

    async fn resolve_resumable_cli_id(&self, candidate: Option<&str>) -> Option<String> {
        let id = candidate.map(str::trim).filter(|s| !s.is_empty())?;
        let discovered = self.discover_sessions().await.ok()?;
        // Never pass a GUI-only conversation ID to `agy --resume` (fails with trajectory not found).
        if discovered
            .iter()
            .any(|s| s.session_id == id && s.surface == SessionSurface::Gui)
        {
            return None;
        }
        Some(id.to_owned())
    }
}

/// Parses verified `agy --output-format stream-json` NDJSON frames:
/// - `event == "init"` -> captures `conversation_id`
/// - `event == "step_update"` (`step_type == "tool"`) -> emits `Status` + captures tool errors
/// - `event == "step_update"` (`step_type == "agent_response"`) -> streams `text_delta`
/// - `event == "result"` -> captures `conversation_id`, fallback `response`, or non-`SUCCESS` error
pub fn parse_agy_stream_line(line: &str, state: &mut ParsedStreamState) -> Vec<LocalTurnEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    match val.get("event").and_then(Value::as_str).unwrap_or_default() {
        "init" => {
            capture_agy_session_id(&val, state);
            Vec::new()
        }
        "step_update" => val
            .get("step_update")
            .map_or_else(Vec::new, |u| parse_agy_step_update(u, state)),
        "result" => {
            if let Some(res) = val.get("result") {
                parse_agy_result(res, state);
            }
            Vec::new()
        }
        _ => Vec::new(),
    }
}

fn capture_agy_session_id(obj: &Value, state: &mut ParsedStreamState) {
    if let Some(cid) = obj.get("conversation_id").and_then(Value::as_str)
        && !cid.is_empty()
    {
        state.session_id = Some(cid.to_owned());
    }
}

fn parse_agy_step_update(update: &Value, state: &mut ParsedStreamState) -> Vec<LocalTurnEvent> {
    if state.session_id.is_none() {
        capture_agy_session_id(update, state);
    }

    let step_type = update
        .get("step_type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let step_state = update
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or_default();

    if step_type == "tool" && step_state == "ACTIVE" {
        let tool_name = update
            .get("tool_name")
            .or_else(|| update.pointer("/tool_info/name"))
            .and_then(Value::as_str)
            .unwrap_or("tool");
        let file = extract_agy_tool_path(update);
        if let Some(path) = file.as_deref() {
            state.record_file(path);
        }
        let status_text = file.as_deref().map_or_else(
            || {
                update
                    .pointer("/tool_info/parameters/CommandLine")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|cmd| !cmd.is_empty())
                    .map_or_else(
                        || format!("Running {tool_name}"),
                        |cmd| format!("Inspecting via: {cmd}"),
                    )
            },
            |f| format!("Inspecting {f}"),
        );
        return vec![LocalTurnEvent::Status {
            status_text,
            active_file: file,
        }];
    }

    if step_type == "tool"
        && step_state == "ERROR"
        && let Some(msg) = update
            .pointer("/tool_info/error/message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|m| !m.is_empty())
    {
        state.last_tool_error = Some(msg.to_owned());
    } else if step_type == "agent_response"
        && let Some(delta) = update.get("text_delta").and_then(Value::as_str)
        && !delta.is_empty()
    {
        state.full_text.push_str(delta);
        return vec![LocalTurnEvent::Delta {
            text: delta.to_owned(),
        }];
    }

    Vec::new()
}

fn parse_agy_result(res: &Value, state: &mut ParsedStreamState) {
    capture_agy_session_id(res, state);
    let status = res.get("status").and_then(Value::as_str);
    if let Some(status_str) = status
        && status_str != "SUCCESS"
    {
        let explicit_err = res
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|m| !m.is_empty());
        let detail = explicit_err.map_or_else(
            || match state.last_tool_error.as_deref() {
                Some(tool_err) => format!("agy turn ended with status {status_str}: {tool_err}"),
                None => format!("agy turn ended with status {status_str}"),
            },
            str::to_owned,
        );
        state.error_message = Some(detail);
    } else if state.full_text.is_empty()
        && let Some(resp) = res.get("response").and_then(Value::as_str)
        && !resp.is_empty()
    {
        state.full_text.push_str(resp);
    }
}

fn extract_agy_tool_path(update: &Value) -> Option<String> {
    let params = update.pointer("/tool_info/parameters")?;
    for key in [
        "Path",
        "path",
        "AbsolutePath",
        "TargetFile",
        "SearchPath",
        "DirectoryPath",
    ] {
        if let Some(path) = params.get(key).and_then(Value::as_str)
            && !path.trim().is_empty()
        {
            return Some(path.to_owned());
        }
    }
    None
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

    async fn extract_l0(
        &self,
        session_id: &str,
    ) -> Result<crate::extractor::ContextPacketDraft, BridgeError> {
        let home = self.home_dir.clone();
        let id = session_id.to_owned();
        tokio::task::spawn_blocking(move || crate::extractor::extract_antigravity_l0(&home, &id))
            .await
            .map_err(|err| BridgeError::Internal(format!("antigravity L0 join: {err}")))?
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
        let resumable_id = match request.attach_mode {
            SessionAttachMode::ForkNewSession => None,
            SessionAttachMode::ContinueInPlace => {
                self.resolve_resumable_cli_id(request.local_session_ref.as_deref())
                    .await
            }
        };
        let args =
            Self::build_read_only_args(resumable_id.as_deref(), self.effort.as_deref(), &prompt);
        run_streaming_cli_with_policy(
            &binary,
            &args,
            policy.workspace_root(),
            &events_tx,
            &cancel,
            self.review_policy,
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
        let (refresh_applied, note) = match payload.attach_mode {
            SessionAttachMode::ForkNewSession => {
                if let Ok(client) = crate::runners::antigravity_api::ConversationServiceClient::from_env() {
                    match client
                        .create_decision_followup(payload, &decision_file, Some("flash_lite"), None)
                        .await
                    {
                        Ok(created) => (
                            RefreshMechanism::SpawnGuiFollowUp {
                                app_name: "Antigravity".to_owned(),
                            },
                            format!(
                                "Saved decision markdown and spawned Antigravity GUI conversation {}",
                                created.id
                            ),
                        ),
                        Err(err) => (
                            RefreshMechanism::WorkspaceFileAndMcp,
                            format!(
                                "Saved decision markdown; Antigravity GUI followup failed ({err})"
                            ),
                        ),
                    }
                } else {
                    (
                        RefreshMechanism::SpawnGuiFollowUp {
                            app_name: "Antigravity".to_owned(),
                        },
                        "Saved decision markdown; set ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN to spawn a live Antigravity GUI thread.".to_owned(),
                    )
                }
            }
            SessionAttachMode::ContinueInPlace => (
                RefreshMechanism::WorkspaceFileAndMcp,
                "Saved decision markdown at .veon/rooms/<id>/decision.md without mutating the original Antigravity GUI thread.".to_owned(),
            ),
        };
        Ok(WriteBackOutcome {
            decision_file,
            refresh_applied,
            note,
        })
    }
}

#[cfg(test)]
mod tests {
    use veon_protocol::{DecisionId, ParticipantId, RoomId};

    use super::*;

    #[test]
    fn builds_verified_agy_read_only_args_and_gui_followup_payload()
    -> Result<(), Box<dyn std::error::Error>> {
        let args = AntigravityAdapter::build_read_only_args(Some("cli-123"), Some("low"), "hello");
        assert_eq!(
            args,
            vec![
                "--resume",
                "cli-123",
                "--sandbox",
                "--disable-slash-commands",
                "--settings",
                READ_ONLY_AGY_SETTINGS,
                "--effort",
                "low",
                "--output-format",
                "stream-json",
                "--print",
                "hello"
            ]
        );
        let settings: Value = serde_json::from_str(READ_ONLY_AGY_SETTINGS)?;
        assert_eq!(settings["agentMode"], "");
        assert_eq!(settings["toolPermission"], "request-review");
        assert_eq!(settings["allowNonWorkspaceAccess"], false);
        assert!(
            settings["permissions"]["deny"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|v| v == "write_file(*)"))
        );
        assert!(
            settings["permissions"]["allow"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|v| v == "command(ls)"))
        );

        let decision = DecisionSyncPayload {
            decision_id: DecisionId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("gui-123".to_owned()),
            attach_mode: SessionAttachMode::ForkNewSession,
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
        Ok(())
    }

    #[test]
    fn parses_real_captured_agy_1_5_stream_json_events() {
        let mut state = ParsedStreamState::default();

        let init = r#"{"event":"init","conversation_id":"660210dd-23d3-48b1-9366-a8093d57173c","init":{"cwd":"/Users/james/repo/Veon/Veon"}}"#;
        assert_eq!(parse_agy_stream_line(init, &mut state), Vec::new());
        assert_eq!(
            state.session_id.as_deref(),
            Some("660210dd-23d3-48b1-9366-a8093d57173c")
        );

        let tool_active = r#"{"event":"step_update","step_update":{"conversation_id":"660210dd-23d3-48b1-9366-a8093d57173c","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/Users/james/repo/Veon/Veon/README.md"}}}}"#;
        let ev1 = parse_agy_stream_line(tool_active, &mut state);
        assert_eq!(
            ev1,
            vec![LocalTurnEvent::Status {
                status_text: "Inspecting /Users/james/repo/Veon/Veon/README.md".to_owned(),
                active_file: Some("/Users/james/repo/Veon/Veon/README.md".to_owned()),
            }]
        );

        let delta = r#"{"event":"step_update","step_update":{"conversation_id":"660210dd-23d3-48b1-9366-a8093d57173c","step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"Veon brings your team together."}}"#;
        let ev2 = parse_agy_stream_line(delta, &mut state);
        assert_eq!(
            ev2,
            vec![LocalTurnEvent::Delta {
                text: "Veon brings your team together.".to_owned()
            }]
        );

        let done = r#"{"event":"result","result":{"conversation_id":"660210dd-23d3-48b1-9366-a8093d57173c","status":"SUCCESS","response":"Veon brings your team together."}}"#;
        assert_eq!(parse_agy_stream_line(done, &mut state), Vec::new());
        assert_eq!(state.full_text, "Veon brings your team together.");
        assert_eq!(
            state.referenced_files,
            vec!["/Users/james/repo/Veon/Veon/README.md"]
        );
        assert!(state.error_message.is_none());
    }

    #[test]
    fn captures_agy_result_error_and_canceled_tool_denial_payloads() {
        let mut state = ParsedStreamState::default();
        let err_line = r#"{"event":"result","result":{"conversation_id":"7cceba86","status":"ERROR","response":"","error":"failed to send message: not_found: trajectory not found"}}"#;
        parse_agy_stream_line(err_line, &mut state);
        assert!(
            state
                .error_message
                .as_deref()
                .is_some_and(|e| e.contains("trajectory not found"))
        );

        let mut canceled_state = ParsedStreamState::default();
        let cmd_active = r#"{"event":"step_update","step_update":{"conversation_id":"f4b49a0c","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls -la"}}}}"#;
        let status_ev = parse_agy_stream_line(cmd_active, &mut canceled_state);
        assert_eq!(
            status_ev,
            vec![LocalTurnEvent::Status {
                status_text: "Inspecting via: ls -la".to_owned(),
                active_file: None,
            }]
        );
        let cmd_denied = r#"{"event":"step_update","step_update":{"conversation_id":"f4b49a0c","step_index":2,"state":"ERROR","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","error":{"type":"TOOL_ERROR","message":"user denied permission to run command"}}}}"#;
        parse_agy_stream_line(cmd_denied, &mut canceled_state);
        let canceled_res = r#"{"event":"result","result":{"conversation_id":"f4b49a0c","status":"CANCELED","response":""}}"#;
        parse_agy_stream_line(canceled_res, &mut canceled_state);
        assert!(canceled_state.error_message.as_deref().is_some_and(|e| {
            e.contains("CANCELED") && e.contains("user denied permission to run command")
        }));
    }
}
