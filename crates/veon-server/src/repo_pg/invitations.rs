use async_trait::async_trait;
use chrono::{DateTime, Utc};
use sqlx::Row;
use sqlx::postgres::PgRow;
use sqlx::types::Json;
use veon_protocol::{
    CallOpeningBrief, CallState, DirectoryPerson, OrchestratorError, RoomId, RoomInvitation,
    RoomInvitationId, UserId,
};

use super::PgRoomRepository;
use crate::error::ServerError;
use crate::repo::InvitationRepository;

fn parse_call_state(raw: &str) -> Result<CallState, ServerError> {
    match raw {
        "ringing" => Ok(CallState::Ringing),
        "joined" => Ok(CallState::Joined),
        "waiting" => Ok(CallState::Waiting),
        "forwarded" => Ok(CallState::Forwarded),
        "declined" => Ok(CallState::Declined),
        "cancelled" => Ok(CallState::Cancelled),
        "expired" => Ok(CallState::Expired),
        other => Err(ServerError::Internal(format!(
            "unexpected call state in database: {other}"
        ))),
    }
}

fn decode(row: &PgRow) -> Result<RoomInvitation, ServerError> {
    let state_raw: String = row.try_get("state")?;
    let opening_brief: Option<Json<CallOpeningBrief>> = row.try_get("opening_brief")?;
    Ok(RoomInvitation {
        id: RoomInvitationId::from_uuid(row.try_get("id")?),
        room_id: RoomId::from_uuid(row.try_get("room_id")?),
        room_title: row.try_get("room_title")?,
        sender_id: UserId::from_uuid(row.try_get("sender_id")?),
        sender_name: row.try_get("sender_name")?,
        recipient_id: UserId::from_uuid(row.try_get("recipient_id")?),
        expires_at: row.try_get("expires_at")?,
        state: parse_call_state(&state_raw)?,
        sender_agent_label: row.try_get("sender_agent_label")?,
        opening_brief: opening_brief.map(|j| j.0),
        source_seq: row.try_get("source_seq")?,
        decline_note: row.try_get("decline_note")?,
        updated_at: row.try_get("updated_at")?,
    })
}

pub(super) async fn insert_invitation(
    conn: &mut sqlx::PgConnection,
    candidate: RoomInvitation,
) -> Result<RoomInvitation, ServerError> {
    let updated_at = candidate.updated_at.unwrap_or_else(Utc::now);
    let row = sqlx::query(
        "WITH active AS (SELECT id FROM rooms WHERE id=$2 AND archived_at IS NULL FOR UPDATE)
             INSERT INTO room_invitations AS i
                 (id, room_id, room_title, sender_id, sender_name, recipient_id, expires_at,
                  state, sender_agent_label, opening_brief, decline_note, updated_at, source_seq)
             SELECT $1, id, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13 FROM active
             ON CONFLICT (room_id, sender_id, recipient_id) WHERE state IN ('ringing', 'waiting')
             DO UPDATE SET id = i.id
             RETURNING *",
    )
    .bind(candidate.id.as_uuid())
    .bind(candidate.room_id.as_uuid())
    .bind(candidate.room_title)
    .bind(candidate.sender_id.as_uuid())
    .bind(candidate.sender_name)
    .bind(candidate.recipient_id.as_uuid())
    .bind(candidate.expires_at)
    .bind(candidate.state.as_str())
    .bind(candidate.sender_agent_label)
    .bind(candidate.opening_brief.map(Json))
    .bind(candidate.decline_note)
    .bind(updated_at)
    .bind(candidate.source_seq)
    .fetch_optional(conn)
    .await?
    .ok_or(OrchestratorError::RoomArchived)?;
    decode(&row)
}

#[async_trait]
impl InvitationRepository for PgRoomRepository {
    async fn invite_teammate(
        &self,
        candidate: RoomInvitation,
    ) -> Result<RoomInvitation, ServerError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "UPDATE room_invitations SET state='expired' WHERE room_id=$1 AND sender_id=$2
             AND recipient_id=$3 AND state IN ('ringing','waiting') AND expires_at <= NOW()",
        )
        .bind(candidate.room_id.as_uuid())
        .bind(candidate.sender_id.as_uuid())
        .bind(candidate.recipient_id.as_uuid())
        .execute(&mut *tx)
        .await?;
        let invite = insert_invitation(&mut tx, candidate).await?;
        tx.commit().await?;
        Ok(invite)
    }

    async fn invitations(&self, user: UserId) -> Result<Vec<RoomInvitation>, ServerError> {
        let rows = sqlx::query(
            "SELECT i.* FROM room_invitations i JOIN rooms r ON i.room_id = r.id
             WHERE (i.sender_id=$1 OR i.recipient_id=$1)
               AND i.state IN ('ringing', 'waiting')
               AND i.expires_at > NOW() AND r.archived_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM room_participants p WHERE p.room_id=i.room_id
                   AND p.kind='human' AND p.owner_user_id=i.recipient_id)
             ORDER BY i.updated_at DESC, i.expires_at DESC, i.id DESC",
        )
        .bind(user.as_uuid())
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(decode).collect()
    }

    async fn find_invitation(
        &self,
        id: RoomInvitationId,
    ) -> Result<Option<RoomInvitation>, ServerError> {
        let row = sqlx::query("SELECT * FROM room_invitations WHERE id=$1")
            .bind(id.as_uuid())
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(decode).transpose()
    }

    async fn list_recent_calls(
        &self,
        user: UserId,
        room: Option<RoomId>,
    ) -> Result<Vec<RoomInvitation>, ServerError> {
        let rows = sqlx::query(
            "SELECT * FROM room_invitations
             WHERE (sender_id=$1 OR recipient_id=$1) AND ($2::uuid IS NULL OR room_id=$2)
             ORDER BY updated_at DESC, id DESC
             LIMIT 30",
        )
        .bind(user.as_uuid())
        .bind(room.map(RoomId::as_uuid))
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(decode).collect()
    }

    async fn update_invitation_state(
        &self,
        id: RoomInvitationId,
        state: CallState,
        decline_note: Option<String>,
    ) -> Result<Option<RoomInvitation>, ServerError> {
        let row = sqlx::query(
            "UPDATE room_invitations
             SET state=$2,
                 decline_note=COALESCE($3, decline_note),
                 updated_at=CASE WHEN $2='waiting' THEN updated_at ELSE NOW() END
             WHERE id=$1
             RETURNING *",
        )
        .bind(id.as_uuid())
        .bind(state.as_str())
        .bind(decline_note)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref().map(decode).transpose()
    }

    async fn recent_cooldown(
        &self,
        sender: UserId,
        recipient: UserId,
        since: DateTime<Utc>,
    ) -> Result<Option<DateTime<Utc>>, ServerError> {
        let ts: Option<DateTime<Utc>> = sqlx::query_scalar(
            "SELECT MAX(updated_at) FROM room_invitations
             WHERE sender_id=$1 AND recipient_id=$2
               AND opening_brief IS NOT NULL AND state='declined'
               AND updated_at >= $3",
        )
        .bind(sender.as_uuid())
        .bind(recipient.as_uuid())
        .bind(since)
        .fetch_one(&self.pool)
        .await?;
        Ok(ts)
    }

    async fn list_directory_people(
        &self,
        requester: UserId,
        query: &str,
    ) -> Result<Vec<DirectoryPerson>, ServerError> {
        let needle = query.trim().to_lowercase();
        let rows = sqlx::query(
            "SELECT id, handle, display_name FROM users
             WHERE id <> $1
               AND ($2 = '' OR strpos(LOWER(handle), $2)>0 OR strpos(LOWER(display_name), $2)>0)
             ORDER BY (LOWER(handle) = $2) DESC, (LOWER(display_name) = $2) DESC,
                      updated_at DESC, display_name, id
             LIMIT 50",
        )
        .bind(requester.as_uuid())
        .bind(&needle)
        .fetch_all(&self.pool)
        .await?;
        let mut people = Vec::with_capacity(rows.len());
        for row in rows {
            people.push(DirectoryPerson {
                user_id: UserId::from_uuid(row.try_get("id")?),
                handle: row.try_get("handle")?,
                display_name: row.try_get("display_name")?,
                online: false,
            });
        }
        Ok(people)
    }

    async fn find_directory_person(
        &self,
        user_id: UserId,
    ) -> Result<Option<DirectoryPerson>, ServerError> {
        let row = sqlx::query("SELECT id, handle, display_name FROM users WHERE id=$1")
            .bind(user_id.as_uuid())
            .fetch_optional(&self.pool)
            .await?;
        let Some(row) = row else {
            return Ok(None);
        };
        Ok(Some(DirectoryPerson {
            user_id: UserId::from_uuid(row.try_get("id")?),
            handle: row.try_get("handle")?,
            display_name: row.try_get("display_name")?,
            online: false,
        }))
    }

    async fn invitation_audience(
        &self,
        room: RoomId,
        recipient: Option<UserId>,
    ) -> Result<std::collections::HashSet<UserId>, ServerError> {
        let pairs = sqlx::query_as::<_, (uuid::Uuid, uuid::Uuid)>(
            "SELECT sender_id, recipient_id FROM room_invitations i
             WHERE i.room_id=$1 AND i.state IN ('ringing', 'waiting') AND i.expires_at > NOW()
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
            "UPDATE room_invitations SET state=CASE WHEN sender_id=$2 THEN 'cancelled' ELSE 'declined' END,
              updated_at=NOW() WHERE id=$1 AND (sender_id=$2 OR recipient_id=$2) AND state IN ('ringing','waiting')",
        )
        .bind(id.as_uuid())
        .bind(user.as_uuid())
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}
