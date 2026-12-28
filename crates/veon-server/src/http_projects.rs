use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use chrono::Utc;
use veon_protocol::{
    CreateMilestoneRequest, CreateProjectRequest, CreateWorkItemRequest, EvidenceRecord, Milestone,
    MilestoneId, Project, ProjectId, ProjectResponse, ProjectSnapshot, UncertaintyLevel,
    UpdateWorkItemRequest, WorkItem, WorkItemId, WorkItemStatus,
};

use crate::auth::AuthenticatedUser;
use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_project_patches::validate_dependencies;
use crate::project_access::{Access, authorize_update, load_project};
use crate::project_lifecycle::{date, set_blocked_reason, validate_project};
use crate::work_item_prerequisites::{Prerequisites, set_dependencies};
use crate::work_item_verification::{manual_signoff, update_scope, validate_status};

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
        goal: trim(req.goal),
        start_date: date(req.start_date.as_deref())?,
        due_date: date(req.due_date.as_deref())?,
        status: req.status.unwrap_or_default(),
        members: vec![veon_protocol::ProjectMember {
            user_id: user.user_id,
            display_name: user.display_name,
            role: veon_protocol::ProjectRole::Owner,
        }],
        created_by: user.user_id,
        created_at: now,
        updated_at: now,
    };
    let snapshot = ProjectSnapshot {
        project,
        member_candidates: Vec::new(),
        milestones: Vec::new(),
        work_items: Vec::new(),
        patches: Vec::new(),
        decisions: Vec::new(),
    };
    validate_project(&snapshot)?;
    state
        .rooms
        .repository()
        .save_project_snapshot(&snapshot, None)
        .await?;
    Ok(Json(snapshot.into()))
}

pub(crate) async fn get_project(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let snapshot = load_project(&state, project_id, user.user_id, Access::Read).await?;
    Ok(Json(snapshot.into()))
}

pub(crate) async fn create_milestone(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(req): Json<CreateMilestoneRequest>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut snapshot = load_project(&state, project_id, user.user_id, Access::Edit).await?;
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
    let mut snapshot = load_project(&state, project_id, user.user_id, Access::Edit).await?;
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
        due_date: date(req.due_date.as_deref())?,
        blocked_reason: None,
        owner_user_id: req.owner_user_id,
        linked_decision_ids: Vec::new(),
        source_assignment_id: None,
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
    Json(mut req): Json<UpdateWorkItemRequest>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut snapshot = load_project(&state, project_id, user.user_id, Access::Contribute).await?;
    // Validate and consume the read precondition before checking the fields being written.
    crate::work_item_verification::check_review(
        find_work_item(&mut snapshot, work_item_id)?,
        req.expected_work_item.take().as_ref(),
    )?;
    authorize_update(&snapshot, work_item_id, &user, &req)?;
    if req.clear_milestone != Some(true) {
        validate_milestone(&snapshot, req.milestone_id)?;
    }
    if let Some(ref deps) = req.depends_on_work_item_ids {
        validate_dependencies(&snapshot, Some(work_item_id), deps)?;
    }
    let item = find_work_item(&mut snapshot, work_item_id)?;
    let (signoff, check_progress) = apply_work_item_updates(item, req, &user)?;
    let prerequisites = Prerequisites::new(&snapshot.work_items);
    if check_progress {
        prerequisites.check_progress(find_work_item(&mut snapshot, work_item_id)?)?;
    }
    let cascade = prerequisites.invalidate(&mut snapshot.work_items);
    if let Some(evidence) = signoff {
        state.rooms.repository().save_evidence(&evidence).await?;
    }
    save_updated_snapshot(&state, &mut snapshot).await?;
    crate::project_refresh::after_edit(&state, &snapshot, work_item_id, cascade).await;
    Ok(Json(snapshot.into()))
}

fn apply_work_item_updates(
    item: &mut WorkItem,
    req: UpdateWorkItemRequest,
    user: &AuthenticatedUser,
) -> Result<(Option<EvidenceRecord>, bool), ServerError> {
    let advancing = req
        .status
        .is_some_and(|s| s != item.status || s == WorkItemStatus::Verified);
    if let Some(title) = req.title {
        let trimmed = title.trim().to_owned();
        if trimmed.is_empty() {
            return Err(invalid_patch("work item title cannot be empty"));
        }
        item.title = trimmed;
    }
    if let Some(value) = req.due_date {
        item.due_date = date(Some(&value))?;
    }
    let scope_changed = update_scope(item, req.target_outcome, req.acceptance_criteria)?;
    set_blocked_reason(item, req.status, req.blocked_reason)?;
    if req.clear_milestone == Some(true) {
        item.milestone_id = None;
    } else if let Some(milestone_id) = req.milestone_id {
        item.milestone_id = Some(milestone_id);
    }
    if req.clear_owner == Some(true) {
        item.owner_user_id = None;
    } else if let Some(owner) = req.owner_user_id {
        item.owner_user_id = Some(owner);
    }
    let dependencies_changed = req
        .depends_on_work_item_ids
        .is_some_and(|deps| set_dependencies(item, deps));
    if let Some(effort) = req.effort_estimate {
        item.effort_estimate = trim(Some(effort));
    }
    if let Some(uncertainty) = req.uncertainty {
        item.uncertainty = uncertainty;
    }
    let signoff = req
        .manual_signoff
        .as_deref()
        .map(|note| {
            manual_signoff(
                user,
                note,
                req.status,
                scope_changed || dependencies_changed,
            )
        })
        .transpose()?;
    if let Some(evidence) = &signoff {
        item.verification_evidences.push(evidence.clone());
    }
    if let Some(status) = req.status {
        validate_status(item, status)?;
        item.status = status;
    }
    Ok((signoff, advancing || dependencies_changed))
}

pub(crate) async fn load_owned_project(
    state: &AppState,
    project_id: ProjectId,
    user_id: veon_protocol::UserId,
) -> Result<ProjectSnapshot, ServerError> {
    load_project(state, project_id, user_id, Access::Manage).await
}

pub(crate) async fn save_updated_snapshot(
    state: &AppState,
    snapshot: &mut ProjectSnapshot,
) -> Result<(), ServerError> {
    let previous = snapshot.project.updated_at;
    // PostgreSQL stores timestamps at microsecond precision.
    snapshot.project.updated_at = Utc::now().max(previous + chrono::Duration::microseconds(1));
    state
        .rooms
        .repository()
        .save_project_snapshot(snapshot, Some(previous))
        .await
}

pub(crate) fn find_work_item(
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

pub(crate) fn invalid_patch(message: impl Into<String>) -> ServerError {
    ServerError::InvalidPayload(message.into())
}

pub(crate) fn trim(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}
