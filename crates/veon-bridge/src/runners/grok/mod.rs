mod cli;
#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};
use std::sync::RwLock;

use async_trait::async_trait;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DecisionSyncPayload, SessionAttachMode, TurnStartPayload,
};

use self::cli::Target;
use super::process::{finish_stream_state, resolve_binary_with_home};
use super::prompt::prepare_turn_prompt;
use crate::adapter::{LocalHandoffStatus, LocalHandoffTarget};
use crate::discovery::grok::{discover_grok_sessions, handoff_target, session_uuid};
use crate::l0_summary::{L0_SUMMARY_TIMEOUT, build_self_summary_prompt, parse_and_merge_agent_l0};
use crate::private_check::PrivateCheck;
use crate::{
    AdapterCliStatus, AgentAdapter, BridgeError, ContextPacketDraft, DiscoveredSession,
    L0ExtractionMode, LocalTurnEvent, OutboundReviewPolicy, ReadOnlySandboxPolicy, SessionDelivery,
    WriteBackOutcome, draft_from_discovered_session, write_decision_file,
};

pub struct GrokBuildAdapter {
    home: PathBuf,
    binary: RwLock<Option<PathBuf>>,
}

impl GrokBuildAdapter {
    pub fn with_home(home: PathBuf) -> Self {
        Self {
            home,
            binary: RwLock::new(None),
        }
    }

    fn configured(&self) -> Option<PathBuf> {
        self.binary.read().ok().and_then(|path| path.clone())
    }

    pub fn resolve_grok_binary(&self) -> Option<PathBuf> {
        let name = if cfg!(windows) { "grok.exe" } else { "grok" };
        let extra = self.home.join(".grok/bin").join(name);
        resolve_binary_with_home(
            self.configured().as_deref(),
            "VEON_GROK_BIN",
            name,
            Some(&self.home),
            &[&extra.to_string_lossy()],
        )
        .filter(|path| {
            !matches!(
                path.file_stem().and_then(|s| s.to_str()),
                Some("grok-build" | "cursor-agent" | "agent")
            )
        })
    }

    fn cli(&self) -> Result<PathBuf, BridgeError> {
        self.resolve_grok_binary()
            .ok_or_else(|| BridgeError::AdapterUnavailable {
                adapter: "Grok Build".into(),
                detail: "未找到 grok CLI，请安装终端版并运行 grok login".into(),
            })
    }

    async fn run(
        &self,
        req: &TurnStartPayload,
        workspace: &Path,
        prompt: &str,
        events: mpsc::Sender<LocalTurnEvent>,
        cancel: CancellationToken,
        review: OutboundReviewPolicy,
    ) -> Result<(), BridgeError> {
        let binary = self.cli()?;
        let target = Target::select(req.local_session_ref.as_deref(), req.attach_mode)?;
        let state = tokio::select! {
            biased;
            ()=cancel.cancelled()=>return Err(BridgeError::Cancelled("Grok Build 只读核对已停止".into())),
            result=target.run(&binary,workspace,prompt,true,Some(&events))=>result?,
        };
        finish_stream_state(state, &events, review).await
    }
}

#[async_trait]
impl AgentAdapter for GrokBuildAdapter {
    fn kind(&self) -> AdapterKind {
        AdapterKind::GrokBuild
    }
    fn capability_mode(&self) -> AdapterCapabilityMode {
        AdapterCapabilityMode::Active
    }

    fn cli_status(&self) -> AdapterCliStatus {
        let binary = self.resolve_grok_binary();
        let install = if cfg!(windows) {
            "irm https://x.ai/cli/unified/install.ps1 | iex"
        } else {
            "curl -fsSL https://x.ai/cli/unified/install.sh | bash"
        };
        AdapterCliStatus {
            adapter_kind: self.kind(),
            cli_name: "grok".into(),
            available: binary.is_some(),
            resolved_path: binary.map(|p| p.display().to_string()),
            configured_path: self.configured().map(|p| p.display().to_string()),
            install_hint: Some(install.into()),
        }
    }

    fn set_binary_override(&self, path: Option<PathBuf>) {
        if let Ok(mut guard) = self.binary.write() {
            *guard = path;
        }
    }

    async fn discover_sessions(&self) -> Result<Vec<DiscoveredSession>, BridgeError> {
        let home = self.home.clone();
        tokio::task::spawn_blocking(move || discover_grok_sessions(&home, usize::MAX))
            .await
            .map_err(|err| BridgeError::Internal(format!("Grok Build discovery: {err}")))
    }

    async fn extract_l0(&self, id: &str) -> Result<ContextPacketDraft, BridgeError> {
        let mut found = self
            .discover_sessions()
            .await?
            .into_iter()
            .filter(|s| s.session_id == id);
        let session = found
            .next()
            .filter(|_| found.next().is_none())
            .ok_or_else(|| BridgeError::SessionNotFound("请重新选择 Grok Build 会话".into()))?;
        Ok(draft_from_discovered_session(&session))
    }

    async fn extract_l0_with_mode(
        &self,
        id: &str,
        mode: L0ExtractionMode,
    ) -> Result<ContextPacketDraft, BridgeError> {
        let draft = self.extract_l0(id).await?;
        if mode == L0ExtractionMode::Quick {
            return Ok(draft);
        }
        let target = Target::select(Some(id), SessionAttachMode::ForkNewSession)?;
        let workspace = self
            .local_handoff_target(id)
            .ok_or_else(|| BridgeError::SessionNotFound("仅支持在 Grok 终端会话中生成总结".into()))?
            .workspace;
        let prompt = build_self_summary_prompt(&crate::capture_workspace_git_state(&workspace));
        let binary = self.cli()?;
        let answer = tokio::time::timeout(
            L0_SUMMARY_TIMEOUT,
            target.run(&binary, &workspace, &prompt, false, None),
        )
        .await
        .map_err(|_| BridgeError::Internal("Grok Build 总结超时".into()))??;
        parse_and_merge_agent_l0(&answer.full_text, &draft, Some(&workspace), vec![])
    }

    async fn run_read_only_turn(
        &self,
        req: &TurnStartPayload,
        workspace: &Path,
        events: mpsc::Sender<LocalTurnEvent>,
        cancel: CancellationToken,
    ) -> Result<(), BridgeError> {
        let policy = ReadOnlySandboxPolicy::new(workspace.to_owned())?;
        let prepared = prepare_turn_prompt(req, policy.workspace_root())?;
        self.run(
            req,
            policy.workspace_root(),
            &prepared.prompt,
            events,
            cancel,
            OutboundReviewPolicy::AutoBlock,
        )
        .await
    }

    async fn run_private_check(
        &self,
        check: &PrivateCheck,
        events: mpsc::Sender<LocalTurnEvent>,
        cancel: CancellationToken,
    ) -> Result<(), BridgeError> {
        if check
            .request
            .local_session_ref
            .as_deref()
            .and_then(session_uuid)
            .is_none()
        {
            return Err(BridgeError::SessionNotFound(
                "请选择 Grok 终端会话进行核对".into(),
            ));
        }
        self.run(
            &check.request,
            &check.workspace,
            &check.prompt,
            events,
            cancel,
            OutboundReviewPolicy::RequestHumanApproval,
        )
        .await
    }

    fn local_handoff_target(&self, id: &str) -> Option<LocalHandoffTarget> {
        handoff_target(&self.home, id)
    }

    async fn send_local_handoff(&self, root: &Path, id: &str, text: &str) -> LocalHandoffStatus {
        let (Some(binary), Some(uuid)) = (self.resolve_grok_binary(), session_uuid(id)) else {
            return LocalHandoffStatus::Manual;
        };
        match Target::Resume(uuid)
            .run(&binary, root, text, false, None)
            .await
        {
            Ok(_) => LocalHandoffStatus::Delivered,
            Err(_) => LocalHandoffStatus::Unconfirmed,
        }
    }

    async fn write_back_decision(
        &self,
        workspace: &Path,
        payload: &DecisionSyncPayload,
    ) -> Result<WriteBackOutcome, BridgeError> {
        let file = write_decision_file(workspace, payload)?;
        Ok(WriteBackOutcome::file_only(
            file,
            SessionDelivery::Manual,
            "Grok Build can retrieve the approved decision via Veon MCP.",
        ))
    }
}
