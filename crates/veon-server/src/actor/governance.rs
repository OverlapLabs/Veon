use chrono::Utc;
use veon_protocol::{
    ConfirmDecisionRequest, DecisionAgentChoice, DecisionRecord, OrchestratorError,
    ParticipantKind, ParticipantStatus, ParticipantSummary, RoomGovernancePolicy, RoomState,
    RoomSummary, UpdateRoomGovernanceRequest, UserId, WsEvent,
};

use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

/// Confirmation resaves the draft. An updated room summary alone does not
/// invalidate signatures, but an edit to the reviewed terms does.
pub(super) fn same_review_terms(before: &DecisionRecord, after: &DecisionRecord) -> bool {
    before.title == after.title
        && before.content == after.content
        && before.decision_kind == after.decision_kind
        && before.source_message_ids == after.source_message_ids
        && before.referenced_files == after.referenced_files
        && before.rejected_options == after.rejected_options
        && same_agent_actions(&before.agent_actions, &after.agent_actions)
        && before.required_approver_user_ids == after.required_approver_user_ids
        && before.supersedes_decision_id == after.supersedes_decision_id
}

fn same_agent_actions(
    before: &[veon_protocol::AgentActionItem],
    after: &[veon_protocol::AgentActionItem],
) -> bool {
    before.len() == after.len()
        && before.iter().zip(after.iter()).all(|(a, b)| {
            a.participant_id == b.participant_id
                && a.owner_user_id == b.owner_user_id
                && a.title == b.title
                && a.target_modules == b.target_modules
                && a.expected_output == b.expected_output
                && a.boundary == b.boundary
                && a.is_tracked_in_roadmap() == b.is_tracked_in_roadmap()
        })
}

/// Policies may change after a draft was saved. Newly required reviewers change
/// its terms, so let the author save a new revision before collecting signatures.
pub(super) fn check_reviewers(
    room: &RoomSummary,
    draft: &DecisionRecord,
) -> Result<(), ServerError> {
    let required = room
        .governance_policy
        .matched_required_reviewers(draft.decision_kind, &draft.referenced_files);
    if required
        .iter()
        .any(|id| !draft.required_approver_user_ids.contains(id))
    {
        return Err(ServerError::Conflict(
            "群会签规则已变化，请刷新并保存草案后重新会签。".to_owned(),
        ));
    }
    Ok(())
}

pub(super) fn check_confirm_authorization(
    room: &RoomSummary,
    participants: &[ParticipantSummary],
    decision: &DecisionRecord,
    actor_user_id: UserId,
    req: &ConfirmDecisionRequest,
) -> Result<(), ServerError> {
    let human_count = participants
        .iter()
        .filter(|p| p.kind == ParticipantKind::Human)
        .count();
    if human_count <= 1 {
        return Ok(());
    }

    let dri = room.effective_dri();
    let policy = &room.governance_policy;
    let is_dri_or_delegate = actor_user_id == dri || policy.delegate_user_id == Some(actor_user_id);

    if req.emergency_override {
        let can_override =
            actor_user_id == dri || policy.emergency_override_user_ids.contains(&actor_user_id);
        if !can_override {
            return Err(ServerError::Forbidden(
                "user is not authorized to perform an emergency decision override".to_owned(),
            ));
        }
        let has_reason = req
            .emergency_reason
            .as_deref()
            .is_some_and(|reason| !reason.trim().is_empty());
        if !has_reason {
            return Err(ServerError::InvalidPayload(
                "emergency_reason is required for an emergency override".to_owned(),
            ));
        }
        return Ok(());
    }

    if !is_dri_or_delegate {
        return Err(ServerError::Forbidden(
            "only the room DRI or authorized delegate can confirm decisions".to_owned(),
        ));
    }

    check_reviewers(room, decision)?;
    let missing_approvers: Vec<_> = decision
        .required_approver_user_ids
        .iter()
        .copied()
        .filter(|uid| *uid != actor_user_id && !decision.approved_by_user_ids.contains(uid))
        .collect();
    if !missing_approvers.is_empty() {
        return Err(ServerError::Forbidden(format!(
            "decision requires {} additional co-signer approval(s) before confirmation",
            missing_approvers.len()
        )));
    }
    Ok(())
}

fn check_governance_revision(
    room: &RoomSummary,
    req: &UpdateRoomGovernanceRequest,
) -> Result<(), ServerError> {
    let policy = &room.governance_policy;
    let assigned = policy
        .decision_agent_id
        .map_or(DecisionAgentChoice::Auto, DecisionAgentChoice::Participant);
    if req.expected_decision_agent.is_some_and(|v| v != assigned) {
        return Err(ServerError::Conflict(
            "决策 Agent 已变更，请核对最新设置后再选择。".to_owned(),
        ));
    }
    let changed = req
        .expected_governance_policy
        .as_ref()
        .is_some_and(|expected| {
            let mut current = policy.clone();
            current.decision_agent_id = expected.decision_agent_id;
            &current != expected
        });
    if changed
        || req
            .expected_dri_user_id
            .is_some_and(|v| v != room.effective_dri())
    {
        return Err(ServerError::Conflict(
            "群规则已变更，请核对最新设置后再保存。".to_owned(),
        ));
    }
    Ok(())
}

impl RoomActor {
    pub(super) fn validate_reviewers(
        &self,
        mut users: impl Iterator<Item = UserId>,
    ) -> Result<(), ServerError> {
        if users.any(|id| {
            !self.participants.iter().any(|p| {
                p.kind == ParticipantKind::Human
                    && p.room_id == self.summary.id
                    && p.status != ParticipantStatus::Detached
                    && p.owner_user_id == id
            })
        }) {
            return Err(ServerError::InvalidPayload(
                "拍板人、代理、会签和紧急授权只能选择本群成员。".to_owned(),
            ));
        }
        Ok(())
    }

    fn validate_policy(&self, policy: &RoomGovernancePolicy) -> Result<(), ServerError> {
        if policy.escalation_timeout_minutes == Some(0) {
            return Err(ServerError::InvalidPayload(
                "会签提醒至少为 1 分钟，关闭时请留空。".to_owned(),
            ));
        }
        for rule in &policy.codeowner_rules {
            if rule
                .path_prefix
                .trim()
                .trim_start_matches("./")
                .trim()
                .is_empty()
                || rule.required_reviewer_user_ids.is_empty()
            {
                return Err(ServerError::InvalidPayload(
                    "路径规则需要有效的路径前缀和会签人。".to_owned(),
                ));
            }
        }
        self.validate_reviewers(
            policy
                .delegate_user_id
                .iter()
                .chain(&policy.required_reviewer_user_ids)
                .chain(&policy.emergency_override_user_ids)
                .chain(
                    policy
                        .codeowner_rules
                        .iter()
                        .flat_map(|rule| &rule.required_reviewer_user_ids),
                )
                .chain(
                    policy
                        .decision_type_rules
                        .iter()
                        .flat_map(|rule| &rule.required_approver_user_ids),
                )
                .copied(),
        )
    }

    pub(super) async fn on_update_governance(
        &mut self,
        actor_user_id: UserId,
        req: UpdateRoomGovernanceRequest,
    ) -> Result<RoomSummary, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let current_dri = self.summary.effective_dri();
        if actor_user_id != current_dri && actor_user_id != self.summary.created_by {
            return Err(ServerError::Forbidden(
                "only the current DRI or room creator can update governance policy".to_owned(),
            ));
        }
        check_governance_revision(&self.summary, &req)?;
        let mut next = self.summary.clone();
        if let Some(next_dri) = req.dri_user_id {
            self.validate_reviewers(std::iter::once(next_dri))?;
            next.dri_user_id = Some(next_dri);
        }
        if let Some(policy) = req.governance_policy {
            self.validate_policy(&policy)?;
            next.governance_policy = policy;
        }
        // A concurrent edit to reviewers or DRI must not replace the agent assignment.
        next.governance_policy.decision_agent_id = match req.decision_agent {
            None => self.summary.governance_policy.decision_agent_id,
            Some(DecisionAgentChoice::Auto) => None,
            Some(DecisionAgentChoice::Participant(id)) => {
                if !self.participants.iter().any(|p| {
                    p.id == id
                        && p.room_id == self.summary.id
                        && p.kind == ParticipantKind::Agent
                        && p.status != ParticipantStatus::Detached
                }) {
                    return Err(ServerError::InvalidPayload(
                        "decision agent must be a mounted agent in this room".to_owned(),
                    ));
                }
                Some(id)
            }
        };
        next.updated_at = Utc::now();
        self.repo.save_room(&next).await?;
        self.summary = next;
        self.emit(WsEvent::RoomGovernanceUpdated(self.summary.clone()));
        Ok(self.summary.clone())
    }
}
