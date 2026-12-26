use chrono::Utc;
use tokio::time::Instant;
use tracing::warn;
use veon_protocol::{
    ActiveTurnSnapshot, DeviceId, EngineInput, MessageKind, OrchestratorError, ParticipantId,
    QueuedAgentTurn, RoomMessage, RoomQueueUpdatedPayload, SessionAttachMode, TurnAbortPayload,
    TurnAbortReason, TurnActivityEntry, TurnDeltaPayload, TurnDonePayload, TurnFailedPayload,
    TurnRun, TurnRunId, TurnRunStatus, TurnStartPayload, TurnStatusPayload, WsEvent,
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
    pub lease_deadline: Instant,
    pub hard_deadline: Instant,
}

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

    pub(super) fn emit_queue_updated(&self) {
        self.emit(WsEvent::RoomQueueUpdated(RoomQueueUpdatedPayload {
            room_id: self.summary.id,
            active_turns: self.active_turn_snapshots(),
            queued_turns: self.queued_turn_snapshots(),
        }));
    }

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
            })
            .await?;
        self.context_cursor_by_agent
            .entry(payload.participant_id)
            .and_modify(|cursor| cursor.last_seen_seq = cursor.last_seen_seq.max(message.seq))
            .or_insert(veon_protocol::RoundContextCursor {
                checkpoint_id: None,
                round_id: 0,
                last_seen_seq: message.seq,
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
                lease_deadline: now + self.turn_lease,
                hard_deadline: now + self.turn_lease.saturating_mul(3),
            },
        );

        let cursor = self
            .context_cursor_by_agent
            .entry(participant_id)
            .or_insert(veon_protocol::RoundContextCursor {
                checkpoint_id: None,
                round_id: 0,
                last_seen_seq: 0,
            })
            .clone();
        let unread_messages: Vec<_> = self
            .messages
            .iter()
            .filter(|m| m.seq > cursor.last_seen_seq)
            .cloned()
            .collect();
        let participant = self.participants.iter().find(|p| p.id == participant_id);
        let mut peer_contexts: Vec<_> = self.contexts.values().cloned().collect();
        peer_contexts.sort_by_key(|c| c.approved_at);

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
            peer_contexts: peer_contexts.clone(),
            unread_messages: unread_messages.clone(),
            read_only: true,
            baseline_decisions: self.active_decision_baseline(),
            pinned_checkpoints: self.active_pinned_checkpoints(cursor.round_id),
            code_contexts: peer_contexts,
            discussion_messages: unread_messages,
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
