use chrono::{DateTime, Utc};
use sqlx::{PgPool, Row};
use veon_protocol::{OrchestratorError, RoomId, RoomInvite};

use crate::error::ServerError;

pub(super) async fn save_invite(pool: &PgPool, invite: &RoomInvite) -> Result<(), ServerError> {
    let changed = sqlx::query(
        "UPDATE rooms
         SET invite_token = $2, invite_expires_at = $3, updated_at = NOW()
         WHERE id = $1 AND archived_at IS NULL",
    )
    .bind(invite.room_id.as_uuid())
    .bind(&invite.invite_token)
    .bind(invite.expires_at)
    .execute(pool)
    .await?;
    if changed.rows_affected() == 0 {
        return Err(OrchestratorError::RoomArchived.into());
    }
    Ok(())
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
