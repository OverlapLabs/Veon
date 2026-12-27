use chrono::Utc;
use veon_protocol::{
    DecisionAck, DecisionAckPayload,
    DecisionAckStatus::{Adopted, Rejected},
    DecisionRecord, HandoffStatusUpdatedPayload, MessageKind, WsEvent,
};

use crate::actor::command::AppendMessageInput;
use crate::actor::decision_lifecycle::matches_assignment;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActor {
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
}
