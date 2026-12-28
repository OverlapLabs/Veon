use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::broadcast;
use veon_protocol::{
    Checkpoint, ContextPacket, DecisionRecord, EngineInput, EvidenceRecord, MessageAttachment,
    MessageKind, OrchestratorError, ParticipantId, ParticipantSummary, QueuedAgentTurn, RoomEngine,
    RoomMessage, RoomState, RoomSummary, TurnRunId, WsEnvelope, WsEvent,
    validate_message_attachments,
};

use crate::actor::command::{AppendMessageInput, RoomAccessMeta, RoomCommand};
use crate::actor::mentions::merge_mentions;
use crate::actor::turns::ActiveTurnRuntime;
use crate::error::ServerError;
use crate::repo::RoomRepository;

pub(super) const ACTOR_MAILBOX_CAPACITY: usize = 256;
pub(super) const ROOM_BROADCAST_CAPACITY: usize = 512;

pub(crate) struct RoomActor {
    pub(super) summary: RoomSummary,
    pub(super) engine: RoomEngine,
    pub(super) next_seq: i64,
    pub(super) participants: Vec<ParticipantSummary>,
    pub(super) contexts: HashMap<ParticipantId, ContextPacket>,
    pub(super) messages: Vec<RoomMessage>,
    pub(super) active_turns: HashMap<TurnRunId, ActiveTurnRuntime>,
    pub(super) pending_abort_details: HashMap<TurnRunId, String>,
    pub(super) last_trigger_seq: Option<i64>,
    pub(super) queued_trigger_seqs: HashMap<ParticipantId, i64>,
    pub(super) decisions: Vec<DecisionRecord>,
    pub(super) checkpoints: Vec<Checkpoint>,
    pub(super) inherited_decisions: Vec<DecisionRecord>,
    pub(super) upstream_evidences: Vec<EvidenceRecord>,
    pub(super) context_cursor_by_agent: HashMap<ParticipantId, veon_protocol::RoundContextCursor>,
    pub(super) state_version: u64,
    pub(super) events_tx: broadcast::Sender<WsEnvelope>,
    pub(super) repo: Arc<dyn RoomRepository>,
    pub(super) turn_lease: Duration,
}

impl RoomActor {
    pub(super) fn emit(&self, event: WsEvent) {
        let _ = self.events_tx.send(WsEnvelope::new(event));
    }

    pub(super) fn bump_state_version(&mut self) -> u64 {
        self.state_version = self.state_version.saturating_add(1);
        self.state_version
    }

    pub(super) async fn handle_command(&mut self, cmd: RoomCommand) {
        match cmd {
            RoomCommand::AccessMeta { reply } => {
                let _ = reply.send(Ok(RoomAccessMeta {
                    room: self.summary.clone(),
                    participants: self.participants.clone(),
                }));
            }
            RoomCommand::Snapshot { query, reply } => {
                let _ = reply.send(Ok(self.build_snapshot(query)));
            }
            RoomCommand::MessageAttachment {
                message_id,
                index,
                reply,
            } => {
                let att = self
                    .messages
                    .iter()
                    .find(|m| m.id == message_id)
                    .and_then(|m| m.attachments.get(index))
                    .cloned();
                let _ = reply.send(Ok(att));
            }
            RoomCommand::UpsertParticipant { participant, reply } => {
                let _ = reply.send(self.on_upsert_participant(participant).await);
            }
            RoomCommand::PublishContext {
                packet,
                expected_version,
                reply,
            } => {
                let _ = reply.send(self.on_publish_context(*packet, expected_version).await);
            }
            RoomCommand::SendHumanMessage {
                sender_participant_id: sender,
                content,
                mentions,
                attachments,
                reply_to_seq,
                reply,
            } => {
                let res = self
                    .on_send_human_message(sender, content, mentions, attachments, reply_to_seq)
                    .await;
                let _ = reply.send(res);
            }
            RoomCommand::PublishSummary {
                author,
                request,
                reply,
            } => {
                let _ = reply.send(self.on_publish_summary(author, request).await);
            }
            RoomCommand::StartAlignment { reply } => {
                let _ = reply.send(
                    self.dispatch_alignment_input(EngineInput::StartAlignment)
                        .await,
                );
            }
            RoomCommand::ContinueAlignment { extra_turns, reply } => {
                let input = EngineInput::ContinueAlignment { extra_turns };
                let _ = reply.send(self.dispatch_alignment_input(input).await);
            }
            RoomCommand::ManualStop {
                participant_id,
                turn_run_id,
                reply,
            } => {
                let input = EngineInput::ManualStop {
                    participant_id,
                    turn_run_id,
                };
                let _ = reply.send(self.dispatch_engine_input(input).await);
            }
            RoomCommand::ArchiveRoom { reply } => {
                let _ = reply.send(self.on_archive_room().await);
            }
            RoomCommand::UnarchiveRoom { reply } => {
                let _ = reply.send(self.on_unarchive_room().await);
            }
            other => self.handle_workflow_command(other).await,
        }
    }

    async fn handle_workflow_command(&mut self, cmd: RoomCommand) {
        match cmd {
            RoomCommand::PostOpeningCard {
                sender_participant_id,
                content,
                reply,
            } => {
                let res = self
                    .on_post_opening_card(sender_participant_id, content)
                    .await;
                let _ = reply.send(res);
            }
            RoomCommand::TriggerOpeningReply {
                target_participant_id,
                reply,
            } => {
                let res = self.on_trigger_opening_reply(target_participant_id).await;
                let _ = reply.send(res);
            }
            RoomCommand::LinkProject {
                project_id,
                work_item_id,
                reply,
            } => {
                let _ = reply.send(self.on_link_project(project_id, work_item_id).await);
            }
            RoomCommand::RefreshUpstream { reply } => {
                let _ = reply.send(self.refresh_upstream().await);
            }
            RoomCommand::CreateCheckpoint { request, reply } => {
                let _ = reply.send(self.on_create_checkpoint(request).await);
            }
            RoomCommand::ResolveCheckpoint {
                checkpoint_id,
                reply,
            } => {
                let _ = reply.send(self.on_resolve_checkpoint(checkpoint_id).await);
            }
            RoomCommand::UpdateGovernance {
                actor_user_id,
                request,
                reply,
            } => {
                let res = self.on_update_governance(actor_user_id, *request).await;
                let _ = reply.send(res);
            }
            RoomCommand::RelayTurnStatus { payload, reply } => {
                let _ = reply.send(self.on_relay_turn_status(payload));
            }
            RoomCommand::RelayTurnDelta { payload, reply } => {
                let _ = reply.send(self.on_relay_turn_delta(payload));
            }
            RoomCommand::CompleteTurn { payload, reply } => {
                let _ = reply.send(self.on_complete_turn(payload).await);
            }
            RoomCommand::FailTurn { payload, reply } => {
                let _ = reply.send(self.on_fail_turn(&payload).await);
            }
            RoomCommand::DeviceConnected { user_id, device_id } => {
                self.on_device_connected(user_id, device_id).await;
            }
            RoomCommand::DeviceDisconnected { device_id } => {
                self.on_device_disconnected(device_id).await;
            }
            other => self.handle_decision_command(other).await,
        }
    }

    async fn handle_decision_command(&mut self, cmd: RoomCommand) {
        match cmd {
            RoomCommand::CreateDecision {
                author_user_id: author,
                content,
                source_message_ids: sources,
                reply,
            } => {
                let res = self.on_create_decision(author, &content, &sources).await;
                let _ = reply.send(res);
            }
            RoomCommand::UpsertDecisionDraft {
                author_user_id,
                request,
                reply,
            } => {
                let res = self
                    .on_upsert_decision_draft(author_user_id, *request)
                    .await;
                let _ = reply.send(res);
            }
            RoomCommand::ApproveDecisionDraft {
                approver_user_id,
                request,
                decision_id,
                reply,
            } => {
                let res = self
                    .on_approve_decision_draft(approver_user_id, decision_id, request)
                    .await;
                let _ = reply.send(res);
            }
            RoomCommand::ConfirmDecision {
                actor_user_id,
                decision_id,
                request,
                reply,
            } => {
                let res = self
                    .on_confirm_decision(actor_user_id, decision_id, request)
                    .await;
                let _ = reply.send(res);
            }
            RoomCommand::AmendDecision {
                author_user_id,
                decision_id,
                request,
                reply,
            } => {
                let res = self
                    .on_amend_decision(author_user_id, decision_id, request)
                    .await;
                let _ = reply.send(res);
            }
            RoomCommand::VerifyDecision {
                reviewer,
                decision_id,
                request,
                reply,
            } => {
                let res = self
                    .on_verify_decision(reviewer, decision_id, request)
                    .await;
                let _ = reply.send(res);
            }
            RoomCommand::ReportDecisionAck {
                payload,
                local_delivery,
                reply,
            } => {
                let _ = reply.send(self.on_report_decision_ack(payload, local_delivery).await);
            }
            _ => {}
        }
    }

    pub(super) async fn dispatch_engine_input(
        &mut self,
        input: EngineInput,
    ) -> Result<(), ServerError> {
        let prev_queue = self.queued_turn_snapshots();
        let prev_active = self.sorted_active_turn_ids();
        self.dispatch_engine_input_from(input, &prev_queue, &prev_active)
            .await
    }

    async fn dispatch_engine_input_from(
        &mut self,
        input: EngineInput,
        prev_queue: &[QueuedAgentTurn],
        prev_active: &[TurnRunId],
    ) -> Result<(), ServerError> {
        let effects = self.engine.handle(input)?;
        self.finish_engine_effects(effects, prev_queue, prev_active)
            .await;
        Ok(())
    }

    async fn dispatch_alignment_input(&mut self, input: EngineInput) -> Result<(), ServerError> {
        let boundary = self
            .latest_reset_checkpoint()
            .map_or(0, |cp| cp.boundary_seq);
        self.last_trigger_seq = self
            .messages
            .last()
            .map(|m| m.seq)
            .filter(|seq| *seq > boundary);
        let prev_queue = self.queued_turn_snapshots();
        let prev_active = self.sorted_active_turn_ids();
        let effects = self.engine.handle(input)?;
        if let Some(seq) = self.last_trigger_seq {
            for queued in self.engine.queued_turns() {
                self.queued_trigger_seqs
                    .entry(queued.participant_id)
                    .or_insert(seq);
            }
        }
        self.finish_engine_effects(effects, &prev_queue, &prev_active)
            .await;
        Ok(())
    }

    pub(super) async fn finish_engine_effects(
        &mut self,
        effects: Vec<veon_protocol::EngineEffect>,
        prev_queue: &[QueuedAgentTurn],
        prev_active: &[TurnRunId],
    ) {
        self.apply_effects(effects).await;
        self.prune_stale_queued_trigger_seqs();
        if self.queued_turn_snapshots() != prev_queue
            || self.sorted_active_turn_ids() != prev_active
        {
            self.emit_queue_updated();
        }
    }

    async fn on_send_human_message(
        &mut self,
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
        attachments: Vec<MessageAttachment>,
        reply_to_seq: Option<i64>,
    ) -> Result<RoomMessage, ServerError> {
        if content.trim().is_empty() && attachments.is_empty() {
            return Err(ServerError::InvalidPayload(
                "message content and attachments cannot both be empty".to_owned(),
            ));
        }
        validate_message_attachments(&attachments).map_err(ServerError::InvalidPayload)?;
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let valid_reply_to = reply_to_seq.filter(|seq| self.messages.iter().any(|m| m.seq == *seq));
        let resolved_mentions = merge_mentions(&content, mentions, &self.participants);
        let message = self
            .append_message(AppendMessageInput {
                sender_participant_id: Some(sender_participant_id),
                kind: MessageKind::Chat,
                content,
                attachments,
                referenced_files: Vec::new(),
                mentions: resolved_mentions.clone(),
                turn_run_id: None,
                reply_to_seq: valid_reply_to,
                turn_input_seq: None,
                decision_id: None,
                turn_context: None,
            })
            .await?;
        let prev_queue = self.queued_turn_snapshots();
        let prev_active = self.sorted_active_turn_ids();
        if !resolved_mentions.is_empty() {
            self.last_trigger_seq = Some(message.seq);
            for &mentioned_id in &resolved_mentions {
                self.queued_trigger_seqs.insert(mentioned_id, message.seq);
            }
        }
        self.dispatch_engine_input_from(
            EngineInput::HumanMessage {
                mentions: resolved_mentions,
            },
            &prev_queue,
            &prev_active,
        )
        .await?;
        Ok(message)
    }

    async fn on_post_opening_card(
        &mut self,
        sender_participant_id: ParticipantId,
        content: String,
    ) -> Result<RoomMessage, ServerError> {
        if content.trim().is_empty() {
            return Err(ServerError::InvalidPayload(
                "opening card content cannot be empty".to_owned(),
            ));
        }
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        self.append_message(AppendMessageInput {
            sender_participant_id: Some(sender_participant_id),
            kind: MessageKind::OpeningCard,
            content,
            attachments: Vec::new(),
            referenced_files: Vec::new(),
            mentions: Vec::new(),
            turn_run_id: None,
            reply_to_seq: None,
            turn_input_seq: None,
            decision_id: None,
            turn_context: None,
        })
        .await
    }

    async fn on_trigger_opening_reply(
        &mut self,
        target_participant_id: ParticipantId,
    ) -> Result<(), ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let anchor_seq = self
            .messages
            .iter()
            .rev()
            .find(|m| m.kind == MessageKind::OpeningCard)
            .or_else(|| self.messages.last())
            .map(|m| m.seq);
        let prev_queue = self.queued_turn_snapshots();
        let prev_active = self.sorted_active_turn_ids();
        if let Some(seq) = anchor_seq {
            self.last_trigger_seq = Some(seq);
            self.queued_trigger_seqs.insert(target_participant_id, seq);
        }
        self.dispatch_engine_input_from(
            EngineInput::HumanMessage {
                mentions: vec![target_participant_id],
            },
            &prev_queue,
            &prev_active,
        )
        .await
    }
}
