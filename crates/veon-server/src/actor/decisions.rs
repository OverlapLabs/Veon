use chrono::Utc;
use veon_protocol::{
    CheckpointKind, ConfirmDecisionRequest, DecisionAck, DecisionAckStatus, DecisionId,
    DecisionRecord, DecisionStatus, DecisionStatusPayload, HandoffCreatedPayload, MessageId,
    MessageKind, OrchestratorError, ParticipantKind, ParticipantStatus, RoomState,
    UpsertDecisionDraftRequest, UserId, VerificationStatus, WsEvent,
};

use crate::actor::command::AppendMessageInput;
use crate::actor::decision_lifecycle::{decision_sync_payload, default_decision_title};
use crate::actor::governance::check_confirm_authorization;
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

    pub(super) async fn on_confirm_decision(
        &mut self,
        actor_user_id: UserId,
        decision_id: DecisionId,
        req: ConfirmDecisionRequest,
    ) -> Result<DecisionRecord, ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let existing = self
            .decisions
            .iter()
            .find(|d| d.id == decision_id)
            .cloned()
            .ok_or_else(|| ServerError::NotFound(format!("decision {decision_id} not found")))?;
        if existing.status != DecisionStatus::Draft {
            return Err(ServerError::InvalidPayload(
                "decision has already been confirmed or superseded".to_owned(),
            ));
        }
        check_confirm_authorization(
            &self.summary,
            &self.participants,
            &existing,
            actor_user_id,
            &req,
        )?;

        if let Some(old_id) = existing.supersedes_decision_id {
            self.mark_decision_superseded(old_id).await?;
        }

        let cp_title = if existing.title.trim().is_empty() {
            "Decision confirmed".to_owned()
        } else {
            existing.title.clone()
        };
        let checkpoint = self
            .create_checkpoint(
                CheckpointKind::Decision,
                cp_title,
                existing.content.trim().to_owned(),
                existing.source_message_ids.clone(),
            )
            .await?;

        let now = Utc::now();
        let target_agents: Vec<_> = self
            .participants
            .iter()
            .filter(|p| {
                p.kind == ParticipantKind::Agent
                    && matches!(
                        p.status,
                        ParticipantStatus::Live | ParticipantStatus::Offline
                    )
            })
            .cloned()
            .collect();
        let acks: Vec<_> = target_agents
            .iter()
            .map(|agent| DecisionAck {
                participant_id: agent.id,
                status: DecisionAckStatus::Pending,
                detail: None,
                updated_at: now,
            })
            .collect();

        let confirmed = {
            let slot = self
                .decisions
                .iter_mut()
                .find(|d| d.id == decision_id)
                .ok_or_else(|| {
                    ServerError::NotFound(format!("decision {decision_id} not found"))
                })?;
            slot.status = DecisionStatus::Confirmed;
            slot.source_checkpoint_id = Some(checkpoint.id);
            slot.confirmed_by_user_id = Some(actor_user_id);
            slot.confirmed_at = Some(now);
            slot.emergency_override = req.emergency_override;
            slot.emergency_reason = req.emergency_reason.map(|s| s.trim().to_owned());
            if !slot.approved_by_user_ids.contains(&actor_user_id) {
                slot.approved_by_user_ids.push(actor_user_id);
            }
            slot.acks = acks;
            slot.clone()
        };
        self.repo.save_decision(&confirmed).await?;
        self.broadcast_confirmed_decision(actor_user_id, &confirmed, &target_agents)
            .await?;
        Ok(confirmed)
    }

    async fn mark_decision_superseded(&mut self, old_id: DecisionId) -> Result<(), ServerError> {
        let Some(old) = self.decisions.iter_mut().find(|d| d.id == old_id) else {
            return Err(ServerError::NotFound(format!(
                "superseded decision {old_id} not found"
            )));
        };
        if !old.status.is_effective_baseline() {
            return Err(ServerError::InvalidPayload(
                "amend the latest confirmed version of the decision".to_owned(),
            ));
        }
        old.status = DecisionStatus::Superseded;
        let snapshot = old.clone();
        self.repo.save_decision(&snapshot).await?;
        self.emit(WsEvent::DecisionSuperseded(DecisionStatusPayload {
            decision_id: snapshot.id,
            status: DecisionStatus::Superseded,
        }));
        self.emit(WsEvent::DecisionUpdated(snapshot));
        Ok(())
    }

    async fn broadcast_confirmed_decision(
        &mut self,
        actor_user_id: UserId,
        confirmed: &DecisionRecord,
        target_agents: &[veon_protocol::ParticipantSummary],
    ) -> Result<(), ServerError> {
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
        self.append_message(AppendMessageInput {
            sender_participant_id: author_participant,
            kind: MessageKind::Decision,
            content: message_content,
            attachments: Vec::new(),
            referenced_files: confirmed.referenced_files.clone(),
            mentions: Vec::new(),
            turn_run_id: None,
            reply_to_seq: None,
        })
        .await?;
        self.emit(WsEvent::DecisionConfirmed(DecisionStatusPayload {
            decision_id: confirmed.id,
            status: confirmed.status,
        }));
        self.emit(WsEvent::DecisionUpdated(confirmed.clone()));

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
        Ok(())
    }
}
