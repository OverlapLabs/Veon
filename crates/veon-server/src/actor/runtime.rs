use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::broadcast;
use veon_protocol::{
    ContextPacket, DecisionRecord, EngineInput, EngineParticipant, MessageAttachment, MessageKind,
    OrchestratorError, ParticipantId, ParticipantStatus, ParticipantSummary, RoomEngine,
    RoomMessage, RoomState, RoomSummary, TurnRunId, WsEnvelope, WsEvent,
    validate_message_attachments,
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
    pub(super) decisions: Vec<DecisionRecord>,
    pub(super) last_seen_seq_by_agent: HashMap<ParticipantId, i64>,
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
                let _ = reply.send(self.on_publish_context(packet).await);
            }
            RoomCommand::SendHumanMessage {
                sender_participant_id,
                content,
                mentions,
                attachments,
                reply,
            } => {
                let _ = reply.send(
                    self.on_send_human_message(
                        sender_participant_id,
                        content,
                        mentions,
                        attachments,
                    )
                    .await,
                );
            }
            RoomCommand::StartAlignment { reply } => {
                self.last_trigger_seq = self.messages.last().map(|m| m.seq);
                let _ = reply.send(
                    self.dispatch_engine_input(EngineInput::StartAlignment)
                        .await,
                );
            }
            RoomCommand::ContinueAlignment { extra_turns, reply } => {
                self.last_trigger_seq = self.messages.last().map(|m| m.seq);
                let _ = reply.send(
                    self.dispatch_engine_input(EngineInput::ContinueAlignment { extra_turns })
                        .await,
                );
            }
            RoomCommand::ManualStop {
                participant_id,
                turn_run_id,
                reply,
            } => {
                let _ = reply.send(
                    self.dispatch_engine_input(EngineInput::ManualStop {
                        participant_id,
                        turn_run_id,
                    })
                    .await,
                );
            }
            RoomCommand::ArchiveRoom { reply } => {
                let _ = reply.send(self.on_archive_room().await);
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
                author_user_id,
                content,
                source_message_ids,
                reply,
            } => {
                let _ = reply.send(
                    self.on_create_decision(author_user_id, &content, &source_message_ids)
                        .await,
                );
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
        let prev_queue = self.engine.queued_turns();
        let prev_active = self.sorted_active_turn_ids();
        let effects = self.engine.handle(input)?;
        self.apply_effects(effects).await;
        if self.engine.queued_turns() != prev_queue || self.sorted_active_turn_ids() != prev_active
        {
            self.emit_queue_updated();
        }
        Ok(())
    }

    async fn on_upsert_participant(
        &mut self,
        participant: ParticipantSummary,
    ) -> Result<ParticipantSummary, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        self.repo.upsert_participant(&participant).await?;
        let prev_queue = self.engine.queued_turns();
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
        self.apply_effects(effects).await;
        if self.engine.queued_turns() != prev_queue || self.sorted_active_turn_ids() != prev_active
        {
            self.emit_queue_updated();
        }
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
            })
            .await?;
        self.last_trigger_seq = Some(message.seq);
        self.dispatch_engine_input(EngineInput::HumanMessage {
            mentions: resolved_mentions,
        })
        .await?;
        Ok(message)
    }
}
