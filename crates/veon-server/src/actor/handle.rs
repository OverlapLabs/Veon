use tokio::sync::{broadcast, mpsc, oneshot};
use veon_protocol::{
    AmendDecisionRequest, Checkpoint, CheckpointId, ConfirmDecisionRequest, ContextPacket,
    CreateCheckpointRequest, DecisionAckPayload, DecisionId, DecisionRecord, DeviceId,
    MessageAttachment, MessageId, ParticipantId, ParticipantSummary, ProjectId, RoomId,
    RoomMessage, RoomSnapshotPayload, RoomSummary, TurnDeltaPayload, TurnDonePayload,
    TurnFailedPayload, TurnRunId, TurnStatusPayload, UpdateRoomGovernanceRequest,
    UpsertDecisionDraftRequest, UserId, VerifyDecisionRequest, WorkItemId, WsEnvelope,
};

use crate::actor::command::{Reply, RoomAccessMeta, RoomCommand, SnapshotQuery};
use crate::error::ServerError;

#[derive(Clone)]
pub struct RoomActorHandle {
    room_id: RoomId,
    tx: mpsc::Sender<RoomCommand>,
    events_tx: broadcast::Sender<WsEnvelope>,
}

impl RoomActorHandle {
    pub(crate) const fn new(
        room_id: RoomId,
        tx: mpsc::Sender<RoomCommand>,
        events_tx: broadcast::Sender<WsEnvelope>,
    ) -> Self {
        Self {
            room_id,
            tx,
            events_tx,
        }
    }

    pub const fn room_id(&self) -> RoomId {
        self.room_id
    }

    pub fn subscribe(&self) -> broadcast::Receiver<WsEnvelope> {
        self.events_tx.subscribe()
    }

    async fn call<T>(&self, build: impl FnOnce(Reply<T>) -> RoomCommand) -> Result<T, ServerError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(build(reply_tx))
            .await
            .map_err(|_| ServerError::Internal("room actor mailbox closed".to_owned()))?;
        reply_rx
            .await
            .map_err(|_| ServerError::Internal("room actor dropped reply".to_owned()))?
    }

    pub(crate) async fn access_meta(&self) -> Result<RoomAccessMeta, ServerError> {
        self.call(|reply| RoomCommand::AccessMeta { reply }).await
    }

    pub async fn snapshot(
        &self,
        last_seq: Option<i64>,
    ) -> Result<RoomSnapshotPayload, ServerError> {
        self.snapshot_query(SnapshotQuery {
            after_seq: last_seq,
            ..Default::default()
        })
        .await
    }

    pub async fn snapshot_query(
        &self,
        query: SnapshotQuery,
    ) -> Result<RoomSnapshotPayload, ServerError> {
        self.call(|reply| RoomCommand::Snapshot { query, reply })
            .await
    }

    pub async fn message_attachment(
        &self,
        message_id: MessageId,
        index: usize,
    ) -> Result<Option<MessageAttachment>, ServerError> {
        self.call(|reply| RoomCommand::MessageAttachment {
            message_id,
            index,
            reply,
        })
        .await
    }

    pub async fn upsert_participant(
        &self,
        participant: ParticipantSummary,
    ) -> Result<ParticipantSummary, ServerError> {
        self.call(|reply| RoomCommand::UpsertParticipant { participant, reply })
            .await
    }

    pub async fn publish_context(
        &self,
        packet: ContextPacket,
    ) -> Result<ContextPacket, ServerError> {
        self.publish_context_if_current(packet, None).await
    }

    pub async fn publish_context_if_current(
        &self,
        packet: ContextPacket,
        expected_version: Option<u32>,
    ) -> Result<ContextPacket, ServerError> {
        self.call(|reply| RoomCommand::PublishContext {
            expected_version,
            packet: Box::new(packet),
            reply,
        })
        .await
    }

    pub async fn send_human_message(
        &self,
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
        attachments: Vec<MessageAttachment>,
    ) -> Result<RoomMessage, ServerError> {
        self.send_human_message_with_reply(
            sender_participant_id,
            content,
            mentions,
            attachments,
            None,
        )
        .await
    }

    pub async fn send_human_message_with_reply(
        &self,
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
        attachments: Vec<MessageAttachment>,
        reply_to_seq: Option<i64>,
    ) -> Result<RoomMessage, ServerError> {
        self.call(|reply| RoomCommand::SendHumanMessage {
            sender_participant_id,
            content,
            mentions,
            attachments,
            reply_to_seq,
            reply,
        })
        .await
    }

    pub async fn post_opening_card(
        &self,
        sender_participant_id: ParticipantId,
        content: String,
    ) -> Result<RoomMessage, ServerError> {
        self.call(|reply| RoomCommand::PostOpeningCard {
            sender_participant_id,
            content,
            reply,
        })
        .await
    }

    pub async fn trigger_opening_reply(
        &self,
        target_participant_id: ParticipantId,
    ) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::TriggerOpeningReply {
            target_participant_id,
            reply,
        })
        .await
    }

    pub async fn start_alignment(&self) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::StartAlignment { reply })
            .await
    }

    pub async fn continue_alignment(&self, extra_turns: Option<u8>) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::ContinueAlignment { extra_turns, reply })
            .await
    }

    pub async fn manual_stop(&self) -> Result<(), ServerError> {
        self.manual_stop_target(None, None).await
    }

    pub async fn manual_stop_target(
        &self,
        participant_id: Option<ParticipantId>,
        turn_run_id: Option<TurnRunId>,
    ) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::ManualStop {
            participant_id,
            turn_run_id,
            reply,
        })
        .await
    }

    pub async fn archive_room(&self) -> Result<RoomSummary, ServerError> {
        self.call(|reply| RoomCommand::ArchiveRoom { reply }).await
    }

    pub async fn unarchive_room(&self) -> Result<RoomSummary, ServerError> {
        self.call(|reply| RoomCommand::UnarchiveRoom { reply })
            .await
    }

    pub async fn link_project(
        &self,
        project_id: Option<ProjectId>,
        work_item_id: Option<WorkItemId>,
    ) -> Result<RoomSummary, ServerError> {
        self.call(|reply| RoomCommand::LinkProject {
            project_id,
            work_item_id,
            reply,
        })
        .await
    }

    pub(crate) async fn refresh_upstream(&self) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::RefreshUpstream { reply })
            .await
    }

    pub async fn publish_summary(
        &self,
        author: UserId,
        request: veon_protocol::PublishSummaryRequest,
    ) -> Result<RoomMessage, ServerError> {
        self.call(|reply| RoomCommand::PublishSummary {
            author,
            request,
            reply,
        })
        .await
    }

    pub async fn create_checkpoint(
        &self,
        request: CreateCheckpointRequest,
    ) -> Result<Checkpoint, ServerError> {
        self.call(|reply| RoomCommand::CreateCheckpoint { request, reply })
            .await
    }

    pub async fn resolve_checkpoint(
        &self,
        checkpoint_id: CheckpointId,
    ) -> Result<Checkpoint, ServerError> {
        self.call(|reply| RoomCommand::ResolveCheckpoint {
            checkpoint_id,
            reply,
        })
        .await
    }

    pub async fn relay_turn_status(&self, payload: TurnStatusPayload) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::RelayTurnStatus { payload, reply })
            .await
    }

    pub async fn relay_turn_delta(&self, payload: TurnDeltaPayload) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::RelayTurnDelta { payload, reply })
            .await
    }

    pub async fn complete_turn(
        &self,
        payload: TurnDonePayload,
    ) -> Result<RoomMessage, ServerError> {
        self.call(|reply| RoomCommand::CompleteTurn { payload, reply })
            .await
    }

    pub async fn fail_turn(&self, payload: TurnFailedPayload) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::FailTurn { payload, reply })
            .await
    }

    pub async fn create_decision(
        &self,
        author_user_id: UserId,
        content: String,
        source_message_ids: Vec<veon_protocol::MessageId>,
    ) -> Result<DecisionRecord, ServerError> {
        self.call(|reply| RoomCommand::CreateDecision {
            author_user_id,
            content,
            source_message_ids,
            reply,
        })
        .await
    }

    pub async fn upsert_decision_draft(
        &self,
        author_user_id: UserId,
        request: UpsertDecisionDraftRequest,
    ) -> Result<DecisionRecord, ServerError> {
        self.call(|reply| RoomCommand::UpsertDecisionDraft {
            author_user_id,
            request: Box::new(request),
            reply,
        })
        .await
    }

    pub async fn approve_decision_draft(
        &self,
        approver_user_id: UserId,
        decision_id: DecisionId,
        request: veon_protocol::ApproveDecisionDraftRequest,
    ) -> Result<DecisionRecord, ServerError> {
        self.call(|reply| RoomCommand::ApproveDecisionDraft {
            approver_user_id,
            request,
            decision_id,
            reply,
        })
        .await
    }

    pub async fn confirm_decision(
        &self,
        actor_user_id: UserId,
        decision_id: DecisionId,
        request: ConfirmDecisionRequest,
    ) -> Result<DecisionRecord, ServerError> {
        self.call(|reply| RoomCommand::ConfirmDecision {
            actor_user_id,
            decision_id,
            request,
            reply,
        })
        .await
    }

    pub async fn amend_decision(
        &self,
        author_user_id: UserId,
        decision_id: DecisionId,
        request: AmendDecisionRequest,
    ) -> Result<DecisionRecord, ServerError> {
        self.call(|reply| RoomCommand::AmendDecision {
            author_user_id,
            decision_id,
            request,
            reply,
        })
        .await
    }

    pub async fn verify_decision(
        &self,
        reviewer: UserId,
        decision_id: DecisionId,
        request: VerifyDecisionRequest,
    ) -> Result<DecisionRecord, ServerError> {
        self.call(|reply| RoomCommand::VerifyDecision {
            reviewer,
            decision_id,
            request,
            reply,
        })
        .await
    }

    pub async fn update_governance(
        &self,
        actor_user_id: UserId,
        request: UpdateRoomGovernanceRequest,
    ) -> Result<RoomSummary, ServerError> {
        self.call(|reply| RoomCommand::UpdateGovernance {
            actor_user_id,
            request: Box::new(request),
            reply,
        })
        .await
    }

    pub async fn report_decision_ack(
        &self,
        payload: DecisionAckPayload,
    ) -> Result<DecisionRecord, ServerError> {
        self.report_handoff_result(payload, None).await
    }

    pub(crate) async fn report_handoff_result(
        &self,
        payload: DecisionAckPayload,
        local_delivery: Option<&'static str>,
    ) -> Result<DecisionRecord, ServerError> {
        self.call(|reply| RoomCommand::ReportDecisionAck {
            payload,
            local_delivery,
            reply,
        })
        .await
    }

    pub async fn device_connected(&self, user_id: UserId, device_id: DeviceId) {
        let _ = self
            .tx
            .send(RoomCommand::DeviceConnected { user_id, device_id })
            .await;
    }

    pub async fn device_disconnected(&self, device_id: DeviceId) {
        let _ = self
            .tx
            .send(RoomCommand::DeviceDisconnected { device_id })
            .await;
    }
}
