use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::Utc;
use tokio::sync::{broadcast, mpsc};
use tracing::{Instrument, info_span, warn};
use veon_protocol::{
    EngineInput, EngineParticipant, ParticipantKind, RoomEngine, RoomSnapshotPayload, RoomState,
};

use crate::actor::handle::RoomActorHandle;
use crate::actor::runtime::{ACTOR_MAILBOX_CAPACITY, ROOM_BROADCAST_CAPACITY, RoomActor};
use crate::repo::RoomRepository;

impl RoomActor {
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

    pub(crate) fn spawn_from_snapshot(
        snapshot: RoomSnapshotPayload,
        repo: Arc<dyn RoomRepository>,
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
        };

        let span = info_span!("room_actor", %room_id);
        tokio::spawn(
            async move {
                if recovered_speaking && let Err(err) = actor.repo.save_room(&actor.summary).await {
                    warn!(error = %err, "failed to persist recovered room state");
                }
                while let Some(cmd) = rx.recv().await {
                    actor.handle_command(cmd).await;
                }
            }
            .instrument(span),
        );

        RoomActorHandle::new(room_id, tx, events_tx)
    }
}
