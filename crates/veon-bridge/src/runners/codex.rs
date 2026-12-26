use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DecisionSyncPayload, SessionAttachMode, TurnStartPayload,
};

use crate::adapter::{AdapterCliStatus, AgentAdapter, LocalTurnEvent, WriteBackOutcome};
use crate::discovery::{DiscoveryConfig, codex::discover_codex_sessions};
use crate::error::BridgeError;
use crate::extractor::{ContextPacketDraft, draft_from_discovered_session};
use crate::runners::process::{ParsedStreamState, resolve_binary_with_home, run_streaming_cli};
use crate::runners::prompt::build_turn_prompt;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::session::{DiscoveredSession, RefreshMechanism};
use crate::writeback::write_decision_file;

const CODEX_INSTALL_HINT: &str = "npm install -g @openai/codex";

#[derive(Debug, Clone)]
pub struct CodexAdapter {
    home_dir: PathBuf,
    binary_override: Arc<RwLock<Option<PathBuf>>>,
}

impl CodexAdapter {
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

    pub fn resolve_codex_binary(&self) -> Option<PathBuf> {
        let configured = self.configured_override();
        resolve_binary_with_home(
            configured.as_deref(),
            "VEON_CODEX_BIN",
            "codex",
            Some(&self.home_dir),
            &[],
        )
    }

    /// Builds `codex exec resume` arguments that preserve existing GUI/CLI thread lineage
    /// (avoiding detached `source='exec'` threads hidden by the Codex GUI picker) under a read-only sandbox.
    pub fn build_exec_resume_args(
        req: &TurnStartPayload,
        prompt: &str,
    ) -> Result<Vec<String>, BridgeError> {
        let session_ref = req
            .local_session_ref
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                BridgeError::SessionNotFound(
                    "codex requires an existing thread_id so GUI/CLI lineage stays intact"
                        .to_owned(),
                )
            })?;

        Ok(vec![
            "exec".to_owned(),
            "resume".to_owned(),
            session_ref.to_owned(),
            "--sandbox".to_owned(),
            "read-only".to_owned(),
            "--json".to_owned(),
            prompt.to_owned(),
        ])
    }

    /// Builds official `codex app-server` JSON-RPC 2.0 request frames for live bidirectional
    /// integration (`thread/resume`, `turn/start` with `readOnly` sandbox, and `turn/interrupt`).
    pub fn build_app_server_resume_rpc(request_id: u64, thread_id: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "thread/resume",
            "params": {
                "threadId": thread_id
            }
        })
    }

    /// Branches a new Codex thread from `thread_id` without mutating or locking the original thread.
    pub fn build_app_server_fork_rpc(request_id: u64, thread_id: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "thread/fork",
            "params": {
                "threadId": thread_id
            }
        })
    }

    pub fn build_app_server_turn_start_rpc(
        request_id: u64,
        thread_id: &str,
        prompt: &str,
    ) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "turn/start",
            "params": {
                "threadId": thread_id,
                "input": [{ "type": "text", "text": prompt }],
                "sandboxPolicy": { "type": "readOnly" }
            }
        })
    }

    pub fn build_app_server_interrupt_rpc(request_id: u64, thread_id: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "turn/interrupt",
            "params": {
                "threadId": thread_id
            }
        })
    }
}

pub fn parse_codex_json_line(line: &str, state: &mut ParsedStreamState) -> Vec<LocalTurnEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    let kind = val.get("type").and_then(Value::as_str).unwrap_or_default();

    if (kind == "item.started" || kind == "item.updated")
        && let Some(item) = val.get("item")
        && let Some(cmd) = item.get("command").and_then(Value::as_str)
    {
        events.push(LocalTurnEvent::Status {
            status_text: format!("Inspecting via: {cmd}"),
            active_file: None,
        });
    }

    if let Some(delta) = val
        .get("delta")
        .or_else(|| val.pointer("/item/text"))
        .and_then(Value::as_str)
        && !delta.is_empty()
        && (kind.contains("delta") || kind == "item.completed")
    {
        state.full_text.push_str(delta);
        events.push(LocalTurnEvent::Delta {
            text: delta.to_owned(),
        });
    }

    events
}

#[async_trait]
impl AgentAdapter for CodexAdapter {
    fn kind(&self) -> AdapterKind {
        AdapterKind::Codex
    }

    fn capability_mode(&self) -> AdapterCapabilityMode {
        AdapterCapabilityMode::Active
    }

    fn cli_status(&self) -> AdapterCliStatus {
        let configured = self.configured_override();
        let resolved = self.resolve_codex_binary();
        AdapterCliStatus {
            adapter_kind: AdapterKind::Codex,
            cli_name: "codex".to_owned(),
            available: resolved.is_some(),
            resolved_path: resolved.map(|p| p.display().to_string()),
            configured_path: configured.map(|p| p.display().to_string()),
            install_hint: Some(CODEX_INSTALL_HINT.to_owned()),
        }
    }

    fn set_binary_override(&self, path: Option<PathBuf>) {
        if let Ok(mut guard) = self.binary_override.write() {
            *guard = path;
        }
    }

    async fn discover_sessions(&self) -> Result<Vec<DiscoveredSession>, BridgeError> {
        let home = self.home_dir.clone();
        tokio::task::spawn_blocking(move || discover_codex_sessions(&home, 20))
            .await
            .map_err(|err| BridgeError::Internal(format!("codex discovery join: {err}")))?
    }

    async fn extract_l0(&self, session_id: &str) -> Result<ContextPacketDraft, BridgeError> {
        let sessions = self.discover_sessions().await?;
        let found = sessions
            .into_iter()
            .find(|s| s.session_id == session_id)
            .ok_or_else(|| {
                BridgeError::SessionNotFound(format!("codex session '{session_id}' not found"))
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

        // Guard against Codex's single-writer lockout when continuing in-place while GUI is active.
        if request.attach_mode == SessionAttachMode::ContinueInPlace
            && let Some(session_ref) = request.local_session_ref.as_deref()
        {
            let discovered = self.discover_sessions().await?;
            if discovered
                .iter()
                .any(|s| s.session_id == session_ref && s.active_writer_detected)
            {
                return Err(BridgeError::ActiveWriterConflict(format!(
                    "codex thread {session_ref} has an active writer in GUI; switch attach_mode to fork_new_session or wait until idle"
                )));
            }
        }

        let binary =
            self.resolve_codex_binary()
                .ok_or_else(|| BridgeError::AdapterUnavailable {
                    adapter: "codex".to_owned(),
                    detail: "could not locate 'codex' CLI binary".to_owned(),
                })?;
        let prompt = build_turn_prompt(request);
        let args = Self::build_exec_resume_args(request, &prompt)?;
        run_streaming_cli(
            &binary,
            &args,
            policy.workspace_root(),
            &events_tx,
            &cancel,
            parse_codex_json_line,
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
            refresh_applied: RefreshMechanism::FocusWindowRefresh {
                app_name: "Codex".to_owned(),
            },
            note: "Saved decision markdown; focusing the Codex desktop window triggers thread/list + thread/read refresh.".to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use veon_protocol::{ParticipantId, RoomId, TurnRunId};

    use super::*;

    #[test]
    fn builds_read_only_resume_args_and_app_server_rpc_frames() -> Result<(), BridgeError> {
        let req = TurnStartPayload {
            turn_run_id: TurnRunId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("thr_123".to_owned()),
            attach_mode: SessionAttachMode::ContinueInPlace,
            round_index: 1,
            round_limit: 2,
            peer_contexts: vec![],
            unread_messages: vec![],
            read_only: true,
        };
        let args = CodexAdapter::build_exec_resume_args(&req, "check retry")?;
        assert_eq!(
            args,
            vec![
                "exec",
                "resume",
                "thr_123",
                "--sandbox",
                "read-only",
                "--json",
                "check retry"
            ]
        );

        let resume_rpc = CodexAdapter::build_app_server_resume_rpc(1, "thr_123");
        assert_eq!(resume_rpc["method"], "thread/resume");
        assert_eq!(resume_rpc["params"]["threadId"], "thr_123");

        let fork_rpc = CodexAdapter::build_app_server_fork_rpc(2, "thr_123");
        assert_eq!(fork_rpc["method"], "thread/fork");
        assert_eq!(fork_rpc["params"]["threadId"], "thr_123");

        let start_rpc = CodexAdapter::build_app_server_turn_start_rpc(3, "thr_123", "hi");
        assert_eq!(start_rpc["params"]["sandboxPolicy"]["type"], "readOnly");

        let interrupt_rpc = CodexAdapter::build_app_server_interrupt_rpc(4, "thr_123");
        assert_eq!(interrupt_rpc["method"], "turn/interrupt");
        Ok(())
    }
}
