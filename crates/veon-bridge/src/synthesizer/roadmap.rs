use std::collections::HashSet;

use chrono::Utc;
use veon_protocol::{
    AgentActionItem, AiProvenance, DecisionRecord, Milestone, MilestoneId, ProjectId,
    RoadmapPatchOp, UncertaintyLevel, WorkItem, WorkItemId, WorkItemStatus,
};

use crate::scrubber::scrub_outbound_text;
use crate::synthesizer::deterministic::first_sentence;
use crate::synthesizer::{RoadmapSynthesisInput, SynthesizedRoadmapPatch};

pub(super) fn synthesize_roadmap_patch_deterministic(
    input: &RoadmapSynthesisInput,
) -> SynthesizedRoadmapPatch {
    let decision = &input.decision;
    let project_id = input.project_snapshot.project.id;
    let mut operations = Vec::new();
    let mut inferred_fields = Vec::new();

    append_superseded_updates(input, &mut operations);
    let created_count = if decision.agent_actions.is_empty() {
        let linked = input
            .project_snapshot
            .work_items
            .iter()
            .any(|item| item.linked_decision_ids.contains(&decision.id));
        if linked || !operations.is_empty() {
            0
        } else {
            let milestone_id =
                resolve_or_create_milestone(input, &mut operations, &mut inferred_fields);
            append_generic_work_item(
                decision,
                project_id,
                Some(milestone_id),
                &mut operations,
                &mut inferred_fields,
            )
        }
    } else {
        let pending = unlinked_tracked_actions(input);
        if pending.is_empty() {
            0
        } else {
            let milestone_id =
                resolve_or_create_milestone(input, &mut operations, &mut inferred_fields);
            append_assignment_work_items(
                input,
                &pending,
                project_id,
                Some(milestone_id),
                &mut operations,
                &mut inferred_fields,
            )
        }
    };

    let label = if decision.title.is_empty() {
        &decision.content
    } else {
        &decision.title
    };
    let diff_summary = format!(
        "基于决策「{}」生成 {} 条路线图操作（新增 {} 张功能工单）。",
        first_sentence(label, 48),
        operations.len(),
        created_count
    );

    SynthesizedRoadmapPatch {
        operations,
        ai_provenance: AiProvenance {
            synthesizer: "local_runner".to_owned(),
            synthesizer_participant_id: None,
            source_checkpoint_id: decision.source_checkpoint_id,
            source_message_ids: decision.source_message_ids.clone(),
            evidence_refs: decision.referenced_files.clone(),
            inferred_fields,
            confidence: 0.80,
            diff_summary,
        },
    }
}

fn unlinked_tracked_actions(input: &RoadmapSynthesisInput) -> Vec<&AgentActionItem> {
    let decision = &input.decision;
    let earlier = input.project_snapshot.predecessors(decision);
    let active_items: Vec<&WorkItem> = input
        .project_snapshot
        .work_items
        .iter()
        .filter(|item| item.status != WorkItemStatus::Cancelled)
        .filter(|item| {
            item.linked_decision_ids.contains(&decision.id)
                || item
                    .linked_decision_ids
                    .iter()
                    .any(|id| earlier.contains(id))
        })
        .collect();

    let existing_assignment_ids: HashSet<&str> = active_items
        .iter()
        .filter_map(|item| item.source_assignment_id.as_deref())
        .collect();
    let legacy_titles: HashSet<String> = active_items
        .iter()
        .filter(|item| item.source_assignment_id.is_none())
        .map(|item| item.title.trim().to_ascii_lowercase())
        .collect();

    decision
        .agent_actions
        .iter()
        .filter(|action| action.is_tracked_in_roadmap())
        .filter(|action| {
            if let Some(id) = action.id.as_deref().filter(|id| !id.trim().is_empty())
                && existing_assignment_ids.contains(id)
            {
                return false;
            }
            let title_key = scrub(&action.title).trim().to_ascii_lowercase();
            let has_text = !title_key.is_empty() || !action.expected_output.trim().is_empty();
            has_text && !legacy_titles.contains(&title_key)
        })
        .take(6)
        .collect()
}

fn resolve_or_create_milestone(
    input: &RoadmapSynthesisInput,
    operations: &mut Vec<RoadmapPatchOp>,
    inferred_fields: &mut Vec<String>,
) -> MilestoneId {
    if let Some(last) = input.project_snapshot.milestones.last() {
        return last.id;
    }
    let decision = &input.decision;
    let ms_id = MilestoneId::new();
    let ms_title = if decision.title.trim().is_empty() {
        "阶段交付里程碑".to_owned()
    } else {
        format!("里程碑：{}", first_sentence(&decision.title, 48))
    };
    operations.push(RoadmapPatchOp::CreateMilestone(Milestone {
        id: ms_id,
        project_id: input.project_snapshot.project.id,
        title: scrub(&ms_title),
        target_outcome: scrub(&first_sentence(&decision.content, 140)),
        created_at: Utc::now(),
    }));
    inferred_fields.push("milestones[0]".to_owned());
    ms_id
}

fn append_superseded_updates(input: &RoadmapSynthesisInput, operations: &mut Vec<RoadmapPatchOp>) {
    let decision = &input.decision;
    let earlier = input.project_snapshot.predecessors(decision);
    if earlier.is_empty() {
        return;
    }
    for existing in &input.project_snapshot.work_items {
        if existing
            .linked_decision_ids
            .iter()
            .any(|id| earlier.contains(id))
            && !existing.linked_decision_ids.contains(&decision.id)
            && existing.status != WorkItemStatus::Cancelled
        {
            operations.push(RoadmapPatchOp::UpdateWorkItemScope {
                work_item_id: existing.id,
                // Keep each team's own deliverable and criteria editable. A
                // revised shared contract is not a replacement for either.
                target_outcome: existing.target_outcome.clone(),
                acceptance_criteria: existing.acceptance_criteria.clone(),
            });
        }
    }
}

fn append_generic_work_item(
    decision: &DecisionRecord,
    project_id: ProjectId,
    target_milestone_id: Option<MilestoneId>,
    operations: &mut Vec<RoadmapPatchOp>,
    inferred_fields: &mut Vec<String>,
) -> usize {
    let title = if decision.title.trim().is_empty() {
        first_sentence(&decision.content, 64)
    } else {
        decision.title.trim().to_owned()
    };
    inferred_fields.push("work_items[0].uncertainty".to_owned());
    operations.push(RoadmapPatchOp::CreateWorkItem(Box::new(WorkItem {
        id: WorkItemId::new(),
        project_id,
        milestone_id: target_milestone_id,
        title: scrub(&title),
        target_outcome: scrub(&first_sentence(&decision.content, 180)),
        acceptance_criteria: derive_acceptance_criteria(decision),
        status: WorkItemStatus::Ready,
        due_date: None,
        blocked_reason: None,
        owner_user_id: (!decision.author_user_id.as_uuid().is_nil())
            .then_some(decision.author_user_id),
        linked_decision_ids: vec![decision.id],
        source_assignment_id: None,
        task_room_id: None,
        depends_on_work_item_ids: Vec::new(),
        deliverables: Vec::new(),
        verification_evidences: Vec::new(),
        effort_estimate: None,
        uncertainty: UncertaintyLevel::Medium,
    })));
    1
}

fn append_assignment_work_items(
    input: &RoadmapSynthesisInput,
    actions: &[&AgentActionItem],
    project_id: ProjectId,
    target_milestone_id: Option<MilestoneId>,
    operations: &mut Vec<RoadmapPatchOp>,
    inferred_fields: &mut Vec<String>,
) -> usize {
    let decision = &input.decision;
    let existing_upstream_id = input
        .project_snapshot
        .work_items
        .iter()
        .find(|item| {
            item.status != WorkItemStatus::Cancelled
                && item.linked_decision_ids.contains(&decision.id)
        })
        .map(|item| item.id);

    let mut created_ids = Vec::new();
    for (idx, action) in actions.iter().enumerate() {
        let item_id = WorkItemId::new();
        let upstream_dep = if is_downstream_action(action) {
            created_ids.first().copied().or(existing_upstream_id)
        } else {
            None
        };
        let deps = if let Some(dep_id) = upstream_dep {
            inferred_fields.push(format!("work_items[{idx}].depends_on_work_item_ids"));
            vec![dep_id]
        } else {
            Vec::new()
        };
        inferred_fields.push(format!("work_items[{idx}].uncertainty"));
        let mut criteria = vec![scrub(&action.expected_output)];
        if let Some(boundary) = &action.boundary
            && !boundary.trim().is_empty()
        {
            criteria.push(format!("遵守边界：{}", scrub(boundary)));
        }
        let title = if action.title.trim().is_empty() {
            first_sentence(&action.expected_output, 64)
        } else {
            action.title.trim().to_owned()
        };
        operations.push(RoadmapPatchOp::CreateWorkItem(Box::new(WorkItem {
            id: item_id,
            project_id,
            milestone_id: target_milestone_id,
            title: scrub(&title),
            target_outcome: scrub(&action.expected_output),
            acceptance_criteria: criteria,
            status: WorkItemStatus::Ready,
            due_date: None,
            blocked_reason: None,
            owner_user_id: action.owner_user_id,
            linked_decision_ids: vec![decision.id],
            source_assignment_id: action.id.clone(),
            task_room_id: None,
            depends_on_work_item_ids: deps,
            deliverables: Vec::new(),
            verification_evidences: Vec::new(),
            effort_estimate: None,
            uncertainty: UncertaintyLevel::Medium,
        })));
        created_ids.push(item_id);
    }
    created_ids.len()
}

fn derive_acceptance_criteria(decision: &DecisionRecord) -> Vec<String> {
    let mut criteria = vec!["满足已确认决策契约并通过自动化测试".to_owned()];
    if !decision.rejected_options.is_empty() {
        criteria.push(format!(
            "确认未回退到已否决方案（{} 项约束）",
            decision.rejected_options.len()
        ));
    }
    criteria
}

fn is_downstream_action(action: &AgentActionItem) -> bool {
    let text = format!(
        "{} {} {}",
        action.title,
        action.expected_output,
        action.target_modules.join(" ")
    )
    .to_ascii_lowercase();
    text.contains("ui")
        || text.contains("desktop")
        || text.contains("frontend")
        || text.contains("前端")
        || text.contains("桌面")
}

fn scrub(text: &str) -> String {
    scrub_outbound_text(text).redacted_text
}
