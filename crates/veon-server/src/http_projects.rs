use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use chrono::Utc;
use veon_protocol::{
    ApplyRoadmapPatchRequest, CreateMilestoneRequest, CreateProjectRequest, CreateWorkItemRequest,
    Milestone, MilestoneId, Project, ProjectId, ProjectResponse, ProjectSnapshot, RoadmapPatch,
    RoadmapPatchId, RoadmapPatchOp, UncertaintyLevel, UpdateWorkItemRequest, WorkItem, WorkItemId,
    WorkItemStatus,
};

use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};

pub(crate) async fn list_projects(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<veon_protocol::ProjectListResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let projects = state
        .rooms
        .repository()
        .list_projects_for_user(user.user_id)
        .await?;
    Ok(Json(veon_protocol::ProjectListResponse { projects }))
}

pub(crate) async fn create_project(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateProjectRequest>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let name = req.name.trim().to_owned();
    if name.is_empty() {
        return Err(ServerError::InvalidPayload(
            "project name cannot be empty".to_owned(),
        ));
    }
    let now = Utc::now();
    let project = Project {
        id: ProjectId::new(),
        name,
        repository: trim(req.repository),
        created_by: user.user_id,
        created_at: now,
        updated_at: now,
    };
    let snapshot = ProjectSnapshot {
        project,
        milestones: Vec::new(),
        work_items: Vec::new(),
        patches: Vec::new(),
        decisions: Vec::new(),
    };
    state
        .rooms
        .repository()
        .save_project_snapshot(&snapshot)
        .await?;
    Ok(Json(snapshot.into()))
}

pub(crate) async fn get_project(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let snapshot = load_owned_project(&state, project_id, user.user_id).await?;
    Ok(Json(snapshot.into()))
}

pub(crate) async fn create_milestone(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(req): Json<CreateMilestoneRequest>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut snapshot = load_owned_project(&state, project_id, user.user_id).await?;
    let title = req.title.trim().to_owned();
    let target_outcome = req.target_outcome.trim().to_owned();
    if title.is_empty() || target_outcome.is_empty() {
        return Err(ServerError::InvalidPayload(
            "milestone title and target_outcome cannot be empty".to_owned(),
        ));
    }
    snapshot.milestones.push(Milestone {
        id: MilestoneId::new(),
        project_id,
        title,
        target_outcome,
        created_at: Utc::now(),
    });
    save_updated_snapshot(&state, &mut snapshot).await?;
    Ok(Json(snapshot.into()))
}

pub(crate) async fn create_work_item(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(req): Json<CreateWorkItemRequest>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut snapshot = load_owned_project(&state, project_id, user.user_id).await?;
    let title = req.title.trim().to_owned();
    let target_outcome = req.target_outcome.trim().to_owned();
    if title.is_empty() || target_outcome.is_empty() {
        return Err(ServerError::InvalidPayload(
            "work item title and target_outcome cannot be empty".to_owned(),
        ));
    }
    validate_milestone(&snapshot, req.milestone_id)?;
    validate_dependencies(&snapshot, None, &req.depends_on_work_item_ids)?;
    snapshot.work_items.push(WorkItem {
        id: WorkItemId::new(),
        project_id,
        milestone_id: req.milestone_id,
        title,
        target_outcome,
        acceptance_criteria: req.acceptance_criteria,
        status: WorkItemStatus::Backlog,
        owner_user_id: req.owner_user_id,
        linked_decision_ids: Vec::new(),
        task_room_id: None,
        depends_on_work_item_ids: req.depends_on_work_item_ids,
        deliverables: Vec::new(),
        verification_evidences: Vec::new(),
        effort_estimate: req.effort_estimate,
        uncertainty: req.uncertainty.unwrap_or(UncertaintyLevel::Medium),
    });
    save_updated_snapshot(&state, &mut snapshot).await?;
    Ok(Json(snapshot.into()))
}

pub(crate) async fn update_work_item(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((project_id, work_item_id)): Path<(ProjectId, WorkItemId)>,
    Json(req): Json<UpdateWorkItemRequest>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut snapshot = load_owned_project(&state, project_id, user.user_id).await?;
    if req.clear_milestone != Some(true) {
        validate_milestone(&snapshot, req.milestone_id)?;
    }
    let item = find_work_item(&mut snapshot, work_item_id)?;
    if let Some(title) = req.title {
        let trimmed = title.trim().to_owned();
        if trimmed.is_empty() {
            return Err(invalid_patch("work item title cannot be empty"));
        }
        item.title = trimmed;
    }
    if let Some(outcome) = req.target_outcome {
        let trimmed = outcome.trim().to_owned();
        if trimmed.is_empty() {
            return Err(invalid_patch("work item target_outcome cannot be empty"));
        }
        item.target_outcome = trimmed;
    }
    if req.clear_milestone == Some(true) {
        item.milestone_id = None;
    } else if let Some(milestone_id) = req.milestone_id {
        item.milestone_id = Some(milestone_id);
    }
    if let Some(status) = req.status {
        item.status = status;
    }
    save_updated_snapshot(&state, &mut snapshot).await?;
    Ok(Json(snapshot.into()))
}

pub(crate) async fn apply_roadmap_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(req): Json<ApplyRoadmapPatchRequest>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut snapshot = load_owned_project(&state, project_id, user.user_id).await?;
    for operation in &req.operations {
        apply_operation(&mut snapshot, operation)?;
    }
    let patch = RoadmapPatch {
        id: RoadmapPatchId::new(),
        project_id,
        source_decision_id: req.source_decision_id,
        operations: req.operations,
        ai_provenance: req.ai_provenance,
        rolled_back_at: None,
        created_at: Utc::now(),
    };
    snapshot.patches.push(patch);
    save_updated_snapshot(&state, &mut snapshot).await?;
    Ok(Json(snapshot.into()))
}

pub(crate) async fn load_owned_project(
    state: &AppState,
    project_id: ProjectId,
    user_id: veon_protocol::UserId,
) -> Result<ProjectSnapshot, ServerError> {
    let snapshot = state
        .rooms
        .repository()
        .load_project_snapshot(project_id)
        .await?
        .ok_or_else(|| ServerError::NotFound(format!("project {project_id} not found")))?;
    if snapshot.project.created_by != user_id {
        return Err(ServerError::Forbidden(
            "user does not own this project".to_owned(),
        ));
    }
    Ok(snapshot)
}

pub(crate) async fn save_updated_snapshot(
    state: &AppState,
    snapshot: &mut ProjectSnapshot,
) -> Result<(), ServerError> {
    snapshot.project.updated_at = Utc::now();
    state
        .rooms
        .repository()
        .save_project_snapshot(snapshot)
        .await
}

fn apply_operation(
    snapshot: &mut ProjectSnapshot,
    operation: &RoadmapPatchOp,
) -> Result<(), ServerError> {
    match operation {
        RoadmapPatchOp::CreateMilestone(milestone) => {
            if milestone.project_id != snapshot.project.id {
                return Err(invalid_patch("milestone belongs to another project"));
            }
            snapshot.milestones.push(milestone.clone());
        }
        RoadmapPatchOp::CreateWorkItem(item) => {
            if item.project_id != snapshot.project.id {
                return Err(invalid_patch("work item belongs to another project"));
            }
            validate_dependencies(snapshot, None, &item.depends_on_work_item_ids)?;
            snapshot.work_items.push(item.clone());
        }
        RoadmapPatchOp::UpdateWorkItemScope {
            work_item_id,
            target_outcome,
            acceptance_criteria,
        } => {
            let item = find_work_item(snapshot, *work_item_id)?;
            item.target_outcome.clone_from(target_outcome);
            item.acceptance_criteria.clone_from(acceptance_criteria);
        }
        RoadmapPatchOp::UpdateDependencies {
            work_item_id,
            depends_on_work_item_ids,
        } => {
            validate_dependencies(snapshot, Some(*work_item_id), depends_on_work_item_ids)?;
            find_work_item(snapshot, *work_item_id)?
                .depends_on_work_item_ids
                .clone_from(depends_on_work_item_ids);
        }
        RoadmapPatchOp::ReassignOwner {
            work_item_id,
            owner_user_id,
        } => {
            find_work_item(snapshot, *work_item_id)?.owner_user_id = *owner_user_id;
        }
        RoadmapPatchOp::MarkBlocked {
            work_item_id,
            reason,
        } => {
            if reason.trim().is_empty() {
                return Err(invalid_patch("blocked reason cannot be empty"));
            }
            find_work_item(snapshot, *work_item_id)?.status = WorkItemStatus::Blocked;
        }
        RoadmapPatchOp::CloseOrCancelWorkItem {
            work_item_id,
            cancelled,
            ..
        } => {
            let item = find_work_item(snapshot, *work_item_id)?;
            if !cancelled && item.verification_evidences.is_empty() {
                return Err(invalid_patch(
                    "a work item needs verification evidence before it can be verified",
                ));
            }
            item.status = if *cancelled {
                WorkItemStatus::Cancelled
            } else {
                WorkItemStatus::Verified
            };
        }
    }
    Ok(())
}

fn find_work_item(
    snapshot: &mut ProjectSnapshot,
    id: WorkItemId,
) -> Result<&mut WorkItem, ServerError> {
    snapshot
        .work_items
        .iter_mut()
        .find(|item| item.id == id)
        .ok_or_else(|| invalid_patch(format!("work item {id} not found")))
}

fn validate_milestone(
    snapshot: &ProjectSnapshot,
    milestone_id: Option<MilestoneId>,
) -> Result<(), ServerError> {
    if let Some(id) = milestone_id
        && !snapshot.milestones.iter().any(|item| item.id == id)
    {
        return Err(invalid_patch(format!("milestone {id} not found")));
    }
    Ok(())
}

fn validate_dependencies(
    snapshot: &ProjectSnapshot,
    current: Option<WorkItemId>,
    ids: &[WorkItemId],
) -> Result<(), ServerError> {
    for id in ids {
        if current == Some(*id) || !snapshot.work_items.iter().any(|item| item.id == *id) {
            return Err(invalid_patch(format!("invalid work item dependency {id}")));
        }
    }
    Ok(())
}

pub(crate) fn invalid_patch(message: impl Into<String>) -> ServerError {
    ServerError::InvalidPayload(message.into())
}

fn trim(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}
