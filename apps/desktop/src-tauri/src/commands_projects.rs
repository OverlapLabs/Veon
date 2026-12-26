use tauri::State;
use veon_protocol::{
    ApplyRoadmapPatchRequest, CreateMilestoneRequest, CreateProjectRequest, CreateWorkItemRequest,
    LinkProjectRoomRequest, LinkWorkItemRoomRequest, ProjectId, ProjectListResponse,
    ProjectResponse, RoomSnapshotPayload,
    UpdateWorkItemRequest, WorkItemId,
};

use crate::http_proxy::{get_json, post_empty, post_json};
use crate::state::DesktopState;

#[tauri::command]
pub async fn list_projects(state: State<'_, DesktopState>) -> Result<ProjectListResponse, String> {
    get_json(&state, "/api/v1/projects").await
}

#[tauri::command]
pub async fn create_project(
    state: State<'_, DesktopState>,
    request: CreateProjectRequest,
) -> Result<ProjectResponse, String> {
    post_json(&state, "/api/v1/projects", &request).await
}

#[tauri::command]
pub async fn get_project(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
) -> Result<ProjectResponse, String> {
    get_json(&state, &format!("/api/v1/projects/{project_id}")).await
}

#[tauri::command]
pub async fn create_milestone(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    request: CreateMilestoneRequest,
) -> Result<ProjectResponse, String> {
    post_json(
        &state,
        &format!("/api/v1/projects/{project_id}/milestones"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn create_work_item(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    request: CreateWorkItemRequest,
) -> Result<ProjectResponse, String> {
    post_json(
        &state,
        &format!("/api/v1/projects/{project_id}/work-items"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn create_work_item_room(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    work_item_id: WorkItemId,
) -> Result<RoomSnapshotPayload, String> {
    post_empty(
        &state,
        &format!("/api/v1/projects/{project_id}/work-items/{work_item_id}/room"),
    )
    .await
}

#[tauri::command]
pub async fn link_work_item_room(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    work_item_id: WorkItemId,
    request: LinkWorkItemRoomRequest,
) -> Result<RoomSnapshotPayload, String> {
    post_json(
        &state,
        &format!("/api/v1/projects/{project_id}/work-items/{work_item_id}/link-room"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn link_project_room(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    request: LinkProjectRoomRequest,
) -> Result<RoomSnapshotPayload, String> {
    post_json(
        &state,
        &format!("/api/v1/projects/{project_id}/link-room"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn update_work_item(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    work_item_id: WorkItemId,
    request: UpdateWorkItemRequest,
) -> Result<ProjectResponse, String> {
    post_json(
        &state,
        &format!("/api/v1/projects/{project_id}/work-items/{work_item_id}/update"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn apply_roadmap_patch(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    request: ApplyRoadmapPatchRequest,
) -> Result<ProjectResponse, String> {
    post_json(
        &state,
        &format!("/api/v1/projects/{project_id}/patches"),
        &request,
    )
    .await
}
