use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use veon_protocol::{
    CheckpointKind, CreateCheckpointRequest, DEFAULT_TURN_LIMIT, DecisionId, DecisionRecord,
    EvidenceRecord, LinkProjectRoomRequest, LinkWorkItemRoomRequest, ParticipantId,
    ParticipantKind, ParticipantStatus, ParticipantSummary, ProjectId, ProjectResponse,
    ProjectSnapshot, RoomId, RoomMode, RoomSnapshotPayload, UserId, WorkItemId,
};

use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_projects::{invalid_patch, load_owned_project, save_updated_snapshot};
use crate::http_rooms::{require_human_member, require_room};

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
        .cloned()
        .ok_or_else(|| invalid_patch(format!("work item {work_item_id} not found")))?;

    let (inherited_decisions, upstream_evidences) =
        collect_upstream_context(&state, &project, work_item_id).await?;

    if let Some(room_id) = item.task_room_id {
        let handle = require_room(&state, room_id).await?;
        let snap = handle.snapshot(None).await?;
        require_human_member(&snap.participants, user.user_id)?;
        if snap.room.project_id != Some(project_id) || snap.room.work_item_id != Some(work_item_id)
        {
            handle
                .link_project(Some(project_id), Some(work_item_id))
                .await?;
        }
        handle
            .set_upstream_context(inherited_decisions, upstream_evidences)
            .await?;
        return Ok(Json(handle.snapshot(None).await?));
    }

    let title = format!("{} · {}", project.project.name, item.title);
    let handle = state
        .rooms
        .create_room(title, RoomMode::WorkItem, DEFAULT_TURN_LIMIT, user.user_id)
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
    let item_mut = project
        .work_items
        .iter_mut()
        .find(|item| item.id == work_item_id)
        .ok_or_else(|| invalid_patch(format!("work item {work_item_id} not found")))?;
    item_mut.task_room_id = Some(handle.room_id());
    save_updated_snapshot(&state, &mut project).await?;
    handle
        .link_project(Some(project_id), Some(work_item_id))
        .await?;

    if !inherited_decisions.is_empty() || !upstream_evidences.is_empty() {
        let summary = format!(
            "预载 {} 条上游生效决策与 {} 条前置验收证据（不复制上游原始聊天记录）。",
            inherited_decisions.len(),
            upstream_evidences.len()
        );
        handle
            .set_upstream_context(inherited_decisions, upstream_evidences)
            .await?;
        let _ = handle
            .create_checkpoint(CreateCheckpointRequest {
                kind: CheckpointKind::Artifact,
                title: "上游契约已预载".to_owned(),
                summary,
                source_message_ids: Vec::new(),
                ai_provenance: None,
            })
            .await;
    }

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

    let (inherited_decisions, upstream_evidences) =
        collect_upstream_context(&state, &project, work_item_id).await?;
    handle
        .link_project(Some(project_id), Some(work_item_id))
        .await?;
    handle
        .set_upstream_context(inherited_decisions, upstream_evidences)
        .await?;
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
            handle.set_upstream_context(Vec::new(), Vec::new()).await?;
        }
    }
    Ok(Json(project.into()))
}

async fn collect_upstream_context(
    state: &AppState,
    project: &ProjectSnapshot,
    work_item_id: WorkItemId,
) -> Result<(Vec<DecisionRecord>, Vec<EvidenceRecord>), ServerError> {
    let Some(item) = project.work_items.iter().find(|w| w.id == work_item_id) else {
        return Ok((Vec::new(), Vec::new()));
    };
    let mut decision_ids: Vec<DecisionId> = item.linked_decision_ids.clone();
    let mut evidences = Vec::new();
    let mut dep_room_ids = Vec::new();

    for dep_id in &item.depends_on_work_item_ids {
        if let Some(dep) = project.work_items.iter().find(|w| w.id == *dep_id) {
            for &did in &dep.linked_decision_ids {
                if !decision_ids.contains(&did) {
                    decision_ids.push(did);
                }
            }
            for ev in &dep.verification_evidences {
                if !evidences.iter().any(|e: &EvidenceRecord| e.id == ev.id) {
                    evidences.push(ev.clone());
                }
            }
            if let Some(dep_room) = dep.task_room_id {
                dep_room_ids.push(dep_room);
            }
        }
    }

    let mut inherited: Vec<DecisionRecord> = state
        .rooms
        .repository()
        .load_decisions_by_ids(&decision_ids)
        .await?
        .into_iter()
        .filter(|d| d.status.is_effective_baseline())
        .collect();

    for dep_room_id in dep_room_ids {
        if let Some(dep_handle) = state.rooms.get_room(dep_room_id).await? {
            let dep_snap = dep_handle.snapshot(None).await?;
            for d in dep_snap.decisions {
                if d.status.is_effective_baseline() && !inherited.iter().any(|x| x.id == d.id) {
                    inherited.push(d);
                }
            }
        }
    }
    Ok((inherited, evidences))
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
