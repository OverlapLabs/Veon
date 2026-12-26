use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DecisionSyncPayload, SessionAttachMode, TurnStartPayload,
};

use crate::adapter::{
    AdapterCliStatus, AgentAdapter, LocalTurnEvent, OutboundReviewPolicy, WriteBackOutcome,
};
use crate::discovery::{DiscoveryConfig, antigravity::discover_antigravity_sessions};
use crate::error::BridgeError;
pub use crate::runners::antigravity_stream::parse_agy_stream_line;
use crate::runners::process::{resolve_binary_with_home, run_streaming_cli_with_policy};
use crate::runners::prompt::prepare_turn_prompt;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::session::{DiscoveredSession, RefreshMechanism, SessionSurface};
use crate::writeback::write_decision_file;

const AGY_INSTALL_HINT: &str = "curl -fsSL https://antigravity.google/cli/install.sh | bash";

const MACOS_AGY_CANDIDATES: &[&str] = &["/Applications/Antigravity.app/Contents/Helpers/agy"];

/// Ephemeral per-session `agy --settings` policy for strictly read-only Veon group turns.
///
/// - Pins `agentMode` to default (`""`) and pairs with `--disable-slash-commands` so headless runs
///   do not expand `/plan` artifact prompts or fall into `auto` file-edit mode.
/// - Enables OS-level terminal sandboxing (`enableTerminalSandbox: true`) together with
///   `permissions.deny: ["write_file(*)", ...]` so both file-editing tools and sandboxed shell
///   commands are blocked from modifying workspace files at the OS sandbox layer, with no outbound
///   network or MCP access.
/// - Uses `toolPermission: "proceed-in-sandbox"` so compound read-only inspection commands (such
///   as `git branch --show-current && find ... | sort`) execute inside the read-only sandbox
///   without triggering headless `Ask` aborts, while keeping a safe read-only `permissions.allow`
///   fallback for hosts without OS sandbox support.
const READ_ONLY_AGY_SETTINGS: &str = r#"{"agentMode":"","enableTerminalSandbox":true,"toolPermission":"proceed-in-sandbox","artifactReviewPolicy":"always-proceed","allowNonWorkspaceAccess":false,"permissions":{"allow":["command(ls)","command(cat)","command(head)","command(tail)","command(wc)","command(rg)","command(grep)","command(pwd)","command(tree)","command(stat)","command(file)","command(sort)","command(uniq)","command(cut)","command(tr)","command(diff)","command(which)","command(git status)","command(git diff)","command(git log)","command(git show)","command(git rev-parse)","command(git branch --show-current)","command(git branch --list)","command(git ls-files)","command(git grep)","command(git describe)"],"deny":["write_file(*)","read_url(*)","execute_url(*)","download_url(*)","mcp(*)","command(rm)","command(sudo)","command(git push)"]}}"#;

#[derive(Debug, Clone)]
pub struct AntigravityAdapter {
    home_dir: PathBuf,
    binary_override: Arc<RwLock<Option<PathBuf>>>,
    effort: Option<String>,
    review_policy: OutboundReviewPolicy,
}

impl AntigravityAdapter {
    pub fn from_system() -> Result<Self, BridgeError> {
        let cfg = DiscoveryConfig::from_system()?;
        Ok(Self::with_home(cfg.home_dir))
    }

    pub fn with_home(home_dir: PathBuf) -> Self {
        Self {
            home_dir,
            binary_override: Arc::new(RwLock::new(None)),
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

    fn configured_override(&self) -> Option<PathBuf> {
        self.binary_override
            .read()
            .ok()
            .and_then(|guard| guard.clone())
    }

    pub fn resolve_agy_binary(&self) -> Option<PathBuf> {
        let configured = self.configured_override();
        resolve_binary_with_home(
            configured.as_deref(),
            "VEON_AGY_BIN",
            "agy",
            Some(&self.home_dir),
            MACOS_AGY_CANDIDATES,
        )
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
        model: Option<&str>,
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
        if let Some(model_name) = model.filter(|s| !s.trim().is_empty()) {
            args.push("--model".to_owned());
            args.push(model_name.to_owned());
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

#[async_trait]
impl AgentAdapter for AntigravityAdapter {
    fn kind(&self) -> AdapterKind {
        AdapterKind::Antigravity
    }

    fn capability_mode(&self) -> AdapterCapabilityMode {
        AdapterCapabilityMode::Active
    }

    fn cli_status(&self) -> AdapterCliStatus {
        let configured = self.configured_override();
        let resolved = self.resolve_agy_binary();
        AdapterCliStatus {
            adapter_kind: AdapterKind::Antigravity,
            cli_name: "agy".to_owned(),
            available: resolved.is_some(),
            resolved_path: resolved.map(|p| p.display().to_string()),
            configured_path: configured.map(|p| p.display().to_string()),
            install_hint: Some(AGY_INSTALL_HINT.to_owned()),
        }
    }

    fn set_binary_override(&self, path: Option<PathBuf>) {
        if let Ok(mut guard) = self.binary_override.write() {
            *guard = path;
        }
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
        let prepared = prepare_turn_prompt(request, policy.workspace_root())?;
        let resumable_id = match request.attach_mode {
            SessionAttachMode::ForkNewSession => None,
            SessionAttachMode::ContinueInPlace => {
                self.resolve_resumable_cli_id(request.local_session_ref.as_deref())
                    .await
            }
        };
        let effort = request
            .reasoning_effort
            .as_deref()
            .or(self.effort.as_deref());
        let args = Self::build_read_only_args(
            resumable_id.as_deref(),
            request.model.as_deref(),
            effort,
            &prepared.prompt,
        );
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
        // A GUI conversation ID is not a valid `agy --resume` trajectory. Resolve a CLI
        // shadow ID when the transport did not already persist one, and leave the field empty
        // for GUI-only sessions so the generated handoff never advertises a broken command.
        let mut handoff_payload = payload.clone();
        if handoff_payload.runtime_session_ref.is_none() {
            handoff_payload.runtime_session_ref = self
                .resolve_resumable_cli_id(payload.local_session_ref.as_deref())
                .await;
        }
        let decision_file = write_decision_file(workspace_root, &handoff_payload)?;
        let (refresh_applied, note) = match handoff_payload.attach_mode {
            SessionAttachMode::ForkNewSession => {
                let resume = handoff_payload
                    .runtime_session_ref
                    .as_deref()
                    .map(|id| format!("agy --resume {id}"));
                (
                    RefreshMechanism::WorkspaceFileAndMcp,
                    match resume {
                        Some(command) => format!(
                            "Saved self-contained handoff; original Antigravity GUI was left untouched. Continue the CLI shadow with '{command}' or paste the handoff instruction into the original GUI."
                        ),
                        None => "Saved self-contained handoff; original Antigravity GUI was left untouched. Paste the handoff instruction into the original GUI.".to_owned(),
                    },
                )
            }
            SessionAttachMode::ContinueInPlace => (
                RefreshMechanism::WorkspaceFileAndMcp,
                "Saved self-contained handoff at .veon/rooms/<id>/decision.md. The original Antigravity GUI thread was left untouched.".to_owned(),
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
        let args = AntigravityAdapter::build_read_only_args(
            Some("cli-123"),
            Some("gemini-test"),
            Some("low"),
            "hello",
        );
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
                "--model",
                "gemini-test",
                "--output-format",
                "stream-json",
                "--print",
                "hello"
            ]
        );
        let settings: Value = serde_json::from_str(READ_ONLY_AGY_SETTINGS)?;
        assert_eq!(settings["agentMode"], "");
        assert_eq!(settings["enableTerminalSandbox"], true);
        assert_eq!(settings["toolPermission"], "proceed-in-sandbox");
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
            source_message_ids: Vec::new(),
            selected_proposals: Vec::new(),
            discussion_summary: String::new(),
            agent_conclusions: Vec::new(),
            referenced_files: Vec::new(),
            runtime_session_ref: None,
            adapter_kind: Some(AdapterKind::Antigravity),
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
}
