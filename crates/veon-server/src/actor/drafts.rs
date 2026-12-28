use chrono::Utc;
use veon_protocol::{
    ConfirmDecisionRequest, DecisionId, DecisionRecord, DecisionStatus, MessageId,
    OrchestratorError, RoomState, UpsertDecisionDraftRequest, UserId, VerificationStatus, WsEvent,
};

use crate::actor::decision_lifecycle::default_decision_title;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;
use crate::repo::DraftWrite;

impl RoomActor {
    pub(super) async fn on_create_decision(
        &mut self,
        author_user_id: UserId,
        content: &str,
        source_message_ids: &[MessageId],
    ) -> Result<DecisionRecord, ServerError> {
        self.require_finished_turns()?;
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
        if req.creation_id.is_some()
            && (req.decision_id.is_some() || req.expected_revision.is_some())
        {
            return Err(ServerError::InvalidPayload(
                "新草案编号不能用于修改已有草案。".into(),
            ));
        }

        let discussion_review = self.draft_discussion_review(req.discussion_review)?;
        let handoff = self.build_decision_handoff_context(&req.source_message_ids)?;
        let decision_kind = req.decision_kind.unwrap_or_default();
        let referenced_files = req.referenced_files.unwrap_or(handoff.referenced_files);
        let required_approvers = self.merge_required_approvers(
            decision_kind,
            &referenced_files,
            &req.required_approver_user_ids,
        );
        self.validate_reviewers(required_approvers.iter().copied())?;
        let version = self.resolve_decision_version(req.supersedes_decision_id)?;
        let title = if req.title.trim().is_empty() {
            default_decision_title(&req.content)
        } else {
            req.title.trim().to_owned()
        };

        let record = if let Some(existing_id) = req.decision_id {
            let existing = self.reviewed_draft(existing_id, req.expected_revision)?;
            let mut next = existing.clone();
            next.discussion_review = Some(discussion_review);
            next.title = title;
            next.content = req.content;
            next.decision_kind = decision_kind;
            next.source_message_ids = handoff.source_message_ids;
            next.selected_proposals = handoff.selected_proposals;
            next.discussion_summary = handoff.discussion_summary;
            next.agent_conclusions = handoff.agent_conclusions;
            next.referenced_files = referenced_files;
            next.rejected_options = req.rejected_options;
            next.agent_actions =
                normalize_assignment_ids(existing_id, req.agent_actions, &existing.agent_actions);
            next.required_approver_user_ids = required_approvers;
            next.ai_provenance = req.ai_provenance;
            next.supersedes_decision_id = req.supersedes_decision_id;
            next.version = version.max(next.version);
            if !super::governance::same_review_terms(existing, &next) {
                next.draft_revision = next.draft_revision.checked_add(1).ok_or_else(|| {
                    ServerError::Conflict("草案修订次数已达上限，请另存新草案。".to_owned())
                })?;
                next.approved_by_user_ids.clear();
            }
            next
        } else {
            let id = req.creation_id.unwrap_or_default();
            let agent_actions = normalize_assignment_ids(id, req.agent_actions, &[]);
            DecisionRecord {
                id,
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
                draft_revision: 1,
                discussion_review: Some(discussion_review),
                status: DecisionStatus::Draft,
                rejected_options: req.rejected_options,
                agent_actions,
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
            }
        };
        self.save_draft(record, req.decision_id.is_none()).await
    }

    fn draft_discussion_review(
        &self,
        review: Option<veon_protocol::DiscussionReview>,
    ) -> Result<veon_protocol::DiscussionReview, ServerError> {
        let current = veon_protocol::DiscussionReview {
            round_id: self.current_round_id(),
            through_seq: self.messages.last().map_or(0, |m| m.seq),
        };
        let Some(review) = review else {
            return Ok(current);
        };
        if !(0..=current.through_seq).contains(&review.through_seq)
            || review.round_id > current.round_id
        {
            return Err(ServerError::InvalidPayload(
                "无效的讨论范围，请刷新群聊。".to_owned(),
            ));
        }
        Ok(review)
    }

    pub(super) fn check_discussion_review(
        &self,
        review: Option<&veon_protocol::DiscussionReview>,
    ) -> Result<(), ServerError> {
        let Some(review) = review else { return Ok(()) };
        if review.round_id != self.current_round_id()
            || review.through_seq < 0
            || review.through_seq > self.messages.last().map_or(0, |m| m.seq)
            || self
                .messages
                .iter()
                .rev()
                .take_while(|m| m.seq > review.through_seq)
                .any(|m| !m.is_interrupted && m.kind != veon_protocol::MessageKind::System)
        {
            return Err(ServerError::Conflict(
                "群里有新内容，请核对后再提交。".to_owned(),
            ));
        }
        Ok(())
    }

    pub(super) fn reviewed_draft(
        &self,
        decision_id: DecisionId,
        expected_revision: Option<u32>,
    ) -> Result<&DecisionRecord, ServerError> {
        let draft = self
            .decisions
            .iter()
            .find(|d| d.id == decision_id)
            .ok_or_else(|| ServerError::NotFound(format!("decision {decision_id} not found")))?;
        if draft.status != DecisionStatus::Draft {
            return Err(ServerError::InvalidPayload(
                "草案已确认或被替代，请查看最新结论。".to_owned(),
            ));
        }
        if expected_revision.is_some_and(|revision| revision != draft.draft_revision) {
            return Err(ServerError::Conflict(
                "其他成员已修改草案，请重新审阅后再提交。".to_owned(),
            ));
        }
        Ok(draft)
    }

    async fn save_draft(
        &mut self,
        record: DecisionRecord,
        creating: bool,
    ) -> Result<DecisionRecord, ServerError> {
        let previous = self.decisions.iter().find(|d| d.id == record.id);
        if creating && let Some(existing) = previous {
            // An identical first save may recover the original response, including
            // signatures received since then. Never convert a retry into an edit.
            if existing.author_user_id == record.author_user_id
                && existing.status == DecisionStatus::Draft
                && existing.draft_revision == 1
                && existing.discussion_review == record.discussion_review
                && existing.ai_provenance == record.ai_provenance
                && super::governance::same_review_terms(existing, &record)
            {
                return Ok(existing.clone());
            }
            return Err(DraftWrite::conflict());
        }
        self.repo
            .save_draft(DraftWrite {
                previous,
                draft: &record,
            })
            .await?;
        if let Some(current) = self.decisions.iter_mut().find(|d| d.id == record.id) {
            current.clone_from(&record);
        } else {
            self.decisions.push(record.clone());
        }
        self.emit(WsEvent::DecisionDraftUpdated(record.clone()));
        Ok(record)
    }

    pub(super) async fn on_approve_decision_draft(
        &mut self,
        approver_user_id: UserId,
        decision_id: DecisionId,
        request: veon_protocol::ApproveDecisionDraftRequest,
    ) -> Result<DecisionRecord, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let mut record = self
            .reviewed_draft(decision_id, request.expected_revision)?
            .clone();
        super::governance::check_reviewers(&self.summary, &record)?;
        self.check_discussion_review(
            request
                .discussion_review
                .as_ref()
                .or(record.discussion_review.as_ref()),
        )?;
        if !record.approved_by_user_ids.contains(&approver_user_id) {
            record.approved_by_user_ids.push(approver_user_id);
        }
        self.save_draft(record, false).await
    }
}

/// Ensures every assignment carries a stable identifier that survives edits, retries, and amendments.
fn normalize_assignment_ids(
    decision_id: DecisionId,
    mut actions: Vec<veon_protocol::AgentActionItem>,
    previous: &[veon_protocol::AgentActionItem],
) -> Vec<veon_protocol::AgentActionItem> {
    let mut used = std::collections::HashSet::new();
    for action in &mut actions {
        action.id = action
            .id
            .take()
            .map(|id| id.trim().to_owned())
            .filter(|id| !id.is_empty());
        if let Some(id) = &action.id {
            if !used.insert(id.clone()) {
                action.id = None;
            }
        }
    }
    let mut next_slot: usize = 0;
    for (idx, action) in actions.iter_mut().enumerate() {
        if action.id.is_some() {
            continue;
        }
        let reused = previous.get(idx).and_then(|prev| {
            let prev_id = prev.id.as_deref()?;
            if !used.contains(prev_id)
                && prev.participant_id == action.participant_id
                && prev.owner_user_id == action.owner_user_id
                && prev.title == action.title
            {
                Some(prev_id.to_owned())
            } else {
                None
            }
        });
        let assigned = reused.unwrap_or_else(|| {
            loop {
                let candidate = format!("{decision_id}:a{next_slot}");
                next_slot += 1;
                if !used.contains(&candidate) {
                    break candidate;
                }
            }
        });
        used.insert(assigned.clone());
        action.id = Some(assigned);
    }
    actions
}
