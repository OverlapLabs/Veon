use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use chrono::NaiveDate;
use veon_protocol::{
    ProjectId, ProjectMember, ProjectResponse, ProjectRole, ProjectSnapshot, ProjectStatus,
    SetProjectMemberRequest, UpdateProjectRequest, WorkItem, WorkItemStatus,
};

use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_projects::{invalid_patch, save_updated_snapshot, trim};
use crate::project_access::{Access, load_project};
use crate::work_item_prerequisites::Prerequisites;

pub(crate) fn date(value: Option<&str>) -> Result<Option<NaiveDate>, ServerError> {
    let Some(raw) = value.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    raw.parse::<NaiveDate>()
        .ok()
        .filter(|d| raw.len() == 10 && d.to_string() == raw && !raw.starts_with("0000"))
        .map(Some)
        .ok_or_else(|| invalid_patch("date must be a valid YYYY-MM-DD calendar date"))
}

pub(crate) fn validate_project(snapshot: &ProjectSnapshot) -> Result<(), ServerError> {
    let project = &snapshot.project;
    if let (Some(start), Some(end)) = (project.start_date, project.due_date)
        && start > end
    {
        return Err(invalid_patch("project due date cannot precede start date"));
    }
    if project.status == ProjectStatus::Completed {
        let prerequisites = Prerequisites::new(&snapshot.work_items);
        let mut active = snapshot
            .work_items
            .iter()
            .filter(|item| item.status != WorkItemStatus::Cancelled)
            .peekable();
        if active.peek().is_none() || active.any(|item| !prerequisites.accepted(item.id)) {
            return Err(invalid_patch(
                "completion requires at least one non-cancelled work item and verification of every such item",
            ));
        }
    }
    Ok(())
}

// Marking a task blocked in a patch must not implicitly reopen it for a later close.
pub(crate) fn mark_blocked_from_patch(
    item: &mut WorkItem,
    reason: &str,
) -> Result<(), ServerError> {
    crate::work_item_verification::require_open(item)?;
    set_blocked_reason(item, Some(WorkItemStatus::Blocked), Some(reason.to_owned()))?;
    item.status = WorkItemStatus::Blocked;
    Ok(())
}

pub(crate) fn set_blocked_reason(
    item: &mut WorkItem,
    status: Option<WorkItemStatus>,
    reason: Option<String>,
) -> Result<(), ServerError> {
    if status.unwrap_or(item.status) != WorkItemStatus::Blocked {
        if trim(reason).is_some() {
            return Err(invalid_patch("a blocked reason requires blocked status"));
        }
        item.blocked_reason = None;
    } else if status.is_some() || reason.is_some() {
        if reason.is_some() {
            item.blocked_reason = trim(reason);
        }
        if item
            .blocked_reason
            .as_deref()
            .is_none_or(|s| s.trim().is_empty())
        {
            return Err(invalid_patch("blocked work items require a reason"));
        }
    }
    Ok(())
}

pub(crate) async fn update_project(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<ProjectId>,
    Json(req): Json<UpdateProjectRequest>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut snapshot = load_project(&state, id, user.user_id, Access::Settings).await?;
    let project = &mut snapshot.project;
    if let Some(name) = req.name {
        if name.trim().is_empty() {
            return Err(invalid_patch("project name cannot be empty"));
        }
        name.trim().clone_into(&mut project.name);
    }
    if req.repository.is_some() {
        project.repository = trim(req.repository);
    }
    if req.goal.is_some() {
        project.goal = trim(req.goal);
    }
    if req.start_date.is_some() {
        project.start_date = date(req.start_date.as_deref())?;
    }
    if req.due_date.is_some() {
        project.due_date = date(req.due_date.as_deref())?;
    }
    if let Some(status) = req.status {
        project.status = status;
    }
    validate_project(&snapshot)?;
    save_updated_snapshot(&state, &mut snapshot).await?;
    Ok(Json(snapshot.into()))
}

pub(crate) async fn set_member(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<ProjectId>,
    Json(req): Json<SetProjectMemberRequest>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut snapshot = load_project(&state, id, user.user_id, Access::Settings).await?;
    if req.user_id == snapshot.project.created_by || req.role == Some(ProjectRole::Owner) {
        return Err(invalid_patch("the project owner cannot be changed"));
    }
    let members = &mut snapshot.project.members;
    if let Some(role) = req.role {
        if let Some(existing) = members.iter_mut().find(|m| m.user_id == req.user_id) {
            existing.role = role;
        } else {
            let candidate = snapshot
                .member_candidates
                .iter()
                .find(|candidate| candidate.user_id == req.user_id)
                .ok_or_else(|| invalid_patch("select a human participant from a linked room"))?;
            members.push(ProjectMember {
                user_id: candidate.user_id,
                display_name: candidate.display_name.clone(),
                role,
            });
        }
    } else {
        members.retain(|m| m.user_id != req.user_id);
    }
    save_updated_snapshot(&state, &mut snapshot).await?;
    Ok(Json(snapshot.into()))
}
