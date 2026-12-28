import type {
  AgentActionItem,
  ProjectSnapshot,
  RoadmapPatchOp,
  RoadmapSynthesisInput,
  SynthesizedRoadmapPatch,
} from '../types/protocol';

const anonymousAuthor = '00000000-0000-0000-0000-000000000000';

function isDownstreamAction(action: AgentActionItem): boolean {
  const text = [action.title, action.expected_output, ...(action.target_modules ?? [])]
    .join(' ')
    .toLowerCase();
  return /ui|desktop|frontend|前端|桌面/.test(text);
}

/** Offline browser fallback. Mirror revision & per-assignment handling in the native synthesizer. */
export function browserRoadmapPatch(input: RoadmapSynthesisInput): SynthesizedRoadmapPatch {
  const { decision, project_snapshot: project } = input;
  const operations: RoadmapPatchOp[] = [];
  const inferred: string[] = [];
  const earlier = new Set<string>();
  const ledger = new Map(
    (project.decisions ?? [])
      .filter((d) => d.room_id === decision.room_id)
      .map((d) => [d.id, d.supersedes_decision_id]),
  );
  let previous = decision.supersedes_decision_id;
  while (previous && previous !== decision.id && !earlier.has(previous)) {
    earlier.add(previous);
    previous = ledger.get(previous) ?? null;
  }

  for (const item of project.work_items) {
    if (
      !earlier.size ||
      item.status === 'cancelled' ||
      item.linked_decision_ids.includes(decision.id) ||
      !item.linked_decision_ids.some((id) => earlier.has(id))
    ) {
      continue;
    }
    operations.push({
      UpdateWorkItemScope: {
        work_item_id: item.id,
        target_outcome: item.target_outcome,
        acceptance_criteria: item.acceptance_criteria,
      },
    });
  }

  const actions = decision.agent_actions ?? [];
  const targetMilestoneId = project.milestones.at(-1)?.id ?? null;

  if (actions.length > 0) {
    const activeItems = project.work_items.filter(
      (item) =>
        item.status !== 'cancelled' &&
        (item.linked_decision_ids.includes(decision.id) ||
          item.linked_decision_ids.some((id) => earlier.has(id))),
    );
    const existingAssignmentIds = new Set(
      activeItems
        .map((item) => item.source_assignment_id?.trim())
        .filter((id): id is string => Boolean(id)),
    );
    const legacyTitles = new Set(
      activeItems
        .filter((item) => !item.source_assignment_id)
        .map((item) => item.title.trim().toLowerCase()),
    );

    const pendingActions = actions
      .filter((action) => action.track_in_roadmap !== false)
      .filter((action) => {
        const id = action.id?.trim();
        if (id && existingAssignmentIds.has(id)) return false;
        const titleKey = (action.title ?? '').trim().toLowerCase();
        const hasText = Boolean(titleKey || (action.expected_output ?? '').trim());
        return hasText && !legacyTitles.has(titleKey);
      })
      .slice(0, 6);

    const existingUpstreamId =
      project.work_items.find(
        (item) => item.status !== 'cancelled' && item.linked_decision_ids.includes(decision.id),
      )?.id ?? null;
    const createdIds: string[] = [];

    pendingActions.forEach((action, idx) => {
      const id = crypto.randomUUID();
      const upstreamDep = isDownstreamAction(action)
        ? (createdIds[0] ?? existingUpstreamId)
        : null;
      const deps = upstreamDep ? [upstreamDep] : [];
      if (deps.length > 0) {
        inferred.push(`work_items[${idx}].depends_on_work_item_ids`);
      }
      inferred.push(`work_items[${idx}].uncertainty`);

      const criteria = [action.expected_output.trim() || '满足已确认决策契约并通过自动化测试'];
      if (action.boundary?.trim()) {
        criteria.push(`遵守边界：${action.boundary.trim()}`);
      }
      const title =
        action.title.trim() || action.expected_output.trim().slice(0, 64) || decision.title || '分工任务';
      operations.push({
        CreateWorkItem: {
          id,
          project_id: project.project.id,
          milestone_id: targetMilestoneId,
          title,
          target_outcome: action.expected_output.trim() || title,
          acceptance_criteria: criteria,
          status: 'ready',
          due_date: null,
          blocked_reason: null,
          owner_user_id: action.owner_user_id ?? null,
          linked_decision_ids: [decision.id],
          source_assignment_id: action.id || undefined,
          task_room_id: null,
          depends_on_work_item_ids: deps,
          deliverables: [],
          verification_evidences: [],
          effort_estimate: null,
          uncertainty: 'medium',
        },
      });
      createdIds.push(id);
    });
  } else {
    const alreadyLinked = project.work_items.some((w) =>
      w.linked_decision_ids.includes(decision.id),
    );
    if (!alreadyLinked && !operations.length) {
      inferred.push('work_items[0].uncertainty');
      operations.push({
        CreateWorkItem: {
          id: crypto.randomUUID(),
          project_id: project.project.id,
          milestone_id: targetMilestoneId,
          title: decision.title || decision.content.slice(0, 60),
          target_outcome: decision.content.slice(0, 180),
          acceptance_criteria: ['满足已确认决策契约并通过自动化测试'],
          status: 'ready',
          due_date: null,
          blocked_reason: null,
          owner_user_id:
            decision.author_user_id === anonymousAuthor ? null : decision.author_user_id,
          linked_decision_ids: [decision.id],
          source_assignment_id: undefined,
          task_room_id: null,
          depends_on_work_item_ids: [],
          deliverables: [],
          verification_evidences: [],
          effort_estimate: null,
          uncertainty: 'medium',
        },
      });
    }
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

/** Entering from one work item never opts other teams into a revision. */
export function reviewOperations(operations: RoadmapPatchOp[], workItemId?: string) {
  const entries = operations.map((op) => ({
    op, included: !workItemId || ('UpdateWorkItemScope' in op && op.UpdateWorkItemScope.work_item_id === workItemId),
  }));
  if (!workItemId) return entries;
  const focused = entries.filter((entry) => entry.included);
  if (focused.length !== 1) return [];
  return [...focused, ...entries.filter((entry) => !entry.included)];
}

/** Keep editable text intact until review. Blank lines carry no acceptance condition. */
export function submittedOperation(op: RoadmapPatchOp): RoadmapPatchOp {
  const lines = (criteria: string[]) => criteria.map((line) => line.trim()).filter(Boolean);
  if ('CreateMilestone' in op) {
    const m = op.CreateMilestone;
    return { CreateMilestone: { ...m, title: m.title.trim(), target_outcome: m.target_outcome.trim() } };
  }
  if ('CreateWorkItem' in op) {
    const w = op.CreateWorkItem;
    return { CreateWorkItem: { ...w, title: w.title.trim(), target_outcome: w.target_outcome.trim(),
      acceptance_criteria: lines(w.acceptance_criteria) } };
  }
  if ('UpdateWorkItemScope' in op) {
    const w = op.UpdateWorkItemScope;
    return { UpdateWorkItemScope: { ...w, target_outcome: w.target_outcome.trim(),
      acceptance_criteria: lines(w.acceptance_criteria) } };
  }
  return op;
}

export function selectionIssue(project: ProjectSnapshot, selected: RoadmapPatchOp[]): string | null {
  const milestones = new Set(project.milestones.map((m) => m.id));
  const items = new Set(project.work_items.map((w) => w.id));
  for (const op of selected) {
    if ('CreateMilestone' in op) milestones.add(op.CreateMilestone.id);
    if ('CreateWorkItem' in op) items.add(op.CreateWorkItem.id);
  }
  for (const op of selected) {
    const fields = 'CreateMilestone' in op ? op.CreateMilestone : 'CreateWorkItem' in op ? op.CreateWorkItem
      : 'UpdateWorkItemScope' in op ? op.UpdateWorkItemScope : null;
    if (fields && 'title' in fields && !fields.title.trim()) {
      return 'CreateMilestone' in op ? '请填写里程碑标题。' : '请填写工单标题。';
    }
    if (fields && !fields.target_outcome.trim()) {
      return 'CreateMilestone' in op ? '请填写里程碑目标。' : '请填写工单的可验收目标。';
    }
    if ('CreateWorkItem' in op) {
      const item = op.CreateWorkItem;
      if (item.milestone_id && !milestones.has(item.milestone_id)) {
        return `请同时勾选「${item.title}」所属的里程碑，或取消这张工单。`;
      }
    } else if (!('CreateMilestone' in op)) {
      const [change] = Object.values(op);
      if (!items.has(change.work_item_id)) return '请勾选要修改的工单，或取消对应变更。';
    }
    const deps = 'CreateWorkItem' in op ? op.CreateWorkItem.depends_on_work_item_ids
      : 'UpdateDependencies' in op ? op.UpdateDependencies.depends_on_work_item_ids : [];
    if (deps.some((id) => !items.has(id))) return '缺少前置工单，请一并勾选或取消相关变更。';
  }
  return null;
}
