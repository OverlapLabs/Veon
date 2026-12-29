use async_trait::async_trait;
use veon_protocol::RoomId;

use super::{InMemoryRoomRepository, room_writes};
use crate::error::ServerError;
use crate::repo::{CallCreation, CallReceipt, CallRepository};

#[async_trait]
impl CallRepository for InMemoryRoomRepository {
    async fn create_call(&self, change: CallCreation<'_>) -> Result<RoomId, ServerError> {
        change.discussion.validate()?;
        let mut rooms = self.rooms.write().await;
        let mut creations = self.creations.write().await;
        let mut invitations = self.invitations.write().await;
        let mut receipts = self.call_receipts.write().await;
        let room = room_writes::discussion(&mut rooms, &mut creations, change.discussion);
        if room != change.discussion.room.id {
            return Ok(room);
        }
        let snapshot = rooms
            .get_mut(&room)
            .ok_or_else(|| ServerError::Internal("new call missing".into()))?;
        if let Some(agent) = change.agent {
            room_writes::participant(snapshot, agent);
        }
        if let Some(context) = change.context {
            snapshot.contexts.push(context.clone());
        }
        for message in change.messages {
            room_writes::message(snapshot, message);
        }
        invitations.extend_from_slice(change.invitations);
        receipts.insert(room, change.receipt());
        Ok(room)
    }

    async fn call_receipt(&self, room: RoomId) -> Result<Option<CallReceipt>, ServerError> {
        Ok(self.call_receipts.read().await.get(&room).cloned())
    }
}
