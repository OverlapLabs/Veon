use chrono::Utc;
use veon_protocol::{
    AmendDecisionRequest, CheckpointKind, DecisionAck, DecisionAckPayload,
    DecisionAckStatus::{Adopted, Rejected},
    DecisionId, DecisionKind, DecisionRecord, DecisionStatusPayload, DecisionSyncPayload,
    EvidenceId, EvidenceRecord, HandoffStatusUpdatedPayload, MessageKind, OrchestratorError,
    ParticipantKind,
    ParticipantStatus::{Live, Offline},
    ParticipantSummary, RoomState, UpsertDecisionDraftRequest, UserId, VerificationStatus,
    VerifyDecisionRequest, WsEvent,
};

use crate::actor::command::AppendMessageInput;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActor {
    pub(super) async fn on_amend_decision(
        &mut self,
        author_user_id: UserId,
        old_decision_id: DecisionId,
        req: AmendDecisionRequest,
    ) -> Result<DecisionRecord, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let old = self
            .decisions
            .iter()
            .find(|d| d.id == old_decision_id)
            .cloned()
            .ok_or_else(|| {
                ServerError::NotFound(format!("decision {old_decision_id} not found"))
            })?;
        if !old.status.is_effective_baseline() {
            return Err(ServerError::InvalidPayload(
                "only confirmed decisions can be amended".to_owned(),
            ));
        }

        let anchor_title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map_or_else(
                || format!("修订决策 v{}: {}", old.version.max(1), old.title),
                ToOwned::to_owned,
            );
        let anchor_summary = req
            .summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map_or_else(
                || format!("基于决策 {} 发起新一轮修订讨论。", old.id),
                ToOwned::to_owned,
            );
        self.create_checkpoint(
            CheckpointKind::ScopeChange,
            anchor_title,
            anchor_summary,
            old.source_message_ids.clone(),
        )
        .await?;

        self.on_upsert_decision_draft(
            author_user_id,
            UpsertDecisionDraftRequest {
                decision_id: None,
                title: old.title,
                content: old.content,
                decision_kind: Some(old.decision_kind),
                source_message_ids: old.source_message_ids,
                referenced_files: Some(old.referenced_files),
                rejected_options: old.rejected_options,
                agent_actions: old.agent_actions,
                required_approver_user_ids: old.required_approver_user_ids,
                ai_provenance: None,
                supersedes_decision_id: Some(old.id),
            },
        )
        .await
    }

    pub(super) async fn on_verify_decision(
        &mut self,
        decision_id: DecisionId,
        req: VerifyDecisionRequest,
    ) -> Result<DecisionRecord, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        if req.evidences.is_empty() {
            return Err(ServerError::InvalidPayload(
                "at least one verification evidence is required".to_owned(),
            ));
        }
        let index = self
            .decisions
            .iter()
            .position(|d| d.id == decision_id)
            .ok_or_else(|| ServerError::NotFound(format!("decision {decision_id} not found")))?;
        let mut updated = self.decisions[index].clone();
        if !updated.status.is_effective_baseline() {
            return Err(ServerError::InvalidPayload(
                "only confirmed decisions can be verified".to_owned(),
            ));
        }
        let mut created_evidences = Vec::new();
        for ev in req.evidences {
            if ev.kind.trim().is_empty()
                || ev.reference.trim().is_empty()
                || ev.summary.trim().is_empty()
            {
                return Err(ServerError::InvalidPayload(
                    "evidence kind, reference, and summary cannot be empty".to_owned(),
                ));
            }
            let record = EvidenceRecord {
                id: EvidenceId::new(),
                kind: ev.kind.trim().to_owned(),
                reference: ev.reference.trim().to_owned(),
                summary: ev.summary.trim().to_owned(),
                verification_status: ev
                    .verification_status
                    .unwrap_or(VerificationStatus::Verified),
                created_at: Utc::now(),
            };
            created_evidences.push(record);
        }

        // Each submission is a new assessment. A past success cannot mask a regression.
        updated.verification_status = if created_evidences
            .iter()
            .any(|ev| ev.verification_status == VerificationStatus::Failed)
        {
            VerificationStatus::Failed
        } else if created_evidences
            .iter()
            .all(|ev| ev.verification_status == VerificationStatus::Verified)
        {
            VerificationStatus::Verified
        } else {
            VerificationStatus::Pending
        };
        for ev in created_evidences {
            self.repo.save_evidence(&ev).await?;
            updated.evidence_refs.push(ev.id);
            updated.evidences.push(ev);
        }
        self.repo.save_decision(&updated).await?;
        self.decisions[index] = updated.clone();
        if updated.verification_status == VerificationStatus::Verified {
            self.emit(WsEvent::DecisionVerified(DecisionStatusPayload {
                decision_id: updated.id,
                status: updated.status,
            }));
        }
        self.emit(WsEvent::DecisionUpdated(updated.clone()));
        Ok(updated)
    }

    pub(super) async fn on_report_decision_ack(
        &mut self,
        payload: DecisionAckPayload,
    ) -> Result<DecisionRecord, ServerError> {
        let now = Utc::now();
        let ack = DecisionAck {
            participant_id: payload.participant_id,
            status: payload.status,
            detail: payload.detail.clone(),
            updated_at: now,
        };
        let id = payload.decision_id;
        let record = self
            .decisions
            .iter_mut()
            .find(|d| d.id == id && d.room_id == payload.room_id)
            .ok_or_else(|| ServerError::NotFound(format!("decision {id} not found")))?;
        if !record.status.is_effective_baseline() {
            return Err(ServerError::InvalidPayload(
                "handoff is no longer active".to_owned(),
            ));
        }
        let recipient = self
            .participants
            .iter()
            .find(|p| p.id == ack.participant_id && matches_assignment(record, p))
            .ok_or_else(|| ServerError::InvalidPayload("invalid handoff assignment".into()))?;
        let existing = record
            .acks
            .iter_mut()
            .find(|a| a.participant_id == ack.participant_id)
            .ok_or_else(|| ServerError::InvalidPayload("not a handoff recipient".to_owned()))?;
        // Late delivery receipts must not erase a participant's explicit response.
        let explicit = |status| matches!(status, Adopted | Rejected);
        if explicit(existing.status) && !explicit(ack.status) {
            return Ok(record.clone());
        }
        self.repo
            .update_decision_ack(self.summary.id, payload.decision_id, &ack)
            .await?;
        *existing = ack;
        let updated = record.clone();
        self.emit(WsEvent::HandoffStatusUpdated(HandoffStatusUpdatedPayload {
            decision_id: payload.decision_id,
            participant_id: payload.participant_id,
            status: payload.status,
            detail: payload.detail.clone(),
        }));
        self.emit(WsEvent::DecisionUpdated(updated.clone()));

        if payload.status == Adopted
            && let Some(ctx) = self.contexts.get_mut(&payload.participant_id)
        {
            ctx.last_handoff_at = Some(now);
            let ctx_clone = ctx.clone();
            let _ = self.repo.save_context_packet(&ctx_clone).await;
            self.emit(WsEvent::ContextPublished(ctx_clone));
        }
        if payload.status == Rejected {
            let agent_name = &recipient.display_name;
            let reason = payload
                .detail
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("未填写原因");
            let _ = self
                .append_message(AppendMessageInput {
                    sender_participant_id: None,
                    kind: MessageKind::System,
                    content: format!("[交接拒绝告警] {agent_name} 拒绝了决策交接：{reason}"),
                    attachments: Vec::new(),
                    referenced_files: Vec::new(),
                    mentions: Vec::new(),
                    turn_run_id: None,
                    reply_to_seq: None,
                    turn_input_seq: None,
                    decision_id: None,
                })
                .await;
        }
        Ok(updated)
    }

    pub(super) fn merge_required_approvers(
        &self,
        kind: DecisionKind,
        referenced_files: &[String],
        explicit: &[UserId],
    ) -> Vec<UserId> {
        let mut required = self
            .summary
            .governance_policy
            .matched_required_reviewers(kind, referenced_files);
        for &uid in explicit {
            if !required.contains(&uid) {
                required.push(uid);
            }
        }
        required
    }

    pub(super) fn resolve_decision_version(
        &self,
        supersedes_decision_id: Option<DecisionId>,
    ) -> Result<u32, ServerError> {
        let Some(old_id) = supersedes_decision_id else {
            return Ok(1);
        };
        let old = self
            .decisions
            .iter()
            .find(|d| d.id == old_id)
            .ok_or_else(|| ServerError::NotFound(format!("decision {old_id} not found")))?;
        Ok(old.version.max(1).saturating_add(1))
    }
}

pub(super) fn default_decision_title(content: &str) -> String {
    let first = content.lines().next().unwrap_or("").trim();
    let head: String = first.chars().take(72).collect();
    if head.is_empty() {
        "未命名决策".to_owned()
    } else {
        head
    }
}

pub(super) fn matches_assignment(draft: &DecisionRecord, agent: &ParticipantSummary) -> bool {
    let mut tasks = draft
        .agent_actions
        .iter()
        .filter(|a| a.participant_id == Some(agent.id))
        .peekable();
    agent.room_id == draft.room_id
        && agent.kind == ParticipantKind::Agent
        && matches!(agent.status, Live | Offline)
        && tasks.peek().is_some()
        && tasks.all(|a| a.owner_user_id == Some(agent.owner_user_id))
}

pub(super) fn decision_sync_payload(
    record: &DecisionRecord,
    agent: &ParticipantSummary,
    active_decisions: &[DecisionRecord],
) -> DecisionSyncPayload {
    DecisionSyncPayload {
        decision_id: record.id,
        room_id: record.room_id,
        participant_id: agent.id,
        local_session_ref: agent.local_session_ref.clone(),
        attach_mode: agent.attach_mode.unwrap_or_default(),
        title: record.title.clone(),
        content: record.content.clone(),
        source_message_ids: record.source_message_ids.clone(),
        selected_proposals: record.selected_proposals.clone(),
        discussion_summary: record.discussion_summary.clone(),
        agent_conclusions: record.agent_conclusions.clone(),
        referenced_files: record.referenced_files.clone(),
        runtime_session_ref: None,
        adapter_kind: agent.adapter_kind,
        version: record.version,
        status: record.status,
        rejected_options: record.rejected_options.clone(),
        // Legacy bridges treat unassigned items as a broadcast. Include only
        // the recipient's work and module boundaries for other assignees.
        agent_actions: record
            .agent_actions
            .iter()
            .filter_map(|action| {
                if action.participant_id == Some(agent.id) {
                    return Some(action.clone());
                }
                if (action.participant_id.is_none() && action.owner_user_id.is_none())
                    || action.target_modules.is_empty()
                {
                    return None;
                }
                let mut boundary = action.clone();
                boundary.title.clear();
                boundary.expected_output.clear();
                Some(boundary)
            })
            .collect(),
        source_checkpoint_id: record.source_checkpoint_id,
        active_decisions: active_decisions.to_vec(),
    }
}
