use tauri::State;
use veon_protocol::{
    AddWorkItemEvidenceRequest, ApplyRoadmapPatchRequest, CreateMilestoneRequest,
    CreateProjectRequest, CreateWorkItemRequest, LinkProjectRoomRequest, LinkWorkItemRoomRequest,
    ProjectId, ProjectListResponse, ProjectResponse, RoadmapPatchId, RoomId, RoomSnapshotPayload,
    RoomUnlinkReview, SetProjectMemberRequest, UpdateProjectRequest, UpdateWorkItemRequest,
    WorkItemId,
};

use crate::http_proxy::{delete_json, get_json, patch_json, post_empty, post_json};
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
pub async fn update_project(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    request: UpdateProjectRequest,
) -> Result<ProjectResponse, String> {
    patch_json(&state, &format!("/api/v1/projects/{project_id}"), &request).await
}

#[tauri::command]
pub async fn set_project_member(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    request: SetProjectMemberRequest,
) -> Result<ProjectResponse, String> {
    patch_json(
        &state,
        &format!("/api/v1/projects/{project_id}/members"),
        &request,
    )
    .await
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
pub async fn update_work_item(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    work_item_id: WorkItemId,
    request: UpdateWorkItemRequest,
) -> Result<ProjectResponse, String> {
    patch_json(
        &state,
        &format!("/api/v1/projects/{project_id}/work-items/{work_item_id}"),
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
pub async fn link_project_room(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    request: LinkProjectRoomRequest,
) -> Result<RoomSnapshotPayload, String> {
    post_json(
        &state,
        &format!("/api/v1/projects/{project_id}/rooms"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn unlink_project_room(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    room_id: RoomId,
    review: Option<RoomUnlinkReview>,
) -> Result<RoomSnapshotPayload, String> {
    let query = unlink_query(review.as_ref());
    delete_json(
        &state,
        &format!("/api/v1/projects/{project_id}/rooms/{room_id}{query}"),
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
        &format!("/api/v1/projects/{project_id}/work-items/{work_item_id}/room/link"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn unlink_work_item_room(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    work_item_id: WorkItemId,
    review: Option<RoomUnlinkReview>,
) -> Result<ProjectResponse, String> {
    let query = unlink_query(review.as_ref());
    delete_json(
        &state,
        &format!("/api/v1/projects/{project_id}/work-items/{work_item_id}/room{query}"),
    )
    .await
}

fn unlink_query(review: Option<&RoomUnlinkReview>) -> String {
    let Some(RoomUnlinkReview {
        expected_room_id: Some(room_id),
        expected_work_item_id,
    }) = review
    else {
        return String::new();
    };
    let task =
        expected_work_item_id.map_or_else(String::new, |id| format!("&expected_work_item_id={id}"));
    format!("?expected_room_id={room_id}{task}")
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

#[tauri::command]
pub async fn add_work_item_evidence(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    work_item_id: WorkItemId,
    request: AddWorkItemEvidenceRequest,
) -> Result<ProjectResponse, String> {
    post_json(
        &state,
        &format!("/api/v1/projects/{project_id}/work-items/{work_item_id}/evidences"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn rollback_roadmap_patch(
    state: State<'_, DesktopState>,
    project_id: ProjectId,
    patch_id: RoadmapPatchId,
) -> Result<ProjectResponse, String> {
    post_empty(
        &state,
        &format!("/api/v1/projects/{project_id}/patches/{patch_id}/rollback"),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unlink_query_identifies_both_ends_without_changing_legacy_requests() {
        let room = RoomId::new();
        let item = WorkItemId::new();
        let mut review = RoomUnlinkReview {
            expected_room_id: Some(room),
            expected_work_item_id: None,
        };
        assert_eq!(unlink_query(None), "");
        assert_eq!(
            unlink_query(Some(&review)),
            format!("?expected_room_id={room}")
        );
        review.expected_work_item_id = Some(item);
        assert_eq!(
            unlink_query(Some(&review)),
            format!("?expected_room_id={room}&expected_work_item_id={item}")
        );
    }
}
