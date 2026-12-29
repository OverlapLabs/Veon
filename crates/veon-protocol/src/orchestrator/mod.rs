mod alignment;
mod queue;
mod types;

use std::collections::VecDeque;

pub use types::{ActiveTurn, EngineEffect, EngineInput, EngineParticipant, OrchestratorError};

use crate::domain::{DEFAULT_TURN_LIMIT, ParticipantStatus, RoomState, TurnAbortReason};
use crate::ids::{ParticipantId, RoomId, TurnRunId};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Relay {
    Directed,
    Rotate,
    Pair,
}

/// Pure, deterministic room scheduling state machine (zero IO).
///
/// Enforces:
/// - Strict single-speaker Floor Lock (0% random scheduling).
/// - Non-preemptive human messaging: active turns finish cleanly while human messages append to
///   timeline, explicit `@Agent` mentions queue behind the active speaker, and normal human chatter
///   defers queued auto-relay agents to the next round.
/// - Targeted stop (`ManualStop` by `participant_id` / `turn_run_id`) that only stops the target
///   agent and defers remaining queued agents.
/// - `@mention` baton handoff + 2-turn default circuit breaker (`AWAITING_HUMAN`).
#[derive(Debug, Clone)]
pub struct RoomEngine {
    pub(super) room_id: RoomId,
    pub(super) state: RoomState,
    pub(super) default_turn_limit: u8,
    pub(super) wave_limit: u8,
    pub(super) completed_in_wave: u8,
    pub(super) participants: Vec<EngineParticipant>,
    pub(super) active_turn: Option<ActiveTurn>,
    pub(super) last_speaker: Option<ParticipantId>,
    pub(super) pending_queue: VecDeque<ParticipantId>,
    pub(super) deferred_queue: VecDeque<ParticipantId>,
    relay: Relay,
    pub(super) pause_auto_handoff_after_turn: bool,
    pub(super) human_queued_during_turn: bool,
}

impl RoomEngine {
    pub fn new(room_id: RoomId, default_turn_limit: u8) -> Self {
        let limit = default_turn_limit.max(1);
        Self {
            room_id,
            state: RoomState::Idle,
            default_turn_limit: limit,
            wave_limit: limit,
            completed_in_wave: 0,
            participants: Vec::new(),
            active_turn: None,
            last_speaker: None,
            pending_queue: VecDeque::new(),
            deferred_queue: VecDeque::new(),
            relay: Relay::Directed,
            pause_auto_handoff_after_turn: false,
            human_queued_during_turn: false,
        }
    }

    pub fn with_default_limit(room_id: RoomId) -> Self {
        Self::new(room_id, DEFAULT_TURN_LIMIT)
    }

    pub const fn room_id(&self) -> RoomId {
        self.room_id
    }

    pub const fn state(&self) -> RoomState {
        self.state
    }

    pub const fn default_turn_limit(&self) -> u8 {
        self.default_turn_limit
    }

    pub fn active_turn(&self) -> Option<&ActiveTurn> {
        self.active_turn.as_ref()
    }

    pub const fn is_pair_check(&self) -> bool {
        matches!(self.relay, Relay::Pair) && self.active_turn.is_some()
    }

    pub fn participants(&self) -> &[EngineParticipant] {
        &self.participants
    }

    pub fn handle(&mut self, input: EngineInput) -> Result<Vec<EngineEffect>, OrchestratorError> {
        if self.state == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived);
        }

        let mut effects = Vec::new();
        match input {
            EngineInput::UpsertParticipant(participant) => self.on_upsert_participant(participant),
            EngineInput::SetParticipantStatus {
                participant_id,
                status,
            } => self.on_set_participant_status(participant_id, status, &mut effects),
            EngineInput::MarkContextApproved { participant_id } => {
                self.on_mark_context_approved(participant_id);
            }
            EngineInput::HumanMessage { mentions } => {
                self.on_human_message(&mentions, &mut effects);
            }
            EngineInput::CheckPair(ids) => self.on_check_pair(ids, &mut effects)?,
            EngineInput::StartAlignment => self.on_start_alignment(&mut effects)?,
            EngineInput::ContinueAlignment { extra_turns } => {
                self.on_continue_alignment(extra_turns, &mut effects)?;
            }
            EngineInput::ManualStop {
                participant_id,
                turn_run_id,
            } => self.on_manual_stop(participant_id, turn_run_id, &mut effects),
            EngineInput::TurnCompleted {
                turn_run_id,
                mentions,
            } => self.on_turn_completed(turn_run_id, &mentions, &mut effects)?,
            EngineInput::TurnFailed {
                turn_run_id,
                reason,
            } => self.on_turn_failed(turn_run_id, reason, &mut effects)?,
            EngineInput::DeviceDisconnected { device_id } => {
                self.on_device_disconnected(device_id, &mut effects);
            }
            EngineInput::ArchiveRoom => {
                self.abort_active_turn(TurnAbortReason::ManualStop, &mut effects);
                self.pending_queue.clear();
                self.deferred_queue.clear();
                self.relay = Relay::Directed;
                self.pause_auto_handoff_after_turn = false;
                self.human_queued_during_turn = false;
                self.set_state(RoomState::Archived, &mut effects);
            }
        }
        Ok(effects)
    }

    fn on_upsert_participant(&mut self, participant: EngineParticipant) {
        if let Some(existing) = self
            .participants
            .iter_mut()
            .find(|item| item.id == participant.id)
        {
            *existing = participant;
        } else {
            self.participants.push(participant);
        }
    }

    fn on_set_participant_status(
        &mut self,
        participant_id: ParticipantId,
        status: ParticipantStatus,
        effects: &mut Vec<EngineEffect>,
    ) {
        if let Some(existing) = self
            .participants
            .iter_mut()
            .find(|item| item.id == participant_id)
        {
            existing.status = status;
        }
        if status != ParticipantStatus::Live {
            self.pending_queue.retain(|&id| id != participant_id);
            self.deferred_queue.retain(|&id| id != participant_id);
            if self.relay == Relay::Rotate {
                self.relay = Relay::Directed;
            }
            if self
                .active_turn
                .as_ref()
                .is_some_and(|turn| turn.participant_id == participant_id)
            {
                self.defer_pending_queue();
                self.pause_auto_handoff_after_turn = false;
                self.human_queued_during_turn = false;
                self.abort_active_turn(TurnAbortReason::DeviceDisconnected, effects);
                self.set_state(RoomState::AwaitingHuman, effects);
            }
        }
    }

    fn on_mark_context_approved(&mut self, participant_id: ParticipantId) {
        if let Some(existing) = self
            .participants
            .iter_mut()
            .find(|item| item.id == participant_id)
        {
            existing.has_approved_context = true;
        }
    }

    fn on_human_message(&mut self, mentions: &[ParticipantId], effects: &mut Vec<EngineEffect>) {
        let mentioned_agents = self.filter_live_active_agents(mentions);
        if self.active_turn.is_some() {
            if self.relay == Relay::Pair {
                self.defer_pending_queue();
                for id in mentioned_agents {
                    self.enqueue_deferred(id);
                }
                self.pause_auto_handoff_after_turn = true;
                return;
            }
            if mentioned_agents.is_empty() {
                self.defer_pending_queue();
                self.relay = Relay::Directed;
                self.pause_auto_handoff_after_turn = true;
            } else {
                self.pause_auto_handoff_after_turn = false;
                self.human_queued_during_turn = true;
                for id in mentioned_agents {
                    self.enqueue_unique(id);
                }
                let queued = u8::try_from(self.pending_queue.len()).unwrap_or(u8::MAX);
                let needed = self
                    .completed_in_wave
                    .saturating_add(1)
                    .saturating_add(queued);
                self.wave_limit = self.wave_limit.max(needed);
            }
            return;
        }

        self.relay = Relay::Directed;
        self.pause_auto_handoff_after_turn = false;
        self.human_queued_during_turn = false;
        if mentioned_agents.is_empty() {
            let next_state = if self.has_any_live_active_agent() {
                RoomState::AwaitingHuman
            } else {
                RoomState::Idle
            };
            self.set_state(next_state, effects);
        } else {
            let limit = self
                .default_turn_limit
                .max(u8::try_from(mentioned_agents.len()).unwrap_or(self.default_turn_limit));
            self.begin_wave(limit);
            for id in mentioned_agents {
                self.enqueue_unique(id);
            }
            self.dispatch_next_from_queue(effects);
        }
    }

    fn on_manual_stop(
        &mut self,
        participant_id: Option<ParticipantId>,
        turn_run_id: Option<TurnRunId>,
        effects: &mut Vec<EngineEffect>,
    ) {
        if participant_id.is_none() && turn_run_id.is_none() {
            let had_active_or_pending =
                self.active_turn.is_some() || !self.pending_queue.is_empty();
            self.abort_active_turn(TurnAbortReason::ManualStop, effects);
            if had_active_or_pending {
                self.defer_pending_queue();
            } else {
                self.deferred_queue.clear();
            }
            self.relay = Relay::Directed;
            self.pause_auto_handoff_after_turn = false;
            self.human_queued_during_turn = false;
            self.set_state(RoomState::AwaitingHuman, effects);
            return;
        }

        let matches_active = self.active_turn.as_ref().is_some_and(|active| {
            let turn_ok = turn_run_id.is_none_or(|tid| active.turn_run_id == tid);
            let pid_ok = participant_id.is_none_or(|pid| active.participant_id == pid);
            turn_ok && pid_ok
        });

        if matches_active {
            self.abort_active_turn(TurnAbortReason::ManualStop, effects);
            self.defer_pending_queue();
            self.relay = Relay::Directed;
            self.pause_auto_handoff_after_turn = false;
            self.human_queued_during_turn = false;
            self.set_state(RoomState::AwaitingHuman, effects);
        } else if turn_run_id.is_none()
            && let Some(pid) = participant_id
        {
            self.pending_queue.retain(|&id| id != pid);
            self.deferred_queue.retain(|&id| id != pid);
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::domain::{AdapterCapabilityMode, AgentQueueState, ParticipantKind, QueuedAgentTurn};
    use crate::ids::DeviceId;

    use super::*;

    fn agent(id: ParticipantId, device_id: DeviceId, approved: bool) -> EngineParticipant {
        EngineParticipant {
            id,
            kind: ParticipantKind::Agent,
            device_id: Some(device_id),
            capability_mode: Some(AdapterCapabilityMode::Active),
            status: ParticipantStatus::Live,
            has_approved_context: approved,
        }
    }

    fn passive_agent(id: ParticipantId, device_id: DeviceId) -> EngineParticipant {
        EngineParticipant {
            id,
            kind: ParticipantKind::Agent,
            device_id: Some(device_id),
            capability_mode: Some(AdapterCapabilityMode::Passive),
            status: ParticipantStatus::Live,
            has_approved_context: true,
        }
    }

    fn human(id: ParticipantId) -> EngineParticipant {
        EngineParticipant {
            id,
            kind: ParticipantKind::Human,
            device_id: None,
            capability_mode: None,
            status: ParticipantStatus::Live,
            has_approved_context: false,
        }
    }

    #[test]
    fn a_pair_check_is_bounded_regardless_of_budget_or_agent_mentions()
    -> Result<(), OrchestratorError> {
        let ids = [
            ParticipantId::new(),
            ParticipantId::new(),
            ParticipantId::new(),
        ];
        let mut engine = RoomEngine::new(RoomId::new(), 9);
        for id in ids {
            engine.handle(EngineInput::UpsertParticipant(agent(
                id,
                DeviceId::new(),
                false,
            )))?;
        }
        assert_eq!(
            engine.handle(EngineInput::CheckPair([ids[0], ids[0]])),
            Err(OrchestratorError::NoEligibleAgent)
        );
        engine.handle(EngineInput::CheckPair([ids[1], ids[0]]))?;
        assert_eq!(
            engine.handle(EngineInput::CheckPair([ids[0], ids[2]])),
            Err(OrchestratorError::FloorBusy)
        );
        for id in [ids[1], ids[0]] {
            let turn = engine
                .active_turn()
                .ok_or(OrchestratorError::NoEligibleAgent)?;
            assert_eq!(turn.participant_id, id);
            assert_eq!(turn.round_limit, 2);
            assert!(engine.is_pair_check());
            engine.handle(EngineInput::TurnCompleted {
                turn_run_id: turn.turn_run_id,
                mentions: vec![ids[2], ids[1]],
            })?;
        }
        assert!(engine.active_turn().is_none());
        assert_eq!(engine.queued_turns(), Vec::<QueuedAgentTurn>::new());
        engine.handle(EngineInput::HumanMessage {
            mentions: vec![ids[2]],
        })?;
        assert!(!engine.is_pair_check());
        Ok(())
    }

    #[test]
    fn a_human_can_pause_a_pair_before_the_second_answer() -> Result<(), OrchestratorError> {
        let a = ParticipantId::new();
        let b = ParticipantId::new();
        let mut engine = RoomEngine::new(RoomId::new(), 1);
        for id in [a, b] {
            engine.handle(EngineInput::UpsertParticipant(agent(
                id,
                DeviceId::new(),
                true,
            )))?;
        }
        engine.handle(EngineInput::CheckPair([a, b]))?;
        let turn = engine
            .active_turn()
            .ok_or(OrchestratorError::NoEligibleAgent)?
            .turn_run_id;
        engine.handle(EngineInput::HumanMessage { mentions: vec![] })?;
        engine.handle(EngineInput::TurnCompleted {
            turn_run_id: turn,
            mentions: vec![b],
        })?;
        assert!(engine.active_turn().is_none());
        assert_eq!(engine.queued_turns()[0].state, AgentQueueState::Deferred);
        Ok(())
    }

    #[test]
    fn two_agent_alignment_runs_two_turns_then_pauses() -> Result<(), OrchestratorError> {
        let room_id = RoomId::new();
        let mut engine = RoomEngine::with_default_limit(room_id);
        let agent_a = ParticipantId::new();
        let agent_b = ParticipantId::new();
        let dev_a = DeviceId::new();
        let dev_b = DeviceId::new();

        engine.handle(EngineInput::UpsertParticipant(agent(agent_a, dev_a, true)))?;
        engine.handle(EngineInput::UpsertParticipant(agent(agent_b, dev_b, true)))?;

        let effects = engine.handle(EngineInput::StartAlignment)?;
        assert_eq!(engine.state(), RoomState::AgentSpeaking);
        let turn_1 = match effects.last() {
            Some(EngineEffect::GrantFloor {
                turn_run_id,
                participant_id,
                round_index,
                round_limit,
                ..
            }) => {
                assert_eq!(*participant_id, agent_a);
                assert_eq!(*round_index, 1);
                assert_eq!(*round_limit, 2);
                *turn_run_id
            }
            other => panic!("expected GrantFloor for agent A, got {other:?}"),
        };

        let effects = engine.handle(EngineInput::TurnCompleted {
            turn_run_id: turn_1,
            mentions: vec![agent_b],
        })?;
        let turn_2 = match effects.last() {
            Some(EngineEffect::GrantFloor {
                turn_run_id,
                participant_id,
                round_index,
                round_limit,
                ..
            }) => {
                assert_eq!(*participant_id, agent_b);
                assert_eq!(*round_index, 2);
                assert_eq!(*round_limit, 2);
                *turn_run_id
            }
            other => panic!("expected GrantFloor for agent B, got {other:?}"),
        };

        let effects = engine.handle(EngineInput::TurnCompleted {
            turn_run_id: turn_2,
            mentions: vec![agent_a],
        })?;
        assert_eq!(engine.state(), RoomState::AwaitingHuman);
        assert!(engine.active_turn().is_none());
        assert_eq!(
            effects,
            vec![EngineEffect::StateChanged {
                state: RoomState::AwaitingHuman
            }]
        );
        Ok(())
    }

    #[test]
    fn human_mention_only_dispatches_mentioned_agent() -> Result<(), OrchestratorError> {
        let mut engine = RoomEngine::with_default_limit(RoomId::new());
        let agent_a = ParticipantId::new();
        let agent_b = ParticipantId::new();
        let dev_a = DeviceId::new();
        let dev_b = DeviceId::new();

        engine.handle(EngineInput::UpsertParticipant(agent(agent_a, dev_a, true)))?;
        engine.handle(EngineInput::UpsertParticipant(agent(agent_b, dev_b, true)))?;

        let effects = engine.handle(EngineInput::HumanMessage {
            mentions: vec![agent_b],
        })?;
        let turn_id = match effects.last() {
            Some(EngineEffect::GrantFloor {
                turn_run_id,
                participant_id,
                ..
            }) => {
                assert_eq!(*participant_id, agent_b);
                *turn_run_id
            }
            other => panic!("expected only Agent B to receive the floor, got {other:?}"),
        };

        let effects = engine.handle(EngineInput::TurnCompleted {
            turn_run_id: turn_id,
            mentions: vec![],
        })?;
        assert_eq!(engine.state(), RoomState::AwaitingHuman);
        assert!(engine.active_turn().is_none());
        assert_eq!(
            effects,
            vec![EngineEffect::StateChanged {
                state: RoomState::AwaitingHuman
            }]
        );
        Ok(())
    }

    #[test]
    fn continue_alignment_keeps_explicit_two_agent_rotation() -> Result<(), OrchestratorError> {
        let mut engine = RoomEngine::with_default_limit(RoomId::new());
        let agent_a = ParticipantId::new();
        let agent_b = ParticipantId::new();
        let dev_a = DeviceId::new();
        let dev_b = DeviceId::new();

        engine.handle(EngineInput::UpsertParticipant(agent(agent_a, dev_a, true)))?;
        engine.handle(EngineInput::UpsertParticipant(agent(agent_b, dev_b, true)))?;

        let effects = engine.handle(EngineInput::HumanMessage {
            mentions: vec![agent_a],
        })?;
        let human_turn = match effects.last() {
            Some(EngineEffect::GrantFloor { turn_run_id, .. }) => *turn_run_id,
            other => panic!("expected Agent A to receive the floor, got {other:?}"),
        };
        engine.handle(EngineInput::TurnCompleted {
            turn_run_id: human_turn,
            mentions: vec![],
        })?;

        let effects = engine.handle(EngineInput::ContinueAlignment {
            extra_turns: Some(2),
        })?;
        let continue_turn = match effects.last() {
            Some(EngineEffect::GrantFloor {
                turn_run_id,
                participant_id,
                ..
            }) => {
                assert_eq!(*participant_id, agent_b);
                *turn_run_id
            }
            other => panic!("expected Agent B to receive the floor, got {other:?}"),
        };

        let effects = engine.handle(EngineInput::TurnCompleted {
            turn_run_id: continue_turn,
            mentions: vec![],
        })?;
        assert!(matches!(
            effects.last(),
            Some(EngineEffect::GrantFloor {
                participant_id,
                ..
            }) if *participant_id == agent_a
        ));
        Ok(())
    }

    #[test]
    fn human_message_continues_active_agent_and_defers_queued_auto_relay()
    -> Result<(), OrchestratorError> {
        let mut engine = RoomEngine::with_default_limit(RoomId::new());
        let agent_a = ParticipantId::new();
        let agent_b = ParticipantId::new();
        let dev_a = DeviceId::new();
        let dev_b = DeviceId::new();
        engine.handle(EngineInput::UpsertParticipant(agent(agent_a, dev_a, true)))?;
        engine.handle(EngineInput::UpsertParticipant(agent(agent_b, dev_b, true)))?;

        engine.handle(EngineInput::StartAlignment)?;
        let active_id = engine
            .active_turn()
            .map(|t| t.turn_run_id)
            .ok_or(OrchestratorError::NoEligibleAgent)?;
        assert_eq!(
            engine.queued_turns(),
            vec![QueuedAgentTurn {
                participant_id: agent_b,
                state: AgentQueueState::Queued,
                trigger_seq: None,
            }]
        );

        // Normal human chat message MUST NOT abort Agent A; Agent B is deferred to next round.
        let effects = engine.handle(EngineInput::HumanMessage { mentions: vec![] })?;
        assert_eq!(effects, Vec::new());
        assert_eq!(engine.state(), RoomState::AgentSpeaking);
        assert_eq!(engine.active_turn().map(|t| t.turn_run_id), Some(active_id));
        assert_eq!(
            engine.queued_turns(),
            vec![QueuedAgentTurn {
                participant_id: agent_b,
                state: AgentQueueState::Deferred,
                trigger_seq: None,
            }]
        );

        // Agent A finishes cleanly; room pauses for human while keeping Agent B deferred.
        let effects = engine.handle(EngineInput::TurnCompleted {
            turn_run_id: active_id,
            mentions: vec![agent_b],
        })?;
        assert_eq!(engine.state(), RoomState::AwaitingHuman);
        assert!(engine.active_turn().is_none());
        assert_eq!(
            effects,
            vec![EngineEffect::StateChanged {
                state: RoomState::AwaitingHuman
            }]
        );
        assert_eq!(
            engine.queued_turns(),
            vec![QueuedAgentTurn {
                participant_id: agent_b,
                state: AgentQueueState::Deferred,
                trigger_seq: None,
            }]
        );

        // Continuing alignment runs the deferred Agent B next.
        let effects = engine.handle(EngineInput::ContinueAlignment {
            extra_turns: Some(1),
        })?;
        assert!(matches!(
            effects.last(),
            Some(EngineEffect::GrantFloor { participant_id, .. }) if *participant_id == agent_b
        ));
        Ok(())
    }

    #[test]
    fn human_mention_during_active_turn_queues_behind_current_speaker()
    -> Result<(), OrchestratorError> {
        let mut engine = RoomEngine::with_default_limit(RoomId::new());
        let agent_a = ParticipantId::new();
        let agent_b = ParticipantId::new();
        let dev = DeviceId::new();
        engine.handle(EngineInput::UpsertParticipant(agent(agent_a, dev, true)))?;
        engine.handle(EngineInput::UpsertParticipant(agent(agent_b, dev, true)))?;

        let effects = engine.handle(EngineInput::HumanMessage {
            mentions: vec![agent_a],
        })?;
        let turn_a = match effects.last() {
            Some(EngineEffect::GrantFloor { turn_run_id, .. }) => *turn_run_id,
            other => panic!("expected A to start, got {other:?}"),
        };

        // Human @mentions B while A is still generating -> A continues, B queues.
        let mid_effects = engine.handle(EngineInput::HumanMessage {
            mentions: vec![agent_b],
        })?;
        assert_eq!(mid_effects, Vec::new());
        assert_eq!(engine.active_turn().map(|t| t.turn_run_id), Some(turn_a));
        assert_eq!(
            engine.queued_turns(),
            vec![QueuedAgentTurn {
                participant_id: agent_b,
                state: AgentQueueState::Queued,
                trigger_seq: None,
            }]
        );

        // Once A finishes, B immediately takes the floor.
        let after_a = engine.handle(EngineInput::TurnCompleted {
            turn_run_id: turn_a,
            mentions: vec![],
        })?;
        assert!(matches!(
            after_a.last(),
            Some(EngineEffect::GrantFloor { participant_id, .. }) if *participant_id == agent_b
        ));
        Ok(())
    }

    #[test]
    fn targeted_manual_stop_only_stops_target_and_defers_remaining_queue()
    -> Result<(), OrchestratorError> {
        let mut engine = RoomEngine::new(RoomId::new(), 3);
        let agent_a = ParticipantId::new();
        let agent_b = ParticipantId::new();
        let agent_c = ParticipantId::new();
        let dev = DeviceId::new();
        engine.handle(EngineInput::UpsertParticipant(agent(agent_a, dev, true)))?;
        engine.handle(EngineInput::UpsertParticipant(agent(agent_b, dev, true)))?;
        engine.handle(EngineInput::UpsertParticipant(agent(agent_c, dev, true)))?;

        let effects = engine.handle(EngineInput::HumanMessage {
            mentions: vec![agent_a, agent_b, agent_c],
        })?;
        let turn_a = match effects.last() {
            Some(EngineEffect::GrantFloor { turn_run_id, .. }) => *turn_run_id,
            other => panic!("expected A to start, got {other:?}"),
        };

        // Stopping queued Agent B removes only B; active Agent A keeps speaking and C stays queued.
        let stop_queued = engine.handle(EngineInput::ManualStop {
            participant_id: Some(agent_b),
            turn_run_id: None,
        })?;
        assert_eq!(stop_queued, Vec::new());
        assert_eq!(engine.active_turn().map(|t| t.turn_run_id), Some(turn_a));
        assert_eq!(
            engine.queued_turns(),
            vec![QueuedAgentTurn {
                participant_id: agent_c,
                state: AgentQueueState::Queued,
                trigger_seq: None,
            }]
        );

        // Stopping active Agent A aborts only A and defers Agent C rather than immediately launching C.
        let stop_active = engine.handle(EngineInput::ManualStop {
            participant_id: Some(agent_a),
            turn_run_id: Some(turn_a),
        })?;
        assert_eq!(engine.state(), RoomState::AwaitingHuman);
        assert!(engine.active_turn().is_none());
        assert!(stop_active.iter().any(|e| matches!(
            e,
            EngineEffect::AbortTurn {
                turn_run_id,
                participant_id,
                reason: TurnAbortReason::ManualStop,
                ..
            } if *turn_run_id == turn_a && *participant_id == agent_a
        )));
        assert_eq!(
            engine.queued_turns(),
            vec![QueuedAgentTurn {
                participant_id: agent_c,
                state: AgentQueueState::Deferred,
                trigger_seq: None,
            }]
        );
        Ok(())
    }

    #[test]
    fn three_agent_baton_handoff_respects_mention_and_stops_when_no_handoff()
    -> Result<(), OrchestratorError> {
        let mut engine = RoomEngine::new(RoomId::new(), 3);
        let a = ParticipantId::new();
        let b = ParticipantId::new();
        let c = ParticipantId::new();
        let d = DeviceId::new();

        engine.handle(EngineInput::UpsertParticipant(agent(a, d, true)))?;
        engine.handle(EngineInput::UpsertParticipant(agent(b, d, true)))?;
        engine.handle(EngineInput::UpsertParticipant(agent(c, d, true)))?;

        let effects = engine.handle(EngineInput::HumanMessage { mentions: vec![a] })?;
        let turn_a = match effects.last() {
            Some(EngineEffect::GrantFloor {
                turn_run_id,
                participant_id,
                ..
            }) => {
                assert_eq!(*participant_id, a);
                *turn_run_id
            }
            other => panic!("expected A to speak, got {other:?}"),
        };

        let effects = engine.handle(EngineInput::TurnCompleted {
            turn_run_id: turn_a,
            mentions: vec![c],
        })?;
        let turn_c = match effects.last() {
            Some(EngineEffect::GrantFloor {
                turn_run_id,
                participant_id,
                ..
            }) => {
                assert_eq!(*participant_id, c);
                *turn_run_id
            }
            other => panic!("expected C via baton handoff, got {other:?}"),
        };

        engine.handle(EngineInput::TurnCompleted {
            turn_run_id: turn_c,
            mentions: vec![],
        })?;
        assert_eq!(engine.state(), RoomState::AwaitingHuman);
        assert!(engine.active_turn().is_none());
        Ok(())
    }

    #[test]
    fn agent_mentioning_human_pauses_until_human_replies() -> Result<(), OrchestratorError> {
        let mut engine = RoomEngine::with_default_limit(RoomId::new());
        let agent_a = ParticipantId::new();
        let agent_b = ParticipantId::new();
        let human_id = ParticipantId::new();
        let dev_a = DeviceId::new();
        let dev_b = DeviceId::new();

        engine.handle(EngineInput::UpsertParticipant(agent(agent_a, dev_a, true)))?;
        engine.handle(EngineInput::UpsertParticipant(agent(agent_b, dev_b, true)))?;
        engine.handle(EngineInput::UpsertParticipant(human(human_id)))?;

        let effects = engine.handle(EngineInput::StartAlignment)?;
        let turn_id = match effects.last() {
            Some(EngineEffect::GrantFloor { turn_run_id, .. }) => *turn_run_id,
            other => panic!("expected Agent A to speak, got {other:?}"),
        };

        let effects = engine.handle(EngineInput::TurnCompleted {
            turn_run_id: turn_id,
            mentions: vec![human_id],
        })?;

        assert_eq!(engine.state(), RoomState::AwaitingHuman);
        assert!(engine.active_turn().is_none());
        assert_eq!(
            effects,
            vec![EngineEffect::StateChanged {
                state: RoomState::AwaitingHuman
            }]
        );
        Ok(())
    }

    #[test]
    fn device_disconnect_aborts_active_turn_and_passive_agents_never_take_floor()
    -> Result<(), OrchestratorError> {
        let mut engine = RoomEngine::with_default_limit(RoomId::new());
        let active_id = ParticipantId::new();
        let passive_id = ParticipantId::new();
        let dev_a = DeviceId::new();
        let dev_b = DeviceId::new();

        engine.handle(EngineInput::UpsertParticipant(agent(
            active_id, dev_a, true,
        )))?;
        engine.handle(EngineInput::UpsertParticipant(passive_agent(
            passive_id, dev_b,
        )))?;

        let effects = engine.handle(EngineInput::HumanMessage {
            mentions: vec![passive_id],
        })?;
        assert!(
            !effects
                .iter()
                .any(|e| matches!(e, EngineEffect::GrantFloor { .. }))
        );

        engine.handle(EngineInput::HumanMessage {
            mentions: vec![active_id],
        })?;
        assert_eq!(engine.state(), RoomState::AgentSpeaking);

        let effects = engine.handle(EngineInput::DeviceDisconnected { device_id: dev_a })?;
        assert_eq!(engine.state(), RoomState::AwaitingHuman);
        assert!(engine.active_turn().is_none());
        assert!(effects.iter().any(|e| matches!(
            e,
            EngineEffect::AbortTurn {
                reason: TurnAbortReason::DeviceDisconnected,
                ..
            }
        )));
        Ok(())
    }

    #[test]
    fn question_for_human_defers_even_a_manually_queued_speaker() -> Result<(), OrchestratorError> {
        let mut engine = RoomEngine::with_default_limit(RoomId::new());
        let (first, next, person) = (
            ParticipantId::new(),
            ParticipantId::new(),
            ParticipantId::new(),
        );
        for p in [
            agent(first, DeviceId::new(), true),
            agent(next, DeviceId::new(), true),
            human(person),
        ] {
            engine.handle(EngineInput::UpsertParticipant(p))?;
        }
        engine.handle(EngineInput::HumanMessage {
            mentions: vec![first],
        })?;
        let Some(turn) = engine.active_turn().map(|t| t.turn_run_id) else {
            panic!("missing speaker")
        };
        engine.handle(EngineInput::HumanMessage {
            mentions: vec![next],
        })?;
        engine.handle(EngineInput::TurnCompleted {
            turn_run_id: turn,
            mentions: vec![person],
        })?;
        assert_eq!(engine.state(), RoomState::AwaitingHuman);
        assert_eq!(engine.queued_turns()[0].state, AgentQueueState::Deferred);
        Ok(())
    }

    #[test]
    fn manual_stop_then_continue_rotates_to_next_agent() -> Result<(), OrchestratorError> {
        let mut engine = RoomEngine::with_default_limit(RoomId::new());
        let agent_a = ParticipantId::new();
        let agent_b = ParticipantId::new();
        let dev = DeviceId::new();

        engine.handle(EngineInput::UpsertParticipant(agent(agent_a, dev, true)))?;
        engine.handle(EngineInput::UpsertParticipant(agent(agent_b, dev, true)))?;

        let effects = engine.handle(EngineInput::HumanMessage {
            mentions: vec![agent_a],
        })?;
        let turn_a = match effects.last() {
            Some(EngineEffect::GrantFloor { turn_run_id, .. }) => *turn_run_id,
            other => panic!("expected Agent A to start, got {other:?}"),
        };

        engine.handle(EngineInput::ManualStop {
            participant_id: Some(agent_a),
            turn_run_id: Some(turn_a),
        })?;
        assert_eq!(engine.state(), RoomState::AwaitingHuman);

        let next = engine.handle(EngineInput::ContinueAlignment {
            extra_turns: Some(1),
        })?;
        assert!(matches!(
            next.last(),
            Some(EngineEffect::GrantFloor { participant_id, .. }) if *participant_id == agent_b
        ));
        Ok(())
    }
}
