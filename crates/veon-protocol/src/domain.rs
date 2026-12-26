use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::{
    ArtifactId, CheckpointId, ContextPacketId, DecisionId, DeviceId, EvidenceId, MessageId,
    MilestoneId, ParticipantId, ProjectId, RoadmapPatchId, RoomId, TurnRunId, UserId, WorkItemId,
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
    #[serde(default)]
    #[ts(optional)]
    pub project_id: Option<ProjectId>,
    #[serde(default)]
    #[ts(optional)]
    pub work_item_id: Option<WorkItemId>,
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
    pub resets_context: bool,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DecisionAckStatus {
    Pending,
    Delivered,
    Adopted,
    Rejected,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DecisionStatus {
    #[default]
    Draft,
    Confirmed,
    HandedOff,
    Verified,
    Superseded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum VerificationStatus {
    #[default]
    Unknown,
    Pending,
    Verified,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RejectedOption {
    pub option: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AgentActionItem {
    #[serde(default)]
    pub participant_id: Option<ParticipantId>,
    #[serde(default)]
    pub owner_user_id: Option<UserId>,
    pub title: String,
    #[serde(default)]
    pub target_modules: Vec<String>,
    pub expected_output: String,
    #[serde(default)]
    pub boundary: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AiProvenance {
    pub synthesizer: String,
    #[serde(default)]
    pub source_checkpoint_id: Option<CheckpointId>,
    #[serde(default)]
    pub source_message_ids: Vec<MessageId>,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
    #[serde(default)]
    pub inferred_fields: Vec<String>,
    pub confidence: f32,
    pub diff_summary: String,
}

impl Eq for AiProvenance {}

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
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub status: DecisionStatus,
    #[serde(default)]
    pub rejected_options: Vec<RejectedOption>,
    #[serde(default)]
    pub agent_actions: Vec<AgentActionItem>,
    #[serde(default)]
    pub source_checkpoint_id: Option<CheckpointId>,
    #[serde(default)]
    pub evidence_refs: Vec<EvidenceId>,
    #[serde(default)]
    pub ai_provenance: Option<AiProvenance>,
    #[serde(default)]
    pub supersedes_decision_id: Option<DecisionId>,
    #[serde(default)]
    pub verification_status: VerificationStatus,
    pub created_at: DateTime<Utc>,
    pub acks: Vec<DecisionAck>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Project {
    pub id: ProjectId,
    pub name: String,
    pub repository: Option<String>,
    pub created_by: UserId,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProjectSnapshot {
    pub project: Project,
    pub milestones: Vec<Milestone>,
    pub work_items: Vec<WorkItem>,
    pub patches: Vec<RoadmapPatch>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Milestone {
    pub id: MilestoneId,
    pub project_id: ProjectId,
    pub title: String,
    pub target_outcome: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum WorkItemStatus {
    Backlog,
    Ready,
    InProgress,
    InReview,
    Blocked,
    Verified,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum UncertaintyLevel {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct EvidenceRecord {
    pub id: EvidenceId,
    pub kind: String,
    pub reference: String,
    pub summary: String,
    pub verification_status: VerificationStatus,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct WorkItem {
    pub id: WorkItemId,
    pub project_id: ProjectId,
    pub milestone_id: Option<MilestoneId>,
    pub title: String,
    pub target_outcome: String,
    pub acceptance_criteria: Vec<String>,
    pub status: WorkItemStatus,
    pub owner_user_id: Option<UserId>,
    pub linked_decision_ids: Vec<DecisionId>,
    pub task_room_id: Option<RoomId>,
    pub depends_on_work_item_ids: Vec<WorkItemId>,
    pub deliverables: Vec<ArtifactId>,
    pub verification_evidences: Vec<EvidenceRecord>,
    pub effort_estimate: Option<String>,
    pub uncertainty: UncertaintyLevel,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub enum RoadmapPatchOp {
    CreateMilestone(Milestone),
    CreateWorkItem(WorkItem),
    UpdateWorkItemScope {
        work_item_id: WorkItemId,
        target_outcome: String,
        acceptance_criteria: Vec<String>,
    },
    UpdateDependencies {
        work_item_id: WorkItemId,
        depends_on_work_item_ids: Vec<WorkItemId>,
    },
    ReassignOwner {
        work_item_id: WorkItemId,
        owner_user_id: Option<UserId>,
    },
    MarkBlocked {
        work_item_id: WorkItemId,
        reason: String,
    },
    CloseOrCancelWorkItem {
        work_item_id: WorkItemId,
        cancelled: bool,
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoadmapPatch {
    pub id: RoadmapPatchId,
    pub project_id: ProjectId,
    pub source_decision_id: DecisionId,
    pub operations: Vec<RoadmapPatchOp>,
    pub ai_provenance: Option<AiProvenance>,
    pub created_at: DateTime<Utc>,
}
