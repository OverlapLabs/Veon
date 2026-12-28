use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::{
    ActiveTurnSnapshot, AdapterKind, AgentActionItem, Checkpoint, ClientCapability, ContextPacket,
    DecisionAckStatus, DecisionRecord, DecisionStatus, EvidenceRecord, MessageAttachment,
    ParticipantKind, ParticipantSummary, QueuedAgentTurn, RejectedOption, RoomMessage, RoomState,
    RoomSummary, RoundContextCursor, SessionAttachMode, TurnAbortReason, TurnRun,
};
use crate::ids::{
    CheckpointId, DecisionId, DeviceId, MessageId, ParticipantId, RoomId, TurnRunId, UserId,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HelloPayload {
    pub token: String,
    pub device_id: DeviceId,
    pub hostname: String,
    pub os: String,
    pub capabilities: Vec<ClientCapability>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HelloAckPayload {
    pub user_id: UserId,
    pub display_name: String,
    pub device_id: DeviceId,
    pub server_time: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomSubscribePayload {
    pub room_id: RoomId,
    #[ts(type = "number | null")]
    pub last_seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub message_limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomUnsubscribePayload {
    pub room_id: RoomId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomReplyInbox {
    pub participant_id: ParticipantId,
    // Latest message considered, independent of the requested history page.
    #[ts(type = "number")]
    pub through_seq: i64,
    pub pending: Vec<RoomMessage>,
    #[serde(default)]
    pub quoted: Vec<RoomMessage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomSnapshotPayload {
    pub room: RoomSummary,
    pub participants: Vec<ParticipantSummary>,
    pub contexts: Vec<ContextPacket>,
    pub messages: Vec<RoomMessage>,
    #[serde(default)]
    pub has_more_messages: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number | null", optional)]
    pub earliest_seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number | null", optional)]
    pub latest_seq: Option<i64>,
    pub active_turn: Option<TurnRun>,
    #[serde(default)]
    pub active_turns: Vec<ActiveTurnSnapshot>,
    #[serde(default)]
    pub queued_turns: Vec<QueuedAgentTurn>,
    pub decisions: Vec<DecisionRecord>,
    #[serde(default)]
    pub checkpoints: Vec<Checkpoint>,
    /// Effective decisions inherited from upstream work items / linked decisions.
    #[serde(default)]
    pub inherited_decisions: Vec<DecisionRecord>,
    /// Verification evidences / artifacts inherited from prerequisite work items.
    #[serde(default)]
    pub upstream_evidences: Vec<EvidenceRecord>,
    // Monotonic room actor state revision so clients ignore out-of-order HTTP snapshots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub state_version: Option<u64>,
    // Only present on a member’s own HTTP or subscription snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reply_inbox: Option<RoomReplyInbox>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomQueueUpdatedPayload {
    pub room_id: RoomId,
    pub active_turns: Vec<ActiveTurnSnapshot>,
    pub queued_turns: Vec<QueuedAgentTurn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub state_version: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomStateChangedPayload {
    pub room_id: RoomId,
    pub state: RoomState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub state_version: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MessageSendPayload {
    pub room_id: RoomId,
    pub content: String,
    pub mentions: Vec<ParticipantId>,
    #[serde(default)]
    pub attachments: Vec<MessageAttachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number | null", optional)]
    pub reply_to_seq: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AlignStartPayload {
    pub room_id: RoomId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AlignContinuePayload {
    pub room_id: RoomId,
    pub extra_turns: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnStopPayload {
    pub room_id: RoomId,
    #[serde(default)]
    pub participant_id: Option<ParticipantId>,
    #[serde(default)]
    pub turn_run_id: Option<TurnRunId>,
}

/// Lightweight participant label carried on `TurnStartPayload` for L0/L1 speaker attribution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnParticipantLabel {
    pub participant_id: ParticipantId,
    pub display_name: String,
    pub kind: ParticipantKind,
    #[serde(default)]
    pub role_tag: Option<String>,
}

/// Server -> Bridge instruction granting the floor to a specific local agent session.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnStartPayload {
    pub turn_run_id: TurnRunId,
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub local_session_ref: Option<String>,
    /// Runtime child/shadow ID learned locally by `veon-bridge` on prior turns.
    #[serde(default)]
    pub runtime_session_ref: Option<String>,
    pub attach_mode: SessionAttachMode,
    /// Optional model override selected for this participant.
    #[serde(default)]
    pub model: Option<String>,
    /// Optional reasoning-effort override selected for this participant.
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    pub round_index: u8,
    pub round_limit: u8,
    /// Message sequence number that triggered this turn, if any.
    #[serde(default)]
    #[ts(type = "number | null")]
    pub trigger_seq: Option<i64>,
    /// Hard read-only guard: always true during group A2A turns.
    pub read_only: bool,
    /// Five-segment context assembly for the turn.
    #[serde(default)]
    pub baseline_decisions: Vec<DecisionRecord>,
    #[serde(default)]
    pub upstream_evidences: Vec<EvidenceRecord>,
    // Human-reviewed summary of the boundary referenced by context_cursor.
    #[serde(default)]
    pub round_summary: Option<String>,
    #[serde(default)]
    pub pinned_checkpoints: Vec<Checkpoint>,
    #[serde(default)]
    pub code_contexts: Vec<ContextPacket>,
    #[serde(default)]
    pub discussion_messages: Vec<RoomMessage>,
    // Text-only sources explicitly quoted by a human, outside the unread delta.
    #[serde(default)]
    pub quoted_messages: Vec<RoomMessage>,
    #[serde(default)]
    pub participant_names: Vec<TurnParticipantLabel>,
    #[serde(default)]
    pub context_cursor: Option<RoundContextCursor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub state_version: Option<u64>,
}

/// Bridge -> Server -> Clients lightweight tool-activity heartbeat (e.g. reading a file).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnStatusPayload {
    pub turn_run_id: TurnRunId,
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub status_text: String,
    pub active_file: Option<String>,
}

/// Bridge -> Server -> Clients incremental token chunk (relayed in memory, not persisted per chunk).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnDeltaPayload {
    pub turn_run_id: TurnRunId,
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub delta: String,
}

/// Bridge -> Server final validated output for the granted turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnDonePayload {
    pub turn_run_id: TurnRunId,
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub content: String,
    pub referenced_files: Vec<String>,
    pub mentions: Vec<ParticipantId>,
}

/// Server -> Bridge (and broadcast to clients) abort directive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnAbortPayload {
    pub turn_run_id: TurnRunId,
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub reason: TurnAbortReason,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub state_version: Option<u64>,
}

/// Bridge -> Server failure notification so the orchestrator releases the floor cleanly.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnFailedPayload {
    pub turn_run_id: TurnRunId,
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub reason: TurnAbortReason,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DecisionCreatePayload {
    pub room_id: RoomId,
    pub content: String,
    /// Optional message IDs selected as the proposal or supporting evidence.
    #[serde(default)]
    pub source_message_ids: Vec<MessageId>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DecisionSyncPayload {
    pub decision_id: DecisionId,
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub local_session_ref: Option<String>,
    pub attach_mode: SessionAttachMode,
    #[serde(default)]
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub source_message_ids: Vec<MessageId>,
    #[serde(default)]
    pub selected_proposals: Vec<String>,
    #[serde(default)]
    pub discussion_summary: String,
    #[serde(default)]
    pub agent_conclusions: Vec<String>,
    #[serde(default)]
    pub referenced_files: Vec<String>,
    /// Runtime child/shadow ID learned locally after a turn starts.
    #[serde(default)]
    pub runtime_session_ref: Option<String>,
    #[serde(default)]
    pub adapter_kind: Option<AdapterKind>,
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
    /// Complete list of effective (non-superseded) decisions in the room for regenerating `current.md`.
    #[serde(default)]
    pub active_decisions: Vec<DecisionRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DecisionAckPayload {
    pub decision_id: DecisionId,
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub status: DecisionAckStatus,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CheckpointCreatedPayload {
    pub checkpoint: Checkpoint,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DecisionStatusPayload {
    pub decision_id: DecisionId,
    pub status: DecisionStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HandoffCreatedPayload {
    pub decision_id: DecisionId,
    pub participant_id: ParticipantId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HandoffStatusUpdatedPayload {
    pub decision_id: DecisionId,
    pub participant_id: ParticipantId,
    pub status: DecisionAckStatus,
    pub detail: Option<String>,
}
