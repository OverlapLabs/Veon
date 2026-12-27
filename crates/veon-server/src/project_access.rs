//! Project grants never confer room membership. Only the owner can change links or grants.
use veon_protocol::{
    Project, ProjectId, ProjectRole, ProjectSnapshot, ProjectStatus, UpdateWorkItemRequest, UserId,
    WorkItemId, WorkItemStatus,
};

use crate::auth::AuthenticatedUser;
use crate::error::ServerError;
use crate::http::AppState;

#[derive(Clone, Copy)]
pub(crate) enum Access {
    Read,
    Contribute,
    Edit,
    Manage,
    Settings,
}

fn role(project: &Project, user_id: UserId) -> Option<ProjectRole> {
    if user_id == project.created_by {
        return Some(ProjectRole::Owner);
    }
    project
        .members
        .iter()
        .find(|member| member.user_id == user_id && member.role != ProjectRole::Owner)
        .map(|member| member.role)
}

pub(crate) fn can_contribute(project: &Project, user_id: UserId) -> bool {
    !matches!(
        project.status,
        ProjectStatus::Completed | ProjectStatus::Archived
    ) && matches!(
        role(project, user_id),
        Some(ProjectRole::Owner | ProjectRole::Member | ProjectRole::Reviewer)
    )
}

fn allowed(project: &Project, user_id: UserId, access: Access) -> bool {
    match access {
        Access::Read => role(project, user_id).is_some(),
        Access::Settings => user_id == project.created_by,
        Access::Contribute => can_contribute(project, user_id),
        Access::Edit => {
            can_contribute(project, user_id)
                && matches!(
                    role(project, user_id),
                    Some(ProjectRole::Owner | ProjectRole::Member)
                )
        }
        Access::Manage => can_contribute(project, user_id) && user_id == project.created_by,
    }
}

pub(crate) async fn load_project(
    state: &AppState,
    project_id: ProjectId,
    user_id: UserId,
    access: Access,
) -> Result<ProjectSnapshot, ServerError> {
    let repo = state.rooms.repository();
    let mut snapshot = repo
        .load_project_snapshot(project_id)
        .await?
        .ok_or_else(|| ServerError::NotFound(format!("project {project_id} not found")))?;
    if !allowed(&snapshot.project, user_id, access) {
        return Err(ServerError::Forbidden(
            "project role or project status does not permit this action".to_owned(),
        ));
    }
    // Apply the same public contract projection for every project role, including the owner.
    crate::project_contracts::publish_ledger(repo.as_ref(), &mut snapshot).await?;
    snapshot.member_candidates.clear();
    if user_id == snapshot.project.created_by {
        snapshot.member_candidates = repo.project_member_candidates(project_id, user_id).await?;
        snapshot.member_candidates.sort_by(|a, b| {
            a.display_name
                .cmp(&b.display_name)
                .then(a.user_id.cmp(&b.user_id))
        });
    }
    Ok(snapshot)
}

pub(crate) fn authorize_update(
    snapshot: &ProjectSnapshot,
    item_id: WorkItemId,
    user: &AuthenticatedUser,
    req: &UpdateWorkItemRequest,
) -> Result<(), ServerError> {
    let accepted = req.status == Some(WorkItemStatus::Verified);
    let allowed = match role(&snapshot.project, user.user_id) {
        Some(ProjectRole::Owner) => true,
        Some(ProjectRole::Member) => req.manual_signoff.is_none() && !accepted,
        Some(ProjectRole::Reviewer) if accepted => {
            // The desktop echoes the scope it reviewed. Accept only exact matches and
            // reject any editing fields, including future ones, by default.
            snapshot.work_items.iter().any(|item| {
                item.id == item_id
                    && req
                        == &UpdateWorkItemRequest {
                            status: Some(WorkItemStatus::Verified),
                            manual_signoff: req.manual_signoff.clone(),
                            target_outcome: req
                                .target_outcome
                                .as_ref()
                                .map(|_| item.target_outcome.clone()),
                            acceptance_criteria: req
                                .acceptance_criteria
                                .as_ref()
                                .map(|_| item.acceptance_criteria.clone()),
                            ..Default::default()
                        }
            })
        }
        _ => false,
    };
    if allowed {
        Ok(())
    } else {
        Err(ServerError::Forbidden(
            "work item editing and acceptance require separate project roles".to_owned(),
        ))
    }
}
