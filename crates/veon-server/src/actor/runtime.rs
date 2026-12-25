use std::collections::HashMap;

use tokio::sync::{broadcast, mpsc};
use tracing::{Instrument, info_span, warn};
use veon_protocol::{
    ContextPacket, DecisionRecord, EngineInput, EngineParticipant, MessageKind, ParticipantId,
    ParticipantStatus, ParticipantSummary, RoomEngine, RoomMessage, RoomSnapshotPayload,
    RoomSummary, TurnDeltaPayload, TurnDonePayload, TurnFailedPayload, TurnRun, TurnRunId,
    TurnRunStatus, TurnStatusPayload, WsEnvelope, WsEvent,
};

use crate::actor::command::RoomCommand;
use crate::actor::handle::RoomActorHandle;
use crate::actor::mentions::resolve_agent_mentions;
use crate::error::ServerError;

const ACTOR_MAILBOX_CAPACITY: usize = 256;
const ROOM_BROADCAST_CAPACITY: usize = 512;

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
}

impl RoomActor {
    pub(crate) fn spawn(summary: RoomSummary) -> RoomActorHandle {
        let room_id = summary.id;
        let engine = RoomEngine::new(room_id, summary.default_turn_limit);
        let (tx, mut rx) = mpsc::channel(ACTOR_MAILBOX_CAPACITY);
        let (events_tx, _) = broadcast::channel(ROOM_BROADCAST_CAPACITY);

        let mut actor = Self {
            summary,
            engine,
            next_seq: 1,
            participants: Vec::new(),
            contexts: HashMap::new(),
            messages: Vec::new(),
            active_turn: None,
            decisions: Vec::new(),
            last_seen_seq_by_agent: HashMap::new(),
            events_tx: events_tx.clone(),
        };

        let span = info_span!("room_actor", %room_id);
        tokio::spawn(
            async move {
                while let Some(cmd) = rx.recv().await {
                    actor.handle_command(cmd);
                }
            }
            .instrument(span),
        );

        RoomActorHandle::new(room_id, tx, events_tx)
    }

    pub(super) fn emit(&self, event: WsEvent) {
        let _ = self.events_tx.send(WsEnvelope::new(event));
    }

    fn handle_command(&mut self, cmd: RoomCommand) {
        match cmd {
            RoomCommand::Snapshot { last_seq, reply } => {
                let _ = reply.send(Ok(self.build_snapshot(last_seq)));
            }
            RoomCommand::UpsertParticipant { participant, reply } => {
                let _ = reply.send(self.on_upsert_participant(participant));
            }
            RoomCommand::PublishContext { packet, reply } => {
                let _ = reply.send(self.on_publish_context(packet));
            }
            RoomCommand::SendHumanMessage {
                sender_participant_id,
                content,
                mentions,
                reply,
            } => {
                let _ = reply.send(self.on_send_human_message(
                    sender_participant_id,
                    content,
                    mentions,
                ));
            }
            RoomCommand::StartAlignment { reply } => {
                let _ = reply.send(self.run_engine_unit(EngineInput::StartAlignment));
            }
            RoomCommand::ContinueAlignment { extra_turns, reply } => {
                let _ = reply
                    .send(self.run_engine_unit(EngineInput::ContinueAlignment { extra_turns }));
            }
            RoomCommand::ManualStop { reply } => {
                let _ = reply.send(self.run_engine_unit(EngineInput::ManualStop));
            }
            RoomCommand::RelayTurnStatus { payload, reply } => {
                let _ = reply.send(self.on_relay_turn_status(payload));
            }
            RoomCommand::RelayTurnDelta { payload, reply } => {
                let _ = reply.send(self.on_relay_turn_delta(payload));
            }
            RoomCommand::CompleteTurn { payload, reply } => {
                let _ = reply.send(self.on_complete_turn(payload));
            }
            RoomCommand::FailTurn { payload, reply } => {
                let _ = reply.send(self.on_fail_turn(&payload));
            }
            RoomCommand::CreateDecision {
                author_user_id,
                content,
                reply,
            } => {
                let _ = reply.send(self.on_create_decision(author_user_id, &content));
            }
            RoomCommand::ReportDecisionAck { payload, reply } => {
                let _ = reply.send(self.on_report_decision_ack(payload));
            }
            RoomCommand::DeviceConnected { user_id, device_id } => {
                self.on_device_connected(user_id, device_id);
            }
            RoomCommand::DeviceDisconnected { device_id } => {
                self.on_device_disconnected(device_id);
            }
        }
    }

    fn build_snapshot(&self, last_seq: Option<i64>) -> RoomSnapshotPayload {
        let messages = match last_seq {
            Some(cursor) => self
                .messages
                .iter()
                .filter(|m| m.seq > cursor)
                .cloned()
                .collect(),
            None => self.messages.clone(),
        };
        let mut contexts: Vec<_> = self.contexts.values().cloned().collect();
        contexts.sort_by_key(|c| c.approved_at);
        RoomSnapshotPayload {
            room: self.summary.clone(),
            participants: self.participants.clone(),
            contexts,
            messages,
            active_turn: self.active_turn.clone(),
            decisions: self.decisions.clone(),
        }
    }

    fn run_engine_unit(&mut self, input: EngineInput) -> Result<(), ServerError> {
        let effects = self.engine.handle(input)?;
        self.apply_effects(effects);
        Ok(())
    }

    fn on_upsert_participant(
        &mut self,
        participant: ParticipantSummary,
    ) -> Result<ParticipantSummary, ServerError> {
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
        self.apply_effects(effects);
        Ok(participant)
    }

    fn on_publish_context(
        &mut self,
        mut packet: ContextPacket,
    ) -> Result<ContextPacket, ServerError> {
        let participant_id = packet.participant_id;
        if !self.participants.iter().any(|p| p.id == participant_id) {
            return Err(ServerError::NotFound(format!(
                "participant {participant_id} not found"
            )));
        }
        let next_version = self
            .contexts
            .get(&participant_id)
            .map_or(1, |prev| prev.version.saturating_add(1));
        if packet.version < next_version {
            packet.version = next_version;
        }
        let effects = self
            .engine
            .handle(EngineInput::MarkContextApproved { participant_id })?;
        let updated_participant = self
            .participants
            .iter_mut()
            .find(|p| p.id == participant_id)
            .map(|p| {
                p.has_approved_context = true;
                p.clone()
            });
        if let Some(p) = updated_participant {
            self.emit(WsEvent::ParticipantUpdated(p));
        }
        self.contexts.insert(participant_id, packet.clone());
        self.emit(WsEvent::ContextPublished(packet.clone()));
        self.append_message(
            Some(participant_id),
            MessageKind::ContextCard,
            packet.summary.clone(),
            packet.files.clone(),
            Vec::new(),
            None,
        );
        self.apply_effects(effects);
        Ok(packet)
    }

    fn on_send_human_message(
        &mut self,
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
    ) -> Result<RoomMessage, ServerError> {
        if content.trim().is_empty() {
            return Err(ServerError::InvalidPayload(
                "message content cannot be empty".to_owned(),
            ));
        }
        let resolved_mentions = if mentions.is_empty() {
            resolve_agent_mentions(&content, &self.participants)
        } else {
            mentions
        };
        let message = self.append_message(
            Some(sender_participant_id),
            MessageKind::Chat,
            content,
            Vec::new(),
            resolved_mentions.clone(),
            None,
        );
        let effects = self.engine.handle(EngineInput::HumanMessage {
            mentions: resolved_mentions,
        })?;
        self.apply_effects(effects);
        Ok(message)
    }

    fn on_relay_turn_status(&mut self, payload: TurnStatusPayload) -> Result<(), ServerError> {
        if !self.is_active_turn(payload.turn_run_id) {
            return Err(ServerError::Orchestrator(
                veon_protocol::OrchestratorError::TurnMismatch(payload.turn_run_id),
            ));
        }
        if let Some(active) = &mut self.active_turn {
            active.status = TurnRunStatus::Streaming;
        }
        self.emit(WsEvent::TurnStatus(payload));
        Ok(())
    }

    fn on_relay_turn_delta(&mut self, payload: TurnDeltaPayload) -> Result<(), ServerError> {
        if !self.is_active_turn(payload.turn_run_id) {
            return Err(ServerError::Orchestrator(
                veon_protocol::OrchestratorError::TurnMismatch(payload.turn_run_id),
            ));
        }
        if let Some(active) = &mut self.active_turn {
            active.status = TurnRunStatus::Streaming;
        }
        self.emit(WsEvent::TurnDelta(payload));
        Ok(())
    }

    fn on_complete_turn(&mut self, payload: TurnDonePayload) -> Result<RoomMessage, ServerError> {
        if !self.is_active_turn(payload.turn_run_id) {
            return Err(ServerError::Orchestrator(
                veon_protocol::OrchestratorError::TurnMismatch(payload.turn_run_id),
            ));
        }
        let resolved_mentions = if payload.mentions.is_empty() {
            resolve_agent_mentions(&payload.content, &self.participants)
        } else {
            payload.mentions
        };
        let message = self.append_message(
            Some(payload.participant_id),
            MessageKind::Chat,
            payload.content,
            payload.referenced_files,
            resolved_mentions.clone(),
            Some(payload.turn_run_id),
        );
        self.last_seen_seq_by_agent
            .insert(payload.participant_id, message.seq);
        self.active_turn = None;

        let effects = self.engine.handle(EngineInput::TurnCompleted {
            turn_run_id: payload.turn_run_id,
            mentions: resolved_mentions,
        })?;
        self.apply_effects(effects);
        Ok(message)
    }

    fn on_fail_turn(&mut self, payload: &TurnFailedPayload) -> Result<(), ServerError> {
        let effects = self.engine.handle(EngineInput::TurnFailed {
            turn_run_id: payload.turn_run_id,
            reason: payload.reason,
        })?;
        self.active_turn = None;
        warn!(
            turn_run_id = %payload.turn_run_id,
            detail = %payload.detail,
            "agent turn failed; releasing floor"
        );
        self.apply_effects(effects);
        Ok(())
    }

    fn is_active_turn(&self, turn_run_id: TurnRunId) -> bool {
        self.active_turn
            .as_ref()
            .is_some_and(|turn| turn.id == turn_run_id)
    }
}
