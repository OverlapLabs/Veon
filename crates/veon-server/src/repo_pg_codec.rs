use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, CheckpointKind, ClientCapability, DecisionAckStatus,
    DecisionKind, DecisionStatus, MessageKind, ParticipantKind, ParticipantStatus, RoomMode,
    RoomState, SessionAttachMode, TurnAbortReason, TurnRunStatus, VerificationStatus,
};

use crate::config::AuthMode;
use crate::error::ServerError;

pub(crate) const fn auth_mode_str(mode: AuthMode) -> &'static str {
    match mode {
        AuthMode::Dev => "dev",
        AuthMode::GitHub => "github",
    }
}

pub(crate) const fn capability_str(cap: ClientCapability) -> &'static str {
    match cap {
        ClientCapability::Client => "client",
        ClientCapability::Bridge => "bridge",
    }
}

pub(crate) const fn room_mode_str(mode: RoomMode) -> &'static str {
    match mode {
        RoomMode::Standalone => "standalone",
        RoomMode::WorkItem => "work_item",
    }
}

pub(crate) fn parse_room_mode(raw: &str) -> Result<RoomMode, ServerError> {
    match raw {
        "standalone" | "ephemeral" => Ok(RoomMode::Standalone),
        "work_item" | "persistent" => Ok(RoomMode::WorkItem),
        other => Err(ServerError::Internal(format!(
            "unexpected room mode in database: {other}"
        ))),
    }
}

pub(crate) const fn room_state_str(state: RoomState) -> &'static str {
    match state {
        RoomState::Idle => "idle",
        RoomState::AgentSpeaking => "agent_speaking",
        RoomState::AwaitingHuman => "awaiting_human",
        RoomState::Archived => "archived",
    }
}

pub(crate) fn parse_room_state(raw: &str) -> Result<RoomState, ServerError> {
    match raw {
        "idle" => Ok(RoomState::Idle),
        "agent_speaking" => Ok(RoomState::AgentSpeaking),
        "awaiting_human" => Ok(RoomState::AwaitingHuman),
        "archived" => Ok(RoomState::Archived),
        other => Err(ServerError::Internal(format!(
            "unexpected room state in database: {other}"
        ))),
    }
}

pub(crate) const fn participant_kind_str(kind: ParticipantKind) -> &'static str {
    match kind {
        ParticipantKind::Human => "human",
        ParticipantKind::Agent => "agent",
    }
}

pub(crate) fn parse_participant_kind(raw: &str) -> Result<ParticipantKind, ServerError> {
    match raw {
        "human" => Ok(ParticipantKind::Human),
        "agent" => Ok(ParticipantKind::Agent),
        other => Err(ServerError::Internal(format!(
            "unexpected participant kind in database: {other}"
        ))),
    }
}

pub(crate) const fn adapter_kind_str(kind: AdapterKind) -> &'static str {
    match kind {
        AdapterKind::ClaudeCode => "claude_code",
        AdapterKind::Codex => "codex",
        AdapterKind::Cursor => "cursor",
        AdapterKind::Antigravity => "antigravity",
        AdapterKind::OpenCode => "open_code",
        AdapterKind::Custom => "custom",
    }
}

pub(crate) fn parse_adapter_kind(raw: &str) -> Result<AdapterKind, ServerError> {
    match raw {
        "claude_code" => Ok(AdapterKind::ClaudeCode),
        "codex" => Ok(AdapterKind::Codex),
        "cursor" => Ok(AdapterKind::Cursor),
        "antigravity" => Ok(AdapterKind::Antigravity),
        "open_code" => Ok(AdapterKind::OpenCode),
        "custom" => Ok(AdapterKind::Custom),
        other => Err(ServerError::Internal(format!(
            "unexpected adapter kind in database: {other}"
        ))),
    }
}

pub(crate) const fn capability_mode_str(mode: AdapterCapabilityMode) -> &'static str {
    match mode {
        AdapterCapabilityMode::Active => "active",
        AdapterCapabilityMode::Passive => "passive",
    }
}

pub(crate) fn parse_capability_mode(raw: &str) -> Result<AdapterCapabilityMode, ServerError> {
    match raw {
        "active" => Ok(AdapterCapabilityMode::Active),
        "passive" => Ok(AdapterCapabilityMode::Passive),
        other => Err(ServerError::Internal(format!(
            "unexpected capability mode in database: {other}"
        ))),
    }
}

pub(crate) const fn attach_mode_str(mode: SessionAttachMode) -> &'static str {
    match mode {
        SessionAttachMode::ContinueInPlace => "continue_in_place",
        SessionAttachMode::ForkNewSession => "fork_new_session",
    }
}

pub(crate) fn parse_attach_mode(raw: &str) -> Result<SessionAttachMode, ServerError> {
    match raw {
        "continue_in_place" => Ok(SessionAttachMode::ContinueInPlace),
        "fork_new_session" => Ok(SessionAttachMode::ForkNewSession),
        other => Err(ServerError::Internal(format!(
            "unexpected attach mode in database: {other}"
        ))),
    }
}

pub(crate) const fn participant_status_str(status: ParticipantStatus) -> &'static str {
    match status {
        ParticipantStatus::Live => "live",
        ParticipantStatus::Offline => "offline",
        ParticipantStatus::Dormant => "dormant",
        ParticipantStatus::Detached => "detached",
    }
}

pub(crate) fn parse_participant_status(raw: &str) -> Result<ParticipantStatus, ServerError> {
    match raw {
        "live" => Ok(ParticipantStatus::Live),
        "offline" => Ok(ParticipantStatus::Offline),
        "dormant" => Ok(ParticipantStatus::Dormant),
        "detached" => Ok(ParticipantStatus::Detached),
        other => Err(ServerError::Internal(format!(
            "unexpected participant status in database: {other}"
        ))),
    }
}

pub(crate) const fn message_kind_str(kind: MessageKind) -> &'static str {
    match kind {
        MessageKind::Chat => "chat",
        MessageKind::ContextCard => "context_card",
        MessageKind::Decision => "decision",
        MessageKind::System => "system",
    }
}

pub(crate) fn parse_message_kind(raw: &str) -> Result<MessageKind, ServerError> {
    match raw {
        "chat" => Ok(MessageKind::Chat),
        "context_card" => Ok(MessageKind::ContextCard),
        "decision" => Ok(MessageKind::Decision),
        "system" => Ok(MessageKind::System),
        other => Err(ServerError::Internal(format!(
            "unexpected message kind in database: {other}"
        ))),
    }
}

pub(crate) const fn turn_status_str(status: TurnRunStatus) -> &'static str {
    match status {
        TurnRunStatus::Queued => "queued",
        TurnRunStatus::Streaming => "streaming",
        TurnRunStatus::Done => "done",
        TurnRunStatus::Aborted => "aborted",
        TurnRunStatus::Failed => "failed",
    }
}

pub(crate) const fn abort_reason_str(reason: TurnAbortReason) -> &'static str {
    match reason {
        TurnAbortReason::HumanInterrupt => "human_interrupt",
        TurnAbortReason::ManualStop => "manual_stop",
        TurnAbortReason::LeaseExpired => "lease_expired",
        TurnAbortReason::DeviceDisconnected => "device_disconnected",
        TurnAbortReason::PolicyBlocked => "policy_blocked",
        TurnAbortReason::BridgeError => "bridge_error",
    }
}

pub(crate) fn parse_abort_reason(raw: &str) -> Result<TurnAbortReason, ServerError> {
    match raw {
        "human_interrupt" => Ok(TurnAbortReason::HumanInterrupt),
        "manual_stop" => Ok(TurnAbortReason::ManualStop),
        "lease_expired" => Ok(TurnAbortReason::LeaseExpired),
        "device_disconnected" => Ok(TurnAbortReason::DeviceDisconnected),
        "policy_blocked" => Ok(TurnAbortReason::PolicyBlocked),
        "bridge_error" => Ok(TurnAbortReason::BridgeError),
        other => Err(ServerError::Internal(format!(
            "unexpected turn abort reason in database: {other}"
        ))),
    }
}

pub(crate) const fn decision_ack_status_str(status: DecisionAckStatus) -> &'static str {
    match status {
        DecisionAckStatus::Pending => "pending",
        DecisionAckStatus::Delivered => "delivered",
        DecisionAckStatus::Adopted => "adopted",
        DecisionAckStatus::Rejected => "rejected",
        DecisionAckStatus::Failed => "failed",
    }
}

pub(crate) fn parse_decision_ack_status(raw: &str) -> Result<DecisionAckStatus, ServerError> {
    match raw {
        "pending" => Ok(DecisionAckStatus::Pending),
        "delivered" => Ok(DecisionAckStatus::Delivered),
        "adopted" => Ok(DecisionAckStatus::Adopted),
        "rejected" => Ok(DecisionAckStatus::Rejected),
        "failed" => Ok(DecisionAckStatus::Failed),
        other => Err(ServerError::Internal(format!(
            "unexpected decision ack status in database: {other}"
        ))),
    }
}

pub(crate) const fn checkpoint_kind_str(kind: CheckpointKind) -> &'static str {
    match kind {
        CheckpointKind::Decision => "decision",
        CheckpointKind::Handoff => "handoff",
        CheckpointKind::ScopeChange => "scope_change",
        CheckpointKind::ManualCheckpoint => "manual_checkpoint",
        CheckpointKind::Artifact => "artifact",
        CheckpointKind::Blocked => "blocked",
    }
}

pub(crate) fn parse_checkpoint_kind(raw: &str) -> Result<CheckpointKind, ServerError> {
    match raw {
        "decision" => Ok(CheckpointKind::Decision),
        "handoff" => Ok(CheckpointKind::Handoff),
        "scope_change" => Ok(CheckpointKind::ScopeChange),
        "manual_checkpoint" => Ok(CheckpointKind::ManualCheckpoint),
        "artifact" => Ok(CheckpointKind::Artifact),
        "blocked" => Ok(CheckpointKind::Blocked),
        other => Err(ServerError::Internal(format!(
            "unexpected checkpoint kind in database: {other}"
        ))),
    }
}

pub(crate) const fn decision_status_str(status: DecisionStatus) -> &'static str {
    match status {
        DecisionStatus::Draft => "draft",
        DecisionStatus::Confirmed => "confirmed",
        DecisionStatus::HandedOff => "handed_off",
        DecisionStatus::Verified => "verified",
        DecisionStatus::Superseded => "superseded",
    }
}

pub(crate) fn parse_decision_status(raw: &str) -> Result<DecisionStatus, ServerError> {
    match raw {
        "draft" => Ok(DecisionStatus::Draft),
        "confirmed" => Ok(DecisionStatus::Confirmed),
        "handed_off" => Ok(DecisionStatus::HandedOff),
        "verified" => Ok(DecisionStatus::Verified),
        "superseded" => Ok(DecisionStatus::Superseded),
        other => Err(ServerError::Internal(format!(
            "unexpected decision status in database: {other}"
        ))),
    }
}

pub(crate) const fn verification_status_str(status: VerificationStatus) -> &'static str {
    match status {
        VerificationStatus::Unknown => "unknown",
        VerificationStatus::Pending => "pending",
        VerificationStatus::Verified => "verified",
        VerificationStatus::Failed => "failed",
    }
}

pub(crate) fn parse_verification_status(raw: &str) -> Result<VerificationStatus, ServerError> {
    match raw {
        "unknown" => Ok(VerificationStatus::Unknown),
        "pending" => Ok(VerificationStatus::Pending),
        "verified" => Ok(VerificationStatus::Verified),
        "failed" => Ok(VerificationStatus::Failed),
        other => Err(ServerError::Internal(format!(
            "unexpected verification status in database: {other}"
        ))),
    }
}

pub(crate) const fn decision_kind_str(kind: DecisionKind) -> &'static str {
    match kind {
        DecisionKind::Implementation => "implementation",
        DecisionKind::ApiContract => "api_contract",
        DecisionKind::ArchitectureMigration => "architecture_migration",
    }
}

pub(crate) fn parse_decision_kind(raw: &str) -> Result<DecisionKind, ServerError> {
    match raw {
        "implementation" => Ok(DecisionKind::Implementation),
        "api_contract" => Ok(DecisionKind::ApiContract),
        "architecture_migration" => Ok(DecisionKind::ArchitectureMigration),
        other => Err(ServerError::Internal(format!(
            "unexpected decision kind in database: {other}"
        ))),
    }
}
