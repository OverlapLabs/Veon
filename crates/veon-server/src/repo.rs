use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use tokio::sync::RwLock;
use veon_protocol::{
    ContextPacket, DecisionAck, DecisionId, DecisionRecord, ParticipantSummary, RoomId,
    RoomMessage, RoomSnapshotPayload, RoomSummary,
};

use crate::error::ServerError;

/// Storage abstraction decoupling `RoomActor` orchestration from database persistence.
///
/// Allows unit tests to run against `InMemoryRoomRepository` in milliseconds while production
/// servers plug in `PgRoomRepository` backed by PostgreSQL.
#[async_trait]
pub trait RoomRepository: Send + Sync {
    async fn save_room(&self, room: &RoomSummary) -> Result<(), ServerError>;
    async fn load_room(&self, room_id: RoomId) -> Result<Option<RoomSnapshotPayload>, ServerError>;
    async fn upsert_participant(&self, participant: &ParticipantSummary)
    -> Result<(), ServerError>;
    async fn save_context_packet(&self, packet: &ContextPacket) -> Result<(), ServerError>;
    async fn append_message(&self, message: &RoomMessage) -> Result<(), ServerError>;
    async fn save_decision(&self, decision: &DecisionRecord) -> Result<(), ServerError>;
    async fn update_decision_ack(
        &self,
        room_id: RoomId,
        decision_id: DecisionId,
        ack: &DecisionAck,
    ) -> Result<(), ServerError>;
}

#[derive(Clone, Default)]
pub struct InMemoryRoomRepository {
    rooms: Arc<RwLock<HashMap<RoomId, RoomSnapshotPayload>>>,
}

impl InMemoryRoomRepository {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl RoomRepository for InMemoryRoomRepository {
    async fn save_room(&self, room: &RoomSummary) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        guard
            .entry(room.id)
            .and_modify(|snap| snap.room = room.clone())
            .or_insert_with(|| RoomSnapshotPayload {
                room: room.clone(),
                participants: Vec::new(),
                contexts: Vec::new(),
                messages: Vec::new(),
                active_turn: None,
                decisions: Vec::new(),
            });
        Ok(())
    }

    async fn load_room(&self, room_id: RoomId) -> Result<Option<RoomSnapshotPayload>, ServerError> {
        Ok(self.rooms.read().await.get(&room_id).cloned())
    }

    async fn upsert_participant(
        &self,
        participant: &ParticipantSummary,
    ) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        let snap = guard.get_mut(&participant.room_id).ok_or_else(|| {
            ServerError::NotFound(format!("room {} not found", participant.room_id))
        })?;
        if let Some(existing) = snap
            .participants
            .iter_mut()
            .find(|p| p.id == participant.id)
        {
            *existing = participant.clone();
        } else {
            snap.participants.push(participant.clone());
        }
        Ok(())
    }

    async fn save_context_packet(&self, packet: &ContextPacket) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        let snap = guard
            .get_mut(&packet.room_id)
            .ok_or_else(|| ServerError::NotFound(format!("room {} not found", packet.room_id)))?;
        snap.contexts
            .retain(|c| c.participant_id != packet.participant_id);
        snap.contexts.push(packet.clone());
        Ok(())
    }

    async fn append_message(&self, message: &RoomMessage) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        let snap = guard
            .get_mut(&message.room_id)
            .ok_or_else(|| ServerError::NotFound(format!("room {} not found", message.room_id)))?;
        snap.messages.push(message.clone());
        Ok(())
    }

    async fn save_decision(&self, decision: &DecisionRecord) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        let snap = guard
            .get_mut(&decision.room_id)
            .ok_or_else(|| ServerError::NotFound(format!("room {} not found", decision.room_id)))?;
        snap.decisions.push(decision.clone());
        Ok(())
    }

    async fn update_decision_ack(
        &self,
        room_id: RoomId,
        decision_id: DecisionId,
        ack: &DecisionAck,
    ) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        let snap = guard
            .get_mut(&room_id)
            .ok_or_else(|| ServerError::NotFound(format!("room {room_id} not found")))?;
        let record = snap
            .decisions
            .iter_mut()
            .find(|d| d.id == decision_id)
            .ok_or_else(|| ServerError::NotFound(format!("decision {decision_id} not found")))?;
        if let Some(existing) = record
            .acks
            .iter_mut()
            .find(|a| a.participant_id == ack.participant_id)
        {
            *existing = ack.clone();
        } else {
            record.acks.push(ack.clone());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use veon_protocol::{DEFAULT_TURN_LIMIT, MessageId, MessageKind, RoomMode, RoomState, UserId};

    use super::*;

    #[tokio::test]
    async fn in_memory_repository_roundtrips_room_and_messages() -> Result<(), ServerError> {
        let repo = InMemoryRoomRepository::new();
        let now = Utc::now();
        let room = RoomSummary {
            id: RoomId::new(),
            title: "Repo Test".to_owned(),
            mode: RoomMode::Ephemeral,
            state: RoomState::Idle,
            default_turn_limit: DEFAULT_TURN_LIMIT,
            created_by: UserId::new(),
            created_at: now,
            updated_at: now,
        };
        repo.save_room(&room).await?;
        repo.append_message(&RoomMessage {
            id: MessageId::new(),
            room_id: room.id,
            seq: 1,
            sender_participant_id: None,
            kind: MessageKind::System,
            content: "Room created".to_owned(),
            referenced_files: Vec::new(),
            mentions: Vec::new(),
            turn_run_id: None,
            created_at: now,
        })
        .await?;

        let loaded = repo
            .load_room(room.id)
            .await?
            .ok_or_else(|| ServerError::NotFound("room missing".to_owned()))?;
        assert_eq!(loaded.room.title, "Repo Test");
        assert_eq!(loaded.messages.len(), 1);
        Ok(())
    }
}
