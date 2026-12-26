use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use tokio::sync::{broadcast, mpsc};
use tokio::time::Instant;
use tracing::{Instrument, info_span, warn};
use veon_protocol::{
    EngineInput, EngineParticipant, ParticipantKind, RoomEngine, RoomSnapshotPayload, RoomState,
    RoomSummary, TurnAbortReason,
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
        RoomSnapshotPayload {
            room: self.summary.clone(),
            participants: self.participants.clone(),
            contexts,
            messages,
            active_turn: self.active_turn.clone(),
            decisions: self.decisions.clone(),
        }
    }

    pub(super) async fn on_archive_room(&mut self) -> Result<RoomSummary, ServerError> {
        let effects = self.engine.handle(EngineInput::ArchiveRoom)?;
        self.apply_effects(effects).await;
        Ok(self.summary.clone())
    }

    pub(super) const fn active_turn_deadline(&self) -> Option<Instant> {
        if self.active_turn.is_some() {
            self.turn_lease_deadline
        } else {
            None
        }
    }

    pub(super) fn arm_turn_deadlines(&mut self) {
        let now = Instant::now();
        self.turn_lease_deadline = Some(now + self.turn_lease);
        self.turn_hard_deadline = Some(now + self.turn_lease.saturating_mul(3));
    }

    pub(super) fn renew_turn_lease(&mut self) {
        if let Some(hard) = self.turn_hard_deadline {
            let extended = Instant::now() + self.turn_lease;
            self.turn_lease_deadline = Some(extended.min(hard));
        }
    }

    pub(super) fn clear_turn_deadlines(&mut self) {
        self.turn_lease_deadline = None;
        self.turn_hard_deadline = None;
    }

    pub(super) async fn on_turn_lease_expired(&mut self) {
        let Some(turn) = self.active_turn.clone() else {
            self.clear_turn_deadlines();
            return;
        };
        warn!(
            turn_run_id = %turn.id,
            participant_id = %turn.participant_id,
            "active agent turn lease expired; reclaiming floor"
        );
        self.clear_turn_deadlines();
        match self.engine.handle(EngineInput::TurnFailed {
            turn_run_id: turn.id,
            reason: TurnAbortReason::LeaseExpired,
        }) {
            Ok(effects) => self.apply_effects(effects).await,
            Err(err) => warn!(error = %err, "failed to expire turn lease in orchestrator"),
        }
    }

    pub(crate) fn spawn_from_snapshot(
        snapshot: RoomSnapshotPayload,
        repo: Arc<dyn RoomRepository>,
        turn_lease: Duration,
    ) -> RoomActorHandle {
        let mut summary = snapshot.room;
        let room_id = summary.id;
        let mut engine = RoomEngine::new(room_id, summary.default_turn_limit);

        for p in &snapshot.participants {
            let _ = engine.handle(EngineInput::UpsertParticipant(EngineParticipant {
                id: p.id,
                kind: p.kind,
                device_id: p.device_id,
                capability_mode: p.capability_mode,
                status: p.status,
                has_approved_context: p.has_approved_context,
            }));
        }

        let mut recovered_speaking = false;
        match summary.state {
            RoomState::AgentSpeaking => {
                summary.state = RoomState::AwaitingHuman;
                summary.updated_at = Utc::now();
                let _ = engine.handle(EngineInput::ManualStop);
                recovered_speaking = true;
            }
            RoomState::AwaitingHuman => {
                let _ = engine.handle(EngineInput::ManualStop);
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
            active_turn: None,
            decisions: snapshot.decisions,
            last_seen_seq_by_agent,
            events_tx: events_tx.clone(),
            repo,
            turn_lease,
            turn_lease_deadline: None,
            turn_hard_deadline: None,
        };

        let span = info_span!("room_actor", %room_id);
        tokio::spawn(
            async move {
                if recovered_speaking && let Err(err) = actor.repo.save_room(&actor.summary).await {
                    warn!(error = %err, "failed to persist recovered room state");
                }
                loop {
                    let deadline = actor.active_turn_deadline();
                    tokio::select! {
                        maybe_cmd = rx.recv() => {
                            let Some(cmd) = maybe_cmd else {
                                break;
                            };
                            actor.handle_command(cmd).await;
                        }
                        () = sleep_until_optional(deadline) => {
                            actor.on_turn_lease_expired().await;
                        }
                    }
                }
            }
            .instrument(span),
        );

        RoomActorHandle::new(room_id, tx, events_tx)
    }
}

async fn sleep_until_optional(deadline: Option<Instant>) {
    match deadline {
        Some(target) => tokio::time::sleep_until(target).await,
        None => std::future::pending::<()>().await,
    }
}
