use tokio::sync::oneshot;
use veon_protocol::{
    ContextPacket, DecisionAckPayload, DecisionRecord, DeviceId, MessageId, ParticipantId,
    ParticipantSummary, RoomMessage, RoomSnapshotPayload, RoomSummary, TurnDeltaPayload,
    TurnDonePayload, TurnFailedPayload, TurnRunId, TurnStatusPayload, UserId,
};

use crate::error::ServerError;

pub type Reply<T> = oneshot::Sender<Result<T, ServerError>>;

pub enum RoomCommand {
    Snapshot {
        last_seq: Option<i64>,
        reply: Reply<RoomSnapshotPayload>,
    },
    UpsertParticipant {
        participant: ParticipantSummary,
        reply: Reply<ParticipantSummary>,
    },
    PublishContext {
        packet: ContextPacket,
        reply: Reply<ContextPacket>,
    },
    SendHumanMessage {
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
        reply: Reply<RoomMessage>,
    },
    StartAlignment {
        reply: Reply<()>,
    },
    ContinueAlignment {
        extra_turns: Option<u8>,
        reply: Reply<()>,
    },
    ManualStop {
        participant_id: Option<ParticipantId>,
        turn_run_id: Option<TurnRunId>,
        reply: Reply<()>,
    },
    ArchiveRoom {
        reply: Reply<RoomSummary>,
    },
    RelayTurnStatus {
        payload: TurnStatusPayload,
        reply: Reply<()>,
    },
    RelayTurnDelta {
        payload: TurnDeltaPayload,
        reply: Reply<()>,
    },
    CompleteTurn {
        payload: TurnDonePayload,
        reply: Reply<RoomMessage>,
    },
    FailTurn {
        payload: TurnFailedPayload,
        reply: Reply<()>,
    },
    CreateDecision {
        author_user_id: UserId,
        content: String,
        source_message_ids: Vec<MessageId>,
        reply: Reply<DecisionRecord>,
    },
    ReportDecisionAck {
        payload: DecisionAckPayload,
        reply: Reply<DecisionRecord>,
    },
    DeviceConnected {
        user_id: UserId,
        device_id: DeviceId,
    },
    DeviceDisconnected {
        device_id: DeviceId,
    },
}
