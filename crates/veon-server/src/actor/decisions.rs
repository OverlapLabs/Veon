use chrono::Utc;
use veon_protocol::{
    CheckpointKind, DecisionAck, DecisionAckPayload, DecisionAckStatus, DecisionId, DecisionKind,
    DecisionRecord, DecisionStatus, DecisionSyncPayload, MessageId, MessageKind, OrchestratorError,
    ParticipantKind, ParticipantStatus, RoomState, UserId, VerificationStatus, WsEvent,
};

use crate::actor::command::AppendMessageInput;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActor {
    pub(super) async fn on_create_decision(
        &mut self,
        author_user_id: UserId,
        content: &str,
        source_message_ids: &[MessageId],
    ) -> Result<DecisionRecord, ServerError> {
        if content.trim().is_empty() {
            return Err(ServerError::InvalidPayload(
                "decision content cannot be empty".to_owned(),
            ));
        }
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let handoff = self.build_decision_handoff_context(source_message_ids)?;
        let checkpoint = self
            .create_checkpoint(
                CheckpointKind::Decision,
                "Decision confirmed".to_owned(),
                content.trim().to_owned(),
                handoff.source_message_ids.clone(),
            )
            .await?;
        let now = Utc::now();
        let decision_id = DecisionId::new();
        let target_agents: Vec<_> = self
            .participants
            .iter()
            .filter(|p| p.kind == ParticipantKind::Agent && p.status == ParticipantStatus::Live)
            .cloned()
            .collect();

        let acks = target_agents
            .iter()
            .map(|agent| DecisionAck {
                participant_id: agent.id,
                status: DecisionAckStatus::Pending,
                detail: None,
                updated_at: now,
            })
            .collect();

        let record = DecisionRecord {
            id: decision_id,
            room_id: self.summary.id,
            author_user_id,
            title: content.lines().next().unwrap_or("").trim().to_owned(),
            content: content.to_owned(),
            decision_kind: DecisionKind::default(),
            source_message_ids: handoff.source_message_ids.clone(),
            selected_proposals: handoff.selected_proposals.clone(),
            discussion_summary: handoff.discussion_summary.clone(),
            agent_conclusions: handoff.agent_conclusions.clone(),
            referenced_files: handoff.referenced_files.clone(),
            version: 1,
            status: DecisionStatus::Confirmed,
            rejected_options: Vec::new(),
            agent_actions: Vec::new(),
            source_checkpoint_id: Some(checkpoint.id),
            evidence_refs: Vec::new(),
            evidences: Vec::new(),
            ai_provenance: None,
            supersedes_decision_id: None,
            required_approver_user_ids: Vec::new(),
            approved_by_user_ids: vec![author_user_id],
            confirmed_by_user_id: Some(author_user_id),
            confirmed_at: Some(now),
            emergency_override: false,
            emergency_reason: None,
            verification_status: VerificationStatus::Unknown,
            created_at: now,
            acks,
        };
        self.repo.save_decision(&record).await?;
        self.decisions.push(record.clone());

        let author_participant = self
            .participants
            .iter()
            .find(|p| p.kind == ParticipantKind::Human && p.owner_user_id == author_user_id)
            .map(|p| p.id);
        self.append_message(AppendMessageInput {
            sender_participant_id: author_participant,
            kind: MessageKind::Decision,
            content: content.to_owned(),
            attachments: Vec::new(),
            referenced_files: Vec::new(),
            mentions: Vec::new(),
            turn_run_id: None,
            reply_to_seq: None,
        })
        .await?;
        self.emit(WsEvent::DecisionUpdated(record.clone()));

        for agent in target_agents {
            self.emit(WsEvent::DecisionSync(decision_sync_payload(
                &record, &agent,
            )));
        }

        Ok(record)
    }

    pub(super) async fn on_report_decision_ack(
        &mut self,
        payload: DecisionAckPayload,
    ) -> Result<DecisionRecord, ServerError> {
        if !self.decisions.iter().any(|d| d.id == payload.decision_id) {
            return Err(ServerError::NotFound(format!(
                "decision {} not found",
                payload.decision_id
            )));
        }
        let ack = DecisionAck {
            participant_id: payload.participant_id,
            status: payload.status,
            detail: payload.detail,
            updated_at: Utc::now(),
        };
        self.repo
            .update_decision_ack(self.summary.id, payload.decision_id, &ack)
            .await?;

        let Some(record) = self
            .decisions
            .iter_mut()
            .find(|d| d.id == payload.decision_id)
        else {
            return Err(ServerError::NotFound(format!(
                "decision {} not found",
                payload.decision_id
            )));
        };
        if let Some(existing) = record
            .acks
            .iter_mut()
            .find(|a| a.participant_id == ack.participant_id)
        {
            *existing = ack;
        } else {
            record.acks.push(ack);
        }
        let updated = record.clone();
        self.emit(WsEvent::DecisionUpdated(updated.clone()));
        Ok(updated)
    }
}

fn decision_sync_payload(
    record: &DecisionRecord,
    agent: &veon_protocol::ParticipantSummary,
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
        agent_actions: record.agent_actions.clone(),
        source_checkpoint_id: record.source_checkpoint_id,
        active_decisions: Vec::new(),
    }
}
