use std::collections::HashSet;

use chrono::Utc;
use veon_protocol::{
    CheckpointKind, ConfirmDecisionRequest, DecisionAck, DecisionAckStatus, DecisionId,
    DecisionRecord, DecisionStatus, DecisionStatusPayload, HandoffCreatedPayload, MessageKind,
    OrchestratorError, ParticipantId, ParticipantKind, ParticipantSummary, RoomMessage, RoomState,
    UserId, WsEvent,
};

use crate::actor::command::AppendMessageInput;
use crate::actor::decision_lifecycle::{decision_sync_payload, matches_assignment};
use crate::actor::governance::check_confirm_authorization;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;
use crate::repo::DecisionConfirmation;

impl RoomActor {
    pub(super) fn require_finished_turns(&self) -> Result<(), ServerError> {
        if !self.active_turns.is_empty() || self.engine.active_turn().is_some() {
            return Err(ServerError::Conflict(
                "Agent 仍在回答，请等发言结束或先保存草案。".to_owned(),
            ));
        }

        Ok(())
    }

    pub(super) async fn on_confirm_decision(
        &mut self,
        actor_user_id: UserId,
        decision_id: DecisionId,
        req: ConfirmDecisionRequest,
    ) -> Result<DecisionRecord, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let mut confirmed = self
            .reviewed_draft(decision_id, req.expected_revision)?
            .clone();
        check_confirm_authorization(
            &self.summary,
            &self.participants,
            &confirmed,
            actor_user_id,
            &req,
        )?;

        self.check_discussion_review(
            req.discussion_review
                .as_ref()
                .or(confirmed.discussion_review.as_ref()),
        )?;
        self.require_finished_turns()?;

        // Reject the entire request before changing a baseline or sealing a round.
        let requested = req.handoff_participant_ids.as_deref().unwrap_or_default();
        let target_agents = self.handoff_targets(&confirmed, requested)?;
        let previous = confirmed
            .supersedes_decision_id
            .map(|id| self.superseded_index(id))
            .transpose()?;
        let cp_title = if confirmed.title.trim().is_empty() {
            "Decision confirmed"
        } else {
            &confirmed.title
        };
        let checkpoint = self.prepare_checkpoint(
            CheckpointKind::Decision,
            cp_title,
            &confirmed.content,
            confirmed.source_message_ids.clone(),
            None,
        )?;

        let now = Utc::now();
        confirmed.acks = target_agents
            .iter()
            .map(|agent| DecisionAck {
                delivery: None,
                participant_id: agent.id,
                status: DecisionAckStatus::Pending,
                detail: None,
                updated_at: now,
            })
            .collect();

        confirmed.status = DecisionStatus::Confirmed;
        confirmed.discussion_review = None;
        confirmed.source_checkpoint_id = Some(checkpoint.id);
        confirmed.confirmed_by_user_id = Some(actor_user_id);
        confirmed.confirmed_at = Some(now);
        confirmed.emergency_override = req.emergency_override;
        confirmed.emergency_reason = req.emergency_reason.map(|s| s.trim().to_owned());
        if !confirmed.approved_by_user_ids.contains(&actor_user_id) {
            confirmed.approved_by_user_ids.push(actor_user_id);
        }
        let message = self.confirmation_message(actor_user_id, &confirmed);
        self.repo
            .confirm_decision(DecisionConfirmation {
                decision: &confirmed,
                checkpoint: &checkpoint,
                message: &message,
            })
            .await?;

        if let Some(index) = previous {
            self.decisions[index].status = DecisionStatus::Superseded;
            self.emit(WsEvent::DecisionSuperseded(DecisionStatusPayload {
                decision_id: self.decisions[index].id,
                status: DecisionStatus::Superseded,
            }));
            self.emit(WsEvent::DecisionUpdated(self.decisions[index].clone()));
        }
        if let Some(draft) = self.decisions.iter_mut().find(|d| d.id == decision_id) {
            draft.clone_from(&confirmed);
        }
        self.publish_checkpoint(&checkpoint);
        self.publish_message(&message);
        self.broadcast_confirmed_decision(&confirmed, &target_agents);
        Ok(confirmed)
    }

    fn handoff_targets(
        &self,
        draft: &DecisionRecord,
        requested: &[ParticipantId],
    ) -> Result<Vec<ParticipantSummary>, ServerError> {
        let mut seen = HashSet::new();
        let mut targets = Vec::new();
        for &id in requested.iter().filter(|&&id| seen.insert(id)) {
            let Some(agent) = self
                .participants
                .iter()
                .find(|p| p.id == id && matches_assignment(draft, p))
            else {
                return Err(ServerError::InvalidPayload(format!(
                    "handoff target {id} requires a matching room agent and assignment owner"
                )));
            };
            targets.push(agent.clone());
        }
        Ok(targets)
    }

    fn superseded_index(&self, old_id: DecisionId) -> Result<usize, ServerError> {
        let Some(index) = self.decisions.iter().position(|d| d.id == old_id) else {
            return Err(ServerError::NotFound(format!(
                "superseded decision {old_id} not found"
            )));
        };
        if !self.decisions[index].status.is_effective_baseline() {
            return Err(ServerError::InvalidPayload(
                "amend the latest confirmed version of the decision".to_owned(),
            ));
        }
        Ok(index)
    }

    fn confirmation_message(
        &self,
        actor_user_id: UserId,
        confirmed: &DecisionRecord,
    ) -> RoomMessage {
        let author_participant = self
            .participants
            .iter()
            .find(|p| p.kind == ParticipantKind::Human && p.owner_user_id == actor_user_id)
            .map(|p| p.id);
        let message_content = if confirmed.emergency_override {
            format!(
                "[紧急变更审计] {}（原因：{}）",
                confirmed.content,
                confirmed.emergency_reason.as_deref().unwrap_or("紧急变更")
            )
        } else {
            confirmed.content.clone()
        };
        self.prepare_message(AppendMessageInput {
            sender_participant_id: author_participant,
            kind: MessageKind::Decision,
            content: message_content,
            attachments: Vec::new(),
            referenced_files: confirmed.referenced_files.clone(),
            mentions: Vec::new(),
            turn_run_id: None,
            reply_to_seq: None,
            turn_input_seq: None,
            decision_id: Some(confirmed.id),
            turn_context: None,
        })
    }

    fn broadcast_confirmed_decision(
        &self,
        confirmed: &DecisionRecord,
        target_agents: &[ParticipantSummary],
    ) {
        self.emit(WsEvent::DecisionConfirmed(DecisionStatusPayload {
            decision_id: confirmed.id,
            status: confirmed.status,
        }));
        self.emit(WsEvent::DecisionUpdated(confirmed.clone()));

        if target_agents.is_empty() {
            return;
        }
        let active_decisions = self.active_decision_baseline();
        for agent in target_agents {
            self.emit(WsEvent::HandoffCreated(HandoffCreatedPayload {
                decision_id: confirmed.id,
                participant_id: agent.id,
            }));
            self.emit(WsEvent::DecisionSync(decision_sync_payload(
                confirmed,
                agent,
                &active_decisions,
            )));
        }
    }
}
