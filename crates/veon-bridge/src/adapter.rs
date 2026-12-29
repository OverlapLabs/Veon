use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{AdapterCapabilityMode, AdapterKind, DecisionSyncPayload, TurnStartPayload};

use crate::error::BridgeError;
use crate::extractor::ContextPacketDraft;
use crate::l0_summary::L0ExtractionMode;
use crate::scrubber::SecretFinding;
use crate::session::{DiscoveredSession, RefreshMechanism};

/// Availability snapshot for a local agent's CLI executable (e.g. `agy`, `codex`, `claude`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdapterCliStatus {
    pub adapter_kind: AdapterKind,
    pub cli_name: String,
    pub available: bool,
    pub resolved_path: Option<String>,
    pub configured_path: Option<String>,
    pub install_hint: Option<String>,
}

/// Controls what `veon-bridge` does when an agent's final reply triggers the local secret scrubber.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum OutboundReviewPolicy {
    /// Fail closed (default for unattended daemons): return `BridgeError::SecretDetected`.
    #[default]
    AutoBlock,
    /// Interactive desktop mode: emit `LocalTurnEvent::NeedsReview` with redacted draft & findings.
    RequestHumanApproval,
}

/// Streamed local turn events translated by `veon-bridge` into `veon-protocol` WS frames.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalTurnEvent {
    /// Emitted as soon as a runner establishes or forks a concrete runtime session/thread ID
    /// (before turn completion) so `veon-bridge` persists it immediately even if the turn is
    /// later interrupted or fails.
    SessionBound {
        session_id: String,
    },
    Status {
        status_text: String,
        active_file: Option<String>,
    },
    Delta {
        text: String,
    },
    /// Emitted instead of `Done` when `OutboundReviewPolicy::RequestHumanApproval` catches secrets.
    NeedsReview {
        redacted_content: String,
        findings: Vec<SecretFinding>,
        referenced_files: Vec<String>,
        session_id: Option<String>,
    },
    Done {
        content: String,
        referenced_files: Vec<String>,
        /// Session/conversation ID returned by the runner (e.g. for subsequent `--resume`).
        session_id: Option<String>,
    },
}

/// The workspace file is durable for every successful write-back. A session update is
/// a separate operation and does not imply that the owner adopted the decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionDelivery {
    Original,
    Runtime,
    NewConversation,
    Busy,
    NoSession,
    Manual,
    Unconfirmed,
}

/// Private, one-shot delivery result. No session metadata, CLI output or prompt leaves the bridge.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalHandoffStatus {
    Delivered,
    /// No prompt accepted. A retry of the same intent is safe.
    Busy,
    /// The prompt may have reached the session. Do not replay.
    Unconfirmed,
    /// No compatible local receiver. Offer the user a manual copy.
    Manual,
}

/// Exact local lookup for a mounted session, independent of the recent-session list.
pub struct LocalHandoffTarget {
    pub workspace: PathBuf,
    pub active_writer_detected: bool,
}

impl SessionDelivery {
    pub(crate) fn resumed(payload: &DecisionSyncPayload, session: &str) -> Self {
        if payload.local_session_ref.as_deref().map(str::trim) == Some(session) {
            Self::Original
        } else {
            Self::Runtime
        }
    }

    /// Only these fixed codes may leave the bridge. Notes may contain local identifiers.
    pub(crate) const fn receipt(self) -> &'static str {
        match self {
            Self::Original => "veon:original",
            Self::Runtime => "veon:runtime",
            Self::NewConversation => "veon:new",
            Self::Busy => "veon:busy",
            Self::NoSession => "veon:no-session",
            Self::Manual => "veon:file",
            Self::Unconfirmed => "veon:unconfirmed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteBackOutcome {
    pub decision_file: PathBuf,
    pub session_delivery: SessionDelivery,
    pub refresh_applied: RefreshMechanism,
    pub note: String,
}

impl WriteBackOutcome {
    pub(crate) fn file_only(
        decision_file: PathBuf,
        session_delivery: SessionDelivery,
        note: impl Into<String>,
    ) -> Self {
        Self {
            decision_file,
            session_delivery,
            refresh_applied: RefreshMechanism::WorkspaceFileAndMcp,
            note: note.into(),
        }
    }

    pub(crate) fn unconfirmed(decision_file: PathBuf, error: &BridgeError) -> Self {
        tracing::warn!(%error, "session update unconfirmed after writing the handoff");
        Self::file_only(
            decision_file,
            SessionDelivery::Unconfirmed,
            "Session update unconfirmed",
        )
    }
}

/// Unified interface implemented by every local AI agent integration (Claude Code, Codex, Antigravity, Cursor).
#[async_trait]
pub trait AgentAdapter: Send + Sync {
    fn kind(&self) -> AdapterKind;
    fn capability_mode(&self) -> AdapterCapabilityMode;

    /// Reports local runtime availability. Only `resolved_path` indicates a detected CLI.
    fn cli_status(&self) -> AdapterCliStatus {
        AdapterCliStatus {
            adapter_kind: self.kind(),
            cli_name: format!("{:?}", self.kind()).to_ascii_lowercase(),
            available: self.capability_mode() == AdapterCapabilityMode::Passive,
            resolved_path: None,
            configured_path: None,
            install_hint: None,
        }
    }

    /// Applies or clears a user-configured CLI executable path override at runtime.
    fn set_binary_override(&self, _path: Option<PathBuf>) {}

    /// Discover the complete local catalog. The registry applies a caller's limit after merging
    /// GUI and CLI sessions across tools. Older sessions must remain usable for context extraction.
    async fn discover_sessions(&self) -> Result<Vec<DiscoveredSession>, BridgeError>;

    /// Extracts a scrubbed L0 context draft from a local session for 3-second human review.
    async fn extract_l0(&self, session_id: &str) -> Result<ContextPacketDraft, BridgeError> {
        Err(BridgeError::AdapterUnavailable {
            adapter: format!("{:?}", self.kind()),
            detail: format!("L0 extraction for session '{session_id}' is not implemented yet"),
        })
    }

    /// Extracts a scrubbed L0 draft using either fast deterministic metadata or an agent
    /// read-only self-summary fork.
    async fn extract_l0_with_mode(
        &self,
        session_id: &str,
        mode: L0ExtractionMode,
    ) -> Result<ContextPacketDraft, BridgeError> {
        let _ = mode;
        self.extract_l0(session_id).await
    }

    /// Executes a single strictly Read-Only A2A turn for an Active adapter.
    async fn run_read_only_turn(
        &self,
        request: &TurnStartPayload,
        workspace_root: &Path,
        events_tx: mpsc::Sender<LocalTurnEvent>,
        cancel: CancellationToken,
    ) -> Result<(), BridgeError>;

    /// Isolated, one-off fork. An adapter must explicitly support this mode to be offered.
    async fn run_private_check(
        &self,
        _check: &crate::private_check::PrivateCheck,
        _events: mpsc::Sender<LocalTurnEvent>,
        _cancel: CancellationToken,
    ) -> Result<(), BridgeError> {
        Err(BridgeError::AdapterUnavailable {
            adapter: format!("{:?}", self.kind()),
            detail: "此 Agent 暂不支持单次核对".into(),
        })
    }

    /// Verify an original session by ID on a blocking worker. Ambiguous or missing targets fail closed.
    fn local_handoff_target(&self, _session_id: &str) -> Option<LocalHandoffTarget> {
        None
    }

    /// Send exactly the approved prompt to the original session. Never fork, publish or project.
    async fn send_local_handoff(
        &self,
        _workspace_root: &Path,
        _session_id: &str,
        _text: &str,
    ) -> LocalHandoffStatus {
        LocalHandoffStatus::Manual
    }

    /// Syncs an approved team decision back to the local workspace/session without mutating source code.
    async fn write_back_decision(
        &self,
        workspace_root: &Path,
        payload: &DecisionSyncPayload,
    ) -> Result<WriteBackOutcome, BridgeError>;
}
