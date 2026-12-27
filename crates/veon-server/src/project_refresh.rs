//! Invalidate live consumers after the originating change has been persisted.
//! Dormant rooms rebuild their baseline when restored. Only the receiving actor
//! reads contracts, so a delayed notification cannot grant access to an old link.
use std::collections::HashSet;

use veon_protocol::{DecisionRecord, ProjectId, ProjectSnapshot, RoomId, WorkItem, WorkItemId};

use crate::http::AppState;

async fn refresh(state: &AppState, rooms: impl Iterator<Item = RoomId>) {
    for room_id in rooms.collect::<HashSet<_>>() {
        if let Some(handle) = state.rooms.loaded_room(room_id).await
            && let Err(err) = handle.refresh_upstream().await
        {
            tracing::warn!(%room_id, error = %err, "failed to refresh downstream room");
        }
    }
}

pub(crate) async fn work_item(state: &AppState, project: &ProjectSnapshot, id: WorkItemId) {
    let recipients = project
        .work_items
        .iter()
        .filter(|item| item.id == id || item.depends_on_work_item_ids.contains(&id))
        .filter_map(|item| item.task_room_id);
    refresh(state, recipients).await;
}

pub(crate) async fn after_edit(
    state: &AppState,
    project: &ProjectSnapshot,
    id: WorkItemId,
    cascade: bool,
) {
    if cascade {
        graph(state, project).await;
    } else {
        work_item(state, project, id).await;
    }
}

pub(crate) async fn graph(state: &AppState, project: &ProjectSnapshot) {
    refresh(
        state,
        project
            .work_items
            .iter()
            .filter_map(|item| item.task_room_id),
    )
    .await;
}

async fn load(state: &AppState, project_id: ProjectId) -> Option<ProjectSnapshot> {
    match state
        .rooms
        .repository()
        .load_project_snapshot(project_id)
        .await
    {
        Ok(project) => project,
        Err(err) => {
            tracing::warn!(%project_id, error = %err, "failed to load downstream room links");
            None
        }
    }
}

// Membership can change without any change to the work-item graph (a standalone
// source room). Read both projects only after the room's new link is visible.
pub(crate) async fn membership(
    state: &AppState,
    before: Option<ProjectId>,
    after: Option<ProjectId>,
) {
    if before != after
        && let Some(id) = before
        && let Some(project) = load(state, id).await
    {
        graph(state, &project).await;
    }
    if let Some(id) = after
        && let Some(project) = load(state, id).await
    {
        graph(state, &project).await;
    }
}

pub(crate) async fn decision(state: &AppState, project_id: ProjectId, decision: &DecisionRecord) {
    let Some(project) = load(state, project_id).await else {
        return;
    };
    let linked = |item: &WorkItem| {
        item.linked_decision_ids
            .iter()
            .any(|&id| id == decision.id || Some(id) == decision.supersedes_decision_id)
    };
    let sources: HashSet<_> = project
        .work_items
        .iter()
        .filter(|item| item.task_room_id == Some(decision.room_id) || linked(item))
        .map(|item| item.id)
        .collect();
    let recipients = project
        .work_items
        .iter()
        .filter(|item| {
            linked(item)
                || item
                    .depends_on_work_item_ids
                    .iter()
                    .any(|id| sources.contains(id))
        })
        .filter_map(|item| item.task_room_id)
        .filter(|&id| id != decision.room_id);
    refresh(state, recipients).await;
}
