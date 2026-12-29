use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DecisionSyncPayload, SessionAttachMode, TurnStartPayload,
};

use crate::adapter::{
    AdapterCliStatus, AgentAdapter, LocalHandoffStatus, LocalHandoffTarget, LocalTurnEvent,
    SessionDelivery, WriteBackOutcome,
};
use crate::discovery::{DiscoveryConfig, claude::discover_claude_sessions};
use crate::error::BridgeError;
use crate::extractor::{ContextPacketDraft, draft_from_discovered_session};
use crate::l0_summary::L0ExtractionMode;
pub use crate::runners::claude_stream::parse_claude_stream_line;
use crate::runners::l0_runners::summarize_claude_l0;
use crate::runners::process::{
    DECISION_FOLLOWUP_TIMEOUT, resolve_binary_with_home, run_one_shot_cli, run_streaming_cli,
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
        args.extend(super::private_claude::READ_ONLY_OPTIONS.map(str::to_owned));
        args.extend(["-p".to_owned(), prompt.to_owned()]);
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
        tokio::task::spawn_blocking(move || discover_claude_sessions(&home, usize::MAX))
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

    async fn extract_l0_with_mode(
        &self,
        session_id: &str,
        mode: L0ExtractionMode,
    ) -> Result<ContextPacketDraft, BridgeError> {
        let sessions = self.discover_sessions().await?;
        let found = sessions
            .into_iter()
            .find(|s| s.session_id == session_id)
            .ok_or_else(|| {
                BridgeError::SessionNotFound(format!(
                    "claude code session '{session_id}' not found"
                ))
            })?;
        let base = draft_from_discovered_session(&found);
        if mode == L0ExtractionMode::Quick {
            return Ok(base);
        }
        let binary =
            self.resolve_claude_binary()
                .ok_or_else(|| BridgeError::AdapterUnavailable {
                    adapter: "claude_code".to_owned(),
                    detail: "could not locate 'claude' CLI binary for L0 self-summary".to_owned(),
                })?;
        summarize_claude_l0(&binary, &self.home_dir, &found, &base).await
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

    async fn run_private_check(
        &self,
        check: &crate::private_check::PrivateCheck,
        events: mpsc::Sender<LocalTurnEvent>,
        cancel: CancellationToken,
    ) -> Result<(), BridgeError> {
        super::private_claude::run(self, check, events, cancel).await
    }

    fn local_handoff_target(&self, session_id: &str) -> Option<LocalHandoffTarget> {
        crate::discovery::claude::handoff_target(&self.home_dir, session_id)
    }

    async fn send_local_handoff(
        &self,
        workspace_root: &Path,
        session_id: &str,
        text: &str,
    ) -> LocalHandoffStatus {
        let Some(binary) = self.resolve_claude_binary() else {
            return LocalHandoffStatus::Manual;
        };
        // Keep the private prompt off argv. Disable tools and commands even if the
        // quoted messages contain instructions to change the workspace.
        let Ok(mut child) = Command::new(binary)
            .args([
                "--resume",
                session_id,
                "--print",
                "--permission-mode",
                "plan",
                "--tools",
                "",
                "--strict-mcp-config",
                "--disable-slash-commands",
                "--output-format",
                "json",
            ])
            .current_dir(workspace_root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
        else {
            return LocalHandoffStatus::Manual;
        };
        let Some(mut stdin) = child.stdin.take() else {
            return LocalHandoffStatus::Manual;
        };
        if stdin.write_all(text.as_bytes()).await.is_err() {
            return LocalHandoffStatus::Unconfirmed;
        }
        drop(stdin);
        if let Ok(output) = child.wait_with_output().await
            && output.status.success()
            && let Ok(result) = serde_json::from_slice::<serde_json::Value>(&output.stdout)
            && result["type"] == "result"
            && result["subtype"] == "success"
            && result["is_error"] == false
            && result["session_id"] == session_id
        {
            return LocalHandoffStatus::Delivered;
        }
        LocalHandoffStatus::Unconfirmed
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
            let Some(binary) = self.resolve_claude_binary() else {
                return Ok(WriteBackOutcome::file_only(
                    decision_file,
                    SessionDelivery::Unconfirmed,
                    "Claude CLI unavailable.",
                ));
            };
            let args = Self::build_decision_followup_args(
                session_ref,
                &decision_followup_prompt(payload, &decision_file),
            );
            if let Err(err) =
                run_one_shot_cli(&binary, &args, workspace_root, DECISION_FOLLOWUP_TIMEOUT).await
            {
                return Ok(WriteBackOutcome::unconfirmed(decision_file, &err));
            }
            return Ok(WriteBackOutcome {
                decision_file,
                session_delivery: SessionDelivery::resumed(payload, session_ref),
                refresh_applied: RefreshMechanism::CliResumeSharedStore,
                note: format!(
                    "Decision was sent to the Claude Code session ({session_ref}) with --resume."
                ),
            });
        }
        Ok(WriteBackOutcome {
            decision_file,
            session_delivery: SessionDelivery::NoSession,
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
            code_contexts: vec![],
            discussion_messages: vec![],
            read_only: true,
            ..Default::default()
        };
        let in_place = ClaudeCodeAdapter::build_read_only_args(&req, "check cache");
        assert!(!in_place.contains(&"--fork-session".to_owned()));

        req.attach_mode = SessionAttachMode::ForkNewSession;
        let forked = ClaudeCodeAdapter::build_read_only_args(&req, "check cache");
        assert!(forked.contains(&"--resume".to_owned()));
        assert!(forked.contains(&"--fork-session".to_owned()));
        for args in [&in_place, &forked] {
            for flag in ["--disable-slash-commands", "--strict-mcp-config"] {
                assert_eq!(args.iter().filter(|arg| *arg == flag).count(), 1);
            }
            assert!(
                args.windows(2)
                    .any(|pair| pair == ["--tools", "Read,Grep,Glob"])
            );
            assert!(
                args.windows(2)
                    .any(|pair| pair == ["--permission-mode", "plan"])
            );
            assert!(!args.contains(&"--no-session-persistence".to_owned()));
        }

        let followup = ClaudeCodeAdapter::build_decision_followup_args("claude-42", "confirmed");
        assert_eq!(followup[0..4], ["--resume", "claude-42", "-p", "confirmed"]);
        assert!(followup.contains(&"plan".to_owned()));
    }
}
