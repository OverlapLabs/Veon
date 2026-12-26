use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::domain::{
    ActiveTurnSnapshot, AdapterKind, AgentActionItem, Checkpoint, ClientCapability, ContextPacket,
    DecisionAckStatus, DecisionRecord, DecisionStatus, MessageAttachment, PROTOCOL_VERSION,
    ParticipantSummary, QueuedAgentTurn, RejectedOption, RoadmapPatch, RoomMessage, RoomState,
    RoomSummary, RoundContextCursor, SessionAttachMode, TurnAbortReason, TurnRun,
};
use crate::ids::{
    CheckpointId, DecisionId, DeviceId, MessageId, ParticipantId, RoomId, TurnRunId, UserId,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct WsEnvelope {
    pub v: u8,
    pub id: Uuid,
    #[serde(flatten)]
    pub event: WsEvent,
}

impl WsEnvelope {
    pub fn new(event: WsEvent) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: Uuid::now_v7(),
            event,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ProtocolErrorCode {
    Unauthorized,
    Forbidden,
    NotFound,
    InvalidPayload,
    VersionMismatch,
    RoomArchived,
    FloorBusy,
    AgentOffline,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ErrorPayload {
    pub code: ProtocolErrorCode,
    pub message: String,
    pub retryable: bool,
    pub request_id: Option<Uuid>,
}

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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomUnsubscribePayload {
    pub room_id: RoomId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomSnapshotPayload {
    pub room: RoomSummary,
    pub participants: Vec<ParticipantSummary>,
    pub contexts: Vec<ContextPacket>,
    pub messages: Vec<RoomMessage>,
    pub active_turn: Option<TurnRun>,
    #[serde(default)]
    pub active_turns: Vec<ActiveTurnSnapshot>,
    #[serde(default)]
    pub queued_turns: Vec<QueuedAgentTurn>,
    pub decisions: Vec<DecisionRecord>,
    #[serde(default)]
    pub checkpoints: Vec<Checkpoint>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomQueueUpdatedPayload {
    pub room_id: RoomId,
    pub active_turns: Vec<ActiveTurnSnapshot>,
    pub queued_turns: Vec<QueuedAgentTurn>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomStateChangedPayload {
    pub room_id: RoomId,
    pub state: RoomState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MessageSendPayload {
    pub room_id: RoomId,
    pub content: String,
    pub mentions: Vec<ParticipantId>,
    #[serde(default)]
    pub attachments: Vec<MessageAttachment>,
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
    /// Approved L0 packets of all participating agents for cross-context grounding.
    pub peer_contexts: Vec<ContextPacket>,
    /// Unread L1 room messages since this agent's previous turn.
    pub unread_messages: Vec<RoomMessage>,
    /// Hard read-only guard: always true during group A2A turns.
    pub read_only: bool,
    /// Four-segment context assembly. The legacy peer/unread fields remain populated for v1 clients.
    #[serde(default)]
    pub baseline_decisions: Vec<DecisionRecord>,
    #[serde(default)]
    pub pinned_checkpoints: Vec<Checkpoint>,
    #[serde(default)]
    pub code_contexts: Vec<ContextPacket>,
    #[serde(default)]
    pub discussion_messages: Vec<RoomMessage>,
    #[serde(default)]
    pub context_cursor: Option<RoundContextCursor>,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
#[ts(export)]
pub enum WsEvent {
    // Handshake & health
    Hello(HelloPayload),
    HelloAck(HelloAckPayload),
    Ping {
        #[ts(type = "number")]
        timestamp_ms: i64,
    },
    Pong {
        #[ts(type = "number")]
        timestamp_ms: i64,
    },
    Error(ErrorPayload),

    // Room state & timeline
    RoomSubscribe(RoomSubscribePayload),
    RoomUnsubscribe(RoomUnsubscribePayload),
    RoomSnapshot(RoomSnapshotPayload),
    RoomStateChanged(RoomStateChangedPayload),
    RoomQueueUpdated(RoomQueueUpdatedPayload),
    ParticipantUpdated(ParticipantSummary),
    ContextPublished(ContextPacket),

    // Messaging & human controls
    MessageSend(MessageSendPayload),
    MessageCreated(RoomMessage),
    AlignStart(AlignStartPayload),
    AlignContinue(AlignContinuePayload),
    TurnStop(TurnStopPayload),

    // Agent turn lifecycle
    TurnStart(TurnStartPayload),
    TurnStatus(TurnStatusPayload),
    TurnDelta(TurnDeltaPayload),
    TurnDone(TurnDonePayload),
    TurnAbort(TurnAbortPayload),
    TurnFailed(TurnFailedPayload),

    // Decisions
    DecisionCreate(DecisionCreatePayload),
    DecisionSync(DecisionSyncPayload),
    DecisionAck(DecisionAckPayload),
    DecisionUpdated(DecisionRecord),
    CheckpointCreated(CheckpointCreatedPayload),
    DecisionDraftUpdated(DecisionRecord),
    DecisionConfirmed(DecisionStatusPayload),
    HandoffCreated(HandoffCreatedPayload),
    HandoffStatusUpdated(HandoffStatusUpdatedPayload),
    RoadmapPatchGenerated(RoadmapPatch),
    RoadmapPatchApplied(RoadmapPatch),
    DecisionVerified(DecisionStatusPayload),
    DecisionSuperseded(DecisionStatusPayload),
    WorkItemUpdated {
        #[serde(flatten)]
        patch: RoadmapPatch,
    },
}
