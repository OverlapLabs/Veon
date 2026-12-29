use async_trait::async_trait;
use veon_protocol::{RoomId, RoomInvitationId};

use super::{PgRoomRepository, invitations::insert_invitation, rooms::insert_discussion};
use crate::error::ServerError;
use crate::repo::{CallCreation, CallReceipt, CallRepository};
use crate::repo_pg_write::{append_message, ensure_device, save_context_packet, save_participant};

#[async_trait]
impl CallRepository for PgRoomRepository {
    async fn create_call(&self, change: CallCreation<'_>) -> Result<RoomId, ServerError> {
        let mut tx = self.pool.begin().await?;
        let room = insert_discussion(&mut tx, change.discussion).await?;
        if room != change.discussion.room.id {
            tx.commit().await?;
            return Ok(room);
        }
        if let Some(agent) = change.agent {
            ensure_device(&mut *tx, agent).await?;
            save_participant(&mut *tx, agent).await?;
        }
        if let Some(context) = change.context {
            save_context_packet(&mut *tx, context).await?;
        }
        for message in change.messages {
            append_message(&mut tx, message).await?;
        }
        for invite in change.invitations {
            insert_invitation(&mut tx, invite.clone()).await?;
        }
        let receipt = change.receipt();
        let ids: Vec<_> = receipt
            .invitations
            .into_iter()
            .map(RoomInvitationId::as_uuid)
            .collect();
        sqlx::query("INSERT INTO call_dispatches (room_id, request_digest, invitation_ids) VALUES ($1, $2, $3)")
            .bind(room.as_uuid()).bind(receipt.digest).bind(ids).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(room)
    }

    async fn call_receipt(&self, room: RoomId) -> Result<Option<CallReceipt>, ServerError> {
        let record = sqlx::query_as::<_, (Vec<u8>, Vec<uuid::Uuid>)>(
            "SELECT request_digest, invitation_ids FROM call_dispatches WHERE room_id=$1",
        )
        .bind(room.as_uuid())
        .fetch_optional(&self.pool)
        .await?;
        Ok(record.map(|(digest, ids)| CallReceipt {
            digest,
            invitations: ids.into_iter().map(RoomInvitationId::from_uuid).collect(),
        }))
    }
}
