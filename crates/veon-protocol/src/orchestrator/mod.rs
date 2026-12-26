mod queue;
mod types;

use std::collections::VecDeque;

pub use types::{ActiveTurn, EngineEffect, EngineInput, EngineParticipant, OrchestratorError};

use crate::domain::{
    DEFAULT_TURN_LIMIT, ParticipantKind, ParticipantStatus, RoomState, TurnAbortReason,
};
use crate::ids::{DeviceId, ParticipantId, RoomId, TurnRunId};

/// Pure, deterministic room scheduling state machine (zero IO).
///
/// Enforces:
/// - Strict single-speaker Floor Lock (0% random scheduling).
/// - Absolute human preemption (any human message immediately aborts active turns).
/// - `@mention` baton handoff + 2-turn default circuit breaker (`AWAITING_HUMAN`).
/// - Graceful degradation when a local daemon disconnects.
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
    pub(super) rotation_enabled: bool,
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
            rotation_enabled: false,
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
            EngineInput::StartAlignment => self.on_start_alignment(&mut effects)?,
            EngineInput::ContinueAlignment { extra_turns } => {
                self.on_continue_alignment(extra_turns, &mut effects)?;
            }
            EngineInput::ManualStop => {
                self.abort_active_turn(TurnAbortReason::ManualStop, &mut effects);
                self.pending_queue.clear();
                self.rotation_enabled = false;
                self.set_state(RoomState::AwaitingHuman, &mut effects);
            }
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
                self.rotation_enabled = false;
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
            self.rotation_enabled = false;
            if self
                .active_turn
                .as_ref()
                .is_some_and(|turn| turn.participant_id == participant_id)
            {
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
        self.abort_active_turn(TurnAbortReason::HumanInterrupt, effects);
        self.pending_queue.clear();
        self.rotation_enabled = false;

        let mentioned_agents = self.filter_live_active_agents(mentions);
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

    fn on_start_alignment(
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
        self.rotation_enabled = false;
        self.begin_wave(self.default_turn_limit);
        self.enqueue_unique(first);
        for id in candidates.into_iter().skip(1) {
            self.enqueue_unique(id);
        }
        self.dispatch_next_from_queue(effects);
        Ok(())
    }

    fn on_continue_alignment(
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
        let next_speaker = self
            .pick_rotation_speaker(self.last_speaker)
            .ok_or(OrchestratorError::NoEligibleAgent)?;
        self.pending_queue.clear();
        self.rotation_enabled = true;
        self.begin_wave(limit);
        self.enqueue_unique(next_speaker);
        self.dispatch_next_from_queue(effects);
        Ok(())
    }

    fn on_turn_completed(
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

        if self.completed_in_wave >= self.wave_limit {
            self.pending_queue.clear();
            self.rotation_enabled = false;
            self.set_state(RoomState::AwaitingHuman, effects);
            return Ok(());
        }

        if mentions.iter().any(|id| {
            self.participants.iter().any(|participant| {
                participant.id == *id && participant.kind == ParticipantKind::Human
            })
        }) {
            self.pending_queue.clear();
            self.rotation_enabled = false;
            self.set_state(RoomState::AwaitingHuman, effects);
            return Ok(());
        }

        let handoff = self
            .filter_live_active_agents(mentions)
            .into_iter()
            .find(|&id| id != finished.participant_id);

        if let Some(target) = handoff {
            self.pending_queue.retain(|&id| id != target);
            self.pending_queue.push_front(target);
            self.dispatch_next_from_queue(effects);
        } else if !self.pending_queue.is_empty() {
            self.dispatch_next_from_queue(effects);
        } else if self.rotation_enabled && self.live_active_agent_count() == 2 {
            if let Some(counterpart) = self.pick_rotation_speaker(Some(finished.participant_id)) {
                self.enqueue_unique(counterpart);
                self.dispatch_next_from_queue(effects);
            } else {
                self.rotation_enabled = false;
                self.set_state(RoomState::AwaitingHuman, effects);
            }
        } else {
            self.rotation_enabled = false;
            self.set_state(RoomState::AwaitingHuman, effects);
        }
        Ok(())
    }

    fn on_turn_failed(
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
        self.pending_queue.clear();
        self.rotation_enabled = false;
        effects.push(EngineEffect::AbortTurn {
            turn_run_id: failed.turn_run_id,
            participant_id: failed.participant_id,
            device_id: failed.device_id,
            reason,
        });
        self.set_state(RoomState::AwaitingHuman, effects);
        Ok(())
    }

    fn on_device_disconnected(&mut self, device_id: DeviceId, effects: &mut Vec<EngineEffect>) {
        let mut offline_ids = Vec::new();
        for participant in &mut self.participants {
            if participant.device_id == Some(device_id) {
                participant.status = ParticipantStatus::Offline;
                offline_ids.push(participant.id);
            }
        }
        self.pending_queue.retain(|id| !offline_ids.contains(id));

        if self
            .active_turn
            .as_ref()
            .is_some_and(|turn| turn.device_id == device_id)
        {
            self.rotation_enabled = false;
            self.abort_active_turn(TurnAbortReason::DeviceDisconnected, effects);
            self.set_state(RoomState::AwaitingHuman, effects);
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::domain::AdapterCapabilityMode;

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
    fn human_message_preempts_active_agent_and_stays_silent_without_mentions()
    -> Result<(), OrchestratorError> {
        let mut engine = RoomEngine::with_default_limit(RoomId::new());
        let agent_a = ParticipantId::new();
        let dev_a = DeviceId::new();
        engine.handle(EngineInput::UpsertParticipant(agent(agent_a, dev_a, true)))?;

        engine.handle(EngineInput::StartAlignment)?;
        let active_id = engine
            .active_turn()
            .map(|t| t.turn_run_id)
            .ok_or(OrchestratorError::NoEligibleAgent)?;

        let effects = engine.handle(EngineInput::HumanMessage { mentions: vec![] })?;
        assert_eq!(engine.state(), RoomState::AwaitingHuman);
        assert!(engine.active_turn().is_none());
        assert_eq!(
            effects,
            vec![
                EngineEffect::AbortTurn {
                    turn_run_id: active_id,
                    participant_id: agent_a,
                    device_id: dev_a,
                    reason: TurnAbortReason::HumanInterrupt,
                },
                EngineEffect::StateChanged {
                    state: RoomState::AwaitingHuman
                }
            ]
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
}
