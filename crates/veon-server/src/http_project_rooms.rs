use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use veon_protocol::{
    DEFAULT_TURN_LIMIT, LinkProjectRoomRequest, LinkWorkItemRoomRequest, ParticipantId,
    ParticipantKind, ParticipantStatus, ParticipantSummary, ProjectId, RoomMode,
    RoomSnapshotPayload, WorkItemId,
};

use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_projects::{invalid_patch, load_owned_project, save_updated_snapshot};
use crate::http_rooms::require_human_member;

pub(crate) async fn create_work_item_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((project_id, work_item_id)): Path<(ProjectId, WorkItemId)>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut project = load_owned_project(&state, project_id, user.user_id).await?;
    let item = project
        .work_items
        .iter()
        .find(|item| item.id == work_item_id)
        .ok_or_else(|| invalid_patch(format!("work item {work_item_id} not found")))?;
    if let Some(room_id) = item.task_room_id {
        let handle = state
            .rooms
            .get_room(room_id)
            .await?
            .ok_or_else(|| ServerError::NotFound(format!("task room {room_id} not found")))?;
        handle.link_project(project_id, Some(work_item_id)).await?;
        return Ok(Json(handle.snapshot(None).await?));
    }

    let title = format!("{} · {}", project.project.name, item.title);
    let handle = state
        .rooms
        .create_room(
            title,
            RoomMode::Persistent,
            DEFAULT_TURN_LIMIT,
            user.user_id,
        )
        .await?;
    handle
        .upsert_participant(ParticipantSummary {
            id: ParticipantId::new(),
            room_id: handle.room_id(),
            kind: ParticipantKind::Human,
            display_name: user.display_name,
            owner_user_id: user.user_id,
            device_id: None,
            adapter_kind: None,
            capability_mode: None,
            attach_mode: None,
            local_session_ref: None,
            role_tag: None,
            model: None,
            reasoning_effort: None,
            status: ParticipantStatus::Live,
            has_approved_context: false,
        })
        .await?;
    let item = project
        .work_items
        .iter_mut()
        .find(|item| item.id == work_item_id)
        .ok_or_else(|| invalid_patch(format!("work item {work_item_id} not found")))?;
    item.task_room_id = Some(handle.room_id());
    save_updated_snapshot(&state, &mut project).await?;
    handle.link_project(project_id, Some(work_item_id)).await?;
    Ok(Json(handle.snapshot(None).await?))
}

pub(crate) async fn link_existing_work_item_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((project_id, work_item_id)): Path<(ProjectId, WorkItemId)>,
    Json(req): Json<LinkWorkItemRoomRequest>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut project = load_owned_project(&state, project_id, user.user_id).await?;
    let item = project
        .work_items
        .iter()
        .find(|item| item.id == work_item_id)
        .ok_or_else(|| invalid_patch(format!("work item {work_item_id} not found")))?;
    if item
        .task_room_id
        .is_some_and(|room_id| room_id != req.room_id)
    {
        return Err(invalid_patch("work item already has a different task room"));
    }

    let handle = state
        .rooms
        .get_room(req.room_id)
        .await?
        .ok_or_else(|| ServerError::NotFound(format!("room {} not found", req.room_id)))?;
    let snapshot = handle.snapshot(None).await?;
    require_human_member(&snapshot.participants, user.user_id)?;
    if let Some(existing_project_id) = snapshot.room.project_id
        && (existing_project_id != project_id || snapshot.room.work_item_id != Some(work_item_id))
    {
        return Err(invalid_patch("room is already linked to another work item"));
    }

    project
        .work_items
        .iter_mut()
        .find(|item| item.id == work_item_id)
        .ok_or_else(|| invalid_patch(format!("work item {work_item_id} not found")))?
        .task_room_id = Some(req.room_id);
    save_updated_snapshot(&state, &mut project).await?;
    handle.link_project(project_id, Some(work_item_id)).await?;
    Ok(Json(handle.snapshot(None).await?))
}

pub(crate) async fn link_existing_project_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(req): Json<LinkProjectRoomRequest>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut project = load_owned_project(&state, project_id, user.user_id).await?;
    if let Some(work_item_id) = req.work_item_id {
        let item = project
            .work_items
            .iter()
            .find(|item| item.id == work_item_id)
            .ok_or_else(|| invalid_patch(format!("work item {work_item_id} not found")))?;
        if item
            .task_room_id
            .is_some_and(|room_id| room_id != req.room_id)
        {
            return Err(invalid_patch("work item already has a different task room"));
        }
    }

    let handle = state
        .rooms
        .get_room(req.room_id)
        .await?
        .ok_or_else(|| ServerError::NotFound(format!("room {} not found", req.room_id)))?;
    let snapshot = handle.snapshot(None).await?;
    require_human_member(&snapshot.participants, user.user_id)?;
    if let Some(existing_project_id) = snapshot.room.project_id
        && (existing_project_id != project_id || snapshot.room.work_item_id != req.work_item_id)
    {
        return Err(invalid_patch("room is already linked to another project"));
    }

    if let Some(work_item_id) = req.work_item_id {
        project
            .work_items
            .iter_mut()
            .find(|item| item.id == work_item_id)
            .ok_or_else(|| invalid_patch(format!("work item {work_item_id} not found")))?
            .task_room_id = Some(req.room_id);
    }
    save_updated_snapshot(&state, &mut project).await?;
    handle.link_project(project_id, req.work_item_id).await?;
    Ok(Json(handle.snapshot(None).await?))
}
