use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::broadcast;
use veon_protocol::{
    Checkpoint, ContextPacket, DecisionRecord, EngineInput, EngineParticipant, MessageAttachment,
    MessageKind, OrchestratorError, ParticipantId, ParticipantStatus, ParticipantSummary,
    QueuedAgentTurn, RoomEngine, RoomMessage, RoomState, RoomSummary, TurnRunId, WsEnvelope,
    WsEvent, validate_message_attachments,
};

use crate::actor::command::{AppendMessageInput, RoomCommand};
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
    pub(super) context_cursor_by_agent: HashMap<ParticipantId, veon_protocol::RoundContextCursor>,
    pub(super) events_tx: broadcast::Sender<WsEnvelope>,
    pub(super) repo: Arc<dyn RoomRepository>,
    pub(super) turn_lease: Duration,
}

impl RoomActor {
    pub(super) fn emit(&self, event: WsEvent) {
        let _ = self.events_tx.send(WsEnvelope::new(event));
    }

    pub(super) async fn handle_command(&mut self, cmd: RoomCommand) {
        match cmd {
            RoomCommand::Snapshot { last_seq, reply } => {
                let _ = reply.send(Ok(self.build_snapshot(last_seq)));
            }
            RoomCommand::UpsertParticipant { participant, reply } => {
                let _ = reply.send(self.on_upsert_participant(participant).await);
            }
            RoomCommand::PublishContext { packet, reply } => {
                let _ = reply.send(self.on_publish_context(*packet).await);
            }
            RoomCommand::SendHumanMessage {
                sender_participant_id: sender,
                content,
                mentions,
                attachments,
                reply,
            } => {
                let res = self
                    .on_send_human_message(sender, content, mentions, attachments)
                    .await;
                let _ = reply.send(res);
            }
            RoomCommand::StartAlignment { reply } => {
                let input = EngineInput::StartAlignment;
                let _ = reply.send(self.dispatch_alignment_input(input).await);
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
            RoomCommand::LinkWorkItem {
                project_id,
                work_item_id,
                reply,
            } => {
                let mut summary = self.summary.clone();
                summary.project_id = Some(project_id);
                summary.work_item_id = Some(work_item_id);
                summary.updated_at = chrono::Utc::now();
                let result = self.repo.save_room(&summary).await.map(|_| {
                    self.summary = summary.clone();
                    summary
                });
                let _ = reply.send(result);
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
            RoomCommand::CreateDecision {
                author_user_id: author,
                content,
                source_message_ids: sources,
                reply,
            } => {
                let res = self.on_create_decision(author, &content, &sources).await;
                let _ = reply.send(res);
            }
            RoomCommand::ReportDecisionAck { payload, reply } => {
                let _ = reply.send(self.on_report_decision_ack(payload).await);
            }
            RoomCommand::DeviceConnected { user_id, device_id } => {
                self.on_device_connected(user_id, device_id).await;
            }
            RoomCommand::DeviceDisconnected { device_id } => {
                self.on_device_disconnected(device_id).await;
            }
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
        self.last_trigger_seq = self.messages.last().map(|m| m.seq);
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

    async fn finish_engine_effects(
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

    pub(super) fn prune_stale_queued_trigger_seqs(&mut self) {
        let queued_ids: Vec<ParticipantId> = self
            .engine
            .queued_turns()
            .into_iter()
            .map(|item| item.participant_id)
            .collect();
        self.queued_trigger_seqs
            .retain(|pid, _| queued_ids.contains(pid));
    }

    async fn on_upsert_participant(
        &mut self,
        participant: ParticipantSummary,
    ) -> Result<ParticipantSummary, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        self.repo.upsert_participant(&participant).await?;
        let prev_queue = self.queued_turn_snapshots();
        let prev_active = self.sorted_active_turn_ids();
        let engine_participant = EngineParticipant {
            id: participant.id,
            kind: participant.kind,
            device_id: participant.device_id,
            capability_mode: participant.capability_mode,
            status: participant.status,
            has_approved_context: participant.has_approved_context,
        };
        let mut effects = self
            .engine
            .handle(EngineInput::UpsertParticipant(engine_participant))?;
        if participant.status != ParticipantStatus::Live {
            effects.extend(self.engine.handle(EngineInput::SetParticipantStatus {
                participant_id: participant.id,
                status: participant.status,
            })?);
        }
        if let Some(existing) = self
            .participants
            .iter_mut()
            .find(|p| p.id == participant.id)
        {
            *existing = participant.clone();
        } else {
            self.participants.push(participant.clone());
        }
        self.emit(WsEvent::ParticipantUpdated(participant.clone()));
        self.finish_engine_effects(effects, &prev_queue, &prev_active)
            .await;
        Ok(participant)
    }

    async fn on_publish_context(
        &mut self,
        mut packet: ContextPacket,
    ) -> Result<ContextPacket, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let participant_id = packet.participant_id;
        let Some(existing) = self.participants.iter().find(|p| p.id == participant_id) else {
            return Err(ServerError::NotFound(format!(
                "participant {participant_id} not found"
            )));
        };
        let next_version = self
            .contexts
            .get(&participant_id)
            .map_or(1, |prev| prev.version.saturating_add(1));
        if packet.version < next_version {
            packet.version = next_version;
        }
        let mut updated_participant = existing.clone();
        updated_participant.has_approved_context = true;

        self.repo.save_context_packet(&packet).await?;
        self.repo.upsert_participant(&updated_participant).await?;

        let effects = self
            .engine
            .handle(EngineInput::MarkContextApproved { participant_id })?;
        if let Some(p) = self
            .participants
            .iter_mut()
            .find(|p| p.id == participant_id)
        {
            p.has_approved_context = true;
        }
        self.emit(WsEvent::ParticipantUpdated(updated_participant));
        self.contexts.insert(participant_id, packet.clone());
        self.emit(WsEvent::ContextPublished(packet.clone()));
        self.append_message(AppendMessageInput {
            sender_participant_id: Some(participant_id),
            kind: MessageKind::ContextCard,
            content: packet.summary.clone(),
            attachments: Vec::new(),
            referenced_files: packet.files.clone(),
            mentions: Vec::new(),
            turn_run_id: None,
            reply_to_seq: None,
        })
        .await?;
        self.apply_effects(effects).await;
        Ok(packet)
    }

    async fn on_send_human_message(
        &mut self,
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
        attachments: Vec<MessageAttachment>,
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
                reply_to_seq: None,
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
}
