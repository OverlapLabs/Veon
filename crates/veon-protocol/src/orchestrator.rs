use std::collections::VecDeque;

use thiserror::Error;

use crate::domain::{
    AdapterCapabilityMode, DEFAULT_TURN_LIMIT, ParticipantKind, ParticipantStatus, RoomState,
    TurnAbortReason,
};
use crate::ids::{DeviceId, ParticipantId, RoomId, TurnRunId};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineParticipant {
    pub id: ParticipantId,
    pub kind: ParticipantKind,
    pub device_id: Option<DeviceId>,
    pub capability_mode: Option<AdapterCapabilityMode>,
    pub status: ParticipantStatus,
    pub has_approved_context: bool,
}

impl EngineParticipant {
    pub fn is_live_active_agent(&self) -> bool {
        self.kind == ParticipantKind::Agent
            && self.capability_mode == Some(AdapterCapabilityMode::Active)
            && self.status == ParticipantStatus::Live
            && self.device_id.is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveTurn {
    pub turn_run_id: TurnRunId,
    pub participant_id: ParticipantId,
    pub device_id: DeviceId,
    pub round_index: u8,
    pub round_limit: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineInput {
    UpsertParticipant(EngineParticipant),
    SetParticipantStatus {
        participant_id: ParticipantId,
        status: ParticipantStatus,
    },
    MarkContextApproved {
        participant_id: ParticipantId,
    },
    HumanMessage {
        mentions: Vec<ParticipantId>,
    },
    StartAlignment,
    ContinueAlignment {
        extra_turns: Option<u8>,
    },
    ManualStop,
    TurnCompleted {
        turn_run_id: TurnRunId,
        mentions: Vec<ParticipantId>,
    },
    TurnFailed {
        turn_run_id: TurnRunId,
        reason: TurnAbortReason,
    },
    DeviceDisconnected {
        device_id: DeviceId,
    },
    ArchiveRoom,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineEffect {
    GrantFloor {
        turn_run_id: TurnRunId,
        participant_id: ParticipantId,
        device_id: DeviceId,
        round_index: u8,
        round_limit: u8,
    },
    AbortTurn {
        turn_run_id: TurnRunId,
        participant_id: ParticipantId,
        device_id: DeviceId,
        reason: TurnAbortReason,
    },
    StateChanged {
        state: RoomState,
    },
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum OrchestratorError {
    #[error("room is archived and no longer accepts actions")]
    RoomArchived,
    #[error("turn run {0} does not match the active turn")]
    TurnMismatch(TurnRunId),
    #[error("no eligible live active agent available to take the floor")]
    NoEligibleAgent,
    #[error("floor is already held by another agent")]
    FloorBusy,
    #[error("turn budget must be at least 1")]
    InvalidBudget,
}

/// Pure, deterministic room scheduling state machine (zero IO).
///
/// Enforces:
/// - Strict single-speaker Floor Lock (0% random scheduling).
/// - Absolute human preemption (any human message immediately aborts active turns).
/// - `@mention` baton handoff + 2-turn default circuit breaker (`AWAITING_HUMAN`).
/// - Graceful degradation when a local daemon disconnects.
#[derive(Debug, Clone)]
pub struct RoomEngine {
    room_id: RoomId,
    state: RoomState,
    default_turn_limit: u8,
    wave_limit: u8,
    completed_in_wave: u8,
    participants: Vec<EngineParticipant>,
    active_turn: Option<ActiveTurn>,
    last_speaker: Option<ParticipantId>,
    pending_queue: VecDeque<ParticipantId>,
    rotation_enabled: bool,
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
        // Humans always hold highest priority: preempt any running or queued agent turn.
        self.abort_active_turn(TurnAbortReason::HumanInterrupt, effects);
        self.pending_queue.clear();
        self.rotation_enabled = false;

        let mentioned_agents = self.filter_live_active_agents(mentions);
        if mentioned_agents.is_empty() {
            // Default: agents stay silent during normal human-to-human conversation.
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

        // Circuit breaker: pause for humans once wave budget is exhausted.
        if self.completed_in_wave >= self.wave_limit {
            self.pending_queue.clear();
            self.rotation_enabled = false;
            self.set_state(RoomState::AwaitingHuman, effects);
            return Ok(());
        }

        // An agent asking a human for information ends the automatic handoff.
        // The human can answer freely and explicitly resume the agent discussion.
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

        // Deterministic next-speaker selection:
        // 1. Explicit `@OtherAgent` baton handoff in the reply (excluding self).
        let handoff = self
            .filter_live_active_agents(mentions)
            .into_iter()
            .find(|&id| id != finished.participant_id);

        if let Some(target) = handoff {
            self.pending_queue.retain(|&id| id != target);
            self.pending_queue.push_front(target);
            self.dispatch_next_from_queue(effects);
        } else if !self.pending_queue.is_empty() {
            // 2. Next explicitly queued agent (e.g. human @A @B or StartAlignment).
            self.dispatch_next_from_queue(effects);
        } else if self.rotation_enabled && self.live_active_agent_count() == 2 {
            // Explicit ContinueAlignment may rotate between two agents up to the wave limit.
            if let Some(counterpart) = self.pick_rotation_speaker(Some(finished.participant_id)) {
                self.enqueue_unique(counterpart);
                self.dispatch_next_from_queue(effects);
            } else {
                self.rotation_enabled = false;
                self.set_state(RoomState::AwaitingHuman, effects);
            }
        } else {
            // Never force filler or rotation turns when no target is clear.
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

    fn begin_wave(&mut self, limit: u8) {
        self.wave_limit = limit.max(1);
        self.completed_in_wave = 0;
    }

    fn set_state(&mut self, next: RoomState, effects: &mut Vec<EngineEffect>) {
        if self.state != next {
            self.state = next;
            effects.push(EngineEffect::StateChanged { state: next });
        }
    }

    fn abort_active_turn(&mut self, reason: TurnAbortReason, effects: &mut Vec<EngineEffect>) {
        if let Some(active) = self.active_turn.take() {
            effects.push(EngineEffect::AbortTurn {
                turn_run_id: active.turn_run_id,
                participant_id: active.participant_id,
                device_id: active.device_id,
                reason,
            });
        }
    }

    fn enqueue_unique(&mut self, participant_id: ParticipantId) {
        if !self.pending_queue.contains(&participant_id) {
            self.pending_queue.push_back(participant_id);
        }
    }

    fn dispatch_next_from_queue(&mut self, effects: &mut Vec<EngineEffect>) {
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
            let round_limit = self.wave_limit;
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

    fn filter_live_active_agents(&self, ids: &[ParticipantId]) -> Vec<ParticipantId> {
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

    fn ready_alignment_agents(&self) -> Vec<ParticipantId> {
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

    fn has_any_live_active_agent(&self) -> bool {
        self.participants
            .iter()
            .any(EngineParticipant::is_live_active_agent)
    }

    fn live_active_agent_count(&self) -> usize {
        self.participants
            .iter()
            .filter(|p| p.is_live_active_agent())
            .count()
    }

    fn pick_rotation_speaker(&self, previous: Option<ParticipantId>) -> Option<ParticipantId> {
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

#[cfg(test)]
mod tests {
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

        // Start alignment -> Agent A gets 1/2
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

        // Agent A finishes and @mentions Agent B -> Agent B gets 2/2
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

        // Agent B finishes -> circuit breaker pauses at AwaitingHuman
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

        // Human explicitly mentions A -> A speaks, then hands off baton to C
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

        // C finishes without @mentioning anyone in a 3-agent room -> pauses early instead of filler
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

        // Mentioning a passive agent does not grant autonomous floor
        let effects = engine.handle(EngineInput::HumanMessage {
            mentions: vec![passive_id],
        })?;
        assert!(
            !effects
                .iter()
                .any(|e| matches!(e, EngineEffect::GrantFloor { .. }))
        );

        // Start active agent, then disconnect its device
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
