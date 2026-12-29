use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DecisionSyncPayload, SessionAttachMode, TurnStartPayload,
};

use crate::adapter::{
    AdapterCliStatus, AgentAdapter, LocalHandoffStatus, LocalHandoffTarget, LocalTurnEvent,
    SessionDelivery, WriteBackOutcome,
};
use crate::discovery::{
    DiscoveryConfig,
    codex::{discover_codex_sessions, requires_gui_visible_fork},
};
use crate::error::BridgeError;
use crate::extractor::{ContextPacketDraft, draft_from_discovered_session};
use crate::l0_summary::L0ExtractionMode;
use crate::runners::codex_app_server::run_codex_app_server_turn_with_images;
use crate::runners::codex_followup::{CodexFollowupOutcome, run_codex_decision_followup};
pub use crate::runners::codex_rpc::parse_codex_json_line;
use crate::runners::l0_runners::summarize_codex_l0;
use crate::runners::process::resolve_binary_with_home;
use crate::runners::prompt::prepare_turn_prompt;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::session::{DiscoveredSession, RefreshMechanism};
use crate::writeback::{decision_followup_prompt, write_decision_file};

const CODEX_INSTALL_HINT: &str = "npm install -g @openai/codex";

/// Bundled Codex binaries in macOS `ChatGPT` / Codex desktop apps (no separate CLI needed).
const MACOS_CODEX_CANDIDATES: &[&str] = &[
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
    "/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex",
];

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
            MACOS_CODEX_CANDIDATES,
        )
    }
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
        tokio::task::spawn_blocking(move || discover_codex_sessions(&home, usize::MAX))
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
                BridgeError::SessionNotFound(format!("codex session '{session_id}' not found"))
            })?;
        let base = draft_from_discovered_session(&found);
        if mode == L0ExtractionMode::Quick {
            return Ok(base);
        }
        let binary =
            self.resolve_codex_binary()
                .ok_or_else(|| BridgeError::AdapterUnavailable {
                    adapter: "codex".to_owned(),
                    detail: "could not locate 'codex' binary for L0 self-summary".to_owned(),
                })?;
        summarize_codex_l0(&binary, &found, &base).await
    }

    async fn run_read_only_turn(
        &self,
        request: &TurnStartPayload,
        workspace_root: &Path,
        events_tx: mpsc::Sender<LocalTurnEvent>,
        cancel: CancellationToken,
    ) -> Result<(), BridgeError> {
        let policy = ReadOnlySandboxPolicy::new(workspace_root.to_path_buf())?;
        let mut effective_req = request.clone();

        let has_persisted_runtime = effective_req.runtime_session_ref.is_some();
        if effective_req.attach_mode == SessionAttachMode::ContinueInPlace
            && let Some(session_ref) = effective_req.local_session_ref.as_deref()
        {
            if requires_gui_visible_fork(&self.home_dir, session_ref) {
                effective_req.attach_mode = SessionAttachMode::ForkNewSession;
                effective_req.runtime_session_ref = None;
            } else if !has_persisted_runtime {
                let discovered = self.discover_sessions().await?;
                if discovered
                    .iter()
                    .any(|s| s.session_id == session_ref && s.active_writer_detected)
                {
                    effective_req.attach_mode = SessionAttachMode::ForkNewSession;
                }
            }
        }

        let binary =
            self.resolve_codex_binary()
                .ok_or_else(|| BridgeError::AdapterUnavailable {
                    adapter: "codex".to_owned(),
                    detail: "could not locate 'codex' binary".to_owned(),
                })?;
        let prepared = prepare_turn_prompt(&effective_req, policy.workspace_root())?;
        run_codex_app_server_turn_with_images(
            &binary,
            &effective_req,
            policy.workspace_root(),
            &prepared.prompt,
            &prepared.image_paths,
            &events_tx,
            &cancel,
        )
        .await
    }

    async fn run_private_check(
        &self,
        check: &crate::private_check::PrivateCheck,
        events: mpsc::Sender<LocalTurnEvent>,
        cancel: CancellationToken,
    ) -> Result<(), BridgeError> {
        let binary =
            self.resolve_codex_binary()
                .ok_or_else(|| BridgeError::AdapterUnavailable {
                    adapter: "Codex".into(),
                    detail: "未找到 Codex CLI".into(),
                })?;
        super::codex_app_server::run_codex_ephemeral_summary_turn(
            &binary,
            &check.request,
            &check.workspace,
            &check.prompt,
            &events,
            &cancel,
        )
        .await
    }

    fn local_handoff_target(&self, session_id: &str) -> Option<LocalHandoffTarget> {
        crate::discovery::codex::handoff_target(&self.home_dir, session_id)
    }

    async fn send_local_handoff(
        &self,
        workspace_root: &Path,
        session_id: &str,
        text: &str,
    ) -> LocalHandoffStatus {
        let Some(binary) = self.resolve_codex_binary() else {
            return LocalHandoffStatus::Manual;
        };
        crate::runners::codex_followup::send_local_handoff(
            &binary,
            workspace_root,
            session_id,
            text,
        )
        .await
    }

    async fn write_back_decision(
        &self,
        workspace_root: &Path,
        payload: &DecisionSyncPayload,
    ) -> Result<WriteBackOutcome, BridgeError> {
        let decision_file = write_decision_file(workspace_root, payload)?;
        if ![&payload.local_session_ref, &payload.runtime_session_ref]
            .into_iter()
            .flatten()
            .any(|session| !session.trim().is_empty())
        {
            return Ok(WriteBackOutcome::file_only(
                decision_file,
                SessionDelivery::NoSession,
                "No Codex thread was attached.",
            ));
        }
        let Some(binary) = self.resolve_codex_binary() else {
            return Ok(WriteBackOutcome::file_only(
                decision_file,
                SessionDelivery::Unconfirmed,
                "Codex CLI unavailable.",
            ));
        };
        let outcome = run_codex_decision_followup(
            &binary,
            workspace_root,
            payload,
            &decision_followup_prompt(payload, &decision_file),
        )
        .await;
        Ok(match outcome {
            Ok(CodexFollowupOutcome::DeliveredToThread(thread_id)) => WriteBackOutcome {
                decision_file,
                session_delivery: SessionDelivery::resumed(payload, &thread_id),
                refresh_applied: RefreshMechanism::FocusWindowRefresh {
                    app_name: "Codex".to_owned(),
                },
                note: format!("Decision was sent to Codex thread {thread_id}."),
            },
            Ok(CodexFollowupOutcome::DeferredActiveWriter(thread_id)) => {
                WriteBackOutcome::file_only(
                    decision_file,
                    SessionDelivery::Busy,
                    format!("Codex thread {thread_id} is currently open in Codex Desktop."),
                )
            }
            Err(err) => WriteBackOutcome::unconfirmed(decision_file, &err),
        })
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    use veon_protocol::{ParticipantId, RoomId, TurnRunId};

    use super::*;
    use crate::runners::codex_app_server::is_codex_writer_lock_error;
    use crate::runners::process::ParsedStreamState;

    fn sample_turn_request() -> TurnStartPayload {
        TurnStartPayload {
            turn_run_id: TurnRunId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("thr_123".to_owned()),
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
        }
    }

    #[test]
    fn builds_read_only_resume_args_and_app_server_rpc_frames() -> Result<(), BridgeError> {
        let req = sample_turn_request();
        let args = CodexAdapter::build_exec_resume_args(&req, "check retry")?;
        assert_eq!(
            args,
            vec![
                "exec",
                "--sandbox",
                "read-only",
                "--skip-git-repo-check",
                "-c",
                r#"approval_policy="never""#,
                "--thread-source",
                "vscode",
                "--json",
                "resume",
                "thr_123",
                "check retry"
            ]
        );

        let mut fork_req = req.clone();
        fork_req.attach_mode = SessionAttachMode::ForkNewSession;
        let fork_args = CodexAdapter::build_exec_resume_args(&fork_req, "check retry")?;
        assert_eq!(fork_args[9], "fork");

        let mut state = ParsedStreamState::default();
        let bound = parse_codex_json_line(
            r#"{"type":"thread.started","thread_id":"thr_fork_9"}"#,
            &mut state,
        );
        assert_eq!(
            bound,
            vec![LocalTurnEvent::SessionBound {
                session_id: "thr_fork_9".to_owned()
            }]
        );
        parse_codex_json_line(
            r#"{"type":"item.completed","item":{"type":"reasoning","text":"internal thought"}}"#,
            &mut state,
        );
        let evs = parse_codex_json_line(
            r#"{"type":"item.completed","item":{"type":"agent_message","text":"Retry-After missing."}}"#,
            &mut state,
        );
        assert_eq!(state.session_id.as_deref(), Some("thr_fork_9"));
        assert_eq!(state.full_text, "Retry-After missing.");
        assert_eq!(evs.len(), 1);
        assert!(is_codex_writer_lock_error(
            "thread-store conflict: thread 01a2 already has an active writer (code -32600)"
        ));

        let fork_rpc = CodexAdapter::build_app_server_fork_rpc(2, "thr_123");
        assert_eq!(fork_rpc["params"]["ephemeral"], false);
        assert_eq!(fork_rpc["params"]["threadSource"], "vscode");

        let ephemeral_rpc = CodexAdapter::build_app_server_ephemeral_fork_rpc(2, "thr_123");
        assert_eq!(ephemeral_rpc["params"]["ephemeral"], true);
        assert!(ephemeral_rpc["params"].get("threadSource").is_none());

        let image_rpc = CodexAdapter::build_app_server_turn_start_rpc_with_images(
            3,
            "thr_123",
            "inspect the screenshot",
            None,
            None,
            &[PathBuf::from("/workspace/.veon/rooms/r/attachments/1.png")],
        );
        assert_eq!(image_rpc["params"]["input"][1]["type"], "localImage");
        assert_eq!(
            image_rpc["params"]["input"][1]["path"],
            "/workspace/.veon/rooms/r/attachments/1.png"
        );
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn writer_lock_on_bound_runtime_thread_uses_ephemeral_fork_without_rebinding()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let script = dir.path().join("mock-codex.py");
        std::fs::write(
            &script,
            r#"#!/usr/bin/env python3
import json, sys
isolated = 'mcp_servers={"veon"={enabled=false}}' in sys.argv
if 'mcp' in sys.argv:
    print(json.dumps([{'name':'veon','enabled':not isolated}]))
    sys.exit(0)
assert isolated and 'features.apps=false' in sys.argv and 'web_search="disabled"' in sys.argv
for raw in sys.stdin:
    msg = json.loads(raw)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"id": mid, "result": {}}), flush=True)
    elif method == "thread/resume":
        print(json.dumps({"id": mid, "error": {"code": -32600, "message": "thread-store conflict: already has an active writer"}}), flush=True)
    elif method == "thread/fork":
        eph = msg.get("params", {}).get("ephemeral", False)
        tid = "thr_ephemeral_99" if eph else "thr_persistent_fork"
        print(json.dumps({"id": mid, "result": {"thread": {"id": tid, "ephemeral": eph}}}), flush=True)
    elif method == "turn/start":
        print(json.dumps({"id": mid, "result": {"turn": {"id": "turn_1"}}}), flush=True)
        print(json.dumps({"method": "item/agentMessage/delta", "params": {"itemId": "m1", "delta": "Checked lock safely."}}), flush=True)
        print(json.dumps({"method": "turn/completed", "params": {"turn": {"id": "turn_1", "status": "completed"}}}), flush=True)
"#,
        )?;
        let mut perms = std::fs::metadata(&script)?.permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms)?;

        let adapter = CodexAdapter::with_home(dir.path().to_path_buf());
        adapter.set_binary_override(Some(script));

        let mut req = sample_turn_request();
        req.local_session_ref = Some("thr_canonical_1".to_owned());
        req.runtime_session_ref = Some("thr_canonical_1".to_owned());

        let (tx, mut rx) = mpsc::channel(16);
        adapter
            .run_read_only_turn(&req, dir.path(), tx, CancellationToken::new())
            .await?;

        let mut saw_session_bound = false;
        let mut done_session_id = None;
        while let Ok(ev) = rx.try_recv() {
            match ev {
                LocalTurnEvent::SessionBound { .. } => saw_session_bound = true,
                LocalTurnEvent::Done { session_id, .. } => done_session_id = session_id,
                _ => {}
            }
        }
        assert!(
            !saw_session_bound,
            "ephemeral fallback must not overwrite saved runtime thread ID"
        );
        assert_eq!(done_session_id, None);
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn decision_sync_prefers_original_codex_thread_and_tolerates_writer_lock()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let script = dir.path().join("mock-codex-followup.py");
        std::fs::write(
            &script,
            r#"#!/usr/bin/env python3
import json, pathlib, sys
isolated = 'mcp_servers={"veon"={enabled=false}}' in sys.argv
if 'mcp' in sys.argv:
    print(json.dumps([{'name':'veon','enabled':not isolated}]))
    sys.exit(0)
assert isolated and 'features.apps=false' in sys.argv and 'web_search="disabled"' in sys.argv
for raw in sys.stdin:
    msg = json.loads(raw)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"id": mid, "result": {}}), flush=True)
    elif method == "thread/resume":
        tid = msg["params"]["threadId"]
        pathlib.Path("resumed-thread.txt").write_text(tid)
        if tid == "codex-locked":
            print(json.dumps({"id": mid, "error": {"code": -32600, "message": "thread-store conflict: already has an active writer"}}), flush=True)
        else:
            print(json.dumps({"id": mid, "result": {"thread": {"id": tid}}}), flush=True)
    elif method == "turn/start":
        print(json.dumps({"id": mid, "result": {"turn": {"id": "decision-turn"}}}), flush=True)
        print(json.dumps({"method": "item/agentMessage/delta", "params": {"itemId": "m1", "delta": "Decision received."}}), flush=True)
        print(json.dumps({"method": "turn/completed", "params": {"turn": {"id": "decision-turn", "status": "completed"}}}), flush=True)
"#,
        )?;
        let mut perms = std::fs::metadata(&script)?.permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms)?;

        let adapter = CodexAdapter::with_home(dir.path().to_path_buf());
        adapter.set_binary_override(Some(script));
        let mut payload = DecisionSyncPayload {
            decision_id: veon_protocol::DecisionId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("codex-original".to_owned()),
            attach_mode: SessionAttachMode::ForkNewSession,
            content: "Use the agreed cursor contract.".to_owned(),
            source_message_ids: Vec::new(),
            selected_proposals: Vec::new(),
            discussion_summary: String::new(),
            agent_conclusions: Vec::new(),
            referenced_files: Vec::new(),
            runtime_session_ref: Some("codex-shadow-fork".to_owned()),
            adapter_kind: Some(AdapterKind::Codex),
            ..Default::default()
        };

        let outcome = adapter.write_back_decision(dir.path(), &payload).await?;
        assert_eq!(outcome.session_delivery.receipt(), "veon:original");
        assert!(outcome.note.contains("codex-original"));
        assert_eq!(
            std::fs::read_to_string(dir.path().join("resumed-thread.txt"))?,
            "codex-original"
        );
        assert!(outcome.decision_file.exists());

        // When Codex Desktop holds the writer lock on the original thread, write-back still succeeds.
        payload.local_session_ref = Some("codex-locked".to_owned());
        let locked_outcome = adapter.write_back_decision(dir.path(), &payload).await?;
        assert_eq!(locked_outcome.session_delivery.receipt(), "veon:busy");
        assert_eq!(
            locked_outcome.refresh_applied,
            RefreshMechanism::WorkspaceFileAndMcp
        );
        assert!(
            locked_outcome
                .note
                .contains("currently open in Codex Desktop")
        );
        Ok(())
    }

    #[tokio::test]
    async fn missing_session_is_file_only() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let adapter = CodexAdapter::with_home(dir.path().to_path_buf());
        let payload = DecisionSyncPayload {
            content: "Confirmed terms".to_owned(),
            status: veon_protocol::DecisionStatus::Confirmed,
            ..Default::default()
        };
        let result = adapter.write_back_decision(dir.path(), &payload).await?;
        assert!(result.decision_file.is_file());
        assert_eq!(result.session_delivery.receipt(), "veon:no-session");
        Ok(())
    }
}
