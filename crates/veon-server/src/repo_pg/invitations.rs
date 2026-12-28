use async_trait::async_trait;
use sqlx::Row;
use sqlx::postgres::PgRow;
use veon_protocol::{OrchestratorError, RoomId, RoomInvitation, RoomInvitationId, UserId};

use super::PgRoomRepository;
use crate::error::ServerError;
use crate::repo::InvitationRepository;

fn decode(row: &PgRow) -> Result<RoomInvitation, ServerError> {
    Ok(RoomInvitation {
        id: RoomInvitationId::from_uuid(row.try_get("id")?),
        room_id: RoomId::from_uuid(row.try_get("room_id")?),
        room_title: row.try_get("room_title")?,
        sender_id: UserId::from_uuid(row.try_get("sender_id")?),
        sender_name: row.try_get("sender_name")?,
        recipient_id: UserId::from_uuid(row.try_get("recipient_id")?),
        expires_at: row.try_get("expires_at")?,
    })
}

#[async_trait]
impl InvitationRepository for PgRoomRepository {
    async fn invite_teammate(
        &self,
        candidate: RoomInvitation,
    ) -> Result<RoomInvitation, ServerError> {
        let row = sqlx::query(
            "WITH active AS (SELECT id FROM rooms WHERE id=$2 AND archived_at IS NULL FOR UPDATE)
             INSERT INTO room_invitations AS i
                 (id, room_id, room_title, sender_id, sender_name, recipient_id, expires_at)
             SELECT $1, id, $3, $4, $5, $6, $7 FROM active
             ON CONFLICT (room_id, sender_id, recipient_id) DO UPDATE SET
                 id = CASE WHEN i.expires_at <= NOW() THEN EXCLUDED.id ELSE i.id END,
                 sender_name = EXCLUDED.sender_name, room_title = EXCLUDED.room_title,
                 expires_at = CASE WHEN i.expires_at <= NOW() THEN EXCLUDED.expires_at ELSE i.expires_at END
             RETURNING *",
        )
        .bind(candidate.id.as_uuid()).bind(candidate.room_id.as_uuid()).bind(candidate.room_title)
        .bind(candidate.sender_id.as_uuid()).bind(candidate.sender_name)
        .bind(candidate.recipient_id.as_uuid()).bind(candidate.expires_at)
        .fetch_optional(&self.pool).await?.ok_or(OrchestratorError::RoomArchived)?;
        decode(&row)
    }

    async fn invitations(&self, user: UserId) -> Result<Vec<RoomInvitation>, ServerError> {
        let rows = sqlx::query(
            "SELECT i.* FROM room_invitations i JOIN rooms r ON i.room_id = r.id
             WHERE (i.sender_id=$1 OR i.recipient_id=$1) AND i.expires_at > NOW() AND r.archived_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM room_participants p WHERE p.room_id=i.room_id
                 AND p.kind='human' AND p.owner_user_id=i.recipient_id)
             ORDER BY i.expires_at DESC, i.id DESC",
        ).bind(user.as_uuid()).fetch_all(&self.pool).await?;
        rows.iter().map(decode).collect()
    }

    async fn invitation_audience(
        &self,
        room: RoomId,
        recipient: Option<UserId>,
    ) -> Result<std::collections::HashSet<UserId>, ServerError> {
        let pairs = sqlx::query_as::<_, (uuid::Uuid, uuid::Uuid)>(
            "SELECT sender_id, recipient_id FROM room_invitations i
             WHERE i.room_id=$1 AND i.expires_at > NOW()
               AND ($2::uuid IS NULL OR i.recipient_id=$2)
               AND NOT EXISTS (SELECT 1 FROM room_participants p WHERE p.room_id=i.room_id
                   AND p.kind='human' AND p.owner_user_id=i.recipient_id)",
        )
        .bind(room.as_uuid())
        .bind(recipient.map(UserId::as_uuid))
        .fetch_all(&self.pool)
        .await?;
        Ok(pairs
            .into_iter()
            .flat_map(|(sender, recipient)| {
                [UserId::from_uuid(sender), UserId::from_uuid(recipient)]
            })
            .collect())
    }

    async fn dismiss_invitation(
        &self,
        id: RoomInvitationId,
        user: UserId,
    ) -> Result<(), ServerError> {
        sqlx::query(
            "DELETE FROM room_invitations WHERE id=$1 AND (sender_id=$2 OR recipient_id=$2)",
        )
        .bind(id.as_uuid())
        .bind(user.as_uuid())
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}
