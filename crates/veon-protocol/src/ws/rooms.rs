use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::{
    ActiveTurnSnapshot, Checkpoint, ContextPacket, DecisionRecord, EvidenceRecord,
    ParticipantSummary, QueuedAgentTurn, RoomMessage, RoomState, RoomSummary, TurnRun,
};
use crate::ids::{ParticipantId, RoomId};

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
