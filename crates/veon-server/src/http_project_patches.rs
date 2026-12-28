mod rollback;
mod selection;

use std::collections::{HashSet, VecDeque};
use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use chrono::Utc;
use veon_protocol::{
    AddWorkItemEvidenceRequest, ApplyRoadmapPatchRequest, DecisionId, EvidenceId, EvidenceRecord,
    ProjectId, ProjectResponse, ProjectSnapshot, RoadmapPatch, RoadmapPatchId, RoadmapPatchOp,
    VerificationStatus, WorkItemId, WorkItemStatus,
};

use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_projects::{
    find_work_item, invalid_patch, load_owned_project, save_updated_snapshot,
};
use crate::work_item_prerequisites::{Prerequisites, set_dependencies};
use crate::work_item_verification::{HUMAN_SIGNOFF, require_review, update_scope, validate_status};

pub(crate) async fn add_work_item_evidence(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((project_id, work_item_id)): Path<(ProjectId, WorkItemId)>,
    Json(request): Json<AddWorkItemEvidenceRequest>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut snapshot = crate::project_access::load_project(
        &state,
        project_id,
        user.user_id,
        crate::project_access::Access::Contribute,
    )
    .await?;
    let req = request.evidence;
    let kind = req.kind.trim();
    if kind.eq_ignore_ascii_case(HUMAN_SIGNOFF) {
        return Err(invalid_patch(
            "use manual_signoff on the work item to record the reviewer and acceptance time",
        ));
    }
    if kind.is_empty() || req.reference.trim().is_empty() || req.summary.trim().is_empty() {
        return Err(invalid_patch(
            "evidence kind, reference, and summary cannot be empty",
        ));
    }
    let evidence = EvidenceRecord {
        id: EvidenceId::new(),
        kind: kind.to_owned(),
        reference: req.reference.trim().to_owned(),
        summary: req.summary.trim().to_owned(),
        verification_status: req
            .verification_status
            .unwrap_or(VerificationStatus::Verified),
        assignment_id: req
            .assignment_id
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty()),
        created_at: Utc::now(),
    };
    let prerequisites = Prerequisites::new(&snapshot.work_items);
    let item = find_work_item(&mut snapshot, work_item_id)?;
    crate::work_item_verification::check_review(item, request.expected_work_item.as_ref())?;
    crate::work_item_verification::require_open(item)?;
    if evidence.verification_status == VerificationStatus::Verified {
        prerequisites.require(item)?;
    }
    state.rooms.repository().save_evidence(&evidence).await?;
    if evidence.verification_status == VerificationStatus::Failed {
        require_review(item);
    }
    item.verification_evidences.push(evidence);
    let cascade = Prerequisites::new(&snapshot.work_items).invalidate(&mut snapshot.work_items);
    save_updated_snapshot(&state, &mut snapshot).await?;
    crate::project_refresh::after_edit(&state, &snapshot, work_item_id, cascade).await;
    Ok(Json(snapshot.into()))
}

pub(crate) async fn apply_roadmap_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(mut req): Json<ApplyRoadmapPatchRequest>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let snapshot = load_owned_project(&state, project_id, user.user_id).await?;
    if req.operations.is_empty() {
        return Err(invalid_patch(
            "roadmap patch must include at least one operation",
        ));
    }

    crate::project_contracts::validate_patch_sources(&snapshot, &req)?;
    selection::validate(&snapshot, &req.operations)?;
    if let Some(provenance) = &mut req.ai_provenance {
        crate::project_contracts::project_provenance(provenance);
    }
    let backup = (snapshot.milestones.clone(), snapshot.work_items.clone());
    let mut staged = snapshot;
    apply_operations(&mut staged, req.source_decision_id, &req.operations)?;

    let patch = RoadmapPatch {
        id: RoadmapPatchId::new(),
        project_id,
        source_decision_id: req.source_decision_id,
        operations: req.operations,
        ai_provenance: req.ai_provenance,
        rolled_back_at: None,
        created_at: Utc::now(),
    };
    let patch_id = patch.id;
    staged.patches.push(patch);
    save_updated_snapshot(&state, &mut staged).await?;
    state
        .rooms
        .repository()
        .save_roadmap_patch_backup(patch_id, &backup)
        .await?;
    crate::project_refresh::graph(&state, &staged).await;
    Ok(Json(staged.into()))
}

pub(crate) async fn rollback_roadmap_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((project_id, patch_id)): Path<(ProjectId, RoadmapPatchId)>,
) -> Result<Json<ProjectResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut snapshot = load_owned_project(&state, project_id, user.user_id).await?;
    let patch = snapshot
        .patches
        .iter()
        .find(|p| p.id == patch_id)
        .ok_or_else(|| ServerError::NotFound(format!("roadmap patch {patch_id} not found")))?;
    if patch.rolled_back_at.is_some() {
        return Err(invalid_patch("roadmap patch has already been rolled back"));
    }

    let (prev_milestones, mut prev_work_items) = state
        .rooms
        .repository()
        .load_roadmap_patch_backup(patch_id)
        .await?
        .ok_or_else(|| {
            invalid_patch("rollback snapshot is not available for this roadmap patch")
        })?;

    rollback::check_rollback(&snapshot, patch, &prev_milestones, &prev_work_items)?;

    // Restoring a roadmap must never restore an old room permission.
    let mut links: std::collections::HashMap<_, _> = snapshot
        .work_items
        .iter()
        .filter_map(|item| Some((item.id, item.task_room_id?)))
        .collect();
    for item in &mut prev_work_items {
        validate_status(item, item.status)?;
        item.task_room_id = links.remove(&item.id);
    }
    snapshot.milestones = prev_milestones;
    Prerequisites::new(&prev_work_items).invalidate(&mut prev_work_items);
    snapshot.work_items = prev_work_items;
    if let Some(target_patch) = snapshot.patches.iter_mut().find(|p| p.id == patch_id) {
        target_patch.rolled_back_at = Some(Utc::now());
    }
    save_updated_snapshot(&state, &mut snapshot).await?;
    for (item_id, room_id) in links {
        if let Some(handle) = state.rooms.get_room(room_id).await? {
            let room = handle.access_meta().await?.room;
            if room.project_id == Some(project_id) && room.work_item_id == Some(item_id) {
                handle.link_project(Some(project_id), None).await?;
            }
        }
    }
    crate::project_refresh::graph(&state, &snapshot).await;
    Ok(Json(snapshot.into()))
}

fn apply_operations(
    snapshot: &mut ProjectSnapshot,
    source: DecisionId,
    operations: &[RoadmapPatchOp],
) -> Result<(), ServerError> {
    for operation in operations {
        apply_operation(snapshot, source, operation)?;
    }

    // Assess the actual submitted subset as a whole, so operation order cannot
    // hide the later cancellation or invalidation of a prerequisite.
    let prerequisites = Prerequisites::new(&snapshot.work_items);
    for operation in operations {
        let id = match operation {
            RoadmapPatchOp::CreateWorkItem(item) => item.id,
            RoadmapPatchOp::UpdateDependencies { work_item_id, .. }
            | RoadmapPatchOp::CloseOrCancelWorkItem {
                work_item_id,
                cancelled: false,
                ..
            } => *work_item_id,
            _ => continue,
        };
        prerequisites.check_progress(find_work_item(snapshot, id)?)?;
    }
    prerequisites.invalidate(&mut snapshot.work_items);
    Ok(())
}

fn apply_operation(
    snapshot: &mut ProjectSnapshot,
    source_decision_id: DecisionId,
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
            validate_dependencies(snapshot, Some(item.id), &item.depends_on_work_item_ids)?;
            if !item.verification_evidences.is_empty() {
                return Err(invalid_patch(
                    "record evidence on the work item after creation",
                ));
            }
            validate_status(item, item.status)?;
            let mut next_item = item.as_ref().clone();
            crate::project_lifecycle::set_blocked_reason(
                &mut next_item,
                Some(item.status),
                item.blocked_reason.clone(),
            )?;
            if !next_item.linked_decision_ids.contains(&source_decision_id) {
                next_item.linked_decision_ids.push(source_decision_id);
            }
            snapshot.work_items.push(next_item);
        }
        RoadmapPatchOp::UpdateWorkItemScope {
            work_item_id,
            target_outcome,
            acceptance_criteria,
        } => {
            let earlier = snapshot
                .decisions
                .iter()
                .find(|d| d.id == source_decision_id)
                .map(|d| snapshot.predecessors(d))
                .unwrap_or_default();
            let item = find_work_item(snapshot, *work_item_id)?;
            let before = item.linked_decision_ids.len();
            item.linked_decision_ids.retain(|id| !earlier.contains(id));
            if before != item.linked_decision_ids.len()
                && !item.linked_decision_ids.contains(&source_decision_id)
            {
                item.linked_decision_ids.push(source_decision_id);
                require_review(item);
            }
            update_scope(
                item,
                Some(target_outcome.clone()),
                Some(acceptance_criteria.clone()),
            )?;
        }
        RoadmapPatchOp::UpdateDependencies {
            work_item_id,
            depends_on_work_item_ids,
        } => {
            validate_dependencies(snapshot, Some(*work_item_id), depends_on_work_item_ids)?;
            set_dependencies(
                find_work_item(snapshot, *work_item_id)?,
                depends_on_work_item_ids.clone(),
            );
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
            let item = find_work_item(snapshot, *work_item_id)?;
            crate::project_lifecycle::mark_blocked_from_patch(item, reason)?;
        }
        RoadmapPatchOp::CloseOrCancelWorkItem {
            work_item_id,
            cancelled,
            ..
        } => {
            let item = find_work_item(snapshot, *work_item_id)?;
            let status = if *cancelled {
                WorkItemStatus::Cancelled
            } else {
                WorkItemStatus::Verified
            };
            validate_status(item, status)?;
            item.blocked_reason = None;
            item.status = status;
        }
    }
    Ok(())
}

/// Validates that all dependency IDs exist in the project and introduce no cycles.
pub(crate) fn validate_dependencies(
    snapshot: &ProjectSnapshot,
    current: Option<WorkItemId>,
    ids: &[WorkItemId],
) -> Result<(), ServerError> {
    if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err(invalid_patch("duplicate work item dependency"));
    }
    for id in ids {
        if current == Some(*id) || !snapshot.work_items.iter().any(|item| item.id == *id) {
            return Err(invalid_patch(format!("invalid work item dependency {id}")));
        }
    }
    if let Some(node_id) = current {
        let mut visited = HashSet::new();
        let mut queue: VecDeque<WorkItemId> = ids.iter().copied().collect();
        while let Some(dep_id) = queue.pop_front() {
            if dep_id == node_id {
                return Err(invalid_patch(
                    "circular work item dependency is not allowed",
                ));
            }
            if !visited.insert(dep_id) {
                continue;
            }
            if let Some(dep_item) = snapshot.work_items.iter().find(|item| item.id == dep_id) {
                for &next_dep in &dep_item.depends_on_work_item_ids {
                    queue.push_back(next_dep);
                }
            }
        }
    }
    Ok(())
}
