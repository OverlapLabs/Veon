use chrono::Utc;
use tokio::sync::oneshot;
use veon_protocol::{
    AmendDecisionRequest, Checkpoint, CheckpointId, ConfirmDecisionRequest, ContextPacket,
    CreateCheckpointRequest, DecisionAckPayload, DecisionId, DecisionRecord, DeviceId,
    MessageAttachment, MessageId, MessageKind, ParticipantId, ParticipantSummary, ProjectId,
    RoomMessage, RoomSnapshotPayload, RoomSummary, TurnActivityEntry, TurnContextPacketRef,
    TurnContextSummary, TurnDecisionRef, TurnDeltaPayload, TurnDonePayload, TurnFailedPayload,
    TurnRunId, TurnStatusPayload, UpdateRoomGovernanceRequest, UpsertDecisionDraftRequest, UserId,
    VerifyDecisionRequest, WorkItemId,
};

use crate::error::ServerError;

pub type Reply<T> = oneshot::Sender<Result<T, ServerError>>;

pub struct RoomAccessMeta {
    pub room: RoomSummary,
    pub participants: Vec<ParticipantSummary>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SnapshotQuery {
    pub inbox_for: Option<ParticipantId>,
    pub after_seq: Option<i64>,
    pub before_seq: Option<i64>,
    pub limit: Option<usize>,
    pub omit_attachment_data: bool,
}

impl SnapshotQuery {
    pub(crate) fn metadata_only() -> Self {
        Self {
            limit: Some(0),
            ..Self::default()
        }
    }

    pub(crate) fn select_messages(self, all: &[RoomMessage]) -> Vec<RoomMessage> {
        if self.limit == Some(0) {
            return Vec::new();
        }
        let iter = all.iter().filter(|m| {
            self.after_seq.is_none_or(|after| m.seq > after)
                && self.before_seq.is_none_or(|before| m.seq < before)
        });
        match (self.after_seq, self.limit) {
            (_, None) => iter.cloned().collect(),
            (Some(_), Some(limit)) => iter.take(limit).cloned().collect(),
            (None, Some(limit)) => {
                let mut matched: Vec<_> = iter.rev().take(limit).cloned().collect();
                matched.reverse();
                matched
            }
        }
    }
}

pub enum RoomCommand {
    AccessMeta {
        reply: Reply<RoomAccessMeta>,
    },
    Snapshot {
        query: SnapshotQuery,
        reply: Reply<RoomSnapshotPayload>,
    },
    MessageAttachment {
        message_id: MessageId,
        index: usize,
        reply: Reply<Option<MessageAttachment>>,
    },
    UpsertParticipant {
        participant: ParticipantSummary,
        reply: Reply<ParticipantSummary>,
    },
    PublishContext {
        expected_version: Option<u32>,
        packet: Box<ContextPacket>,
        reply: Reply<ContextPacket>,
    },
    ReviewedReply {
        owner: UserId,
        id: MessageId,
        request: Box<veon_protocol::ReviewedReplyRequest>,
        reply: Reply<RoomMessage>,
    },
    SendHumanMessage {
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
        attachments: Vec<MessageAttachment>,
        reply_to_seq: Option<i64>,
        reply: Reply<RoomMessage>,
    },
    PostOpeningCard {
        sender_participant_id: ParticipantId,
        content: String,
        reply: Reply<RoomMessage>,
    },
    TriggerOpeningReply {
        target_participant_id: ParticipantId,
        reply: Reply<()>,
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
    UnarchiveRoom {
        reply: Reply<RoomSummary>,
    },
    LinkProject {
        project_id: Option<ProjectId>,
        work_item_id: Option<WorkItemId>,
        reply: Reply<RoomSummary>,
    },
    RefreshUpstream {
        reply: Reply<()>,
    },
    PublishSummary {
        author: UserId,
        request: veon_protocol::PublishSummaryRequest,
        reply: Reply<RoomMessage>,
    },
    CreateCheckpoint {
        request: CreateCheckpointRequest,
        reply: Reply<Checkpoint>,
    },
    ResolveCheckpoint {
        checkpoint_id: CheckpointId,
        reply: Reply<Checkpoint>,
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
    UpsertDecisionDraft {
        author_user_id: UserId,
        request: Box<UpsertDecisionDraftRequest>,
        reply: Reply<DecisionRecord>,
    },
    ApproveDecisionDraft {
        approver_user_id: UserId,
        request: veon_protocol::ApproveDecisionDraftRequest,
        decision_id: DecisionId,
        reply: Reply<DecisionRecord>,
    },
    ConfirmDecision {
        actor_user_id: UserId,
        decision_id: DecisionId,
        request: ConfirmDecisionRequest,
        reply: Reply<DecisionRecord>,
    },
    AmendDecision {
        author_user_id: UserId,
        decision_id: DecisionId,
        request: AmendDecisionRequest,
        reply: Reply<DecisionRecord>,
    },
    VerifyDecision {
        reviewer: UserId,
        decision_id: DecisionId,
        request: VerifyDecisionRequest,
        reply: Reply<DecisionRecord>,
    },
    UpdateGovernance {
        actor_user_id: UserId,
        request: Box<UpdateRoomGovernanceRequest>,
        reply: Reply<RoomSummary>,
    },
    ReportDecisionAck {
        local_delivery: Option<&'static str>,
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

pub(super) struct AppendMessageInput {
    pub sender_participant_id: Option<ParticipantId>,
    pub kind: MessageKind,
    pub content: String,
    pub attachments: Vec<MessageAttachment>,
    pub referenced_files: Vec<String>,
    pub mentions: Vec<ParticipantId>,
    pub turn_run_id: Option<TurnRunId>,
    pub reply_to_seq: Option<i64>,
    pub turn_input_seq: Option<i64>,
    pub decision_id: Option<DecisionId>,
    pub turn_context: Option<TurnContextSummary>,
}

pub(super) fn build_turn_context_summary(
    code_contexts: &[ContextPacket],
    participants: &[ParticipantSummary],
    baseline_decisions: &[DecisionRecord],
    checkpoint_round: Option<u32>,
) -> Option<TurnContextSummary> {
    let contexts: Vec<TurnContextPacketRef> = code_contexts
        .iter()
        .map(|ctx| {
            let display_name = participants
                .iter()
                .find(|p| p.id == ctx.participant_id)
                .map_or_else(|| ctx.tool_name.clone(), |p| p.display_name.clone());
            TurnContextPacketRef {
                participant_id: ctx.participant_id,
                display_name,
                version: ctx.version,
            }
        })
        .collect();
    let decisions: Vec<TurnDecisionRef> = baseline_decisions
        .iter()
        .map(|dec| TurnDecisionRef {
            decision_id: dec.id,
            title: if dec.title.trim().is_empty() {
                dec.content.chars().take(40).collect()
            } else {
                dec.title.clone()
            },
            version: dec.version.max(1),
        })
        .collect();
    if contexts.is_empty() && decisions.is_empty() && checkpoint_round.is_none() {
        return None;
    }
    Some(TurnContextSummary {
        contexts,
        decisions,
        checkpoint_round,
    })
}

const MAX_ACTIVITY_LOG_ENTRIES: usize = 24;

pub(super) fn push_turn_activity(
    log: &mut Vec<TurnActivityEntry>,
    status_text: &str,
    active_file: Option<&str>,
) {
    if status_text.trim().is_empty() {
        return;
    }
    let duplicate = log.last().is_some_and(|last| {
        last.status_text == status_text && last.active_file.as_deref() == active_file
    });
    if duplicate {
        return;
    }
    if log.len() >= MAX_ACTIVITY_LOG_ENTRIES {
        log.remove(0);
    }
    log.push(TurnActivityEntry {
        status_text: status_text.to_owned(),
        active_file: active_file.map(ToOwned::to_owned),
        timestamp: Utc::now(),
    });
}
