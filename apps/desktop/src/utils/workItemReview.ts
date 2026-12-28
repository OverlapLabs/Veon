import type { WorkItem, WorkItemReview } from '../types/protocol';

function sorted(values: string[]) {
  return [...new Set(values)].sort();
}

// Match WorkItemReview in veon-protocol. Never send other people's evidence bodies back.
export function workItemReview(item: WorkItem): WorkItemReview {
  return {
    id: item.id, title: item.title, target_outcome: item.target_outcome,
    acceptance_criteria: sorted(item.acceptance_criteria.map((line) => line.trim()).filter(Boolean)),
    status: item.status, blocked_reason: item.blocked_reason ?? null, due_date: item.due_date ?? null,
    owner_user_id: item.owner_user_id ?? null, milestone_id: item.milestone_id ?? null,
    uncertainty: item.uncertainty, effort_estimate: item.effort_estimate ?? null,
    depends_on_work_item_ids: sorted(item.depends_on_work_item_ids),
    linked_decision_ids: sorted(item.linked_decision_ids),
    evidence: item.verification_evidences.map((ev) => [ev.id, ev.verification_status]),
  };
}

export const reviewLabels = {
  title: '工单标题', target_outcome: '目标结果', acceptance_criteria: '验收标准', status: '工单状态',
  blocked_reason: '阻塞原因', due_date: '截止日期', owner_user_id: '负责人', milestone_id: '里程碑',
  uncertainty: '不确定性', effort_estimate: '估量', depends_on_work_item_ids: '前置工单',
  linked_decision_ids: '关联决策', evidence: '验收证据',
} satisfies Record<Exclude<keyof WorkItemReview, 'id'>, string>;

export type ReviewField = keyof typeof reviewLabels;
const fields = Object.keys(reviewLabels) as ReviewField[];

export function changedWorkFields(base: WorkItemReview, latest: WorkItemReview) {
  return fields.filter((name) => JSON.stringify(base[name]) !== JSON.stringify(latest[name]));
}

export function workFields(item: WorkItem) {
  return {
    title: item.title, target_outcome: item.target_outcome, acceptance_criteria: item.acceptance_criteria.join('\n'),
    status: item.status, blocked_reason: item.blocked_reason ?? '', due_date: item.due_date ?? '',
    owner_user_id: item.owner_user_id ?? '', milestone_id: item.milestone_id ?? '',
    uncertainty: item.uncertainty, effort_estimate: item.effort_estimate ?? '',
    depends_on_work_item_ids: item.depends_on_work_item_ids,
  };
}

export type WorkFields = ReturnType<typeof workFields>;
export interface WorkEdit {
  base: WorkItemReview;
  original: WorkFields;
  draft: WorkFields;
  saving?: boolean;
}

export function beginWorkEdit(item: WorkItem): WorkEdit {
  const original = workFields(item);
  return { base: workItemReview(item), original, draft: original };
}

function sameStatus(a: WorkFields, b: WorkFields) {
  return a.status === b.status && (a.status !== 'blocked' || a.blocked_reason === b.blocked_reason);
}

// Replay local edits over the updated work item. Status changes that would accept
// or inadvertently reopen someone else's cancellation must be selected again.
export function reconcileWorkEdit(edit: WorkEdit, item: WorkItem, useServer: ReviewField[] = []) {
  const { original, draft } = edit;
  const latest = beginWorkEdit(item);
  const changes = changedWorkFields(edit.base, latest.base);
  const conflicts: ReviewField[] = [];
  function choose<K extends keyof WorkFields>(name: K): WorkFields[K] {
    const remote = latest.original[name];
    const local = draft[name];
    if (local === original[name] || local === remote || useServer.includes(name)) return remote;
    if (changes.includes(name)) conflicts.push(name);
    return local;
  }
  const before = original.depends_on_work_item_ids;
  const mine = draft.depends_on_work_item_ids;
  const retained = item.depends_on_work_item_ids.filter((id) => !before.includes(id) || mine.includes(id));
  // Treat a blocker and its reason as one choice. Otherwise changing the reason
  // while someone unblocks the item could silently discard either edit.
  const remote = latest.original;
  const statusKey = remote.status === original.status ? 'blocked_reason' : 'status';
  const keepStatus = item.status !== 'cancelled' && draft.status !== 'verified' &&
    !sameStatus(draft, original) && !sameStatus(draft, remote) && !useServer.includes(statusKey);
  if (keepStatus && !sameStatus(original, remote)) conflicts.push(statusKey);
  const { status, blocked_reason } = keepStatus ? draft : remote;
  const merged: WorkFields = {
    title: choose('title'), target_outcome: choose('target_outcome'), acceptance_criteria: choose('acceptance_criteria'),
    owner_user_id: choose('owner_user_id'), milestone_id: choose('milestone_id'), due_date: choose('due_date'),
    uncertainty: choose('uncertainty'), effort_estimate: choose('effort_estimate'), status,
    blocked_reason: status === 'blocked' ? blocked_reason : '',
    depends_on_work_item_ids: [...retained, ...mine.filter((id) => !before.includes(id) && !retained.includes(id))],
  };
  return { next: { ...latest, draft: merged }, changes, conflicts };
}

export function hasEdits({ original, draft }: WorkEdit) {
  if (!sameStatus(original, draft)) return true;
  return (Object.keys(original) as (keyof WorkFields)[]).some((key) => {
    if (key === 'blocked_reason') return false;
    if (key === 'depends_on_work_item_ids') {
      return JSON.stringify(sorted(original[key])) !== JSON.stringify(sorted(draft[key]));
    }
    return original[key] !== draft[key];
  });
}
