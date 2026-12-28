use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use tokio::sync::{broadcast, mpsc};
use tokio::time::Instant;
use tracing::{Instrument, info_span, warn};
use veon_protocol::{
    EngineInput, EngineParticipant, MessageKind, ParticipantKind, ParticipantStatus,
    ParticipantSummary, ProjectId, RoomEngine, RoomMode, RoomSnapshotPayload, RoomState,
    RoomStateChangedPayload, RoomSummary, TurnRunId, WorkItemId, WsEvent,
};

use crate::actor::command::{AppendMessageInput, SnapshotQuery};
use crate::actor::handle::RoomActorHandle;
use crate::actor::runtime::{ACTOR_MAILBOX_CAPACITY, ROOM_BROADCAST_CAPACITY, RoomActor};
use crate::error::ServerError;
use crate::repo::RoomRepository;

impl RoomActor {
    pub(crate) fn spawn(
        summary: RoomSummary,
        repo: Arc<dyn RoomRepository>,
        turn_lease: Duration,
    ) -> RoomActorHandle {
        Self::spawn_from_snapshot(
            RoomSnapshotPayload {
                room: summary,
                participants: Vec::new(),
                contexts: Vec::new(),
                messages: Vec::new(),
                reply_inbox: None,
                has_more_messages: false,
                earliest_seq: None,
                latest_seq: None,
                active_turn: None,
                active_turns: Vec::new(),
                queued_turns: Vec::new(),
                decisions: Vec::new(),
                checkpoints: Vec::new(),
                inherited_decisions: Vec::new(),
                upstream_evidences: Vec::new(),
                state_version: Some(1),
            },
            repo,
            turn_lease,
        )
    }

    pub(super) fn build_snapshot(&self, query: SnapshotQuery) -> RoomSnapshotPayload {
        let earliest_seq = self.messages.first().map(|m| m.seq);
        let latest_seq = self.messages.last().map(|m| m.seq);
        let mut messages = query.select_messages(&self.messages);
        let has_more_messages = match messages.first() {
            Some(first) => earliest_seq.is_some_and(|earliest| first.seq > earliest),
            None => query.limit == Some(0) && earliest_seq.is_some(),
        };
        if query.omit_attachment_data {
            for msg in &mut messages {
                for att in &mut msg.attachments {
                    att.data_base64.clear();
                }
            }
        }
        let mut contexts: Vec<_> = self
            .contexts
            .values()
            .filter(|c| {
                self.participants
                    .iter()
                    .any(|p| p.id == c.participant_id && p.status != ParticipantStatus::Detached)
            })
            .cloned()
            .collect();
        contexts.sort_by_key(|c| c.approved_at);
        let active_turns = self.active_turn_snapshots();
        let active_turn = active_turns.first().map(|a| a.turn.clone());
        RoomSnapshotPayload {
            room: self.summary.clone(),
            participants: self.participants.clone(),
            contexts,
            messages,
            reply_inbox: query
                .inbox_for
                .map(|id| super::replies::inbox(&self.messages, id)),
            has_more_messages,
            earliest_seq,
            latest_seq,
            active_turn,
            active_turns,
            queued_turns: self.queued_turn_snapshots(),
            decisions: self.decisions.clone(),
            checkpoints: self.checkpoints.clone(),
            inherited_decisions: self.inherited_decisions.clone(),
            upstream_evidences: self.upstream_evidences.clone(),
            state_version: Some(self.state_version),
        }
    }

    pub(super) async fn on_archive_room(&mut self) -> Result<RoomSummary, ServerError> {
        self.dispatch_engine_input(EngineInput::ArchiveRoom).await?;
        Ok(self.summary.clone())
    }

    pub(super) async fn on_unarchive_room(&mut self) -> Result<RoomSummary, ServerError> {
        if self.summary.state != RoomState::Archived && self.engine.state() != RoomState::Archived {
            return Ok(self.summary.clone());
        }

        let mut next_engine = RoomEngine::new(self.summary.id, self.summary.default_turn_limit);
        restore_engine_participants(&mut next_engine, &self.participants);

        let mut updated_summary = self.summary.clone();
        updated_summary.state = RoomState::Idle;
        updated_summary.updated_at = Utc::now();
        self.repo.save_room(&updated_summary).await?;

        self.engine = next_engine;
        self.summary = updated_summary;
        self.active_turns.clear();
        self.pending_abort_details.clear();
        self.queued_trigger_seqs.clear();

        let state_version = Some(self.bump_state_version());
        self.emit(WsEvent::RoomStateChanged(RoomStateChangedPayload {
            room_id: self.summary.id,
            state: RoomState::Idle,
            state_version,
        }));

        if let Err(err) = self
            .append_message(AppendMessageInput {
                sender_participant_id: None,
                kind: MessageKind::System,
                content: "已取消归档群聊".to_owned(),
                attachments: Vec::new(),
                referenced_files: Vec::new(),
                mentions: Vec::new(),
                turn_run_id: None,
                reply_to_seq: None,
                turn_input_seq: None,
                decision_id: None,
                turn_context: None,
            })
            .await
        {
            warn!(error = %err, "failed to append unarchive system message");
        }

        if let Err(err) = self.refresh_upstream().await {
            warn!(error = %err, "failed to refresh upstream after unarchive");
        }
        Ok(self.summary.clone())
    }

    pub(super) async fn on_link_project(
        &mut self,
        project_id: Option<ProjectId>,
        work_item_id: Option<WorkItemId>,
    ) -> Result<RoomSummary, ServerError> {
        let mut updated_summary = self.summary.clone();
        updated_summary.project_id = project_id;
        updated_summary.work_item_id = work_item_id;
        updated_summary.mode = if work_item_id.is_some() {
            RoomMode::WorkItem
        } else {
            RoomMode::Standalone
        };
        updated_summary.updated_at = Utc::now();
        self.repo.save_room(&updated_summary).await?;
        self.summary = updated_summary;
        self.refresh_upstream().await?;
        Ok(self.summary.clone())
    }

    pub(crate) fn spawn_from_snapshot(
        snapshot: RoomSnapshotPayload,
        repo: Arc<dyn RoomRepository>,
        turn_lease: Duration,
    ) -> RoomActorHandle {
        let context_cursor_by_agent = build_context_cursors(&snapshot);
        let mut summary = snapshot.room;
        let room_id = summary.id;
        let mut engine = RoomEngine::new(room_id, summary.default_turn_limit);
        restore_engine_participants(&mut engine, &snapshot.participants);

        let mut recovered_speaking = false;
        match summary.state {
            RoomState::AgentSpeaking => {
                summary.state = RoomState::AwaitingHuman;
                summary.updated_at = Utc::now();
                let _ = engine.handle(EngineInput::ManualStop {
                    participant_id: None,
                    turn_run_id: None,
                });
                recovered_speaking = true;
            }
            RoomState::AwaitingHuman => {
                let _ = engine.handle(EngineInput::ManualStop {
                    participant_id: None,
                    turn_run_id: None,
                });
            }
            RoomState::Archived => {
                let _ = engine.handle(EngineInput::ArchiveRoom);
            }
            RoomState::Idle => {}
        }

        let next_seq = snapshot
            .messages
            .iter()
            .map(|m| m.seq)
            .max()
            .unwrap_or(0)
            .saturating_add(1);

        let contexts = active_contexts(snapshot.contexts, &snapshot.participants);

        let (tx, mut rx) = mpsc::channel(ACTOR_MAILBOX_CAPACITY);
        let (events_tx, _) = broadcast::channel(ROOM_BROADCAST_CAPACITY);

        let mut actor = Self {
            summary,
            engine,
            next_seq,
            participants: snapshot.participants,
            contexts,
            messages: snapshot.messages,
            active_turns: HashMap::new(),
            pending_abort_details: HashMap::new(),
            last_trigger_seq: None,
            queued_trigger_seqs: HashMap::new(),
            decisions: snapshot.decisions,
            checkpoints: snapshot.checkpoints,
            inherited_decisions: Vec::new(),
            upstream_evidences: Vec::new(),
            context_cursor_by_agent,
            state_version: 1,
            events_tx: events_tx.clone(),
            repo,
            turn_lease,
        };

        let span = info_span!("room_actor", %room_id);
        tokio::spawn(
            async move {
                if recovered_speaking && let Err(err) = actor.repo.save_room(&actor.summary).await {
                    warn!(error = %err, "failed to persist recovered room state");
                }
                if (actor.summary.work_item_id.is_some()
                    || actor
                        .checkpoints
                        .iter()
                        .any(|cp| cp.upstream_review_for.is_some()))
                    && let Err(err) = actor.refresh_upstream().await
                {
                    warn!(error = %err, "failed to restore upstream contracts");
                }
                loop {
                    let next_expiry = actor.next_turn_lease_deadline();
                    tokio::select! {
                        maybe_cmd = rx.recv() => {
                            let Some(cmd) = maybe_cmd else {
                                break;
                            };
                            actor.handle_command(cmd).await;
                        }
                        turn_run_id = sleep_until_turn_deadline(next_expiry) => {
                            actor.on_turn_lease_expired(turn_run_id).await;
                        }
                    }
                }
            }
            .instrument(span),
        );

        RoomActorHandle::new(room_id, tx, events_tx)
    }
}

fn build_context_cursors(
    snapshot: &RoomSnapshotPayload,
) -> HashMap<veon_protocol::ParticipantId, veon_protocol::RoundContextCursor> {
    let agent_ids: HashSet<_> = snapshot
        .participants
        .iter()
        .filter(|p| p.kind == ParticipantKind::Agent)
        .map(|p| p.id)
        .collect();
    let latest_reset_checkpoint = snapshot
        .checkpoints
        .iter()
        .filter(|checkpoint| checkpoint.resets_context)
        .max_by(|a, b| {
            a.boundary_seq
                .cmp(&b.boundary_seq)
                .then_with(|| a.round_id.cmp(&b.round_id))
                .then_with(|| a.created_at.cmp(&b.created_at))
        });
    let (checkpoint_id, round_id, checkpoint_seq) =
        latest_reset_checkpoint.map_or((None, 0, 0), |checkpoint| {
            let seq = if checkpoint.boundary_seq > 0 {
                checkpoint.boundary_seq
            } else {
                checkpoint
                    .source_message_ids
                    .iter()
                    .filter_map(|id| snapshot.messages.iter().find(|message| message.id == *id))
                    .map(|message| message.seq)
                    .max()
                    .unwrap_or(0)
            };
            (Some(checkpoint.id), checkpoint.round_id, seq)
        });
    let mut cursors = HashMap::new();
    for msg in &snapshot.messages {
        if let Some(sender) = msg.sender_participant_id
            && agent_ids.contains(&sender)
            && msg.turn_run_id.is_some()
            && !msg.is_interrupted
        {
            let consumed = super::turns::consumed_sequence(msg);
            cursors
                .entry(sender)
                .and_modify(|cursor: &mut veon_protocol::RoundContextCursor| {
                    cursor.last_seen_seq = cursor.last_seen_seq.max(consumed);
                })
                .or_insert(veon_protocol::RoundContextCursor {
                    checkpoint_id,
                    round_id,
                    last_seen_seq: checkpoint_seq.max(consumed),
                });
        }
    }
    for agent_id in agent_ids {
        cursors
            .entry(agent_id)
            .or_insert(veon_protocol::RoundContextCursor {
                checkpoint_id,
                round_id,
                last_seen_seq: checkpoint_seq,
            });
    }
    cursors
}

fn active_contexts(
    contexts: Vec<veon_protocol::ContextPacket>,
    participants: &[ParticipantSummary],
) -> HashMap<veon_protocol::ParticipantId, veon_protocol::ContextPacket> {
    let active_ids: HashSet<_> = participants
        .iter()
        .filter(|p| p.status != ParticipantStatus::Detached)
        .map(|p| p.id)
        .collect();
    contexts
        .into_iter()
        .filter(|c| active_ids.contains(&c.participant_id))
        .map(|c| (c.participant_id, c))
        .collect()
}

fn restore_engine_participants(engine: &mut RoomEngine, participants: &[ParticipantSummary]) {
    for participant in participants {
        let _ = engine.handle(EngineInput::UpsertParticipant(EngineParticipant {
            id: participant.id,
            kind: participant.kind,
            device_id: participant.device_id,
            capability_mode: participant.capability_mode,
            status: participant.status,
            has_approved_context: participant.has_approved_context,
        }));
    }
}

async fn sleep_until_turn_deadline(next: Option<(TurnRunId, Instant)>) -> TurnRunId {
    match next {
        Some((turn_run_id, target)) => {
            tokio::time::sleep_until(target).await;
            turn_run_id
        }
        None => std::future::pending::<TurnRunId>().await,
    }
}
