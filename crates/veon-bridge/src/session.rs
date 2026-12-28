use std::path::PathBuf;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use veon_protocol::{AdapterCapabilityMode, AdapterKind, SessionAttachMode};

/// Whether the discovered session originated from a desktop/IDE GUI or a terminal CLI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionSurface {
    Gui,
    Cli,
    Unknown,
}

/// How an external turn or decision write-back becomes visible in the user's original client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RefreshMechanism {
    /// Appending via headless CLI resume updates disk history directly; terminal resume sees it immediately.
    CliResumeSharedStore,
    /// Shared app-server / daemon updates live state; GUI window refreshes on focus (`thread/list` + `thread/read`).
    FocusWindowRefresh { app_name: String },
    /// Official local `ConversationService` can spawn a fresh GUI thread seeded with the decision.
    SpawnGuiFollowUp { app_name: String },
    /// Projects a versioned contract and the participant's own handoff into the workspace.
    WorkspaceFileAndMcp,
}

/// Metadata for a locally discovered AI coding conversation (never contains raw credentials).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveredSession {
    pub adapter_kind: AdapterKind,
    pub capability_mode: AdapterCapabilityMode,
    pub surface: SessionSurface,
    pub session_id: String,
    /// Name shown in the original client, distinct from its initial prompt or preview.
    #[serde(default)]
    pub name: Option<String>,
    pub title: String,
    pub preview: String,
    pub workspace_path: Option<PathBuf>,
    pub git_branch: Option<String>,
    pub model: Option<String>,
    pub updated_at: DateTime<Utc>,
    /// True if the host tool appears to hold an active streaming writer lock on this thread.
    pub active_writer_detected: bool,
    /// Attach modes supported by this adapter & surface (user chooses continue vs fork).
    pub supported_attach_modes: Vec<SessionAttachMode>,
    /// Default attach mode recommended by Veon for this session's surface and lock state.
    pub recommended_attach_mode: SessionAttachMode,
    pub refresh_mechanisms: Vec<RefreshMechanism>,
}
