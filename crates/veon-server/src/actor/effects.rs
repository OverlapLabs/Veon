use chrono::Utc;
use veon_protocol::{
    DecisionAck, DecisionAckPayload, DecisionAckStatus, DecisionId, DecisionRecord,
    DecisionSyncPayload, DeviceId, EngineEffect, EngineInput, MessageId, MessageKind,
    ParticipantId, ParticipantKind, ParticipantStatus, RoomMessage, RoomStateChangedPayload,
    SessionAttachMode, TurnAbortPayload, TurnRun, TurnRunId, TurnRunStatus, TurnStartPayload,
    UserId, WsEvent,
};

use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActor {
    pub(super) fn on_create_decision(
        &mut self,
        author_user_id: UserId,
        content: &str,
    ) -> Result<DecisionRecord, ServerError> {
        if content.trim().is_empty() {
            return Err(ServerError::InvalidPayload(
                "decision content cannot be empty".to_owned(),
            ));
        }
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
            created_at: now,
            acks,
        };
        self.decisions.push(record.clone());

        let author_participant = self
            .participants
            .iter()
            .find(|p| p.kind == ParticipantKind::Human && p.owner_user_id == author_user_id)
            .map(|p| p.id);
        self.append_message(
            author_participant,
            MessageKind::Decision,
            content.to_owned(),
            Vec::new(),
            Vec::new(),
            None,
        );
        self.emit(WsEvent::DecisionUpdated(record.clone()));

        for agent in target_agents {
            self.emit(WsEvent::DecisionSync(DecisionSyncPayload {
                decision_id,
                room_id: self.summary.id,
                participant_id: agent.id,
                local_session_ref: agent.local_session_ref,
                attach_mode: agent.attach_mode.unwrap_or_default(),
                content: content.to_owned(),
            }));
        }

        Ok(record)
    }

    pub(super) fn on_report_decision_ack(
        &mut self,
        payload: DecisionAckPayload,
    ) -> Result<DecisionRecord, ServerError> {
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
        let now = Utc::now();
        if let Some(ack) = record
            .acks
            .iter_mut()
            .find(|a| a.participant_id == payload.participant_id)
        {
            ack.status = payload.status;
            ack.detail = payload.detail;
            ack.updated_at = now;
        } else {
            record.acks.push(DecisionAck {
                participant_id: payload.participant_id,
                status: payload.status,
                detail: payload.detail,
                updated_at: now,
            });
        }
        let updated = record.clone();
        self.emit(WsEvent::DecisionUpdated(updated.clone()));
        Ok(updated)
    }

    pub(super) fn append_message(
        &mut self,
        sender_participant_id: Option<ParticipantId>,
        kind: MessageKind,
        content: String,
        referenced_files: Vec<String>,
        mentions: Vec<ParticipantId>,
        turn_run_id: Option<TurnRunId>,
    ) -> RoomMessage {
        let seq = self.next_seq;
        self.next_seq += 1;
        let message = RoomMessage {
            id: MessageId::new(),
            room_id: self.summary.id,
            seq,
            sender_participant_id,
            kind,
            content,
            referenced_files,
            mentions,
            turn_run_id,
            created_at: Utc::now(),
        };
        self.messages.push(message.clone());
        self.summary.updated_at = message.created_at;
        self.emit(WsEvent::MessageCreated(message.clone()));
        message
    }

    pub(super) fn on_device_connected(&mut self, user_id: UserId, device_id: DeviceId) {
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
            if let Ok(effects) = self.engine.handle(EngineInput::SetParticipantStatus {
                participant_id: p.id,
                status: ParticipantStatus::Live,
            }) {
                self.apply_effects(effects);
            }
            self.emit(WsEvent::ParticipantUpdated(p));
        }
    }

    pub(super) fn on_device_disconnected(&mut self, device_id: DeviceId) {
        let mut changed_participants = Vec::new();
        for p in &mut self.participants {
            if p.device_id == Some(device_id) && p.status == ParticipantStatus::Live {
                p.status = ParticipantStatus::Offline;
                changed_participants.push(p.clone());
            }
        }
        for p in changed_participants {
            self.emit(WsEvent::ParticipantUpdated(p));
        }
        if let Ok(effects) = self
            .engine
            .handle(EngineInput::DeviceDisconnected { device_id })
        {
            self.apply_effects(effects);
        }
    }

    pub(super) fn apply_effects(&mut self, effects: Vec<EngineEffect>) {
        for effect in effects {
            match effect {
                EngineEffect::StateChanged { state } => {
                    self.summary.state = state;
                    self.summary.updated_at = Utc::now();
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
                    self.active_turn = None;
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
                    let now = Utc::now();
                    self.active_turn = Some(TurnRun {
                        id: turn_run_id,
                        room_id: self.summary.id,
                        participant_id,
                        device_id,
                        round_index,
                        round_limit,
                        status: TurnRunStatus::Queued,
                        abort_reason: None,
                        started_at: now,
                        ended_at: None,
                    });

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
                        .collect();
                    let participant = self.participants.iter().find(|p| p.id == participant_id);
                    let local_session_ref = participant.and_then(|p| p.local_session_ref.clone());
                    let attach_mode = participant
                        .and_then(|p| p.attach_mode)
                        .unwrap_or(SessionAttachMode::ContinueInPlace);
                    let mut peer_contexts: Vec<_> = self.contexts.values().cloned().collect();
                    peer_contexts.sort_by_key(|c| c.approved_at);

                    self.emit(WsEvent::TurnStart(TurnStartPayload {
                        turn_run_id,
                        room_id: self.summary.id,
                        participant_id,
                        local_session_ref,
                        attach_mode,
                        round_index,
                        round_limit,
                        peer_contexts,
                        unread_messages,
                        read_only: true,
                    }));
                }
            }
        }
    }
}
