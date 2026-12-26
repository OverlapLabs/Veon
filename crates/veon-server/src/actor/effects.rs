use chrono::Utc;
use tracing::warn;
use veon_protocol::{
    DecisionAck, DecisionAckPayload, DecisionAckStatus, DecisionId, DecisionRecord,
    DecisionSyncPayload, DeviceId, EngineEffect, EngineInput, MessageId, MessageKind,
    OrchestratorError, ParticipantId, ParticipantKind, ParticipantStatus, RoomMessage, RoomState,
    RoomStateChangedPayload, SessionAttachMode, TurnAbortPayload, TurnRun, TurnRunId,
    TurnRunStatus, TurnStartPayload, UserId, WsEvent,
};

use crate::actor::command::{AppendMessageInput, strip_attachment_data};
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActor {
    pub(super) async fn on_create_decision(
        &mut self,
        author_user_id: UserId,
        content: &str,
        source_message_ids: &[MessageId],
    ) -> Result<DecisionRecord, ServerError> {
        if content.trim().is_empty() {
            return Err(ServerError::InvalidPayload(
                "decision content cannot be empty".to_owned(),
            ));
        }
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let handoff = self.build_decision_handoff_context(source_message_ids)?;
        let now = Utc::now();
        let decision_id = DecisionId::new();
        let target_agents: Vec<_> = self
            .participants
            .iter()
            .filter(|p| p.kind == ParticipantKind::Agent && p.status == ParticipantStatus::Live)
            .cloned()
            .collect();

        let acks = target_agents
            .iter()
            .map(|agent| DecisionAck {
                participant_id: agent.id,
                status: DecisionAckStatus::Pending,
                detail: None,
                updated_at: now,
            })
            .collect();

        let record = DecisionRecord {
            id: decision_id,
            room_id: self.summary.id,
            author_user_id,
            content: content.to_owned(),
            source_message_ids: handoff.source_message_ids.clone(),
            selected_proposals: handoff.selected_proposals.clone(),
            discussion_summary: handoff.discussion_summary.clone(),
            agent_conclusions: handoff.agent_conclusions.clone(),
            referenced_files: handoff.referenced_files.clone(),
            created_at: now,
            acks,
        };
        self.repo.save_decision(&record).await?;
        self.decisions.push(record.clone());

        let author_participant = self
            .participants
            .iter()
            .find(|p| p.kind == ParticipantKind::Human && p.owner_user_id == author_user_id)
            .map(|p| p.id);
        self.append_message(AppendMessageInput {
            sender_participant_id: author_participant,
            kind: MessageKind::Decision,
            content: content.to_owned(),
            attachments: Vec::new(),
            referenced_files: Vec::new(),
            mentions: Vec::new(),
            turn_run_id: None,
        })
        .await?;
        self.emit(WsEvent::DecisionUpdated(record.clone()));

        for agent in target_agents {
            self.emit(WsEvent::DecisionSync(DecisionSyncPayload {
                decision_id,
                room_id: self.summary.id,
                participant_id: agent.id,
                local_session_ref: agent.local_session_ref,
                attach_mode: agent.attach_mode.unwrap_or_default(),
                content: content.to_owned(),
                source_message_ids: handoff.source_message_ids.clone(),
                selected_proposals: handoff.selected_proposals.clone(),
                discussion_summary: handoff.discussion_summary.clone(),
                agent_conclusions: handoff.agent_conclusions.clone(),
                referenced_files: handoff.referenced_files.clone(),
                runtime_session_ref: None,
                adapter_kind: agent.adapter_kind,
            }));
        }

        Ok(record)
    }

    pub(super) async fn on_report_decision_ack(
        &mut self,
        payload: DecisionAckPayload,
    ) -> Result<DecisionRecord, ServerError> {
        if !self.decisions.iter().any(|d| d.id == payload.decision_id) {
            return Err(ServerError::NotFound(format!(
                "decision {} not found",
                payload.decision_id
            )));
        }
        let ack = DecisionAck {
            participant_id: payload.participant_id,
            status: payload.status,
            detail: payload.detail,
            updated_at: Utc::now(),
        };
        self.repo
            .update_decision_ack(self.summary.id, payload.decision_id, &ack)
            .await?;

        let Some(record) = self
            .decisions
            .iter_mut()
            .find(|d| d.id == payload.decision_id)
        else {
            return Err(ServerError::NotFound(format!(
                "decision {} not found",
                payload.decision_id
            )));
        };
        if let Some(existing) = record
            .acks
            .iter_mut()
            .find(|a| a.participant_id == ack.participant_id)
        {
            *existing = ack;
        } else {
            record.acks.push(ack);
        }
        let updated = record.clone();
        self.emit(WsEvent::DecisionUpdated(updated.clone()));
        Ok(updated)
    }

    pub(super) async fn append_message(
        &mut self,
        input: AppendMessageInput,
    ) -> Result<RoomMessage, ServerError> {
        let seq = self.next_seq;
        let message = RoomMessage {
            id: MessageId::new(),
            room_id: self.summary.id,
            seq,
            sender_participant_id: input.sender_participant_id,
            kind: input.kind,
            content: input.content,
            attachments: input.attachments,
            referenced_files: input.referenced_files,
            mentions: input.mentions,
            turn_run_id: input.turn_run_id,
            created_at: Utc::now(),
        };
        self.repo.append_message(&message).await?;
        self.next_seq = seq.saturating_add(1);
        self.messages.push(message.clone());
        self.summary.updated_at = message.created_at;
        self.emit(WsEvent::MessageCreated(message.clone()));
        Ok(message)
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
            if let Ok(effects) = self.engine.handle(EngineInput::SetParticipantStatus {
                participant_id: p.id,
                status: ParticipantStatus::Live,
            }) {
                self.apply_effects(effects).await;
            }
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
        if let Ok(effects) = self
            .engine
            .handle(EngineInput::DeviceDisconnected { device_id })
        {
            self.apply_effects(effects).await;
        }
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
                    if let Some(mut turn) = self.active_turn.take() {
                        self.clear_turn_deadlines();
                        turn.status = TurnRunStatus::Aborted;
                        turn.abort_reason = Some(reason);
                        turn.ended_at = Some(Utc::now());
                        if let Err(err) = self.repo.save_turn_run(&turn).await {
                            warn!(error = %err, %turn_run_id, "failed to persist aborted turn run");
                        }
                    }
                    self.emit(WsEvent::TurnAbort(TurnAbortPayload {
                        turn_run_id,
                        room_id: self.summary.id,
                        participant_id,
                        reason,
                    }));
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

    async fn on_grant_floor(
        &mut self,
        turn_run_id: TurnRunId,
        participant_id: ParticipantId,
        device_id: DeviceId,
        round_index: u8,
        round_limit: u8,
    ) {
        let turn = TurnRun {
            id: turn_run_id,
            room_id: self.summary.id,
            participant_id,
            device_id,
            round_index,
            round_limit,
            status: TurnRunStatus::Queued,
            abort_reason: None,
            started_at: Utc::now(),
            ended_at: None,
        };
        if let Err(err) = self.repo.save_turn_run(&turn).await {
            warn!(error = %err, %turn_run_id, "failed to persist queued turn run");
        }
        self.active_turn = Some(turn);
        self.arm_turn_deadlines();

        let last_seen = self
            .last_seen_seq_by_agent
            .get(&participant_id)
            .copied()
            .unwrap_or(0);
        let unread_messages = self
            .messages
            .iter()
            .filter(|m| m.seq > last_seen)
            .cloned()
            .map(strip_attachment_data)
            .collect();
        let participant = self.participants.iter().find(|p| p.id == participant_id);
        let local_session_ref = participant.and_then(|p| p.local_session_ref.clone());
        let attach_mode = participant
            .and_then(|p| p.attach_mode)
            .unwrap_or(SessionAttachMode::ContinueInPlace);
        let model = participant.and_then(|p| p.model.clone());
        let reasoning_effort = participant.and_then(|p| p.reasoning_effort.clone());
        let mut peer_contexts: Vec<_> = self.contexts.values().cloned().collect();
        peer_contexts.sort_by_key(|c| c.approved_at);

        self.emit(WsEvent::TurnStart(TurnStartPayload {
            turn_run_id,
            room_id: self.summary.id,
            participant_id,
            local_session_ref,
            attach_mode,
            model,
            reasoning_effort,
            round_index,
            round_limit,
            peer_contexts,
            unread_messages,
            read_only: true,
        }));
    }
}
