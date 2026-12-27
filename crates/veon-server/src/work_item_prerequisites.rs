//! Compute acceptance for the whole staged graph, including dependencies of dependencies.
//! An unresolved, cancelled or cyclic chain can never satisfy a prerequisite.
use std::collections::{HashMap, HashSet};

use veon_protocol::{WorkItem, WorkItemId, WorkItemStatus};

use crate::error::ServerError;
use crate::http_projects::invalid_patch;
use crate::work_item_verification::{is_verified_evidence, require_review};

pub(crate) struct Prerequisites {
    accepted: HashSet<WorkItemId>,
}

impl Prerequisites {
    pub(crate) fn new(items: &[WorkItem]) -> Self {
        let mut downstream = HashMap::<_, Vec<_>>::new();
        let mut remaining = HashMap::new();
        let mut ready = Vec::new();
        for item in items {
            if item.status != WorkItemStatus::Verified
                || !item.verification_evidences.iter().any(is_verified_evidence)
            {
                continue;
            }
            let deps = &item.depends_on_work_item_ids;
            if deps.is_empty() {
                ready.push(item.id);
            } else {
                remaining.insert(item.id, deps.len());
                for dep in deps {
                    downstream.entry(*dep).or_default().push(item.id);
                }
            }
        }
        // Only accepted items release their outgoing edges. Each edge is visited at most once.
        let mut accepted = HashSet::new();
        while let Some(id) = ready.pop() {
            accepted.insert(id);
            for child in downstream.remove(&id).unwrap_or_default() {
                if let Some(count) = remaining.get_mut(&child) {
                    *count -= 1;
                    if *count == 0 {
                        ready.push(child);
                    }
                }
            }
        }
        Self { accepted }
    }

    pub(crate) fn accepted(&self, id: WorkItemId) -> bool {
        self.accepted.contains(&id)
    }

    fn met(&self, item: &WorkItem) -> bool {
        item.depends_on_work_item_ids
            .iter()
            .all(|&id| self.accepted(id))
    }

    pub(crate) fn require(&self, item: &WorkItem) -> Result<(), ServerError> {
        if !self.met(item) {
            return Err(invalid_patch(format!(
                "请先验收「{}」的所有前置工单，并确认验收证据仍然有效。",
                item.title
            )));
        }
        Ok(())
    }

    pub(crate) fn check_progress(&self, item: &WorkItem) -> Result<(), ServerError> {
        if matches!(
            item.status,
            WorkItemStatus::InProgress | WorkItemStatus::InReview | WorkItemStatus::Verified
        ) {
            self.require(item)?;
        }
        Ok(())
    }

    /// Retain user-specified blocking and cancellation. Expire even unattached
    /// approvals that could otherwise be reused once the upstream is repaired.
    pub(crate) fn invalidate(&self, items: &mut [WorkItem]) -> bool {
        let mut changed = false;
        for item in items {
            if !self.met(item)
                && (item.status == WorkItemStatus::Verified
                    || item.verification_evidences.iter().any(is_verified_evidence))
            {
                require_review(item);
                changed = true;
            }
        }
        changed
    }
}

/// A new dependency changes the scope of the sign-off, but reordering does not.
pub(crate) fn set_dependencies(item: &mut WorkItem, next: Vec<WorkItemId>) -> bool {
    let previous: HashSet<_> = item.depends_on_work_item_ids.iter().copied().collect();
    let changed = next.len() != previous.len() || next.iter().any(|id| !previous.contains(id));
    if changed {
        require_review(item);
    }
    item.depends_on_work_item_ids = next;
    changed
}
