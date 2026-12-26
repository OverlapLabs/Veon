use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::{
    ContextPacketId, DecisionId, DeviceId, MessageId, ParticipantId, RoomId, TurnRunId, UserId,
};

pub use crate::attachments::{
    MAX_IMAGE_ATTACHMENT_BYTES, MAX_MESSAGE_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES,
    MessageAttachment, validate_message_attachments,
};

/// Wire protocol version incremented on breaking frame changes.
pub const PROTOCOL_VERSION: u8 = 1;

/// Default maximum consecutive agent replies before pausing for human input.
pub const DEFAULT_TURN_LIMIT: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ClientCapability {
    Client,
    Bridge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum RoomMode {
    Ephemeral,
    Persistent,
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
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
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
    pub approved_at: DateTime<Utc>,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DecisionAckStatus {
    Pending,
    Delivered,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DecisionAck {
    pub participant_id: ParticipantId,
    pub status: DecisionAckStatus,
    pub detail: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DecisionRecord {
    pub id: DecisionId,
    pub room_id: RoomId,
    pub author_user_id: UserId,
    pub content: String,
    /// Messages selected as the proposal or evidence for this human-approved decision.
    #[serde(default)]
    pub source_message_ids: Vec<MessageId>,
    /// The exact proposal text captured when the decision was created.
    #[serde(default)]
    pub selected_proposals: Vec<String>,
    /// Bounded room discussion context captured at decision time.
    #[serde(default)]
    pub discussion_summary: String,
    /// Final agent conclusions captured at decision time.
    #[serde(default)]
    pub agent_conclusions: Vec<String>,
    /// Deduplicated files cited by the selected messages and approved L0 packets.
    #[serde(default)]
    pub referenced_files: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub acks: Vec<DecisionAck>,
}
