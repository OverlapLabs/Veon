use std::collections::HashSet;

use chrono::Utc;
use veon_protocol::{
    AiProvenance, Checkpoint, CheckpointId, CheckpointKind, DecisionRecord, MessageId,
    OrchestratorError, RoomState, RoundContextCursor, WsEvent,
};

use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActor {
    /// Share a reviewed note as ordinary Markdown. Quoted mentions must neither
    /// schedule turns nor interrupt work already in progress.
    pub(super) async fn on_publish_summary(
        &mut self,
        author: veon_protocol::UserId,
        request: veon_protocol::PublishSummaryRequest,
    ) -> Result<veon_protocol::RoomMessage, ServerError> {
        use veon_protocol::{MessageKind, ParticipantKind, ParticipantStatus};

        let author = self
            .participants
            .iter()
            .find(|p| {
                p.kind == ParticipantKind::Human
                    && p.owner_user_id == author
                    && p.status != ParticipantStatus::Detached
            })
            .ok_or_else(|| ServerError::Forbidden("room membership required".to_owned()))?;
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let summary = request.summary.trim();
        if summary.is_empty() || summary.contains('\0') || summary.chars().count() > 8000 {
            return Err(ServerError::InvalidPayload(
                "invalid discussion summary".to_owned(),
            ));
        }
        let ids: HashSet<_> = request.source_message_ids.into_iter().collect();
        let refs: Vec<_> = self
            .messages
            .iter()
            .filter(|m| ids.contains(&m.id) && m.kind == MessageKind::Chat && !m.is_interrupted)
            .map(|m| format!("#{}", m.seq))
            .collect();
        if refs.is_empty() || refs.len() != ids.len() || refs.len() > 96 {
            return Err(ServerError::InvalidPayload(
                "invalid discussion sources".to_owned(),
            ));
        }
        self.append_message(super::command::AppendMessageInput {
            sender_participant_id: Some(author.id),
            kind: MessageKind::Chat,
            content: format!(
                "**讨论小结**\n\n{summary}\n\n来源消息 · {}",
                refs.join("、")
            ),
            attachments: Vec::new(),
            referenced_files: Vec::new(),
            mentions: Vec::new(),
            turn_run_id: None,
            reply_to_seq: None,
            turn_input_seq: None,
            decision_id: None,
            turn_context: None,
        })
        .await
    }

    pub(super) fn latest_reset_checkpoint(&self) -> Option<&Checkpoint> {
        self.checkpoints
            .iter()
            .filter(|checkpoint| checkpoint.resets_context)
            .max_by(|a, b| {
                a.boundary_seq
                    .cmp(&b.boundary_seq)
                    .then_with(|| a.round_id.cmp(&b.round_id))
                    .then_with(|| a.created_at.cmp(&b.created_at))
            })
    }

    pub(super) fn current_round_id(&self) -> u32 {
        self.latest_reset_checkpoint()
            .map_or(0, |checkpoint| checkpoint.round_id)
    }

    pub(super) fn initial_context_cursor(&self) -> RoundContextCursor {
        match self.latest_reset_checkpoint() {
            Some(checkpoint) => RoundContextCursor {
                checkpoint_id: Some(checkpoint.id),
                round_id: checkpoint.round_id,
                last_seen_seq: checkpoint.boundary_seq,
            },
            None => RoundContextCursor {
                checkpoint_id: None,
                round_id: 0,
                last_seen_seq: 0,
            },
        }
    }

    pub(super) async fn on_create_checkpoint(
        &mut self,
        request: veon_protocol::CreateCheckpointRequest,
    ) -> Result<Checkpoint, ServerError> {
        if request.kind == CheckpointKind::Decision {
            return Err(ServerError::InvalidPayload(
                "请通过确认决策创建决策检查点。".to_owned(),
            ));
        }
        let review = request.discussion_review.as_ref();
        if request.kind.resets_context() {
            self.check_discussion_review(review)?;
            self.require_finished_turns()?;
        } else if review.is_some_and(|r| r.round_id != self.current_round_id()) {
            // New messages do not invalidate a pin, but a new round changes where it lands.
            return Err(ServerError::Conflict(
                "讨论已换轮，请核对后再置顶。".to_owned(),
            ));
        }
        let mut missing: HashSet<_> = request.source_message_ids.iter().copied().collect();
        for message in self.messages.iter().rev() {
            if missing.is_empty() {
                break;
            }
            if message.kind == veon_protocol::MessageKind::Chat && !message.is_interrupted {
                missing.remove(&message.id);
            }
        }
        let inconsistent = request.ai_provenance.as_ref().is_some_and(|source| {
            source.source_message_ids != request.source_message_ids
                || source
                    .source_checkpoint_id
                    .is_some_and(|id| !self.checkpoints.iter().any(|cp| cp.id == id))
        });
        if !missing.is_empty() || inconsistent {
            return Err(ServerError::InvalidPayload(
                "请核对检查点的消息来源。".to_owned(),
            ));
        }
        if let Some(target) = &request.assignment {
            if request.kind != CheckpointKind::Blocked
                || !self.decisions.iter().any(|decision| {
                    decision.id == target.decision_id
                        && decision.status.is_effective_baseline()
                        && decision
                            .agent_actions
                            .iter()
                            .any(|a| a.id.as_ref() == Some(&target.assignment_id))
                        && !super::verification::accepted(decision, &target.assignment_id)
                })
            {
                return Err(ServerError::InvalidPayload("该分工不能再报告阻塞。".into()));
            }
            if self
                .checkpoints
                .iter()
                .any(|c| c.assignment.as_ref() == Some(target) && c.resolved_at.is_none())
            {
                return Err(ServerError::Conflict("这项分工已有未解除的阻塞。".into()));
            }
        }
        let mut checkpoint = self.prepare_checkpoint(
            request.kind,
            &request.title,
            &request.summary,
            request.source_message_ids,
            request.ai_provenance,
        )?;
        checkpoint.assignment = request.assignment;
        self.persist_checkpoint(checkpoint).await
    }

    pub(super) fn prepare_checkpoint(
        &self,
        kind: CheckpointKind,
        title: &str,
        summary: &str,
        source_message_ids: Vec<MessageId>,
        ai_provenance: Option<AiProvenance>,
    ) -> Result<Checkpoint, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let title = title.trim().to_owned();
        let summary = summary.trim().to_owned();
        if title.is_empty() || summary.is_empty() {
            return Err(ServerError::InvalidPayload(
                "checkpoint title and summary cannot be empty".to_owned(),
            ));
        }

        let current_round = self.current_round_id();
        let round_id = current_round.saturating_add(u32::from(kind.resets_context()));
        let boundary_seq = self.messages.last().map_or(0, |message| message.seq);

        Ok(Checkpoint {
            id: CheckpointId::new(),
            room_id: self.summary.id,
            round_id,
            kind,
            title,
            summary,
            source_message_ids,
            boundary_seq,
            resets_context: kind.resets_context(),
            ai_provenance,
            resolved_at: None,
            upstream_review_for: None,
            assignment: None,
            created_at: Utc::now(),
        })
    }

    pub(super) async fn persist_checkpoint(
        &mut self,
        checkpoint: Checkpoint,
    ) -> Result<Checkpoint, ServerError> {
        self.repo.save_checkpoint(&checkpoint).await?;
        self.publish_checkpoint(&checkpoint);
        Ok(checkpoint)
    }

    pub(super) fn publish_checkpoint(&mut self, checkpoint: &Checkpoint) {
        self.checkpoints.push(checkpoint.clone());
        if checkpoint.resets_context {
            // A failed save or an ordinary pin must leave deferred work intact.
            self.last_trigger_seq = None;
            self.queued_trigger_seqs.clear();
            if self.engine.seal_round() {
                self.emit_queue_updated();
            }
            for cursor in self.context_cursor_by_agent.values_mut() {
                cursor.checkpoint_id = Some(checkpoint.id);
                cursor.round_id = checkpoint.round_id;
                cursor.last_seen_seq = cursor.last_seen_seq.max(checkpoint.boundary_seq);
            }
        }
        self.emit(WsEvent::CheckpointCreated(
            veon_protocol::CheckpointCreatedPayload {
                checkpoint: checkpoint.clone(),
            },
        ));
    }

    pub(super) async fn on_resolve_checkpoint(
        &mut self,
        checkpoint_id: CheckpointId,
    ) -> Result<Checkpoint, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let Some(existing) = self
            .checkpoints
            .iter_mut()
            .find(|item| item.id == checkpoint_id)
        else {
            return Err(ServerError::NotFound(format!(
                "checkpoint {checkpoint_id} not found"
            )));
        };
        if existing.resets_context {
            return Err(ServerError::InvalidPayload(
                "only a pinned checkpoint can be resolved".to_owned(),
            ));
        }
        if existing.resolved_at.is_some() {
            return Ok(existing.clone());
        }
        let mut updated = existing.clone();
        updated.resolved_at = Some(Utc::now());
        self.repo.save_checkpoint(&updated).await?;
        existing.clone_from(&updated);
        self.emit(WsEvent::CheckpointUpdated(updated.clone()));
        Ok(updated)
    }

    pub(super) fn active_pinned_checkpoints(&self, round_id: u32) -> Vec<Checkpoint> {
        self.checkpoints
            .iter()
            .filter(|checkpoint| {
                !checkpoint.resets_context
                    && checkpoint.resolved_at.is_none()
                    && (checkpoint.round_id == round_id
                        || (checkpoint.kind == CheckpointKind::Blocked
                            && checkpoint.round_id < round_id))
            })
            .cloned()
            .collect()
    }

    pub(super) fn active_decision_baseline(&self) -> Vec<DecisionRecord> {
        let mut baseline = Vec::new();
        for decision in &self.inherited_decisions {
            if decision.status.is_effective_baseline() {
                baseline.push(decision.clone());
            }
        }
        for decision in &self.decisions {
            if decision.status.is_effective_baseline()
                && !baseline.iter().any(|existing| existing.id == decision.id)
            {
                baseline.push(decision.clone());
            }
        }
        baseline
    }
}
