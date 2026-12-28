import { localDay } from './projectAccess.ts';
import { latestRevision } from './decisionMessage.ts';
import type { DecisionRecord, ProjectSnapshot, WorkItem } from '../types/protocol';
import { acceptedWork, isVerifiedEvidence } from './workItemProgress.ts';

export const lanes = {
  attention: '需关注', review: '待验收', ongoing: '进行中',
  ready: '可开始', backlog: '待排期', verified: '已验收', cancelled: '已取消',
};

export interface WorkItemRevision {
  linkedId: string;
  linked?: DecisionRecord;
  latest?: DecisionRecord;
}

export interface QueueEntry {
  item: WorkItem;
  lane: keyof typeof lanes;
  reason: string;
  waiting: string[];
  revision: boolean;
  revisions: WorkItemRevision[];
  assignee: string;
  overdue: boolean;
}

export function projectQueue(snapshot: ProjectSnapshot, today = localDay(), accepted = acceptedWork(snapshot.work_items)): QueueEntry[] {
  const { work_items: items, decisions } = snapshot;
  const byId = new Map(items.map((item) => [item.id, item]));
  const members = new Map(snapshot.project?.members?.map((m) => [m.user_id, m.display_name]));
  const revisionsFor = indexRevisions(decisions);
  return items.map((item) => {
    const waiting = item.depends_on_work_item_ids.filter((id) => !accepted.has(id))
      .map((id) => byId.get(id)?.title ?? '前置工单不可用');
    const revisions = item.status === 'cancelled' ? [] : revisionsFor(item.linked_decision_ids);
    const revision = revisions.length > 0;
    const assignee = item.owner_user_id ? members.get(item.owner_user_id) ?? '非项目成员' : '';
    const overdue = !!item.due_date && item.due_date < today && item.status !== 'cancelled' && !accepted.has(item.id);
    const entry = (lane: QueueEntry['lane'], reason = '') => ({
      item, lane, reason, waiting, revision, revisions, assignee, overdue,
    });
    if (item.status === 'cancelled') return entry('cancelled');
    if (revision) return entry('attention', '上游决策已修订');
    if (item.status === 'blocked') return entry('attention', item.blocked_reason ? `阻塞 · ${item.blocked_reason}` : '已阻塞');
    if (waiting.length) return entry('attention', `等待前置 · ${waiting.join('、')}`);
    if (overdue) return entry('attention', `已逾期 · ${item.due_date}`);
    if (accepted.has(item.id)) return entry('verified');
    if (item.status === 'verified' || (item.verification_evidences.length > 0 &&
      !item.verification_evidences.some(isVerifiedEvidence))) return entry('review', '证据待复核');
    if (item.status === 'in_review') return entry('review');
    if (item.status === 'in_progress') return entry('ongoing');
    return entry(item.status === 'ready' ? 'ready' : 'backlog');
  });
}

// A ledger can omit the original version. Only follow explicit, unambiguous
// links. Never use a matching title or the highest version in another room.
function indexRevisions(decisions: DecisionRecord[]) {
  const published = decisions.filter((d) => d.status !== 'draft');
  const byId = new Map(published.map((d) => [d.id, d]));
  const successors = new Map<string, DecisionRecord[]>();
  for (const decision of published) {
    const id = decision.supersedes_decision_id;
    if (id) successors.set(id, [...(successors.get(id) ?? []), decision]);
  }
  const cache = new Map<string, WorkItemRevision>();
  function resolve(linkedId: string): WorkItemRevision | undefined {
    if (cache.has(linkedId)) return cache.get(linkedId);
    const linked = byId.get(linkedId);
    const next = successors.get(linkedId) ?? [];
    if (linked ? linked.status !== 'superseded' : !next.length) return;
    const first = linked ?? (next.length === 1 ? next[0] : undefined);
    const latest = first?.status === 'confirmed' ? first : first && latestRevision(first, published);
    const revision = { linkedId, linked, latest };
    cache.set(linkedId, revision);
    return revision;
  }

  return (ids: string[]) => {
    const revisions = new Map<string, WorkItemRevision>();
    for (const id of ids) {
      const version = resolve(id);
      if (!version || (version.latest && ids.includes(version.latest.id))) continue;
      const key = version.latest?.id ?? id;
      const previous = revisions.get(key);
      if (!previous || (previous.linked?.version ?? 0) < (version.linked?.version ?? 0)) {
        revisions.set(key, version);
      }
    }
    return [...revisions.values()];
  };
}
