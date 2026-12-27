use chrono::Utc;
use veon_protocol::{Checkpoint, CheckpointId, CheckpointKind, DecisionRecord, MessageId};

use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActor {
    pub(super) async fn create_checkpoint(
        &mut self,
        kind: CheckpointKind,
        title: String,
        summary: String,
        source_message_ids: Vec<MessageId>,
    ) -> Result<Checkpoint, ServerError> {
        let round_id = self
            .checkpoints
            .iter()
            .filter(|checkpoint| checkpoint.resets_context)
            .map(|checkpoint| checkpoint.round_id)
            .max()
            .unwrap_or(0)
            .saturating_add(u32::from(kind.resets_context()));
        let checkpoint = Checkpoint {
            id: CheckpointId::new(),
            room_id: self.summary.id,
            round_id,
            kind,
            title,
            summary,
            source_message_ids,
            boundary_seq: self.messages.last().map_or(0, |m| m.seq),
            resets_context: kind.resets_context(),
            ai_provenance: None,
            resolved_at: None,
            created_at: Utc::now(),
        };
        self.repo.save_checkpoint(&checkpoint).await?;
        self.checkpoints.push(checkpoint.clone());
        let boundary = checkpoint
            .source_message_ids
            .iter()
            .filter_map(|id| self.messages.iter().find(|message| message.id == *id))
            .map(|message| message.seq)
            .max()
            .unwrap_or(0);
        if checkpoint.resets_context {
            for cursor in self.context_cursor_by_agent.values_mut() {
                cursor.checkpoint_id = Some(checkpoint.id);
                cursor.round_id = checkpoint.round_id;
                cursor.last_seen_seq = cursor.last_seen_seq.max(boundary);
            }
        }
        self.emit(veon_protocol::WsEvent::CheckpointCreated(
            veon_protocol::CheckpointCreatedPayload {
                checkpoint: checkpoint.clone(),
            },
        ));
        Ok(checkpoint)
    }

    pub(super) fn active_pinned_checkpoints(&self, round_id: u32) -> Vec<Checkpoint> {
        self.checkpoints
            .iter()
            .filter(|checkpoint| {
                checkpoint.round_id == round_id
                    && !checkpoint.resets_context
                    && checkpoint.resolved_at.is_none()
            })
            .cloned()
            .collect()
    }

    pub(super) fn active_decision_baseline(&self) -> Vec<DecisionRecord> {
        self.decisions
            .iter()
            .filter(|decision| {
                !matches!(decision.status, veon_protocol::DecisionStatus::Superseded)
            })
            .cloned()
            .collect()
    }
}
