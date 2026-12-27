use sqlx::types::Json;
use veon_protocol::{ProjectId, RoomState, RoomSummary, UserId, WorkItemId};

use crate::error::ServerError;
use crate::repo_pg_codec::{room_mode_str, room_state_str};

pub(super) async fn save_room<'a>(
    conn: impl sqlx::PgExecutor<'a>,
    room: &RoomSummary,
) -> Result<(), ServerError> {
    let archived_at = (room.state == RoomState::Archived).then_some(room.updated_at);
    sqlx::query(
        "INSERT INTO rooms (
         id, title, mode, state, default_turn_limit, created_by,
         dri_user_id, governance_policy, project_id, work_item_id,
         created_at, updated_at, archived_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         mode = EXCLUDED.mode,
         state = EXCLUDED.state,
         default_turn_limit = EXCLUDED.default_turn_limit,
         dri_user_id = EXCLUDED.dri_user_id,
         governance_policy = EXCLUDED.governance_policy,
         project_id = EXCLUDED.project_id,
         work_item_id = EXCLUDED.work_item_id,
         updated_at = EXCLUDED.updated_at,
         invite_token = CASE WHEN EXCLUDED.archived_at IS NULL AND rooms.archived_at IS NULL
                             THEN rooms.invite_token END,
         invite_expires_at = CASE WHEN EXCLUDED.archived_at IS NULL AND rooms.archived_at IS NULL
                                  THEN rooms.invite_expires_at END,
         archived_at = EXCLUDED.archived_at",
    )
    .bind(room.id.as_uuid())
    .bind(&room.title)
    .bind(room_mode_str(room.mode))
    .bind(room_state_str(room.state))
    .bind(i16::from(room.default_turn_limit.clamp(1, 20)))
    .bind(room.created_by.as_uuid())
    .bind(room.dri_user_id.map(UserId::as_uuid))
    .bind(Json(&room.governance_policy))
    .bind(room.project_id.map(ProjectId::as_uuid))
    .bind(room.work_item_id.map(WorkItemId::as_uuid))
    .bind(room.created_at)
    .bind(room.updated_at)
    .bind(archived_at)
    .execute(conn)
    .await?;
    Ok(())
}
