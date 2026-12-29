use crate::domain::{AgentQueueState, QueuedAgentTurn, RoomState, TurnAbortReason};
use crate::ids::{ParticipantId, TurnRunId};
use crate::orchestrator::types::{ActiveTurn, EngineEffect, EngineParticipant};
use crate::orchestrator::{Relay, RoomEngine};

impl RoomEngine {
    /// Forget the sealed round's rotation without starting or interrupting any work.
    /// Returns whether clients need a new queue snapshot.
    pub fn seal_round(&mut self) -> bool {
        if self.active_turn.is_some() || self.state == RoomState::Archived {
            return false;
        }
        let had_queue = !self.pending_queue.is_empty() || !self.deferred_queue.is_empty();
        self.pending_queue.clear();
        self.deferred_queue.clear();
        self.last_speaker = None;
        self.relay = Relay::Directed;
        self.pause_auto_handoff_after_turn = false;
        self.human_queued_during_turn = false;
        self.begin_wave(self.default_turn_limit);
        had_queue
    }

    pub fn queued_turns(&self) -> Vec<QueuedAgentTurn> {
        let mut items = Vec::with_capacity(self.pending_queue.len() + self.deferred_queue.len());
        for &participant_id in &self.pending_queue {
            items.push(QueuedAgentTurn {
                participant_id,
                state: AgentQueueState::Queued,
                trigger_seq: None,
            });
        }
        for &participant_id in &self.deferred_queue {
            if !self.pending_queue.contains(&participant_id) {
                items.push(QueuedAgentTurn {
                    participant_id,
                    state: AgentQueueState::Deferred,
                    trigger_seq: None,
                });
            }
        }
        items
    }

    pub(super) fn begin_wave(&mut self, limit: u8) {
        self.wave_limit = limit.max(1);
        self.completed_in_wave = 0;
    }

    pub(super) fn set_state(&mut self, next: RoomState, effects: &mut Vec<EngineEffect>) {
        if self.state != next {
            self.state = next;
            effects.push(EngineEffect::StateChanged { state: next });
        }
    }

    pub(super) fn abort_active_turn(
        &mut self,
        reason: TurnAbortReason,
        effects: &mut Vec<EngineEffect>,
    ) {
        if let Some(active) = self.active_turn.take() {
            self.last_speaker = Some(active.participant_id);
            effects.push(EngineEffect::AbortTurn {
                turn_run_id: active.turn_run_id,
                participant_id: active.participant_id,
                device_id: active.device_id,
                reason,
            });
        }
    }

    pub(super) fn enqueue_unique(&mut self, participant_id: ParticipantId) {
        self.deferred_queue.retain(|&id| id != participant_id);
        if !self.pending_queue.contains(&participant_id) {
            self.pending_queue.push_back(participant_id);
        }
    }

    pub(super) fn enqueue_deferred(&mut self, participant_id: ParticipantId) {
        if !self.pending_queue.contains(&participant_id)
            && !self.deferred_queue.contains(&participant_id)
        {
            self.deferred_queue.push_back(participant_id);
        }
    }

    pub(super) fn defer_pending_queue(&mut self) {
        while let Some(id) = self.pending_queue.pop_front() {
            if !self.deferred_queue.contains(&id) {
                self.deferred_queue.push_back(id);
            }
        }
    }

    pub(super) fn promote_deferred_to_pending(&mut self) -> bool {
        let deferred: Vec<ParticipantId> = self.deferred_queue.drain(..).collect();
        let eligible = self.filter_live_active_agents(&deferred);
        for id in eligible {
            if !self.pending_queue.contains(&id) {
                self.pending_queue.push_back(id);
            }
        }
        !self.pending_queue.is_empty()
    }

    pub(super) fn dispatch_next_from_queue(&mut self, effects: &mut Vec<EngineEffect>) {
        while let Some(next_id) = self.pending_queue.pop_front() {
            let Some(device_id) = self
                .participants
                .iter()
                .find(|p| p.id == next_id && p.is_live_active_agent())
                .and_then(|p| p.device_id)
            else {
                continue;
            };

            let turn_run_id = TurnRunId::new();
            let round_index = self.completed_in_wave.saturating_add(1);
            let round_limit = self.wave_limit.max(round_index);
            self.active_turn = Some(ActiveTurn {
                turn_run_id,
                participant_id: next_id,
                device_id,
                round_index,
                round_limit,
            });
            self.set_state(RoomState::AgentSpeaking, effects);
            effects.push(EngineEffect::GrantFloor {
                turn_run_id,
                participant_id: next_id,
                device_id,
                round_index,
                round_limit,
            });
            return;
        }

        self.set_state(RoomState::AwaitingHuman, effects);
    }

    pub(super) fn filter_live_active_agents(&self, ids: &[ParticipantId]) -> Vec<ParticipantId> {
        let mut out = Vec::new();
        for &id in ids {
            if !out.contains(&id)
                && self
                    .participants
                    .iter()
                    .any(|p| p.id == id && p.is_live_active_agent())
            {
                out.push(id);
            }
        }
        out
    }

    pub(super) fn ready_alignment_agents(&self) -> Vec<ParticipantId> {
        let approved: Vec<_> = self
            .participants
            .iter()
            .filter(|p| p.is_live_active_agent() && p.has_approved_context)
            .map(|p| p.id)
            .collect();
        if !approved.is_empty() {
            return approved;
        }
        self.participants
            .iter()
            .filter(|p| p.is_live_active_agent())
            .map(|p| p.id)
            .collect()
    }

    pub(super) fn has_any_live_active_agent(&self) -> bool {
        self.participants
            .iter()
            .any(EngineParticipant::is_live_active_agent)
    }

    pub(super) fn live_active_agent_count(&self) -> usize {
        self.participants
            .iter()
            .filter(|p| p.is_live_active_agent())
            .count()
    }

    pub(super) fn pick_rotation_speaker(
        &self,
        previous: Option<ParticipantId>,
    ) -> Option<ParticipantId> {
        let agents: Vec<_> = self
            .participants
            .iter()
            .filter(|p| p.is_live_active_agent())
            .map(|p| p.id)
            .collect();
        if agents.is_empty() {
            return None;
        }
        let Some(prev) = previous else {
            return agents.first().copied();
        };
        if let Some(pos) = agents.iter().position(|&id| id == prev) {
            return Some(agents[(pos + 1) % agents.len()]);
        }
        agents.first().copied()
    }
}
