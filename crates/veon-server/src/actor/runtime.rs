use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use tokio::sync::broadcast;
use tokio::time::Instant;
use tracing::warn;
use veon_protocol::{
    ContextPacket, DecisionRecord, EngineInput, EngineParticipant, MessageAttachment, MessageKind,
    OrchestratorError, ParticipantId, ParticipantStatus, ParticipantSummary, RoomEngine,
    RoomMessage, RoomState, RoomSummary, TurnDeltaPayload, TurnDonePayload, TurnFailedPayload,
    TurnRun, TurnRunId, TurnRunStatus, TurnStatusPayload, WsEnvelope, WsEvent,
    validate_message_attachments,
};

use crate::actor::command::{AppendMessageInput, RoomCommand};
use crate::actor::mentions::merge_mentions;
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
    pub(super) active_turn: Option<TurnRun>,
    pub(super) decisions: Vec<DecisionRecord>,
    pub(super) last_seen_seq_by_agent: HashMap<ParticipantId, i64>,
    pub(super) events_tx: broadcast::Sender<WsEnvelope>,
    pub(super) repo: Arc<dyn RoomRepository>,
    pub(super) turn_lease: Duration,
    pub(super) turn_lease_deadline: Option<Instant>,
    pub(super) turn_hard_deadline: Option<Instant>,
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
                let _ = reply.send(self.run_engine_unit(EngineInput::StartAlignment).await);
            }
            RoomCommand::ContinueAlignment { extra_turns, reply } => {
                let _ = reply.send(
                    self.run_engine_unit(EngineInput::ContinueAlignment { extra_turns })
                        .await,
                );
            }
            RoomCommand::ManualStop { reply } => {
                let _ = reply.send(self.run_engine_unit(EngineInput::ManualStop).await);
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

    async fn run_engine_unit(&mut self, input: EngineInput) -> Result<(), ServerError> {
        let effects = self.engine.handle(input)?;
        self.apply_effects(effects).await;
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
        let effects = self.engine.handle(EngineInput::HumanMessage {
            mentions: resolved_mentions,
        })?;
        self.apply_effects(effects).await;
        Ok(message)
    }

    fn on_relay_turn_status(&mut self, payload: TurnStatusPayload) -> Result<(), ServerError> {
        if !self.is_active_turn(payload.turn_run_id) {
            return Err(OrchestratorError::TurnMismatch(payload.turn_run_id).into());
        }
        if let Some(active) = &mut self.active_turn {
            active.status = TurnRunStatus::Streaming;
        }
        self.renew_turn_lease();
        self.emit(WsEvent::TurnStatus(payload));
        Ok(())
    }

    fn on_relay_turn_delta(&mut self, payload: TurnDeltaPayload) -> Result<(), ServerError> {
        if !self.is_active_turn(payload.turn_run_id) {
            return Err(OrchestratorError::TurnMismatch(payload.turn_run_id).into());
        }
        if let Some(active) = &mut self.active_turn {
            active.status = TurnRunStatus::Streaming;
        }
        self.renew_turn_lease();
        self.emit(WsEvent::TurnDelta(payload));
        Ok(())
    }

    async fn on_complete_turn(
        &mut self,
        payload: TurnDonePayload,
    ) -> Result<RoomMessage, ServerError> {
        if !self.is_active_turn(payload.turn_run_id) {
            return Err(OrchestratorError::TurnMismatch(payload.turn_run_id).into());
        }
        if let Some(mut turn) = self.active_turn.clone() {
            turn.status = TurnRunStatus::Done;
            turn.ended_at = Some(Utc::now());
            self.repo.save_turn_run(&turn).await?;
        }
        let resolved_mentions =
            merge_mentions(&payload.content, payload.mentions, &self.participants);
        let message = self
            .append_message(AppendMessageInput {
                sender_participant_id: Some(payload.participant_id),
                kind: MessageKind::Chat,
                content: payload.content,
                attachments: Vec::new(),
                referenced_files: payload.referenced_files,
                mentions: resolved_mentions.clone(),
                turn_run_id: Some(payload.turn_run_id),
            })
            .await?;
        self.last_seen_seq_by_agent
            .insert(payload.participant_id, message.seq);
        self.active_turn = None;
        self.clear_turn_deadlines();

        let effects = self.engine.handle(EngineInput::TurnCompleted {
            turn_run_id: payload.turn_run_id,
            mentions: resolved_mentions,
        })?;
        self.apply_effects(effects).await;
        Ok(message)
    }

    async fn on_fail_turn(&mut self, payload: &TurnFailedPayload) -> Result<(), ServerError> {
        let effects = self.engine.handle(EngineInput::TurnFailed {
            turn_run_id: payload.turn_run_id,
            reason: payload.reason,
        })?;
        if let Some(mut turn) = self.active_turn.take() {
            self.clear_turn_deadlines();
            turn.status = TurnRunStatus::Failed;
            turn.abort_reason = Some(payload.reason);
            turn.ended_at = Some(Utc::now());
            if let Err(err) = self.repo.save_turn_run(&turn).await {
                warn!(error = %err, "failed to persist failed turn run");
            }
        }
        warn!(
            turn_run_id = %payload.turn_run_id,
            detail = %payload.detail,
            "agent turn failed; releasing floor"
        );
        self.apply_effects(effects).await;
        Ok(())
    }

    fn is_active_turn(&self, turn_run_id: TurnRunId) -> bool {
        self.active_turn
            .as_ref()
            .is_some_and(|turn| turn.id == turn_run_id)
    }
}
