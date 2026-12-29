use crate::domain::{ParticipantKind, ParticipantStatus, RoomState, TurnAbortReason};
use crate::ids::{DeviceId, ParticipantId, TurnRunId};
use crate::orchestrator::types::{EngineEffect, OrchestratorError};
use crate::orchestrator::{Relay, RoomEngine};

impl RoomEngine {
    pub(super) fn on_check_pair(
        &mut self,
        ids: [ParticipantId; 2],
        effects: &mut Vec<EngineEffect>,
    ) -> Result<(), OrchestratorError> {
        if self.active_turn.is_some() {
            return Err(OrchestratorError::FloorBusy);
        }
        if self.filter_live_active_agents(&ids).len() != 2 {
            return Err(OrchestratorError::NoEligibleAgent);
        }
        self.pending_queue.clear();
        self.relay = Relay::Pair;
        self.pause_auto_handoff_after_turn = false;
        self.human_queued_during_turn = false;
        self.begin_wave(2);
        for id in ids {
            self.deferred_queue.retain(|other| *other != id);
            self.enqueue_unique(id);
        }
        self.dispatch_next_from_queue(effects);
        Ok(())
    }

    pub(super) fn on_start_alignment(
        &mut self,
        effects: &mut Vec<EngineEffect>,
    ) -> Result<(), OrchestratorError> {
        if self.active_turn.is_some() {
            return Err(OrchestratorError::FloorBusy);
        }
        let candidates = self.ready_alignment_agents();
        let first = candidates
            .first()
            .copied()
            .ok_or(OrchestratorError::NoEligibleAgent)?;
        self.pending_queue.clear();
        self.deferred_queue.clear();
        self.relay = Relay::Directed;
        self.pause_auto_handoff_after_turn = false;
        self.human_queued_during_turn = false;
        self.begin_wave(self.default_turn_limit);
        self.enqueue_unique(first);
        for id in candidates.into_iter().skip(1) {
            self.enqueue_unique(id);
        }
        self.dispatch_next_from_queue(effects);
        Ok(())
    }

    pub(super) fn on_continue_alignment(
        &mut self,
        extra_turns: Option<u8>,
        effects: &mut Vec<EngineEffect>,
    ) -> Result<(), OrchestratorError> {
        if self.active_turn.is_some() {
            return Err(OrchestratorError::FloorBusy);
        }
        let limit = extra_turns.unwrap_or(self.default_turn_limit);
        if limit == 0 {
            return Err(OrchestratorError::InvalidBudget);
        }
        self.pending_queue.clear();
        self.pause_auto_handoff_after_turn = false;
        self.human_queued_during_turn = false;

        if self.promote_deferred_to_pending() {
            let queued = u8::try_from(self.pending_queue.len()).unwrap_or(limit);
            self.relay = if self.pending_queue.len() < usize::from(limit) {
                Relay::Rotate
            } else {
                Relay::Directed
            };
            self.begin_wave(limit.max(queued));
            self.dispatch_next_from_queue(effects);
            return Ok(());
        }

        let next_speaker = self
            .pick_rotation_speaker(self.last_speaker)
            .ok_or(OrchestratorError::NoEligibleAgent)?;
        self.relay = Relay::Rotate;
        self.begin_wave(limit);
        self.enqueue_unique(next_speaker);
        self.dispatch_next_from_queue(effects);
        Ok(())
    }

    pub(super) fn on_turn_completed(
        &mut self,
        turn_run_id: TurnRunId,
        mentions: &[ParticipantId],
        effects: &mut Vec<EngineEffect>,
    ) -> Result<(), OrchestratorError> {
        let finished = self
            .active_turn
            .take()
            .filter(|turn| turn.turn_run_id == turn_run_id)
            .ok_or(OrchestratorError::TurnMismatch(turn_run_id))?;

        self.last_speaker = Some(finished.participant_id);
        self.completed_in_wave = self.completed_in_wave.saturating_add(1);
        let paused_by_human = std::mem::replace(&mut self.pause_auto_handoff_after_turn, false);
        let human_queued = std::mem::replace(&mut self.human_queued_during_turn, false);

        let handoff = self
            .filter_live_active_agents(mentions)
            .into_iter()
            .find(|&id| self.relay != Relay::Pair && id != finished.participant_id);

        if paused_by_human {
            if let Some(target) = handoff {
                self.enqueue_deferred(target);
            }
            self.defer_pending_queue();
            self.relay = Relay::Directed;
            self.set_state(RoomState::AwaitingHuman, effects);
            return Ok(());
        }

        if self.completed_in_wave >= self.wave_limit {
            self.defer_pending_queue();
            self.relay = Relay::Directed;
            self.set_state(RoomState::AwaitingHuman, effects);
            return Ok(());
        }

        if mentions.iter().any(|id| {
            self.participants.iter().any(|participant| {
                participant.id == *id && participant.kind == ParticipantKind::Human
            })
        }) {
            self.defer_pending_queue();
            self.relay = Relay::Directed;
            self.set_state(RoomState::AwaitingHuman, effects);
            return Ok(());
        }

        if human_queued && !self.pending_queue.is_empty() {
            if let Some(target) = handoff {
                self.enqueue_deferred(target);
            }
            self.dispatch_next_from_queue(effects);
        } else if let Some(target) = handoff {
            self.pending_queue.retain(|&id| id != target);
            self.deferred_queue.retain(|&id| id != target);
            self.pending_queue.push_front(target);
            self.dispatch_next_from_queue(effects);
        } else if !self.pending_queue.is_empty() {
            self.dispatch_next_from_queue(effects);
        } else if self.relay == Relay::Rotate && self.live_active_agent_count() == 2 {
            if let Some(counterpart) = self.pick_rotation_speaker(Some(finished.participant_id)) {
                self.enqueue_unique(counterpart);
                self.dispatch_next_from_queue(effects);
            } else {
                self.relay = Relay::Directed;
                self.set_state(RoomState::AwaitingHuman, effects);
            }
        } else {
            self.relay = Relay::Directed;
            self.set_state(RoomState::AwaitingHuman, effects);
        }
        Ok(())
    }

    pub(super) fn on_turn_failed(
        &mut self,
        turn_run_id: TurnRunId,
        reason: TurnAbortReason,
        effects: &mut Vec<EngineEffect>,
    ) -> Result<(), OrchestratorError> {
        let failed = self
            .active_turn
            .take()
            .filter(|turn| turn.turn_run_id == turn_run_id)
            .ok_or(OrchestratorError::TurnMismatch(turn_run_id))?;
        self.defer_pending_queue();
        self.relay = Relay::Directed;
        self.pause_auto_handoff_after_turn = false;
        self.human_queued_during_turn = false;
        effects.push(EngineEffect::AbortTurn {
            turn_run_id: failed.turn_run_id,
            participant_id: failed.participant_id,
            device_id: failed.device_id,
            reason,
        });
        self.set_state(RoomState::AwaitingHuman, effects);
        Ok(())
    }

    pub(super) fn on_device_disconnected(
        &mut self,
        device_id: DeviceId,
        effects: &mut Vec<EngineEffect>,
    ) {
        let mut offline_ids = Vec::new();
        for participant in &mut self.participants {
            if participant.device_id == Some(device_id)
                && participant.status == ParticipantStatus::Live
            {
                participant.status = ParticipantStatus::Offline;
                offline_ids.push(participant.id);
            }
        }
        self.pending_queue.retain(|id| !offline_ids.contains(id));
        self.deferred_queue.retain(|id| !offline_ids.contains(id));

        if self
            .active_turn
            .as_ref()
            .is_some_and(|turn| turn.device_id == device_id)
        {
            self.defer_pending_queue();
            self.relay = Relay::Directed;
            self.pause_auto_handoff_after_turn = false;
            self.human_queued_during_turn = false;
            self.abort_active_turn(TurnAbortReason::DeviceDisconnected, effects);
            self.set_state(RoomState::AwaitingHuman, effects);
        }
    }
}
