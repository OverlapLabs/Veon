use chrono::{DateTime, Utc};
use veon_protocol::{
    DecisionAck, DecisionAckPayload,
    DecisionAckStatus::{Adopted, Delivered, Failed, Pending, Rejected},
    DecisionDelivery, DecisionRecord, DeliveryStatus, HandoffStatusUpdatedPayload, MessageKind,
    RoomState, VerificationStatus, WsEvent,
};

use crate::actor::command::AppendMessageInput;
use crate::actor::decision_lifecycle::matches_assignment;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

fn session_received(detail: Option<&str>) -> bool {
    matches!(detail, Some("veon:original" | "veon:runtime" | "veon:new"))
}

fn merge_receipt(
    existing: &DecisionAck,
    payload: &DecisionAckPayload,
    local_delivery: Option<&'static str>,
    now: DateTime<Utc>,
) -> Result<DecisionAck, ServerError> {
    // Two windows can answer the same invitation. A retry may read the first
    // answer, but must never reverse it or repeat a rejection announcement.
    if matches!(existing.status, Adopted | Rejected) && matches!(payload.status, Adopted | Rejected)
    {
        if existing.status == payload.status && existing.detail == payload.detail {
            return Ok(existing.clone());
        }
        return Err(ServerError::Conflict(
            "该会话已回应本版分工，请核对交接记录。".into(),
        ));
    }
    let mut next = existing.clone();
    let delivered = existing
        .delivery
        .as_ref()
        .filter(|d| d.status == DeliveryStatus::Delivered);
    let received = delivered.is_some_and(|d| session_received(d.detail.as_deref()));
    match payload.status {
        Pending => {
            return Err(ServerError::InvalidPayload(
                "cannot reset a handoff invitation".into(),
            ));
        }
        Delivered | Failed => {
            // A delayed projection or failure cannot undo confirmed delivery.
            if received
                && (payload.status == Failed || payload.detail.as_deref() != Some("veon:original"))
            {
                return Ok(next);
            }
            let status = if payload.status == Delivered {
                DeliveryStatus::Delivered
            } else {
                DeliveryStatus::Failed
            };
            let detail = payload.detail.clone();
            if existing
                .delivery
                .as_ref()
                .is_some_and(|d| d.status == status && d.detail == detail)
            {
                return Ok(next);
            }
            next.delivery = Some(DecisionDelivery {
                status,
                detail,
                updated_at: now,
            });
            // Keep the explicit response (and its timestamp) as the legacy aggregate status.
            if matches!(existing.status, Adopted | Rejected) {
                return Ok(next);
            }
        }
        Adopted => {
            if let Some(detail) = local_delivery
                && (!received || detail == "veon:original")
                && (delivered.is_none() || detail != "veon:file")
            {
                next.delivery = Some(DecisionDelivery {
                    status: DeliveryStatus::Delivered,
                    detail: Some(detail.to_owned()),
                    updated_at: now,
                });
            }
        }
        Rejected => {}
    }
    if next.status != payload.status || next.detail != payload.detail {
        next.status = payload.status;
        next.detail.clone_from(&payload.detail);
        next.updated_at = now;
    }
    Ok(next)
}

impl RoomActor {
    pub(super) async fn on_report_decision_ack(
        &mut self,
        payload: DecisionAckPayload,
        local_delivery: Option<&'static str>,
    ) -> Result<DecisionRecord, ServerError> {
        let now = Utc::now();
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
            .find(|p| p.id == payload.participant_id && matches_assignment(record, p))
            .ok_or_else(|| ServerError::InvalidPayload("invalid handoff assignment".into()))?;
        let existing = record
            .acks
            .iter_mut()
            .find(|a| a.participant_id == payload.participant_id)
            .ok_or_else(|| ServerError::InvalidPayload("not a handoff recipient".to_owned()))?;
        let ack = merge_receipt(existing, &payload, local_delivery, now)?;
        if *existing == ack {
            return Ok(record.clone());
        }
        if matches!(payload.status, Adopted | Rejected)
            && (self.engine.state() == RoomState::Archived
                || record.verification_status == VerificationStatus::Verified)
        {
            return Err(ServerError::Conflict("该交接已结束，无需再次签收。".into()));
        }
        self.repo
            .update_decision_ack(self.summary.id, id, &ack)
            .await?;
        existing.clone_from(&ack);
        let updated = record.clone();
        self.emit(WsEvent::HandoffStatusUpdated(HandoffStatusUpdatedPayload {
            decision_id: id,
            participant_id: ack.participant_id,
            status: ack.status,
            detail: ack.detail,
        }));
        self.emit(WsEvent::DecisionUpdated(updated.clone()));

        if ((payload.status == Delivered && session_received(payload.detail.as_deref()))
            || (payload.status == Adopted && session_received(local_delivery)))
            && let Some(ctx) = self.contexts.get_mut(&payload.participant_id)
        {
            let mut packet = ctx.clone();
            packet.last_handoff_at = Some(now);
            if self.repo.save_context_packet(&packet).await.is_ok() {
                ctx.clone_from(&packet);
                self.emit(WsEvent::ContextPublished(packet));
            }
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
                    turn_context: None,
                })
                .await;
        }
        Ok(updated)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use veon_protocol::{DecisionId, ParticipantId, RoomId};

    #[test]
    fn explicit_answers_are_idempotent_and_cannot_be_reversed() -> Result<(), ServerError> {
        let now = Utc::now();
        for (first, late) in [(Adopted, Rejected), (Rejected, Adopted)] {
            let signed = DecisionAck {
                participant_id: ParticipantId::new(),
                status: first,
                detail: Some("Original response".into()),
                updated_at: now,
                delivery: None,
            };
            let mut retry = DecisionAckPayload {
                participant_id: signed.participant_id,
                decision_id: DecisionId::new(),
                room_id: RoomId::new(),
                status: first,
                detail: signed.detail.clone(),
            };
            let later = now + chrono::Duration::seconds(1);
            assert_eq!(merge_receipt(&signed, &retry, None, later)?, signed);
            retry.detail = Some("Another window".into());
            for status in [first, late] {
                retry.status = status;
                assert!(matches!(
                    merge_receipt(&signed, &retry, None, later),
                    Err(ServerError::Conflict(_))
                ));
            }
            retry.status = Delivered;
            retry.detail = Some("veon:original".into());
            let delivered = merge_receipt(&signed, &retry, None, later)?;
            assert_eq!(delivered.status, first);
            assert_eq!(delivered.detail, signed.detail);
            assert_eq!(delivered.updated_at, now);
            assert_eq!(delivered.delivery.map(|d| d.updated_at), Some(later));
        }
        Ok(())
    }

    #[test]
    fn signing_keeps_the_latest_delivery_and_does_not_invent_a_session_update()
    -> Result<(), ServerError> {
        let now = Utc::now();
        let initial = DecisionAck {
            participant_id: ParticipantId::new(),
            status: Pending,
            detail: None,
            updated_at: now,
            delivery: None,
        };
        let update = |status, text: &str| DecisionAckPayload {
            participant_id: initial.participant_id,
            room_id: RoomId::new(),
            decision_id: DecisionId::new(),
            status,
            detail: Some(text.to_owned()),
        };
        let failure = update(Failed, "veon:write-failed");
        let failed = merge_receipt(&initial, &failure, None, now)?;
        let response = update(Adopted, "accepted");
        let signed = merge_receipt(&failed, &response, None, now)?;
        assert_eq!(signed.delivery, failed.delivery);
        assert_eq!(signed.status, Adopted);
        assert_eq!(merge_receipt(&signed, &failure, None, now)?, signed);

        let file = merge_receipt(&failed, &response, Some("veon:file"), now)?;
        assert_eq!(
            file.delivery.as_ref().and_then(|d| d.detail.as_deref()),
            Some("veon:file")
        );
        let combined = merge_receipt(&initial, &response, Some("veon:original"), now)?;
        assert_eq!(combined.status, Adopted);
        assert_eq!(
            combined.delivery.as_ref().and_then(|d| d.detail.as_deref()),
            Some("veon:original")
        );
        assert_eq!(merge_receipt(&combined, &failure, None, now)?, combined);
        assert_eq!(
            merge_receipt(&combined, &update(Delivered, "veon:file"), None, now)?,
            combined
        );
        let original = merge_receipt(&initial, &update(Delivered, "veon:original"), None, now)?;
        assert_eq!(
            merge_receipt(&original, &response, Some("veon:file"), now)?.delivery,
            original.delivery
        );
        assert!(merge_receipt(&signed, &update(Pending, ""), None, now).is_err());
        let rejected = merge_receipt(&initial, &update(Rejected, "wrong scope"), None, now)?;
        let late = merge_receipt(&rejected, &failure, None, now)?;
        assert_eq!(late.status, Rejected);
        assert_eq!(late.detail, rejected.detail);
        assert_eq!(late.delivery, failed.delivery);
        Ok(())
    }
}
