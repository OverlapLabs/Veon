mod payloads;
mod rooms;

pub use payloads::*;
pub use rooms::*;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::domain::{
    Checkpoint, ContextPacket, DecisionRecord, PROTOCOL_VERSION, ParticipantSummary, RoadmapPatch,
    RoomMessage, RoomSummary,
};
use crate::http::CallStateChangedPayload;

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
    RateLimited,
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
    RoomInvitationsChanged {},
    CallStateChanged(CallStateChangedPayload),
    RoomUnsubscribe(RoomUnsubscribePayload),
    RoomSnapshot(RoomSnapshotPayload),
    RoomStateChanged(RoomStateChangedPayload),
    RoomQueueUpdated(RoomQueueUpdatedPayload),
    RoomGovernanceUpdated(RoomSummary),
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

    // Decisions & Checkpoints
    DecisionCreate(DecisionCreatePayload),
    DecisionSync(DecisionSyncPayload),
    DecisionAck(DecisionAckPayload),
    DecisionUpdated(DecisionRecord),
    CheckpointCreated(CheckpointCreatedPayload),
    CheckpointUpdated(Checkpoint),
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
