use sqlx::types::Json;
use veon_protocol::{RoomCreationId, RoomId, RoomState, RoomSummary, UserId};

use crate::error::ServerError;
use crate::repo::DiscussionCreation;
use crate::repo_pg_codec::room_state_str;
use crate::repo_pg_write::save_participant;

pub(super) async fn created_room<'a>(
    conn: impl sqlx::PgExecutor<'a>,
    user: UserId,
    creation_id: RoomCreationId,
) -> Result<Option<RoomId>, ServerError> {
    Ok(
        sqlx::query_scalar("SELECT id FROM rooms WHERE created_by = $1 AND creation_id = $2")
            .bind(user.as_uuid())
            .bind(creation_id.as_uuid())
            .fetch_optional(conn)
            .await?
            .map(RoomId::from_uuid),
    )
}

pub(super) async fn create_discussion(
    pool: &sqlx::PgPool,
    change: DiscussionCreation<'_>,
) -> Result<RoomId, ServerError> {
    let mut tx = pool.begin().await?;
    let id = insert_discussion(&mut tx, change).await?;
    tx.commit().await?;
    Ok(id)
}

pub(super) async fn insert_discussion(
    conn: &mut sqlx::PgConnection,
    change: DiscussionCreation<'_>,
) -> Result<RoomId, ServerError> {
    change.validate()?;
    let room = change.room;
    let saved = sqlx::query(
        "INSERT INTO rooms (id, title, mode, state, default_turn_limit, created_by,
            dri_user_id, governance_policy, created_at, updated_at, creation_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (created_by, creation_id) WHERE creation_id IS NOT NULL DO NOTHING",
    )
    .bind(room.id.as_uuid())
    .bind(&room.title)
    .bind("standalone")
    .bind(room_state_str(room.state))
    .bind(i16::from(room.default_turn_limit))
    .bind(room.created_by.as_uuid())
    .bind(room.dri_user_id.map(UserId::as_uuid))
    .bind(Json(&room.governance_policy))
    .bind(room.created_at)
    .bind(room.updated_at)
    .bind(change.creation_id.map(RoomCreationId::as_uuid))
    .execute(&mut *conn)
    .await?;
    let id = if saved.rows_affected() == 1 {
        save_participant(&mut *conn, change.creator).await?;
        room.id
    } else {
        // A concurrent creator may have committed while the INSERT waited. Read its ID
        // in a new statement without touching the existing membership or room state.
        let conflict = || ServerError::Conflict("未能核对创建结果，请刷新群聊列表。".into());
        let key = change.creation_id.ok_or_else(conflict)?;
        created_room(&mut *conn, room.created_by, key)
            .await?
            .ok_or_else(conflict)?
    };
    Ok(id)
}

pub(super) async fn save_room<'a>(
    conn: impl sqlx::PgExecutor<'a>,
    room: &RoomSummary,
) -> Result<(), ServerError> {
    let archived_at = (room.state == RoomState::Archived).then_some(room.updated_at);
    sqlx::query(
        "INSERT INTO rooms (
         id, title, mode, state, default_turn_limit, created_by,
         dri_user_id, governance_policy,
         created_at, updated_at, archived_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         state = EXCLUDED.state,
         default_turn_limit = EXCLUDED.default_turn_limit,
         dri_user_id = EXCLUDED.dri_user_id,
         governance_policy = EXCLUDED.governance_policy,
         updated_at = EXCLUDED.updated_at,
         invite_token = CASE WHEN EXCLUDED.archived_at IS NULL AND rooms.archived_at IS NULL
                             THEN rooms.invite_token END,
         invite_expires_at = CASE WHEN EXCLUDED.archived_at IS NULL AND rooms.archived_at IS NULL
                                  THEN rooms.invite_expires_at END,
         archived_at = EXCLUDED.archived_at",
    )
    .bind(room.id.as_uuid())
    .bind(&room.title)
    .bind("standalone")
    .bind(room_state_str(room.state))
    .bind(i16::from(room.default_turn_limit.clamp(1, 20)))
    .bind(room.created_by.as_uuid())
    .bind(room.dri_user_id.map(UserId::as_uuid))
    .bind(Json(&room.governance_policy))
    .bind(room.created_at)
    .bind(room.updated_at)
    .bind(archived_at)
    .execute(conn)
    .await?;
    Ok(())
}
