use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::broadcast;
use veon_protocol::{
    ActiveTurnSnapshot, Checkpoint, ContextPacket, DecisionRecord, EngineInput, EvidenceRecord,
    MessageAttachment, MessageKind, OrchestratorError, ParticipantId, ParticipantSummary,
    QueuedAgentTurn, RoomEngine, RoomMessage, RoomQueueUpdatedPayload, RoomState, RoomSummary,
    TurnRunId, WsEnvelope, WsEvent, validate_message_attachments,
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
    pub(super) inherited_decisions: Vec<DecisionRecord>,
    pub(super) upstream_evidences: Vec<EvidenceRecord>,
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
                let _ = reply.send(
                    self.dispatch_alignment_input(EngineInput::StartAlignment)
                        .await,
                );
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
            other => self.handle_workflow_and_turn_command(other).await,
        }
    }

    async fn handle_workflow_and_turn_command(&mut self, cmd: RoomCommand) {
        match cmd {
            RoomCommand::LinkProject {
                project_id,
                work_item_id,
                reply,
            } => {
                let _ = reply.send(self.on_link_project(project_id, work_item_id).await);
            }
            RoomCommand::SetUpstreamContext {
                inherited_decisions,
                upstream_evidences,
                reply,
            } => {
                self.inherited_decisions = inherited_decisions;
                self.upstream_evidences = upstream_evidences;
                self.emit(WsEvent::RoomSnapshot(self.build_snapshot(None)));
                let _ = reply.send(Ok(()));
            }
            RoomCommand::CreateCheckpoint { request, reply } => {
                let res = self
                    .create_checkpoint_with_provenance(
                        request.kind,
                        request.title,
                        request.summary,
                        request.source_message_ids,
                        request.ai_provenance,
                    )
                    .await;
                let _ = reply.send(res);
            }
            RoomCommand::ResolveCheckpoint {
                checkpoint_id,
                reply,
            } => {
                let _ = reply.send(self.on_resolve_checkpoint(checkpoint_id).await);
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
            _ => {}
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

    pub(super) async fn finish_engine_effects(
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
