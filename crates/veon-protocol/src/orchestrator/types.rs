use thiserror::Error;

use crate::domain::{
    AdapterCapabilityMode, ParticipantKind, ParticipantStatus, RoomState, TurnAbortReason,
};
use crate::ids::{DeviceId, ParticipantId, TurnRunId};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineParticipant {
    pub id: ParticipantId,
    pub kind: ParticipantKind,
    pub device_id: Option<DeviceId>,
    pub capability_mode: Option<AdapterCapabilityMode>,
    pub status: ParticipantStatus,
    pub has_approved_context: bool,
}

impl EngineParticipant {
    pub fn is_live_active_agent(&self) -> bool {
        self.kind == ParticipantKind::Agent
            && self.capability_mode == Some(AdapterCapabilityMode::Active)
            && self.status == ParticipantStatus::Live
            && self.device_id.is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveTurn {
    pub turn_run_id: TurnRunId,
    pub participant_id: ParticipantId,
    pub device_id: DeviceId,
    pub round_index: u8,
    pub round_limit: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineInput {
    UpsertParticipant(EngineParticipant),
    SetParticipantStatus {
        participant_id: ParticipantId,
        status: ParticipantStatus,
    },
    MarkContextApproved {
        participant_id: ParticipantId,
    },
    HumanMessage {
        mentions: Vec<ParticipantId>,
    },
    CheckPair([ParticipantId; 2]),
    StartAlignment,
    ContinueAlignment {
        extra_turns: Option<u8>,
    },
    ManualStop {
        participant_id: Option<ParticipantId>,
        turn_run_id: Option<TurnRunId>,
    },
    TurnCompleted {
        turn_run_id: TurnRunId,
        mentions: Vec<ParticipantId>,
    },
    TurnFailed {
        turn_run_id: TurnRunId,
        reason: TurnAbortReason,
    },
    DeviceDisconnected {
        device_id: DeviceId,
    },
    ArchiveRoom,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineEffect {
    GrantFloor {
        turn_run_id: TurnRunId,
        participant_id: ParticipantId,
        device_id: DeviceId,
        round_index: u8,
        round_limit: u8,
    },
    AbortTurn {
        turn_run_id: TurnRunId,
        participant_id: ParticipantId,
        device_id: DeviceId,
        reason: TurnAbortReason,
    },
    StateChanged {
        state: RoomState,
    },
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum OrchestratorError {
    #[error("room is archived and no longer accepts actions")]
    RoomArchived,
    #[error("turn run {0} does not match the active turn")]
    TurnMismatch(TurnRunId),
    #[error("no eligible live active agent available to take the floor")]
    NoEligibleAgent,
    #[error("floor is already held by another agent")]
    FloorBusy,
    #[error("turn budget must be at least 1")]
    InvalidBudget,
}
