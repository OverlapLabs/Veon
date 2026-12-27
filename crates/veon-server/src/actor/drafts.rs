use chrono::Utc;
use veon_protocol::{
    ConfirmDecisionRequest, DecisionId, DecisionRecord, DecisionStatus, MessageId,
    OrchestratorError, RoomState, UpsertDecisionDraftRequest, UserId, VerificationStatus, WsEvent,
};

use crate::actor::decision_lifecycle::default_decision_title;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActor {
    pub(super) async fn on_create_decision(
        &mut self,
        author_user_id: UserId,
        content: &str,
        source_message_ids: &[MessageId],
    ) -> Result<DecisionRecord, ServerError> {
        let draft = self
            .on_upsert_decision_draft(
                author_user_id,
                UpsertDecisionDraftRequest {
                    title: default_decision_title(content),
                    content: content.to_owned(),
                    source_message_ids: source_message_ids.to_vec(),
                    ..Default::default()
                },
            )
            .await?;
        self.on_confirm_decision(author_user_id, draft.id, ConfirmDecisionRequest::default())
            .await
    }

    pub(super) async fn on_upsert_decision_draft(
        &mut self,
        author_user_id: UserId,
        req: UpsertDecisionDraftRequest,
    ) -> Result<DecisionRecord, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        if req.content.trim().is_empty() {
            return Err(ServerError::InvalidPayload(
                "decision content cannot be empty".to_owned(),
            ));
        }

        let handoff = self.build_decision_handoff_context(&req.source_message_ids)?;
        let decision_kind = req.decision_kind.unwrap_or_default();
        let referenced_files = req.referenced_files.unwrap_or(handoff.referenced_files);
        let required_approvers = self.merge_required_approvers(
            decision_kind,
            &referenced_files,
            &req.required_approver_user_ids,
        );
        let version = self.resolve_decision_version(req.supersedes_decision_id)?;
        let title = if req.title.trim().is_empty() {
            default_decision_title(&req.content)
        } else {
            req.title.trim().to_owned()
        };

        let record = if let Some(existing_id) = req.decision_id {
            let existing = self
                .decisions
                .iter_mut()
                .find(|d| d.id == existing_id)
                .ok_or_else(|| {
                    ServerError::NotFound(format!("decision {existing_id} not found"))
                })?;
            if existing.status != DecisionStatus::Draft {
                return Err(ServerError::InvalidPayload(
                    "only draft decisions can be edited in place; start an amendment instead"
                        .to_owned(),
                ));
            }
            let mut next = existing.clone();
            next.title = title;
            next.content = req.content;
            next.decision_kind = decision_kind;
            next.source_message_ids = handoff.source_message_ids;
            next.selected_proposals = handoff.selected_proposals;
            next.discussion_summary = handoff.discussion_summary;
            next.agent_conclusions = handoff.agent_conclusions;
            next.referenced_files = referenced_files;
            next.rejected_options = req.rejected_options;
            next.agent_actions = req.agent_actions;
            next.required_approver_user_ids = required_approvers;
            next.ai_provenance = req.ai_provenance;
            next.supersedes_decision_id = req.supersedes_decision_id;
            next.version = version.max(next.version);
            if !super::governance::same_review_terms(existing, &next) {
                next.approved_by_user_ids.clear();
            }
            existing.clone_from(&next);
            next
        } else {
            let created = DecisionRecord {
                id: DecisionId::new(),
                room_id: self.summary.id,
                author_user_id,
                title,
                content: req.content,
                decision_kind,
                source_message_ids: handoff.source_message_ids,
                selected_proposals: handoff.selected_proposals,
                discussion_summary: handoff.discussion_summary,
                agent_conclusions: handoff.agent_conclusions,
                referenced_files,
                version,
                status: DecisionStatus::Draft,
                rejected_options: req.rejected_options,
                agent_actions: req.agent_actions,
                source_checkpoint_id: self.latest_reset_checkpoint().map(|cp| cp.id),
                evidence_refs: Vec::new(),
                evidences: Vec::new(),
                ai_provenance: req.ai_provenance,
                supersedes_decision_id: req.supersedes_decision_id,
                required_approver_user_ids: required_approvers,
                approved_by_user_ids: vec![author_user_id],
                confirmed_by_user_id: None,
                confirmed_at: None,
                emergency_override: false,
                emergency_reason: None,
                verification_status: VerificationStatus::Unknown,
                created_at: Utc::now(),
                acks: Vec::new(),
            };
            self.decisions.push(created.clone());
            created
        };

        self.repo.save_decision(&record).await?;
        self.emit(WsEvent::DecisionDraftUpdated(record.clone()));
        Ok(record)
    }

    pub(super) async fn on_approve_decision_draft(
        &mut self,
        approver_user_id: UserId,
        decision_id: DecisionId,
    ) -> Result<DecisionRecord, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let record = self
            .decisions
            .iter_mut()
            .find(|d| d.id == decision_id)
            .ok_or_else(|| ServerError::NotFound(format!("decision {decision_id} not found")))?;
        if record.status != DecisionStatus::Draft {
            return Err(ServerError::InvalidPayload(
                "only draft decisions accept co-sign approvals".to_owned(),
            ));
        }
        if !record.approved_by_user_ids.contains(&approver_user_id) {
            record.approved_by_user_ids.push(approver_user_id);
        }
        let updated = record.clone();
        self.repo.save_decision(&updated).await?;
        self.emit(WsEvent::DecisionDraftUpdated(updated.clone()));
        Ok(updated)
    }
}
