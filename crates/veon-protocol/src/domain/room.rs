use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::attachments::MessageAttachment;
use crate::domain::decision::AiProvenance;
use crate::domain::governance::RoomGovernancePolicy;
use crate::ids::{
    CheckpointId, ContextPacketId, DeviceId, MessageId, ParticipantId, ProjectId, RoomId,
    TurnRunId, UserId, WorkItemId,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ClientCapability {
    Client,
    Bridge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum RoomMode {
    /// Standalone quick task room not bound to a specific work item.
    #[default]
    Standalone,
    /// Deliverable-bound task room associated with a roadmap work item.
    WorkItem,
}

impl<'de> Deserialize<'de> for RoomMode {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        match raw.as_str() {
            "standalone" | "ephemeral" => Ok(Self::Standalone),
            "work_item" | "persistent" => Ok(Self::WorkItem),
            other => Err(serde::de::Error::unknown_variant(
                other,
                &["standalone", "work_item"],
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum RoomState {
    Idle,
    AgentSpeaking,
    AwaitingHuman,
    Archived,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ParticipantKind {
    Human,
    Agent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AdapterKind {
    ClaudeCode,
    Codex,
    Cursor,
    Antigravity,
    OpenCode,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AdapterCapabilityMode {
    /// Push-driven session (headless resume / RPC) that can take turns autonomously.
    Active,
    /// Pull-driven / MCP or shadow-assisted session for GUI editors.
    Passive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SessionAttachMode {
    /// Continue directly on the selected original session (appending to its trajectory).
    #[default]
    ContinueInPlace,
    /// Fork into a new child session seeded from the original context; leaves original untouched.
    ForkNewSession,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ParticipantStatus {
    Live,
    Offline,
    /// Handed off / paused after a sealing checkpoint to avoid polluting subsequent rounds.
    Dormant,
    Detached,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomSummary {
    pub id: RoomId,
    pub title: String,
    pub mode: RoomMode,
    pub state: RoomState,
    pub default_turn_limit: u8,
    pub created_by: UserId,
    /// Directly Responsible Individual authorized to confirm decisions (defaults to `created_by`).
    #[serde(default)]
    pub dri_user_id: Option<UserId>,
    #[serde(default)]
    pub governance_policy: RoomGovernancePolicy,
    #[serde(default)]
    pub project_id: Option<ProjectId>,
    #[serde(default)]
    pub work_item_id: Option<WorkItemId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl RoomSummary {
    pub fn effective_dri(&self) -> UserId {
        self.dri_user_id.unwrap_or(self.created_by)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ParticipantSummary {
    pub id: ParticipantId,
    pub room_id: RoomId,
    pub kind: ParticipantKind,
    pub display_name: String,
    pub owner_user_id: UserId,
    pub device_id: Option<DeviceId>,
    pub adapter_kind: Option<AdapterKind>,
    pub capability_mode: Option<AdapterCapabilityMode>,
    pub attach_mode: Option<SessionAttachMode>,
    pub local_session_ref: Option<String>,
    pub role_tag: Option<String>,
    /// Optional model override passed to the official local agent on the next turn.
    #[serde(default)]
    pub model: Option<String>,
    /// Optional reasoning-effort override passed to the official local agent on the next turn.
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    pub status: ParticipantStatus,
    pub has_approved_context: bool,
}

/// Human-approved L0 context packet shared into a room (~500-800 tokens).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ContextPacket {
    pub id: ContextPacketId,
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub version: u32,
    /// Short 2-4 line human-facing summary shown in the session preview dialog.
    pub summary: String,
    pub goal: String,
    pub findings: Vec<String>,
    pub contracts: Vec<String>,
    pub assumptions: Vec<String>,
    pub files: Vec<String>,
    pub tool_name: String,
    pub branch_name: Option<String>,
    /// Sanitized repository identity. Absolute local paths and credentials are excluded.
    #[serde(default)]
    pub repo_identifier: Option<String>,
    /// Short HEAD SHA captured with this packet for staleness detection.
    #[serde(default)]
    pub head_commit: Option<String>,
    #[serde(default)]
    pub dirty_files: Vec<String>,
    #[serde(default)]
    pub local_session_ref: Option<String>,
    #[serde(default)]
    pub last_handoff_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub test_status: Option<String>,
    #[serde(default)]
    pub build_status: Option<String>,
    #[serde(default = "Utc::now")]
    pub captured_at: DateTime<Utc>,
    pub approved_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CheckpointKind {
    Decision,
    Handoff,
    ScopeChange,
    ManualCheckpoint,
    Artifact,
    Blocked,
}

impl CheckpointKind {
    pub const fn resets_context(self) -> bool {
        matches!(
            self,
            Self::Decision | Self::Handoff | Self::ScopeChange | Self::ManualCheckpoint
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Checkpoint {
    pub id: CheckpointId,
    pub room_id: RoomId,
    pub round_id: u32,
    pub kind: CheckpointKind,
    pub title: String,
    pub summary: String,
    #[serde(default)]
    pub source_message_ids: Vec<MessageId>,
    /// Authoritative room message sequence boundary anchored when this checkpoint was created.
    #[serde(default)]
    #[ts(type = "number")]
    pub boundary_seq: i64,
    pub resets_context: bool,
    #[serde(default)]
    pub ai_provenance: Option<AiProvenance>,
    #[serde(default)]
    pub resolved_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoundContextCursor {
    #[serde(default)]
    pub checkpoint_id: Option<CheckpointId>,
    pub round_id: u32,
    #[ts(type = "number")]
    pub last_seen_seq: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum MessageKind {
    Chat,
    ContextCard,
    Decision,
    System,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomMessage {
    pub id: MessageId,
    pub room_id: RoomId,
    #[ts(type = "number")]
    pub seq: i64,
    pub sender_participant_id: Option<ParticipantId>,
    pub kind: MessageKind,
    pub content: String,
    #[serde(default)]
    pub attachments: Vec<MessageAttachment>,
    pub referenced_files: Vec<String>,
    pub mentions: Vec<ParticipantId>,
    pub turn_run_id: Option<TurnRunId>,
    /// Sequence number of the triggering message so completed/interrupted replies anchor in place.
    #[serde(default)]
    #[ts(type = "number | null")]
    pub reply_to_seq: Option<i64>,
    #[serde(default)]
    pub is_interrupted: bool,
    #[serde(default)]
    pub abort_reason: Option<TurnAbortReason>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AgentQueueState {
    Queued,
    Deferred,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct QueuedAgentTurn {
    pub participant_id: ParticipantId,
    pub state: AgentQueueState,
    #[serde(default)]
    #[ts(type = "number | null")]
    pub trigger_seq: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnActivityEntry {
    pub status_text: String,
    #[serde(default)]
    pub active_file: Option<String>,
    pub timestamp: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ActiveTurnSnapshot {
    pub turn: TurnRun,
    pub status_text: String,
    pub active_file: Option<String>,
    #[serde(default)]
    pub activity_log: Vec<TurnActivityEntry>,
    pub partial_content: String,
    #[serde(default)]
    #[ts(type = "number | null")]
    pub trigger_seq: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TurnRunStatus {
    Queued,
    Streaming,
    Done,
    Aborted,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TurnAbortReason {
    HumanInterrupt,
    ManualStop,
    LeaseExpired,
    DeviceDisconnected,
    PolicyBlocked,
    BridgeError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnRun {
    pub id: TurnRunId,
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub device_id: DeviceId,
    pub round_index: u8,
    pub round_limit: u8,
    pub status: TurnRunStatus,
    pub abort_reason: Option<TurnAbortReason>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
}
