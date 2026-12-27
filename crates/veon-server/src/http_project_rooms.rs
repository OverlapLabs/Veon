use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use veon_protocol::{
    DEFAULT_TURN_LIMIT, LinkProjectRoomRequest, LinkWorkItemRoomRequest, ProjectId,
    ProjectResponse, RoomId, RoomMode, RoomSnapshotPayload, UserId, WorkItemId,
};

use crate::actor::RoomRegistry;
use crate::auth::AuthenticatedUser;
use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers, room_creator};
use crate::http_projects::{invalid_patch, load_owned_project, save_updated_snapshot};
use crate::http_rooms::{require_human_member, require_room};
use crate::repo::TaskRoomCreation;

pub(crate) async fn create_work_item_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((project_id, work_item_id)): Path<(ProjectId, WorkItemId)>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    open_task_room(
        &state,
        user,
        project_id,
        work_item_id,
        None,
        DEFAULT_TURN_LIMIT,
    )
    .await
}

pub(crate) async fn open_task_room(
    state: &AppState,
    user: AuthenticatedUser,
    project_id: ProjectId,
    work_item_id: WorkItemId,
    title: Option<String>,
    turn_limit: u8,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user_id = user.user_id;
    let project = load_owned_project(state, project_id, user_id).await?;
    let item = project
        .work_items
        .iter()
        .find(|item| item.id == work_item_id)
        .ok_or_else(|| invalid_patch("work item does not belong to this project"))?;
    let room_id = if let Some(id) = item.task_room_id {
        id
    } else {
        let title = title.unwrap_or_else(|| format!("{} · {}", project.project.name, item.title));
        let mut room = RoomRegistry::new_summary(title, RoomMode::WorkItem, turn_limit, user_id);
        room.project_id = Some(project_id);
        room.work_item_id = Some(work_item_id);
        let change = TaskRoomCreation {
            room: &room,
            creator: &room_creator(room.id, user),
            project_updated_at: project.project.updated_at,
        };
        match state.rooms.repository().create_task_room(change).await {
            Ok(id) => id,
            // A second client may have opened this item while we were creating the room.
            Err(err @ ServerError::Conflict(_)) => load_owned_project(state, project_id, user_id)
                .await?
                .work_items
                .iter()
                .find(|w| w.id == work_item_id)
                .and_then(|w| w.task_room_id)
                .ok_or(err)?,
            Err(err) => return Err(err),
        }
    };
    let handle = require_room(state, room_id).await?;
    let snap = handle.snapshot(None).await?;
    require_human_member(&snap.participants, user_id)?;
    if snap.room.project_id != Some(project_id) || snap.room.work_item_id != Some(work_item_id) {
        return Err(ServerError::Conflict(
            "任务群关联已变化，请刷新工单后重新关联。".into(),
        ));
    }
    handle.refresh_upstream().await?;
    Ok(Json(handle.snapshot(None).await?))
}

pub(crate) async fn link_project_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(req): Json<LinkProjectRoomRequest>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let _ = load_owned_project(&state, project_id, user.user_id).await?;
    let handle = require_room(&state, req.room_id).await?;
    let snap = handle.snapshot(None).await?;
    require_human_member(&snap.participants, user.user_id)?;

    let next_work_item_id = if snap.room.project_id == Some(project_id) {
        snap.room.work_item_id
    } else {
        if let Some(prev_project_id) = snap.room.project_id {
            detach_room_from_project(&state, prev_project_id, req.room_id, user.user_id).await?;
        }
        None
    };

    handle
        .link_project(Some(project_id), next_work_item_id)
        .await?;
    crate::project_refresh::membership(&state, snap.room.project_id, Some(project_id)).await;
    Ok(Json(handle.snapshot(None).await?))
}

pub(crate) async fn unlink_project_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((project_id, room_id)): Path<(ProjectId, RoomId)>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let snap = handle.snapshot(None).await?;
    require_human_member(&snap.participants, user.user_id)?;

    detach_room_from_project(&state, project_id, room_id, user.user_id).await?;
    if snap.room.project_id == Some(project_id) {
        handle.link_project(None, None).await?;
        crate::project_refresh::membership(&state, Some(project_id), None).await;
    }
    Ok(Json(handle.snapshot(None).await?))
}

pub(crate) async fn link_work_item_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((project_id, work_item_id)): Path<(ProjectId, WorkItemId)>,
    Json(req): Json<LinkWorkItemRoomRequest>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut project = load_owned_project(&state, project_id, user.user_id).await?;
    if !project
        .work_items
        .iter()
        .any(|item| item.id == work_item_id)
    {
        return Err(invalid_patch(format!("work item {work_item_id} not found")));
    }

    let handle = require_room(&state, req.room_id).await?;
    let snap = handle.snapshot(None).await?;
    require_human_member(&snap.participants, user.user_id)?;

    if let Some(prev_project_id) = snap.room.project_id
        && prev_project_id != project_id
    {
        detach_room_from_project(&state, prev_project_id, req.room_id, user.user_id).await?;
    }

    let mut replaced_room_id = None;
    for item in &mut project.work_items {
        if item.id == work_item_id {
            if item.task_room_id != Some(req.room_id) {
                replaced_room_id = item.task_room_id;
            }
            item.task_room_id = Some(req.room_id);
        } else if item.task_room_id == Some(req.room_id) {
            item.task_room_id = None;
        }
    }
    save_updated_snapshot(&state, &mut project).await?;

    if let Some(old_room_id) = replaced_room_id
        && let Some(old_handle) = state.rooms.get_room(old_room_id).await?
    {
        let old_snap = old_handle.snapshot(None).await?;
        if old_snap.room.work_item_id == Some(work_item_id) {
            old_handle
                .link_project(old_snap.room.project_id, None)
                .await?;
        }
    }

    handle
        .link_project(Some(project_id), Some(work_item_id))
        .await?;
    crate::project_refresh::membership(&state, snap.room.project_id, Some(project_id)).await;
    Ok(Json(handle.snapshot(None).await?))
}

pub(crate) async fn unlink_work_item_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((project_id, work_item_id)): Path<(ProjectId, WorkItemId)>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut project = load_owned_project(&state, project_id, user.user_id).await?;
    let item = project
        .work_items
        .iter_mut()
        .find(|item| item.id == work_item_id)
        .ok_or_else(|| invalid_patch(format!("work item {work_item_id} not found")))?;
    let prev_room_id = item.task_room_id.take();
    save_updated_snapshot(&state, &mut project).await?;

    if let Some(room_id) = prev_room_id
        && let Some(handle) = state.rooms.get_room(room_id).await?
    {
        let snap = handle.snapshot(None).await?;
        if snap.room.work_item_id == Some(work_item_id) {
            handle.link_project(snap.room.project_id, None).await?;
        }
    }
    crate::project_refresh::work_item(&state, &project, work_item_id).await;
    Ok(Json(project.into()))
}

async fn detach_room_from_project(
    state: &AppState,
    project_id: ProjectId,
    room_id: RoomId,
    user_id: UserId,
) -> Result<(), ServerError> {
    let mut project = load_owned_project(state, project_id, user_id).await?;
    let mut changed = false;
    for item in &mut project.work_items {
        if item.task_room_id == Some(room_id) {
            item.task_room_id = None;
            changed = true;
        }
    }
    if changed {
        save_updated_snapshot(state, &mut project).await?;
    }
    Ok(())
}
