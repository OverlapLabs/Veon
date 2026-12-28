use chrono::Utc;
use tracing::warn;
use veon_protocol::{
    ActiveTurnSnapshot, ContextPacket, DeviceId, EngineEffect, EngineInput, EngineParticipant,
    MessageId, MessageKind, OrchestratorError, ParticipantId, ParticipantKind, ParticipantStatus,
    ParticipantSummary, QueuedAgentTurn, RoomMessage, RoomQueueUpdatedPayload, RoomState,
    RoomStateChangedPayload, TurnAbortReason, TurnRunId, UserId, WsEvent,
};

use crate::actor::command::AppendMessageInput;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActor {
    pub(super) fn sorted_active_turn_ids(&self) -> Vec<TurnRunId> {
        let mut ids: Vec<TurnRunId> = self.active_turns.keys().copied().collect();
        ids.sort();
        ids
    }

    pub(super) fn active_turn_snapshots(&self) -> Vec<ActiveTurnSnapshot> {
        let mut snapshots: Vec<ActiveTurnSnapshot> = self
            .active_turns
            .values()
            .map(|rt| ActiveTurnSnapshot {
                turn: rt.turn.clone(),
                status_text: rt.status_text.clone(),
                active_file: rt.active_file.clone(),
                activity_log: rt.activity_log.clone(),
                partial_content: rt.partial_content.clone(),
                trigger_seq: rt.trigger_seq,
            })
            .collect();
        snapshots.sort_by(|a, b| {
            a.turn
                .started_at
                .cmp(&b.turn.started_at)
                .then_with(|| a.turn.id.cmp(&b.turn.id))
        });
        snapshots
    }

    pub(super) fn queued_turn_snapshots(&self) -> Vec<QueuedAgentTurn> {
        self.engine
            .queued_turns()
            .into_iter()
            .map(|mut item| {
                item.trigger_seq = self.queued_trigger_seqs.get(&item.participant_id).copied();
                item
            })
            .collect()
    }

    pub(super) fn emit_queue_updated(&self) {
        self.emit(WsEvent::RoomQueueUpdated(RoomQueueUpdatedPayload {
            room_id: self.summary.id,
            active_turns: self.active_turn_snapshots(),
            queued_turns: self.queued_turn_snapshots(),
        }));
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

    pub(super) async fn on_upsert_participant(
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
        if self
            .summary
            .governance_policy
            .clear_detached_agent(&participant)
        {
            self.emit(WsEvent::RoomGovernanceUpdated(self.summary.clone()));
        }
        self.finish_engine_effects(effects, &prev_queue, &prev_active)
            .await;
        Ok(participant)
    }

    pub(super) async fn on_publish_context(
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
        let round_floor_seq = self
            .latest_reset_checkpoint()
            .map_or(0, |cp| cp.boundary_seq);
        let has_card_in_current_round = self.messages.iter().any(|m| {
            m.seq > round_floor_seq
                && m.kind == MessageKind::ContextCard
                && m.sender_participant_id == Some(participant_id)
        });
        if !has_card_in_current_round {
            self.append_message(AppendMessageInput {
                sender_participant_id: Some(participant_id),
                kind: MessageKind::ContextCard,
                content: packet.summary.clone(),
                attachments: Vec::new(),
                referenced_files: packet.files.clone(),
                mentions: Vec::new(),
                turn_run_id: None,
                reply_to_seq: None,
                turn_input_seq: None,
                decision_id: None,
            })
            .await?;
        }
        self.apply_effects(effects).await;
        Ok(packet)
    }

    pub(super) async fn append_message(
        &mut self,
        input: AppendMessageInput,
    ) -> Result<RoomMessage, ServerError> {
        let message = self.prepare_message(input);
        self.persist_and_emit_message(message).await
    }

    pub(super) fn prepare_message(&self, input: AppendMessageInput) -> RoomMessage {
        RoomMessage {
            id: MessageId::new(),
            room_id: self.summary.id,
            seq: self.next_seq,
            sender_participant_id: input.sender_participant_id,
            kind: input.kind,
            content: input.content,
            attachments: input.attachments,
            referenced_files: input.referenced_files,
            mentions: input.mentions,
            turn_run_id: input.turn_run_id,
            reply_to_seq: input.reply_to_seq,
            turn_input_seq: input.turn_input_seq,
            decision_id: input.decision_id,
            is_interrupted: false,
            abort_reason: None,
            created_at: Utc::now(),
        }
    }

    pub(super) async fn append_interrupted_draft(
        &mut self,
        sender_participant_id: ParticipantId,
        content: String,
        turn_run_id: TurnRunId,
        reply_to_seq: Option<i64>,
        reason: TurnAbortReason,
    ) -> Result<RoomMessage, ServerError> {
        let message = RoomMessage {
            id: MessageId::new(),
            room_id: self.summary.id,
            seq: self.next_seq,
            sender_participant_id: Some(sender_participant_id),
            kind: MessageKind::Chat,
            content,
            attachments: Vec::new(),
            referenced_files: Vec::new(),
            mentions: Vec::new(),
            turn_run_id: Some(turn_run_id),
            reply_to_seq,
            turn_input_seq: None,
            decision_id: None,
            is_interrupted: true,
            abort_reason: Some(reason),
            created_at: Utc::now(),
        };
        self.persist_and_emit_message(message).await
    }

    async fn persist_and_emit_message(
        &mut self,
        message: RoomMessage,
    ) -> Result<RoomMessage, ServerError> {
        self.repo.append_message(&message).await?;
        self.publish_message(&message);
        Ok(message)
    }

    pub(super) fn publish_message(&mut self, message: &RoomMessage) {
        self.next_seq = message.seq.saturating_add(1);
        self.messages.push(message.clone());
        self.summary.updated_at = message.created_at;
        self.emit(WsEvent::MessageCreated(message.clone()));
    }

    pub(super) async fn on_device_connected(&mut self, user_id: UserId, device_id: DeviceId) {
        let mut changed = Vec::new();
        for p in &mut self.participants {
            if p.kind == ParticipantKind::Agent
                && p.owner_user_id == user_id
                && p.device_id == Some(device_id)
                && p.status == ParticipantStatus::Offline
            {
                p.status = ParticipantStatus::Live;
                changed.push(p.clone());
            }
        }
        for p in changed {
            if let Err(err) = self.repo.upsert_participant(&p).await {
                warn!(error = %err, participant_id = %p.id, "failed to persist reconnected participant");
            }
            let _ = self
                .dispatch_engine_input(EngineInput::SetParticipantStatus {
                    participant_id: p.id,
                    status: ParticipantStatus::Live,
                })
                .await;
            self.emit(WsEvent::ParticipantUpdated(p));
        }
    }

    pub(super) async fn on_device_disconnected(&mut self, device_id: DeviceId) {
        let mut changed_participants = Vec::new();
        for p in &mut self.participants {
            if p.device_id == Some(device_id) && p.status == ParticipantStatus::Live {
                p.status = ParticipantStatus::Offline;
                changed_participants.push(p.clone());
            }
        }
        for p in changed_participants {
            if let Err(err) = self.repo.upsert_participant(&p).await {
                warn!(error = %err, participant_id = %p.id, "failed to persist offline participant");
            }
            self.emit(WsEvent::ParticipantUpdated(p));
        }
        let _ = self
            .dispatch_engine_input(EngineInput::DeviceDisconnected { device_id })
            .await;
    }

    pub(super) async fn apply_effects(&mut self, effects: Vec<EngineEffect>) {
        for effect in effects {
            match effect {
                EngineEffect::StateChanged { state } => {
                    self.summary.state = state;
                    self.summary.updated_at = Utc::now();
                    if let Err(err) = self.repo.save_room(&self.summary).await {
                        warn!(error = %err, "failed to persist room state change");
                    }
                    self.emit(WsEvent::RoomStateChanged(RoomStateChangedPayload {
                        room_id: self.summary.id,
                        state,
                    }));
                }
                EngineEffect::AbortTurn {
                    turn_run_id,
                    participant_id,
                    reason,
                    ..
                } => {
                    self.on_abort_turn_effect(turn_run_id, participant_id, reason)
                        .await;
                }
                EngineEffect::GrantFloor {
                    turn_run_id,
                    participant_id,
                    device_id,
                    round_index,
                    round_limit,
                } => {
                    self.on_grant_floor(
                        turn_run_id,
                        participant_id,
                        device_id,
                        round_index,
                        round_limit,
                    )
                    .await;
                }
            }
        }
    }
}
