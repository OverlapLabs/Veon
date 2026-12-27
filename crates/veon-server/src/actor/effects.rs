use chrono::Utc;
use tracing::warn;
use veon_protocol::{
    CheckpointKind, DecisionAck, DecisionAckPayload, DecisionAckStatus, DecisionId, DecisionRecord,
    DecisionSyncPayload, DeviceId, EngineEffect, EngineInput, MessageId, MessageKind,
    OrchestratorError, ParticipantId, ParticipantKind, ParticipantStatus, RoomMessage, RoomState,
    RoomStateChangedPayload, TurnAbortReason, TurnRunId, UserId, WsEvent,
};

use crate::actor::command::AppendMessageInput;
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
        let checkpoint = self
            .create_checkpoint(
                CheckpointKind::Decision,
                "Decision confirmed".to_owned(),
                content.trim().to_owned(),
                handoff.source_message_ids.clone(),
            )
            .await?;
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
            title: content.lines().next().unwrap_or("").trim().to_owned(),
            content: content.to_owned(),
            decision_kind: veon_protocol::DecisionKind::default(),
            source_message_ids: handoff.source_message_ids.clone(),
            selected_proposals: handoff.selected_proposals.clone(),
            discussion_summary: handoff.discussion_summary.clone(),
            agent_conclusions: handoff.agent_conclusions.clone(),
            referenced_files: handoff.referenced_files.clone(),
            version: 1,
            status: veon_protocol::DecisionStatus::Confirmed,
            rejected_options: Vec::new(),
            agent_actions: Vec::new(),
            source_checkpoint_id: Some(checkpoint.id),
            evidence_refs: Vec::new(),
            evidences: Vec::new(),
            ai_provenance: None,
            supersedes_decision_id: None,
            required_approver_user_ids: Vec::new(),
            approved_by_user_ids: vec![author_user_id],
            confirmed_by_user_id: Some(author_user_id),
            confirmed_at: Some(now),
            emergency_override: false,
            emergency_reason: None,
            verification_status: veon_protocol::VerificationStatus::Unknown,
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
            reply_to_seq: None,
        })
        .await?;
        self.emit(WsEvent::DecisionUpdated(record.clone()));

        for agent in target_agents {
            self.emit(WsEvent::DecisionSync(decision_sync_payload(
                &record, &agent,
            )));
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
        let message = RoomMessage {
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
            is_interrupted: false,
            abort_reason: None,
            created_at: Utc::now(),
        };
        self.persist_and_emit_message(message).await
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
        self.next_seq = message.seq.saturating_add(1);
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

fn decision_sync_payload(
    record: &DecisionRecord,
    agent: &veon_protocol::ParticipantSummary,
) -> DecisionSyncPayload {
    DecisionSyncPayload {
        decision_id: record.id,
        room_id: record.room_id,
        participant_id: agent.id,
        local_session_ref: agent.local_session_ref.clone(),
        attach_mode: agent.attach_mode.unwrap_or_default(),
        title: record.title.clone(),
        content: record.content.clone(),
        source_message_ids: record.source_message_ids.clone(),
        selected_proposals: record.selected_proposals.clone(),
        discussion_summary: record.discussion_summary.clone(),
        agent_conclusions: record.agent_conclusions.clone(),
        referenced_files: record.referenced_files.clone(),
        runtime_session_ref: None,
        adapter_kind: agent.adapter_kind,
        version: record.version,
        status: record.status,
        rejected_options: record.rejected_options.clone(),
        agent_actions: record.agent_actions.clone(),
        source_checkpoint_id: record.source_checkpoint_id,
        active_decisions: Vec::new(),
    }
}
