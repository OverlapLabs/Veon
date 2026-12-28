use std::collections::BTreeSet;

use chrono::Utc;
use veon_protocol::{EvidenceId, EvidenceRecord, VerificationStatus, WorkItem, WorkItemStatus};

use crate::auth::AuthenticatedUser;
use crate::error::ServerError;

pub(crate) const HUMAN_SIGNOFF: &str = "human_signoff";

pub(crate) fn check_review(
    item: &WorkItem,
    expected: Option<&veon_protocol::WorkItemReview>,
) -> Result<(), ServerError> {
    if expected.is_some_and(|review| *review != veon_protocol::WorkItemReview::from(item)) {
        return Err(ServerError::Conflict(
            "工单已更新，请刷新核对后再提交。".into(),
        ));
    }
    Ok(())
}

pub(crate) fn is_verified_evidence(record: &EvidenceRecord) -> bool {
    record.verification_status == VerificationStatus::Verified
        && !record.kind.trim().is_empty()
        && !record.reference.trim().is_empty()
        && !record.summary.trim().is_empty()
}

pub(crate) fn require_open(item: &WorkItem) -> Result<(), ServerError> {
    if item.status == WorkItemStatus::Cancelled {
        return Err(ServerError::InvalidPayload(
            "工单已取消，请先恢复工单。".into(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_status(item: &WorkItem, status: WorkItemStatus) -> Result<(), ServerError> {
    if status != WorkItemStatus::Verified {
        return Ok(());
    }
    require_open(item)?;
    if !item.verification_evidences.iter().any(is_verified_evidence) {
        return Err(ServerError::InvalidPayload(
            "a work item needs verified evidence for its current scope".to_owned(),
        ));
    }
    Ok(())
}

fn criteria_set(criteria: &[String]) -> BTreeSet<&str> {
    criteria
        .iter()
        .map(|line| line.trim())
        .filter(|line| !line.is_empty())
        .collect()
}

/// Edits to the actual outcome or criteria invalidate even evidence awaiting a status transition.
pub(crate) fn update_scope(
    item: &mut WorkItem,
    outcome: Option<String>,
    criteria: Option<Vec<String>>,
) -> Result<bool, ServerError> {
    let mut changed = false;
    if let Some(outcome) = outcome {
        let next = outcome.trim();
        if next.is_empty() {
            return Err(ServerError::InvalidPayload(
                "work item target_outcome cannot be empty".to_owned(),
            ));
        }
        changed = item.target_outcome.trim() != next;
        next.clone_into(&mut item.target_outcome);
    }
    if let Some(criteria) = criteria {
        changed |= criteria_set(&item.acceptance_criteria) != criteria_set(&criteria);
        item.acceptance_criteria = criteria;
    }
    if changed {
        require_review(item);
    }
    Ok(changed)
}

pub(crate) fn require_review(item: &mut WorkItem) {
    // Only invalidate this work item's copies. Keep IDs to deduplicate later decision syncs.
    for evidence in &mut item.verification_evidences {
        if evidence.verification_status == VerificationStatus::Verified {
            evidence.verification_status = VerificationStatus::Pending;
        }
    }
    if item.status == WorkItemStatus::Verified {
        item.status = WorkItemStatus::InReview;
    }
}

pub(crate) fn manual_signoff(
    user: &AuthenticatedUser,
    note: &str,
    status: Option<WorkItemStatus>,
    scope_changed: bool,
) -> Result<EvidenceRecord, ServerError> {
    if scope_changed || status != Some(WorkItemStatus::Verified) || note.trim().is_empty() {
        return Err(ServerError::InvalidPayload(
            "manual sign-off requires a note, verified status and an unchanged scope".to_owned(),
        ));
    }
    Ok(EvidenceRecord {
        id: EvidenceId::new(),
        kind: HUMAN_SIGNOFF.to_owned(),
        reference: user.signoff_reference(),
        summary: note.trim().to_owned(),
        verification_status: VerificationStatus::Verified,
        assignment_id: None,
        created_at: Utc::now(),
    })
}
