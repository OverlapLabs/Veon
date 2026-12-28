use veon_protocol::{ParticipantStatus, RoomSnapshotPayload};

use super::command::SnapshotQuery;
use super::runtime::RoomActor;

impl RoomActor {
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
}
