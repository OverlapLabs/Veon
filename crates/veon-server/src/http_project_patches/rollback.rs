//! The backup is a pre-image of the entire roadmap. Only restore it if the
//! current roadmap still matches the post-image of this exact patch.
use veon_protocol::{Milestone, ProjectSnapshot, RoadmapPatch, WorkItem};

use super::apply_operation;
use crate::error::ServerError;

pub(super) fn check_rollback(
    current: &ProjectSnapshot,
    patch: &RoadmapPatch,
    milestones: &[Milestone],
    items: &[WorkItem],
) -> Result<(), ServerError> {
    let latest = current
        .patches
        .iter()
        .rfind(|entry| entry.rolled_back_at.is_none());
    if latest.map(|entry| entry.id) != Some(patch.id) {
        return Err(ServerError::Conflict(
            "请先回滚较新的路线图变更。".to_owned(),
        ));
    }

    let mut expected = ProjectSnapshot {
        project: current.project.clone(),
        member_candidates: Vec::new(),
        milestones: milestones.to_vec(),
        work_items: items.to_vec(),
        patches: Vec::new(),
        decisions: current.decisions.clone(),
    };
    for op in &patch.operations {
        apply_operation(&mut expected, patch.source_decision_id, op).map_err(|_| conflict())?;
    }
    if !matching_milestones(expected.milestones, current.milestones.clone())
        || comparable_items(expected.work_items) != comparable_items(current.work_items.clone())
    {
        return Err(conflict());
    }
    Ok(())
}

fn conflict() -> ServerError {
    ServerError::Conflict(
        "应用后已有其他改动，回滚可能覆盖工单或验收记录。请刷新后核对路线图。".to_owned(),
    )
}

fn matching_milestones(mut expected: Vec<Milestone>, mut current: Vec<Milestone>) -> bool {
    // TIMESTAMPTZ stores microseconds, while the JSON operation can retain nanos.
    expected.sort_by_key(|m| m.id);
    current.sort_by_key(|m| m.id);
    expected.len() == current.len()
        && expected.iter().zip(current).all(|(left, mut right)| {
            if left.created_at.timestamp_micros() != right.created_at.timestamp_micros() {
                return false;
            }
            right.created_at = left.created_at;
            left == &right
        })
}

fn comparable_items(mut items: Vec<WorkItem>) -> Vec<WorkItem> {
    // Bindings are reconciled separately against live rooms. SQL dependency
    // rows have no ordering, unlike the reviewed operation's JSON array.
    for item in &mut items {
        item.task_room_id = None;
        item.depends_on_work_item_ids.sort_unstable();
    }
    items.sort_by_key(|item| item.id);
    items
}
