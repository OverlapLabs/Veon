use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use veon_protocol::{Checkpoint, CheckpointId, CreateCheckpointRequest, RoomId};

use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_rooms::{require_human_member, require_room};

pub(crate) async fn publish_summary(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
    Json(req): Json<veon_protocol::PublishSummaryRequest>,
) -> Result<Json<veon_protocol::RoomMessage>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let room = require_room(&state, room_id).await?;
    Ok(Json(room.publish_summary(user.user_id, req).await?))
}

pub(crate) async fn create_checkpoint(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
    Json(req): Json<CreateCheckpointRequest>,
) -> Result<Json<Checkpoint>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;

    if let Some(scope) = &req.assignment {
        let snapshot = handle.snapshot(Some(i64::MAX)).await?;
        let allowed = snapshot.decisions.iter().any(|d| {
            d.id == scope.decision_id
                && (d.confirmed_by_user_id == Some(user.user_id)
                    || meta.room.effective_dri() == user.user_id
                    || meta.room.governance_policy.delegate_user_id == Some(user.user_id)
                    || d.agent_actions.iter().any(|task| {
                        task.id.as_ref() == Some(&scope.assignment_id)
                            && task.owner_user_id == Some(user.user_id)
                    }))
        });
        if !allowed {
            return Err(ServerError::Forbidden("请为自己的分工报告阻塞。".into()));
        }
    }
    let checkpoint = handle.create_checkpoint(req).await?;
    Ok(Json(checkpoint))
}

pub(crate) async fn resolve_checkpoint(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((room_id, checkpoint_id)): Path<(RoomId, CheckpointId)>,
) -> Result<Json<Checkpoint>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;

    let checkpoint = handle.resolve_checkpoint(checkpoint_id).await?;
    Ok(Json(checkpoint))
}
