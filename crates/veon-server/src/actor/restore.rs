use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use tokio::sync::{broadcast, mpsc};
use tokio::time::Instant;
use tracing::{Instrument, info_span, warn};
use veon_protocol::{
    EngineInput, EngineParticipant, ParticipantKind, ParticipantSummary, RoomEngine,
    RoomSnapshotPayload, RoomState, RoomSummary, TurnRunId,
};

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
                active_turn: None,
                active_turns: Vec::new(),
                queued_turns: Vec::new(),
                decisions: Vec::new(),
            },
            repo,
            turn_lease,
        )
    }

    pub(super) fn build_snapshot(&self, last_seq: Option<i64>) -> RoomSnapshotPayload {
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
        let active_turns = self.active_turn_snapshots();
        let active_turn = active_turns.first().map(|a| a.turn.clone());
        RoomSnapshotPayload {
            room: self.summary.clone(),
            participants: self.participants.clone(),
            contexts,
            messages,
            active_turn,
            active_turns,
            queued_turns: self.engine.queued_turns(),
            decisions: self.decisions.clone(),
        }
    }

    pub(super) async fn on_archive_room(&mut self) -> Result<RoomSummary, ServerError> {
        self.dispatch_engine_input(EngineInput::ArchiveRoom).await?;
        Ok(self.summary.clone())
    }

    pub(crate) fn spawn_from_snapshot(
        snapshot: RoomSnapshotPayload,
        repo: Arc<dyn RoomRepository>,
        turn_lease: Duration,
    ) -> RoomActorHandle {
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

        let agent_ids: HashSet<_> = snapshot
            .participants
            .iter()
            .filter(|p| p.kind == ParticipantKind::Agent)
            .map(|p| p.id)
            .collect();
        let mut last_seen_seq_by_agent = HashMap::new();
        for msg in &snapshot.messages {
            if let Some(sender) = msg.sender_participant_id
                && agent_ids.contains(&sender)
                && !msg.is_interrupted
            {
                last_seen_seq_by_agent
                    .entry(sender)
                    .and_modify(|seq: &mut i64| *seq = (*seq).max(msg.seq))
                    .or_insert(msg.seq);
            }
        }

        let contexts = snapshot
            .contexts
            .into_iter()
            .map(|c| (c.participant_id, c))
            .collect();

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
            decisions: snapshot.decisions,
            last_seen_seq_by_agent,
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
