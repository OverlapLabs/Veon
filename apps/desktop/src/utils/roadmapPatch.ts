import type { RoadmapPatchOp, RoadmapSynthesisInput, SynthesizedRoadmapPatch } from '../types/protocol';

const anonymousAuthor = '00000000-0000-0000-0000-000000000000';

/** Offline browser fallback. Mirror revision handling in the native synthesizer. */
export function browserRoadmapPatch(input: RoadmapSynthesisInput): SynthesizedRoadmapPatch {
  const { decision, project_snapshot: project } = input;
  const operations: RoadmapPatchOp[] = [];
  const inferred: string[] = [];
  const alreadyLinked = project.work_items.some((w) => w.linked_decision_ids.includes(decision.id));
  const previous = decision.supersedes_decision_id;
  for (const item of project.work_items) {
    if (!previous || item.status === 'cancelled' || item.linked_decision_ids.includes(decision.id) ||
        !item.linked_decision_ids.includes(previous)) continue;
    operations.push({
      UpdateWorkItemScope: {
        work_item_id: item.id,
        target_outcome: item.target_outcome,
        acceptance_criteria: item.acceptance_criteria,
      },
    });
  }
  if (!alreadyLinked && !operations.length) {
    inferred.push('work_items[0].uncertainty');
    operations.push({
      CreateWorkItem: {
        id: crypto.randomUUID(),
        project_id: project.project.id,
        milestone_id: project.milestones.at(-1)?.id ?? null,
        title: decision.title || decision.content.slice(0, 60),
        target_outcome: decision.content.slice(0, 180),
        acceptance_criteria: ['满足已确认决策契约并通过自动化测试'],
        status: 'ready',
        owner_user_id: decision.author_user_id === anonymousAuthor ? null : decision.author_user_id,
        linked_decision_ids: [decision.id],
        task_room_id: null,
        depends_on_work_item_ids: [],
        deliverables: [],
        verification_evidences: [],
        effort_estimate: null,
        uncertainty: 'medium',
      },
    });
  }
  return {
    operations,
    ai_provenance: {
      synthesizer: 'local_runner',
      source_checkpoint_id: decision.source_checkpoint_id,
      source_message_ids: decision.source_message_ids,
      evidence_refs: decision.referenced_files,
      inferred_fields: inferred,
      confidence: 0.78,
      diff_summary: `根据决策「${decision.title || '未命名'}」建议 ${operations.length} 项变更`,
    },
  };
}
