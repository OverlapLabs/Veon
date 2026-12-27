use chrono::{DateTime, Utc};
use sqlx::{PgPool, Row};
use veon_protocol::{OrchestratorError, RoomId, RoomInvite};

use crate::error::ServerError;

pub(super) async fn issue_invite(
    pool: &PgPool,
    invite: &RoomInvite,
    reuse_active: bool,
) -> Result<RoomInvite, ServerError> {
    // A single row update serializes simultaneous copies without a read/replace race.
    let (invite_token, expires_at) = sqlx::query_as(
        "UPDATE rooms
         SET invite_token = CASE WHEN $4 AND invite_token IS NOT NULL AND invite_expires_at > NOW()
                                 THEN invite_token ELSE $2 END,
             invite_expires_at = CASE WHEN $4 AND invite_token IS NOT NULL AND invite_expires_at > NOW()
                                      THEN invite_expires_at ELSE $3 END
         WHERE id = $1 AND archived_at IS NULL
         RETURNING invite_token, invite_expires_at",
    )
    .bind(invite.room_id.as_uuid())
    .bind(&invite.invite_token)
    .bind(invite.expires_at)
    .bind(reuse_active)
    .fetch_optional(pool)
    .await?
    .ok_or(OrchestratorError::RoomArchived)?;
    Ok(RoomInvite {
        room_id: invite.room_id,
        invite_token,
        expires_at,
    })
}

pub(super) async fn find_invite(
    pool: &PgPool,
    invite_token: &str,
) -> Result<Option<RoomInvite>, ServerError> {
    let row = sqlx::query(
        "SELECT id, invite_token, invite_expires_at
         FROM rooms
         WHERE invite_token = $1 AND archived_at IS NULL",
    )
    .bind(invite_token)
    .fetch_optional(pool)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };
    let Some(token) = row.try_get::<Option<String>, _>("invite_token")? else {
        return Ok(None);
    };
    let Some(expires_at) = row.try_get::<Option<DateTime<Utc>>, _>("invite_expires_at")? else {
        return Ok(None);
    };

    Ok(Some(RoomInvite {
        room_id: RoomId::from_uuid(row.try_get("id")?),
        invite_token: token,
        expires_at,
    }))
}
