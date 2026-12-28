//! Assess one assignment at a time. Only the latest assessment per assignment counts.
use std::collections::{HashMap, HashSet};

use veon_protocol::{
    AddEvidenceRequest, Checkpoint, DecisionRecord, EvidenceRecord, RoomSummary, UserId,
    VerificationStatus::{self, Failed, Pending, Unknown, Verified},
};

use crate::error::ServerError;

pub(super) fn accepted(decision: &DecisionRecord, id: &str) -> bool {
    decision.verification_status == Verified
        || decision
            .evidences
            .iter()
            .rev()
            .find(|e| e.assignment_id.as_deref() == Some(id))
            .is_some_and(|e| e.verification_status == Verified)
}

pub(super) fn scope(
    room: &RoomSummary,
    decision: &DecisionRecord,
    user: UserId,
    evidence: &AddEvidenceRequest,
    checkpoints: &[Checkpoint],
) -> Result<(Option<String>, VerificationStatus), ServerError> {
    let id = evidence.assignment_id.as_deref().map(str::trim);
    let mut tasks = decision.agent_actions.iter().filter(|a| a.id.is_some());
    let task = if let Some(id) = id {
        Some(
            tasks
                .find(|a| a.id.as_deref() == Some(id))
                .ok_or_else(|| ServerError::InvalidPayload("分工不属于当前决策版本。".into()))?,
        )
    } else {
        let first = tasks.next();
        if tasks.next().is_some() {
            return Err(ServerError::InvalidPayload("请逐项选择验收分工。".into()));
        }
        first
    };
    // Unscoped assessments remain compatible with single-item and pre-ID decisions.
    let status =
        evidence
            .verification_status
            .unwrap_or(if id.is_some() { Pending } else { Verified });
    let Some(task) = task else {
        return Ok((None, status));
    };
    let reviewer = user == room.effective_dri()
        || room.governance_policy.delegate_user_id == Some(user)
        || decision.confirmed_by_user_id == Some(user);
    // A room member may still report a regression on an accepted result.
    if !reviewer && (status == Verified || (status == Pending && task.owner_user_id != Some(user)))
    {
        return Err(ServerError::Forbidden(
            "只有决策负责人或代理人可以验收通过，执行人可提交自己的结果。".into(),
        ));
    }
    if status == Pending && task.id.as_deref().is_some_and(|id| accepted(decision, id)) {
        return Err(ServerError::Conflict(
            "这项分工已验收，请先核对最新记录。".into(),
        ));
    }
    if status == Unknown {
        return Err(ServerError::InvalidPayload("请选择有效的验收状态。".into()));
    }
    if status == Verified
        && checkpoints.iter().any(|pin| {
            pin.resolved_at.is_none()
                && pin.assignment.as_ref().is_some_and(|scope| {
                    scope.decision_id == decision.id
                        && Some(&scope.assignment_id) == task.id.as_ref()
                })
        })
    {
        return Err(ServerError::Conflict("请先解除该分工的阻塞。".into()));
    }
    Ok((task.id.clone(), status))
}

pub(super) fn aggregate(
    decision: &DecisionRecord,
    batch: &[EvidenceRecord],
) -> Result<VerificationStatus, ServerError> {
    let mut latest: HashMap<_, _> = decision
        .evidences
        .iter()
        .filter_map(|ev| Some((ev.assignment_id.as_deref()?, ev.verification_status)))
        .collect();
    let mut seen = HashSet::new();
    for record in batch {
        if let Some(id) = record.assignment_id.as_deref() {
            if seen.insert(id) {
                latest.insert(id, record.verification_status);
            } else if latest.get(id) != Some(&record.verification_status) {
                return Err(ServerError::InvalidPayload(
                    "同一分工的验收结论不一致。".into(),
                ));
            }
        }
    }
    let mut status = Verified;
    for id in decision
        .agent_actions
        .iter()
        .filter_map(|a| a.id.as_deref())
    {
        match latest.get(id) {
            Some(Failed) => return Ok(Failed),
            Some(Verified) => {}
            _ => status = Pending,
        }
    }
    if seen.is_empty() {
        if batch.iter().any(|e| e.verification_status == Failed) {
            return Ok(Failed);
        }
        if batch.iter().any(|e| e.verification_status != Verified) {
            return Ok(Pending);
        }
    }
    Ok(status)
}
