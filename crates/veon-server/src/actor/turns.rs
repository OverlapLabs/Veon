use chrono::Utc;
use tokio::time::Instant;
use tracing::warn;
use veon_protocol::{
    DeviceId, EngineInput, MessageKind, OrchestratorError, ParticipantId, RoomMessage,
    SessionAttachMode, TurnAbortReason, TurnDeltaPayload, TurnDonePayload, TurnFailedPayload,
    TurnRun, TurnRunId, TurnRunStatus, TurnStartPayload, TurnStatusPayload, WsEvent,
};

use crate::actor::runtime::{RoomActor, merge_mentions};
use crate::error::ServerError;

impl RoomActor {
    pub(super) fn on_relay_turn_status(
        &mut self,
        payload: TurnStatusPayload,
    ) -> Result<(), ServerError> {
        if !self.is_active_turn(payload.turn_run_id) {
            return Err(OrchestratorError::TurnMismatch(payload.turn_run_id).into());
        }
        if let Some(active) = &mut self.active_turn {
            active.status = TurnRunStatus::Streaming;
        }
        self.renew_turn_lease();
        self.emit(WsEvent::TurnStatus(payload));
        Ok(())
    }

    pub(super) fn on_relay_turn_delta(
        &mut self,
        payload: TurnDeltaPayload,
    ) -> Result<(), ServerError> {
        if !self.is_active_turn(payload.turn_run_id) {
            return Err(OrchestratorError::TurnMismatch(payload.turn_run_id).into());
        }
        if let Some(active) = &mut self.active_turn {
            active.status = TurnRunStatus::Streaming;
        }
        self.renew_turn_lease();
        self.emit(WsEvent::TurnDelta(payload));
        Ok(())
    }

    pub(super) async fn on_complete_turn(
        &mut self,
        payload: TurnDonePayload,
    ) -> Result<RoomMessage, ServerError> {
        if !self.is_active_turn(payload.turn_run_id) {
            return Err(OrchestratorError::TurnMismatch(payload.turn_run_id).into());
        }
        if let Some(mut turn) = self.active_turn.clone() {
            turn.status = TurnRunStatus::Done;
            turn.ended_at = Some(Utc::now());
            self.repo.save_turn_run(&turn).await?;
        }
        let resolved_mentions =
            merge_mentions(&payload.content, payload.mentions, &self.participants);
        let message = self
            .append_message(
                Some(payload.participant_id),
                MessageKind::Chat,
                payload.content,
                payload.referenced_files,
                resolved_mentions.clone(),
                Some(payload.turn_run_id),
            )
            .await?;
        self.last_seen_seq_by_agent
            .insert(payload.participant_id, message.seq);
        self.active_turn = None;
        self.clear_turn_deadlines();

        let effects = self.engine.handle(EngineInput::TurnCompleted {
            turn_run_id: payload.turn_run_id,
            mentions: resolved_mentions,
        })?;
        self.apply_effects(effects).await;
        Ok(message)
    }

    pub(super) async fn on_fail_turn(
        &mut self,
        payload: &TurnFailedPayload,
    ) -> Result<(), ServerError> {
        let effects = self.engine.handle(EngineInput::TurnFailed {
            turn_run_id: payload.turn_run_id,
            reason: payload.reason,
        })?;
        if let Some(mut turn) = self.active_turn.take() {
            self.clear_turn_deadlines();
            turn.status = TurnRunStatus::Failed;
            turn.abort_reason = Some(payload.reason);
            turn.ended_at = Some(Utc::now());
            if let Err(err) = self.repo.save_turn_run(&turn).await {
                warn!(error = %err, "failed to persist failed turn run");
            }
        }
        warn!(
            turn_run_id = %payload.turn_run_id,
            detail = %payload.detail,
            "agent turn failed; releasing floor"
        );
        self.apply_effects(effects).await;
        Ok(())
    }

    pub(super) fn is_active_turn(&self, turn_run_id: TurnRunId) -> bool {
        self.active_turn
            .as_ref()
            .is_some_and(|turn| turn.id == turn_run_id)
    }

    pub(super) async fn on_grant_floor(
        &mut self,
        turn_run_id: TurnRunId,
        participant_id: ParticipantId,
        device_id: DeviceId,
        round_index: u8,
        round_limit: u8,
    ) {
        let turn = TurnRun {
            id: turn_run_id,
            room_id: self.summary.id,
            participant_id,
            device_id,
            round_index,
            round_limit,
            status: TurnRunStatus::Queued,
            abort_reason: None,
            started_at: Utc::now(),
            ended_at: None,
        };
        if let Err(err) = self.repo.save_turn_run(&turn).await {
            warn!(error = %err, %turn_run_id, "failed to persist queued turn run");
        }
        self.active_turn = Some(turn);
        self.arm_turn_deadlines();

        let last_seen = self
            .last_seen_seq_by_agent
            .get(&participant_id)
            .copied()
            .unwrap_or(0);
        let unread_messages = self
            .messages
            .iter()
            .filter(|m| m.seq > last_seen)
            .cloned()
            .collect();
        let participant = self.participants.iter().find(|p| p.id == participant_id);
        let local_session_ref = participant.and_then(|p| p.local_session_ref.clone());
        let attach_mode = participant
            .and_then(|p| p.attach_mode)
            .unwrap_or(SessionAttachMode::ContinueInPlace);
        let model = participant.and_then(|p| p.model.clone());
        let reasoning_effort = participant.and_then(|p| p.reasoning_effort.clone());
        let mut peer_contexts: Vec<_> = self.contexts.values().cloned().collect();
        peer_contexts.sort_by_key(|c| c.approved_at);

        self.emit(WsEvent::TurnStart(TurnStartPayload {
            turn_run_id,
            room_id: self.summary.id,
            participant_id,
            local_session_ref,
            attach_mode,
            model,
            reasoning_effort,
            round_index,
            round_limit,
            peer_contexts,
            unread_messages,
            read_only: true,
        }));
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
}
