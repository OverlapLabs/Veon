//! Materialize the minimum contract that may leave a source room.
//! A project link grants access to the contract, never to the room's transcript.
use std::collections::HashSet;

use uuid::Uuid;
use veon_protocol::{
    AiProvenance, ApplyRoadmapPatchRequest, DecisionId, DecisionRecord, DecisionStatus,
    EvidenceRecord, ProjectSnapshot, RoadmapPatchOp, RoomId, UserId, WorkItemId,
};

use crate::error::ServerError;
use crate::repo::RoomRepository;

/// Explicit allowlist. Keep the existing wire shape for older desktop and bridge
/// clients. Adding a field to the source record must require a sharing decision.
fn published_contract(source: &DecisionRecord) -> DecisionRecord {
    DecisionRecord {
        id: source.id,
        room_id: source.room_id,
        author_user_id: UserId::from_uuid(Uuid::nil()),
        title: source.title.clone(),
        content: source.content.clone(),
        decision_kind: source.decision_kind,
        source_message_ids: Vec::new(),
        selected_proposals: Vec::new(),
        discussion_summary: String::new(),
        agent_conclusions: Vec::new(),
        referenced_files: Vec::new(),
        version: source.version,
        discussion_review: None,
        draft_revision: 0,
        status: source.status,
        rejected_options: source.rejected_options.clone(),
        agent_actions: Vec::new(),
        source_checkpoint_id: source.source_checkpoint_id,
        evidence_refs: Vec::new(),
        evidences: Vec::new(),
        ai_provenance: None,
        supersedes_decision_id: source.supersedes_decision_id,
        required_approver_user_ids: Vec::new(),
        approved_by_user_ids: Vec::new(),
        confirmed_by_user_id: None,
        confirmed_at: source.confirmed_at,
        emergency_override: false,
        emergency_reason: None,
        verification_status: source.verification_status,
        created_at: source.created_at,
        acks: Vec::new(),
    }
}

/// Evidence has no cross-room grant in this protocol. Only the verification
/// receipt travels. Even kind and reference are user-entered free text.
pub(crate) fn verification_receipt(ev: &EvidenceRecord) -> EvidenceRecord {
    EvidenceRecord {
        id: ev.id,
        kind: "验收记录".to_owned(),
        reference: format!("evidence:{}", ev.id),
        summary: "详情仅在来源工作区可见".to_owned(),
        verification_status: ev.verification_status,
        assignment_id: None,
        created_at: ev.created_at,
    }
}

/// A reviewed patch may publish its operations and diff, but not the private
/// message references and file paths used by the local synthesizer.
pub(crate) fn project_provenance(provenance: &mut AiProvenance) {
    provenance.source_message_ids.clear();
    provenance.evidence_refs.clear();
}

pub(crate) fn is_published(d: &DecisionRecord) -> bool {
    d.status.is_effective_baseline()
        || (d.status == DecisionStatus::Superseded && d.confirmed_at.is_some())
}

pub(crate) async fn publish_ledger(
    repo: &dyn RoomRepository,
    project: &mut ProjectSnapshot,
) -> Result<(), ServerError> {
    let rooms = repo.list_rooms_for_user(project.project.created_by).await?;
    let allowed: HashSet<_> = rooms
        .iter()
        .filter(|room| room.project_id == Some(project.project.id))
        .map(|room| room.id)
        .collect();
    for patch in &mut project.patches {
        if let Some(provenance) = &mut patch.ai_provenance {
            project_provenance(provenance);
        }
    }
    // Older servers copied room evidence into the corresponding work item.
    let private_ids: HashSet<_> = project
        .decisions
        .iter()
        .flat_map(|d| {
            d.evidence_refs
                .iter()
                .copied()
                .chain(d.evidences.iter().map(|ev| ev.id))
        })
        .collect();
    for item in &mut project.work_items {
        for ev in &mut item.verification_evidences {
            if private_ids.contains(&ev.id) {
                *ev = verification_receipt(ev);
            }
        }
    }
    project.decisions = project
        .decisions
        .iter()
        .filter(|d| allowed.contains(&d.room_id))
        .filter(|d| is_published(d))
        .map(published_contract)
        .collect();
    Ok(())
}

pub(crate) fn validate_patch_sources(
    project: &ProjectSnapshot,
    req: &ApplyRoadmapPatchRequest,
) -> Result<(), ServerError> {
    let allowed = |id: DecisionId| {
        project
            .decisions
            .iter()
            .any(|d| d.id == id && d.status.is_effective_baseline())
    };
    if !allowed(req.source_decision_id) {
        return Err(ServerError::InvalidPayload(
            "roadmap source must be an active decision in this project".to_owned(),
        ));
    }
    for op in &req.operations {
        if let RoadmapPatchOp::CreateWorkItem(item) = op
            && (item.task_room_id.is_some()
                || item.linked_decision_ids.iter().any(|&id| !allowed(id)))
        {
            return Err(ServerError::InvalidPayload(
                "link rooms separately and reference only active project decisions".to_owned(),
            ));
        }
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct UpstreamContext {
    pub decisions: Vec<DecisionRecord>,
    pub receipts: Vec<EvidenceRecord>,
    pub withdrawn: Vec<DecisionRecord>,
}

pub(crate) fn upstream_context(
    project: &ProjectSnapshot,
    room_id: RoomId,
    item_id: WorkItemId,
) -> UpstreamContext {
    let mut result = UpstreamContext::default();
    let Some(item) = project
        .work_items
        .iter()
        .find(|w| w.id == item_id && w.task_room_id == Some(room_id))
    else {
        return result;
    };

    let mut linked: HashSet<_> = item.linked_decision_ids.iter().copied().collect();
    let mut source_rooms = HashSet::new();
    let mut receipt_ids = HashSet::new();
    for dep in project
        .work_items
        .iter()
        .filter(|w| item.depends_on_work_item_ids.contains(&w.id))
    {
        linked.extend(&dep.linked_decision_ids);
        source_rooms.extend(dep.task_room_id);
        for ev in &dep.verification_evidences {
            if crate::work_item_verification::is_verified_evidence(ev) && receipt_ids.insert(ev.id)
            {
                let mut receipt = verification_receipt(ev);
                receipt.reference.clear();
                result.receipts.push(receipt);
            }
        }
    }

    // A task room implicitly publishes the first version to direct dependents.
    // Once a linked revision replaces it, the old implicit link must not keep
    // producing reviews. Skipped intermediate versions were never a baseline.
    let replaced: HashSet<_> = project
        .decisions
        .iter()
        .filter(|d| linked.contains(&d.id) && d.supersedes_decision_id.is_some())
        .flat_map(|d| project.predecessors(d))
        .collect();

    // Never resolve a client-supplied ID via a global decision or room lookup.
    // Revisions require an explicit link before entering an existing baseline.
    for decision in &project.decisions {
        let direct = linked.contains(&decision.id);
        if decision.room_id == room_id || !(direct || source_rooms.contains(&decision.room_id)) {
            continue;
        }
        if decision.status == DecisionStatus::Superseded {
            if direct
                || (decision.supersedes_decision_id.is_none() && !replaced.contains(&decision.id))
            {
                result.withdrawn.push(decision.clone());
            }
        } else if decision.status.is_effective_baseline()
            && (direct || decision.supersedes_decision_id.is_none())
        {
            // A prerequisite adopting a revision cannot also adopt it for the
            // target's own work item when that item still explicitly uses v1.
            if !item.linked_decision_ids.contains(&decision.id)
                && decision.supersedes_decision_id.is_some()
                && project
                    .predecessors(decision)
                    .iter()
                    .any(|id| item.linked_decision_ids.contains(id))
            {
                continue;
            }
            result.decisions.push(decision.clone());
        }
    }
    result
}
