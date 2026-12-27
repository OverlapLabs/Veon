//! A reviewer may omit any proposed operation. Only references present in
//! the project or the submitted selection can satisfy a prerequisite.
use std::collections::HashSet;

use veon_protocol::{ProjectSnapshot, RoadmapPatchOp};

use crate::error::ServerError;
use crate::http_projects::invalid_patch;

pub(super) fn validate(
    snapshot: &ProjectSnapshot,
    operations: &[RoadmapPatchOp],
) -> Result<(), ServerError> {
    let mut milestones: HashSet<_> = snapshot.milestones.iter().map(|m| m.id).collect();
    let mut items: HashSet<_> = snapshot.work_items.iter().map(|w| w.id).collect();
    for op in operations {
        match op {
            RoadmapPatchOp::CreateMilestone(m) if !milestones.insert(m.id) => {
                return Err(invalid_patch("里程碑已存在，请刷新路线图后重新审阅。"));
            }
            RoadmapPatchOp::CreateWorkItem(w) if !items.insert(w.id) => {
                return Err(invalid_patch("工单已存在，请刷新路线图后重新审阅。"));
            }
            _ => {}
        }
    }
    for op in operations {
        let deps = match op {
            RoadmapPatchOp::CreateWorkItem(item) => {
                if item
                    .milestone_id
                    .is_some_and(|id| !milestones.contains(&id))
                {
                    return Err(invalid_patch(format!(
                        "请一并勾选工单「{}」所属的里程碑，或取消该工单。",
                        item.title
                    )));
                }
                &item.depends_on_work_item_ids
            }
            RoadmapPatchOp::UpdateDependencies {
                depends_on_work_item_ids,
                ..
            } => depends_on_work_item_ids,
            _ => continue,
        };
        if deps.iter().any(|dep| !items.contains(dep)) {
            return Err(invalid_patch("缺少前置工单，请一并勾选或取消相关变更。"));
        }
        if deps.iter().collect::<HashSet<_>>().len() != deps.len() {
            return Err(invalid_patch("同一工单不能重复添加相同的依赖。"));
        }
    }
    Ok(())
}
