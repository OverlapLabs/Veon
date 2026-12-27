use chrono::Utc;
use tracing::warn;
use veon_protocol::{
    DeviceId, EngineEffect, EngineInput, MessageId, MessageKind, ParticipantId, ParticipantKind,
    ParticipantStatus, RoomMessage, RoomStateChangedPayload, TurnAbortReason, TurnRunId, UserId,
    WsEvent,
};

use crate::actor::command::AppendMessageInput;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActor {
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
