use chrono::Utc;
use tokio::time::Instant;
use tracing::warn;
use veon_protocol::{
    DeviceId, EngineInput, MessageKind, OrchestratorError, ParticipantId, RoomMessage,
    SessionAttachMode, TurnAbortPayload, TurnAbortReason, TurnActivityEntry, TurnDeltaPayload,
    TurnDonePayload, TurnFailedPayload, TurnParticipantLabel, TurnRun, TurnRunId, TurnRunStatus,
    TurnStartPayload, TurnStatusPayload, WsEvent,
};

use crate::actor::command::{AppendMessageInput, push_turn_activity};
use crate::actor::mentions::merge_mentions;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

pub(crate) struct ActiveTurnRuntime {
    pub turn: TurnRun,
    pub status_text: String,
    pub active_file: Option<String>,
    pub activity_log: Vec<TurnActivityEntry>,
    pub partial_content: String,
    pub trigger_seq: Option<i64>,
    input_seq: i64,
    pub lease_deadline: Instant,
    pub hard_deadline: Instant,
}

/// A reply can advance its author's cursor only if there is no unread gap.
pub(super) fn consumed_sequence(reply: &RoomMessage) -> i64 {
    match reply.turn_input_seq {
        Some(input) if input < reply.seq.saturating_sub(1) => input,
        _ => reply.seq,
    }
}

impl RoomActor {
    pub(super) fn on_relay_turn_status(
        &mut self,
        payload: TurnStatusPayload,
    ) -> Result<(), ServerError> {
        let lease = self.turn_lease;
        let Some(active) = self.active_turns.get_mut(&payload.turn_run_id) else {
            return Err(OrchestratorError::TurnMismatch(payload.turn_run_id).into());
        };
        active.turn.status = TurnRunStatus::Streaming;
        active.status_text.clone_from(&payload.status_text);
        active.active_file.clone_from(&payload.active_file);
        push_turn_activity(
            &mut active.activity_log,
            &payload.status_text,
            payload.active_file.as_deref(),
        );
        active.lease_deadline = (Instant::now() + lease).min(active.hard_deadline);
        self.emit(WsEvent::TurnStatus(payload));
        Ok(())
    }

    pub(super) fn on_relay_turn_delta(
        &mut self,
        payload: TurnDeltaPayload,
    ) -> Result<(), ServerError> {
        let lease = self.turn_lease;
        let Some(active) = self.active_turns.get_mut(&payload.turn_run_id) else {
            return Err(OrchestratorError::TurnMismatch(payload.turn_run_id).into());
        };
        active.turn.status = TurnRunStatus::Streaming;
        if !payload.delta.is_empty() {
            active.partial_content.push_str(&payload.delta);
        }
        active.lease_deadline = (Instant::now() + lease).min(active.hard_deadline);
        self.emit(WsEvent::TurnDelta(payload));
        Ok(())
    }

    pub(super) async fn on_complete_turn(
        &mut self,
        payload: TurnDonePayload,
    ) -> Result<RoomMessage, ServerError> {
        let Some(mut completed) = self.active_turns.remove(&payload.turn_run_id) else {
            return Err(OrchestratorError::TurnMismatch(payload.turn_run_id).into());
        };
        completed.turn.status = TurnRunStatus::Done;
        completed.turn.ended_at = Some(Utc::now());
        self.repo.save_turn_run(&completed.turn).await?;

        let resolved_mentions =
            merge_mentions(&payload.content, payload.mentions, &self.participants);
        let message = self
            .append_message(AppendMessageInput {
                sender_participant_id: Some(payload.participant_id),
                kind: MessageKind::Chat,
                content: payload.content,
                attachments: Vec::new(),
                referenced_files: payload.referenced_files,
                mentions: resolved_mentions.clone(),
                turn_run_id: Some(payload.turn_run_id),
                reply_to_seq: completed.trigger_seq,
                turn_input_seq: Some(completed.input_seq),
                decision_id: None,
            })
            .await?;
        let consumed = consumed_sequence(&message);
        let default_cursor = self.initial_context_cursor();
        self.context_cursor_by_agent
            .entry(payload.participant_id)
            .and_modify(|cursor| {
                cursor.checkpoint_id = default_cursor.checkpoint_id;
                cursor.round_id = default_cursor.round_id;
                cursor.last_seen_seq = cursor
                    .last_seen_seq
                    .max(default_cursor.last_seen_seq)
                    .max(consumed);
            })
            .or_insert(veon_protocol::RoundContextCursor {
                checkpoint_id: default_cursor.checkpoint_id,
                round_id: default_cursor.round_id,
                last_seen_seq: default_cursor.last_seen_seq.max(consumed),
            });
        self.last_trigger_seq = Some(message.seq);
        for &mentioned_id in &resolved_mentions {
            if mentioned_id != payload.participant_id {
                self.queued_trigger_seqs.insert(mentioned_id, message.seq);
            }
        }

        let effects = self.engine.handle(EngineInput::TurnCompleted {
            turn_run_id: payload.turn_run_id,
            mentions: resolved_mentions,
        })?;
        self.apply_effects(effects).await;
        self.prune_stale_queued_trigger_seqs();
        self.emit_queue_updated();
        Ok(message)
    }

    pub(super) async fn on_fail_turn(
        &mut self,
        payload: &TurnFailedPayload,
    ) -> Result<(), ServerError> {
        if !payload.detail.trim().is_empty() {
            self.pending_abort_details
                .insert(payload.turn_run_id, payload.detail.clone());
        }
        warn!(
            turn_run_id = %payload.turn_run_id,
            detail = %payload.detail,
            "agent turn failed; releasing floor"
        );
        if let Err(err) = self
            .dispatch_engine_input(EngineInput::TurnFailed {
                turn_run_id: payload.turn_run_id,
                reason: payload.reason,
            })
            .await
        {
            self.pending_abort_details.remove(&payload.turn_run_id);
            return Err(err);
        }
        Ok(())
    }

    pub(super) async fn on_abort_turn_effect(
        &mut self,
        turn_run_id: TurnRunId,
        participant_id: ParticipantId,
        reason: TurnAbortReason,
    ) {
        if let Some(mut runtime) = self.active_turns.remove(&turn_run_id) {
            if !runtime.partial_content.trim().is_empty()
                && let Err(err) = self
                    .append_interrupted_draft(
                        participant_id,
                        runtime.partial_content,
                        turn_run_id,
                        runtime.trigger_seq,
                        reason,
                    )
                    .await
            {
                warn!(error = %err, %turn_run_id, "failed to persist interrupted agent draft");
            }

            runtime.turn.status = if matches!(
                reason,
                TurnAbortReason::BridgeError | TurnAbortReason::PolicyBlocked
            ) {
                TurnRunStatus::Failed
            } else {
                TurnRunStatus::Aborted
            };
            runtime.turn.abort_reason = Some(reason);
            runtime.turn.ended_at = Some(Utc::now());
            if let Err(err) = self.repo.save_turn_run(&runtime.turn).await {
                warn!(error = %err, %turn_run_id, "failed to persist terminated turn run");
            }
        }

        let detail = self.pending_abort_details.remove(&turn_run_id);
        self.emit(WsEvent::TurnAbort(TurnAbortPayload {
            turn_run_id,
            room_id: self.summary.id,
            participant_id,
            reason,
            detail,
        }));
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
        let now = Instant::now();
        let trigger_seq = self
            .queued_trigger_seqs
            .remove(&participant_id)
            .or(self.last_trigger_seq);
        self.active_turns.insert(
            turn_run_id,
            ActiveTurnRuntime {
                turn,
                status_text: String::new(),
                active_file: None,
                activity_log: Vec::new(),
                partial_content: String::new(),
                trigger_seq,
                input_seq: self.messages.last().map_or(0, |message| message.seq),
                lease_deadline: now + self.turn_lease,
                hard_deadline: now + self.turn_lease.saturating_mul(3),
            },
        );

        let floor_cursor = self.initial_context_cursor();
        let cursor = {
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
        };
        let discussion_messages: Vec<_> = self
            .messages
            .iter()
            .filter(|m| m.seq > cursor.last_seen_seq)
            // With a mid-turn follow-up, the previous reply sits after the unread input.
            // Its author already has it. Other agents still need to receive it.
            .filter(|m| m.sender_participant_id != Some(participant_id) || m.turn_run_id.is_none())
            .cloned()
            .collect();
        let participant = self.participants.iter().find(|p| p.id == participant_id);
        let mut code_contexts: Vec<_> = self.contexts.values().cloned().collect();
        code_contexts.sort_by_key(|c| c.approved_at);
        let participant_names: Vec<_> = self
            .participants
            .iter()
            .map(|p| TurnParticipantLabel {
                participant_id: p.id,
                display_name: p.display_name.clone(),
                kind: p.kind,
                role_tag: p.role_tag.clone(),
            })
            .collect();

        self.emit(WsEvent::TurnStart(TurnStartPayload {
            turn_run_id,
            room_id: self.summary.id,
            participant_id,
            local_session_ref: participant.and_then(|p| p.local_session_ref.clone()),
            runtime_session_ref: None,
            attach_mode: participant
                .and_then(|p| p.attach_mode)
                .unwrap_or(SessionAttachMode::ContinueInPlace),
            model: participant.and_then(|p| p.model.clone()),
            reasoning_effort: participant.and_then(|p| p.reasoning_effort.clone()),
            round_index,
            round_limit,
            trigger_seq,
            read_only: true,
            baseline_decisions: self.active_decision_baseline(),
            upstream_evidences: self.upstream_evidences.clone(),
            round_summary: self.latest_reset_checkpoint().map(|cp| cp.summary.clone()),
            pinned_checkpoints: self.active_pinned_checkpoints(cursor.round_id),
            code_contexts,
            discussion_messages,
            participant_names,
            context_cursor: Some(cursor),
        }));
    }

    pub(super) fn next_turn_lease_deadline(&self) -> Option<(TurnRunId, Instant)> {
        self.active_turns
            .iter()
            .map(|(&id, rt)| (id, rt.lease_deadline))
            .min_by_key(|&(_, deadline)| deadline)
    }

    pub(super) async fn on_turn_lease_expired(&mut self, turn_run_id: TurnRunId) {
        let Some(participant_id) = self
            .active_turns
            .get(&turn_run_id)
            .map(|rt| rt.turn.participant_id)
        else {
            return;
        };
        warn!(
            %turn_run_id,
            %participant_id,
            "active agent turn lease expired; reclaiming floor"
        );
        if let Err(err) = self
            .dispatch_engine_input(EngineInput::TurnFailed {
                turn_run_id,
                reason: TurnAbortReason::LeaseExpired,
            })
            .await
        {
            warn!(error = %err, "failed to expire turn lease in orchestrator");
        }
    }
}
