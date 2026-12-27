import { localDay } from './projectAccess.ts';
import type { ProjectSnapshot, WorkItem } from '../types/protocol';
import { isVerifiedEvidence } from './workItemProgress.ts';

export const lanes = {
  attention: '需关注', review: '待验收', ongoing: '进行中',
  ready: '可开始', backlog: '待排期', verified: '已验收', cancelled: '已取消',
};

export interface QueueEntry {
  item: WorkItem;
  lane: keyof typeof lanes;
  reason: string;
  waiting: string[];
  revision: boolean;
  assignee: string;
  overdue: boolean;
}

export function projectQueue(snapshot: ProjectSnapshot, today = localDay()): QueueEntry[] {
  const { work_items: items, decisions } = snapshot;
  const byId = new Map(items.map((item) => [item.id, item]));
  const members = new Map(snapshot.project?.members?.map((m) => [m.user_id, m.display_name]));
  // A work item can still reference v1 when v2 has itself been replaced by v3.
  const replaced = new Map(decisions.filter((d) => d.status !== 'draft' && d.supersedes_decision_id)
    .map((d) => [d.supersedes_decision_id!, d.id]));
  const accepted = new Map<string, boolean>();
  function verified(id: string): boolean {
    const cached = accepted.get(id);
    if (cached !== undefined) return cached;
    accepted.set(id, false);
    const dep = byId.get(id);
    const ok = dep?.status === 'verified' && dep.verification_evidences.some(isVerifiedEvidence)
      && dep.depends_on_work_item_ids.every(verified);
    accepted.set(id, ok);
    return ok;
  }
  return items.map((item) => {
    const waiting = item.depends_on_work_item_ids.filter((id) => !verified(id))
      .map((id) => byId.get(id)?.title ?? '前置工单不可用');
    const revision = item.linked_decision_ids.some((id) => {
      const next = replaced.get(id);
      if (!next) return decisions.some((d) => d.id === id && d.status === 'superseded');
      const seen = new Set([id]);
      let current = next;
      while (replaced.has(current) && !seen.has(current)) {
        seen.add(current);
        current = replaced.get(current)!;
      }
      return !item.linked_decision_ids.includes(current);
    });
    const assignee = item.owner_user_id ? members.get(item.owner_user_id) ?? '非项目成员' : '';
    const overdue = !!item.due_date && item.due_date < today && item.status !== 'cancelled' && !verified(item.id);
    const entry = (lane: QueueEntry['lane'], reason = '') => ({
      item, lane, reason, waiting, revision, assignee, overdue,
    });
    if (item.status === 'cancelled') return entry('cancelled');
    if (revision) return entry('attention', '上游决策已修订');
    if (item.status === 'blocked') return entry('attention', item.blocked_reason ? `阻塞 · ${item.blocked_reason}` : '已阻塞');
    if (waiting.length) return entry('attention', `等待前置 · ${waiting.join('、')}`);
    if (overdue) return entry('attention', `已逾期 · ${item.due_date}`);
    if (verified(item.id)) return entry('verified');
    if (item.status === 'verified' || (item.verification_evidences.length > 0 &&
      !item.verification_evidences.some(isVerifiedEvidence))) return entry('review', '证据待复核');
    if (item.status === 'in_review') return entry('review');
    if (item.status === 'in_progress') return entry('ongoing');
    return entry(item.status === 'ready' ? 'ready' : 'backlog');
  });
}
