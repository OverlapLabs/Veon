use veon_protocol::{
    ActiveTurnSnapshot, ContextPacket, ParticipantId, ParticipantStatus, QueuedAgentTurn,
    RoomMessage, RoomQueueUpdatedPayload, RoundContextCursor, TurnParticipantLabel, TurnRunId,
    WsEvent,
};

use crate::actor::runtime::RoomActor;

impl RoomActor {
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
                turn_context: rt.turn_context.clone(),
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

    pub(super) fn emit_queue_updated(&mut self) {
        let state_version = Some(self.bump_state_version());
        self.emit(WsEvent::RoomQueueUpdated(RoomQueueUpdatedPayload {
            room_id: self.summary.id,
            active_turns: self.active_turn_snapshots(),
            queued_turns: self.queued_turn_snapshots(),
            state_version,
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

    pub(super) fn advance_floor_cursor(
        &mut self,
        participant_id: ParticipantId,
    ) -> RoundContextCursor {
        let floor_cursor = self.initial_context_cursor();
        let entry = self
            .context_cursor_by_agent
            .entry(participant_id)
            .or_insert_with(|| floor_cursor.clone());
        if entry.round_id < floor_cursor.round_id
            || entry.last_seen_seq < floor_cursor.last_seen_seq
        {
            entry.checkpoint_id = floor_cursor.checkpoint_id;
            entry.round_id = floor_cursor.round_id;
            entry.last_seen_seq = entry.last_seen_seq.max(floor_cursor.last_seen_seq);
        }
        entry.clone()
    }

    pub(super) fn collect_turn_messages(
        &self,
        participant_id: ParticipantId,
        last_seen_seq: i64,
    ) -> Vec<RoomMessage> {
        self.messages
            .iter()
            // A context card is a display anchor. L0 is sent exactly once in code_contexts.
            .filter(|m| {
                m.seq > last_seen_seq
                    && !m.is_interrupted
                    && m.kind != veon_protocol::MessageKind::ContextCard
            })
            // With a mid-turn follow-up, the previous reply sits after the unread input.
            // Its author already has it. Other agents still need to receive it.
            .filter(|m| m.sender_participant_id != Some(participant_id) || m.turn_run_id.is_none())
            .cloned()
            .collect()
    }

    pub(super) fn collect_active_code_contexts(&self) -> Vec<ContextPacket> {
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
        contexts
    }

    pub(super) fn turn_participant_labels(&self) -> Vec<TurnParticipantLabel> {
        self.participants
            .iter()
            .map(|p| TurnParticipantLabel {
                participant_id: p.id,
                display_name: p.display_name.clone(),
                kind: p.kind,
                role_tag: p.role_tag.clone(),
            })
            .collect()
    }
}
