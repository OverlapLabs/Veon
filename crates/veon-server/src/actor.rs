use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use tokio::sync::{RwLock, broadcast, mpsc, oneshot};
use tracing::{Instrument, info_span, warn};
use veon_protocol::{
    ContextPacket, DecisionAck, DecisionAckPayload, DecisionAckStatus, DecisionId, DecisionRecord,
    DecisionSyncPayload, DeviceId, EngineEffect, EngineInput, EngineParticipant, MessageId,
    MessageKind, ParticipantId, ParticipantKind, ParticipantStatus, ParticipantSummary, RoomEngine,
    RoomId, RoomMessage, RoomMode, RoomSnapshotPayload, RoomState, RoomStateChangedPayload,
    RoomSummary, SessionAttachMode, TurnAbortPayload, TurnDeltaPayload, TurnDonePayload,
    TurnFailedPayload, TurnRun, TurnRunId, TurnRunStatus, TurnStartPayload, TurnStatusPayload,
    UserId, WsEnvelope, WsEvent,
};

use crate::error::ServerError;

const ACTOR_MAILBOX_CAPACITY: usize = 256;
const ROOM_BROADCAST_CAPACITY: usize = 512;

type Reply<T> = oneshot::Sender<Result<T, ServerError>>;

pub enum RoomCommand {
    Snapshot {
        last_seq: Option<i64>,
        reply: Reply<RoomSnapshotPayload>,
    },
    UpsertParticipant {
        participant: ParticipantSummary,
        reply: Reply<ParticipantSummary>,
    },
    PublishContext {
        packet: ContextPacket,
        reply: Reply<ContextPacket>,
    },
    SendHumanMessage {
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
        reply: Reply<RoomMessage>,
    },
    StartAlignment {
        reply: Reply<()>,
    },
    ContinueAlignment {
        extra_turns: Option<u8>,
        reply: Reply<()>,
    },
    ManualStop {
        reply: Reply<()>,
    },
    RelayTurnStatus {
        payload: TurnStatusPayload,
        reply: Reply<()>,
    },
    RelayTurnDelta {
        payload: TurnDeltaPayload,
        reply: Reply<()>,
    },
    CompleteTurn {
        payload: TurnDonePayload,
        reply: Reply<RoomMessage>,
    },
    FailTurn {
        payload: TurnFailedPayload,
        reply: Reply<()>,
    },
    CreateDecision {
        author_user_id: UserId,
        content: String,
        reply: Reply<DecisionRecord>,
    },
    ReportDecisionAck {
        payload: DecisionAckPayload,
        reply: Reply<DecisionRecord>,
    },
    DeviceDisconnected {
        device_id: DeviceId,
    },
}

#[derive(Clone)]
pub struct RoomActorHandle {
    room_id: RoomId,
    tx: mpsc::Sender<RoomCommand>,
    events_tx: broadcast::Sender<WsEnvelope>,
}

impl RoomActorHandle {
    pub const fn room_id(&self) -> RoomId {
        self.room_id
    }

    pub fn subscribe(&self) -> broadcast::Receiver<WsEnvelope> {
        self.events_tx.subscribe()
    }

    async fn call<T>(&self, build: impl FnOnce(Reply<T>) -> RoomCommand) -> Result<T, ServerError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(build(reply_tx))
            .await
            .map_err(|_| ServerError::Internal("room actor mailbox closed".to_owned()))?;
        reply_rx
            .await
            .map_err(|_| ServerError::Internal("room actor dropped reply".to_owned()))?
    }

    pub async fn snapshot(
        &self,
        last_seq: Option<i64>,
    ) -> Result<RoomSnapshotPayload, ServerError> {
        self.call(|reply| RoomCommand::Snapshot { last_seq, reply })
            .await
    }

    pub async fn upsert_participant(
        &self,
        participant: ParticipantSummary,
    ) -> Result<ParticipantSummary, ServerError> {
        self.call(|reply| RoomCommand::UpsertParticipant { participant, reply })
            .await
    }

    pub async fn publish_context(
        &self,
        packet: ContextPacket,
    ) -> Result<ContextPacket, ServerError> {
        self.call(|reply| RoomCommand::PublishContext { packet, reply })
            .await
    }

    pub async fn send_human_message(
        &self,
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
    ) -> Result<RoomMessage, ServerError> {
        self.call(|reply| RoomCommand::SendHumanMessage {
            sender_participant_id,
            content,
            mentions,
            reply,
        })
        .await
    }

    pub async fn start_alignment(&self) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::StartAlignment { reply })
            .await
    }

    pub async fn continue_alignment(&self, extra_turns: Option<u8>) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::ContinueAlignment { extra_turns, reply })
            .await
    }

    pub async fn manual_stop(&self) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::ManualStop { reply }).await
    }

    pub async fn relay_turn_status(&self, payload: TurnStatusPayload) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::RelayTurnStatus { payload, reply })
            .await
    }

    pub async fn relay_turn_delta(&self, payload: TurnDeltaPayload) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::RelayTurnDelta { payload, reply })
            .await
    }

    pub async fn complete_turn(
        &self,
        payload: TurnDonePayload,
    ) -> Result<RoomMessage, ServerError> {
        self.call(|reply| RoomCommand::CompleteTurn { payload, reply })
            .await
    }

    pub async fn fail_turn(&self, payload: TurnFailedPayload) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::FailTurn { payload, reply })
            .await
    }

    pub async fn create_decision(
        &self,
        author_user_id: UserId,
        content: String,
    ) -> Result<DecisionRecord, ServerError> {
        self.call(|reply| RoomCommand::CreateDecision {
            author_user_id,
            content,
            reply,
        })
        .await
    }

    pub async fn report_decision_ack(
        &self,
        payload: DecisionAckPayload,
    ) -> Result<DecisionRecord, ServerError> {
        self.call(|reply| RoomCommand::ReportDecisionAck { payload, reply })
            .await
    }

    pub async fn device_disconnected(&self, device_id: DeviceId) {
        let _ = self
            .tx
            .send(RoomCommand::DeviceDisconnected { device_id })
            .await;
    }
}

struct RoomActor {
    summary: RoomSummary,
    engine: RoomEngine,
    next_seq: i64,
    participants: Vec<ParticipantSummary>,
    contexts: HashMap<ParticipantId, ContextPacket>,
    messages: Vec<RoomMessage>,
    active_turn: Option<TurnRun>,
    decisions: Vec<DecisionRecord>,
    last_seen_seq_by_agent: HashMap<ParticipantId, i64>,
    events_tx: broadcast::Sender<WsEnvelope>,
}

impl RoomActor {
    fn spawn(summary: RoomSummary) -> RoomActorHandle {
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

        RoomActorHandle {
            room_id,
            tx,
            events_tx,
        }
    }

    fn emit(&self, event: WsEvent) {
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
        let effects = self
            .engine
            .handle(EngineInput::UpsertParticipant(engine_participant))?;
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

    fn on_publish_context(&mut self, packet: ContextPacket) -> Result<ContextPacket, ServerError> {
        let participant_id = packet.participant_id;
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
        let message = self.append_message(
            Some(sender_participant_id),
            MessageKind::Chat,
            content,
            Vec::new(),
            mentions.clone(),
            None,
        );
        let effects = self.engine.handle(EngineInput::HumanMessage { mentions })?;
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
        let message = self.append_message(
            Some(payload.participant_id),
            MessageKind::Chat,
            payload.content,
            payload.referenced_files,
            payload.mentions.clone(),
            Some(payload.turn_run_id),
        );
        self.last_seen_seq_by_agent
            .insert(payload.participant_id, message.seq);
        self.active_turn = None;

        let effects = self.engine.handle(EngineInput::TurnCompleted {
            turn_run_id: payload.turn_run_id,
            mentions: payload.mentions,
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

    fn on_create_decision(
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

    fn on_report_decision_ack(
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

    fn on_device_disconnected(&mut self, device_id: DeviceId) {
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

    fn is_active_turn(&self, turn_run_id: TurnRunId) -> bool {
        self.active_turn
            .as_ref()
            .is_some_and(|turn| turn.id == turn_run_id)
    }

    fn append_message(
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

    fn apply_effects(&mut self, effects: Vec<EngineEffect>) {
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

#[derive(Clone, Default)]
pub struct RoomRegistry {
    rooms: Arc<RwLock<HashMap<RoomId, RoomActorHandle>>>,
}

impl RoomRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn create_room(
        &self,
        title: String,
        mode: RoomMode,
        default_turn_limit: u8,
        created_by: UserId,
    ) -> RoomActorHandle {
        let now = Utc::now();
        let summary = RoomSummary {
            id: RoomId::new(),
            title,
            mode,
            state: RoomState::Idle,
            default_turn_limit: default_turn_limit.max(1),
            created_by,
            created_at: now,
            updated_at: now,
        };
        let handle = RoomActor::spawn(summary);
        self.rooms
            .write()
            .await
            .insert(handle.room_id(), handle.clone());
        handle
    }

    pub async fn get_room(&self, room_id: RoomId) -> Option<RoomActorHandle> {
        self.rooms.read().await.get(&room_id).cloned()
    }

    pub async fn list_room_ids(&self) -> Vec<RoomId> {
        self.rooms.read().await.keys().copied().collect()
    }

    pub async fn device_disconnected(&self, device_id: DeviceId) {
        let handles: Vec<_> = self.rooms.read().await.values().cloned().collect();
        for handle in handles {
            handle.device_disconnected(device_id).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use veon_protocol::{
        AdapterCapabilityMode, AdapterKind, ContextPacketId, DEFAULT_TURN_LIMIT, TurnAbortReason,
    };

    use super::*;

    fn make_agent(
        room_id: RoomId,
        owner_user_id: UserId,
        device_id: DeviceId,
        name: &str,
        adapter: AdapterKind,
    ) -> ParticipantSummary {
        ParticipantSummary {
            id: ParticipantId::new(),
            room_id,
            kind: ParticipantKind::Agent,
            display_name: name.to_owned(),
            owner_user_id,
            device_id: Some(device_id),
            adapter_kind: Some(adapter),
            capability_mode: Some(AdapterCapabilityMode::Active),
            attach_mode: Some(SessionAttachMode::ContinueInPlace),
            local_session_ref: Some(format!("session-{name}")),
            role_tag: Some("backend".to_owned()),
            status: ParticipantStatus::Live,
            has_approved_context: false,
        }
    }

    fn make_context(
        room_id: RoomId,
        participant_id: ParticipantId,
        summary: &str,
    ) -> ContextPacket {
        ContextPacket {
            id: ContextPacketId::new(),
            room_id,
            participant_id,
            version: 1,
            summary: summary.to_owned(),
            goal: summary.to_owned(),
            findings: vec!["verified locally".to_owned()],
            contracts: vec!["GET /feed -> { total, next_cursor }".to_owned()],
            assumptions: vec!["client sends cursor".to_owned()],
            files: vec!["api/feed.ts".to_owned()],
            tool_name: "codex".to_owned(),
            branch_name: Some("main".to_owned()),
            approved_at: Utc::now(),
        }
    }

    #[tokio::test]
    async fn room_actor_runs_two_agent_alignment_and_syncs_decision() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let zhou = UserId::new();
        let handle = registry
            .create_room(
                "API Pagination".to_owned(),
                RoomMode::Ephemeral,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await;
        let room_id = handle.room_id();
        let mut rx = handle.subscribe();

        let agent_a = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        let agent_b = make_agent(
            room_id,
            zhou,
            DeviceId::new(),
            "Claude Code",
            AdapterKind::ClaudeCode,
        );
        handle.upsert_participant(agent_a.clone()).await?;
        handle.upsert_participant(agent_b.clone()).await?;
        handle
            .publish_context(make_context(
                room_id,
                agent_a.id,
                "Server switched to cursor",
            ))
            .await?;
        handle
            .publish_context(make_context(
                room_id,
                agent_b.id,
                "Client still sends page=2",
            ))
            .await?;

        handle.start_alignment().await?;

        // Locate TurnStart for agent A and confirm read_only + peer contexts.
        let mut first_turn_id = None;
        while let Ok(env) = rx.try_recv() {
            if let WsEvent::TurnStart(start) = env.event {
                assert!(start.read_only);
                assert_eq!(start.participant_id, agent_a.id);
                assert_eq!(start.round_index, 1);
                assert_eq!(start.round_limit, 2);
                assert_eq!(start.peer_contexts.len(), 2);
                first_turn_id = Some(start.turn_run_id);
            }
        }
        let first_turn_id =
            first_turn_id.ok_or_else(|| ServerError::Internal("missing TurnStart A".into()))?;

        handle
            .relay_turn_status(TurnStatusPayload {
                turn_run_id: first_turn_id,
                room_id,
                participant_id: agent_a.id,
                status_text: "Reading api/feed.ts".to_owned(),
                active_file: Some("api/feed.ts".to_owned()),
            })
            .await?;

        handle
            .complete_turn(TurnDonePayload {
                turn_run_id: first_turn_id,
                room_id,
                participant_id: agent_a.id,
                content: "Server expects cursor. @Claude Code what is sent?".to_owned(),
                referenced_files: vec!["api/feed.ts".to_owned()],
                mentions: vec![agent_b.id],
            })
            .await?;

        // Agent B should automatically receive TurnStart (2/2) containing Agent A's reply.
        let mut second_turn_id = None;
        while let Ok(env) = rx.try_recv() {
            if let WsEvent::TurnStart(start) = env.event {
                assert_eq!(start.participant_id, agent_b.id);
                assert_eq!(start.round_index, 2);
                assert!(
                    start
                        .unread_messages
                        .iter()
                        .any(|m| m.content.contains("Server expects cursor"))
                );
                second_turn_id = Some(start.turn_run_id);
            }
        }
        let second_turn_id =
            second_turn_id.ok_or_else(|| ServerError::Internal("missing TurnStart B".into()))?;

        handle
            .complete_turn(TurnDonePayload {
                turn_run_id: second_turn_id,
                room_id,
                participant_id: agent_b.id,
                content: "Client sends page=2; I can switch to next_cursor.".to_owned(),
                referenced_files: vec!["useFeed.ts".to_owned()],
                mentions: vec![],
            })
            .await?;

        let snapshot = handle.snapshot(None).await?;
        assert_eq!(snapshot.room.state, RoomState::AwaitingHuman);
        assert!(snapshot.active_turn.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn room_actor_syncs_decision_and_updates_acks() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let zhou = UserId::new();
        let handle = registry
            .create_room(
                "Decision Sync".to_owned(),
                RoomMode::Ephemeral,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await;
        let room_id = handle.room_id();
        let agent_a = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        let agent_b = make_agent(
            room_id,
            zhou,
            DeviceId::new(),
            "Claude Code",
            AdapterKind::ClaudeCode,
        );
        handle.upsert_participant(agent_a.clone()).await?;
        handle.upsert_participant(agent_b.clone()).await?;

        let decision = handle
            .create_decision(
                lin,
                "Keep total on page 1, use next_cursor afterwards.".to_owned(),
            )
            .await?;
        assert_eq!(decision.acks.len(), 2);
        assert!(
            decision
                .acks
                .iter()
                .all(|a| a.status == DecisionAckStatus::Pending)
        );

        let updated = handle
            .report_decision_ack(DecisionAckPayload {
                decision_id: decision.id,
                room_id,
                participant_id: agent_a.id,
                status: DecisionAckStatus::Delivered,
                detail: Some(".veon/rooms/decision.md".to_owned()),
            })
            .await?;
        assert!(updated.acks.iter().any(|a| {
            a.participant_id == agent_a.id && a.status == DecisionAckStatus::Delivered
        }));
        Ok(())
    }

    #[tokio::test]
    async fn human_interrupt_immediately_aborts_speaking_agent() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let handle = registry
            .create_room(
                "Interrupt Test".to_owned(),
                RoomMode::Ephemeral,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await;
        let room_id = handle.room_id();
        let human = ParticipantSummary {
            id: ParticipantId::new(),
            room_id,
            kind: ParticipantKind::Human,
            display_name: "Lin".to_owned(),
            owner_user_id: lin,
            device_id: None,
            adapter_kind: None,
            capability_mode: None,
            attach_mode: None,
            local_session_ref: None,
            role_tag: None,
            status: ParticipantStatus::Live,
            has_approved_context: false,
        };
        let agent = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        handle.upsert_participant(human.clone()).await?;
        handle.upsert_participant(agent.clone()).await?;

        let mut rx = handle.subscribe();
        handle.start_alignment().await?;
        handle
            .send_human_message(
                human.id,
                "Hold on, let's check prod logs first.".to_owned(),
                vec![],
            )
            .await?;

        let mut saw_abort = false;
        while let Ok(env) = rx.try_recv() {
            if let WsEvent::TurnAbort(abort) = env.event {
                assert_eq!(abort.reason, TurnAbortReason::HumanInterrupt);
                saw_abort = true;
            }
        }
        assert!(saw_abort);
        assert_eq!(
            handle.snapshot(None).await?.room.state,
            RoomState::AwaitingHuman
        );
        Ok(())
    }
}
