import type { EvidenceRecord, WorkItem } from '../types/protocol';

export interface ProgressCounts {
  total: number;
  cancelled: number;
  executed: number;
  verified: number;
}

function emptyCounts(): ProgressCounts {
  return { total: 0, cancelled: 0, executed: 0, verified: 0 };
}

export function isVerifiedEvidence(evidence: EvidenceRecord): boolean {
  return evidence.verification_status === 'verified' &&
    Boolean(evidence.kind.trim() && evidence.reference.trim() && evidence.summary.trim());
}

function criteriaSet(lines: string[]) {
  return new Set(lines.map((line) => line.trim()).filter(Boolean));
}

export function scopeChanged(item: WorkItem, outcome: string, criteria: string[]): boolean {
  if (item.target_outcome.trim() !== outcome.trim()) return true;
  const current = criteriaSet(item.acceptance_criteria);
  const next = criteriaSet(criteria);
  return current.size !== next.size || [...next].some((line) => !current.has(line));
}

/** Only accepted prerequisites release their dependents, even across milestones. */
export function acceptedWork(items: readonly WorkItem[]): Set<string> {
  const remaining = new Map<string, number>();
  const downstream = new Map<string, string[]>();
  const accepted = new Set<string>();
  for (const item of items) {
    if (item.status !== 'verified' || !item.verification_evidences.some(isVerifiedEvidence)) continue;
    const deps = item.depends_on_work_item_ids;
    if (!deps.length) accepted.add(item.id);
    else remaining.set(item.id, deps.length);
    for (const id of deps) {
      const dependents = downstream.get(id) ?? [];
      dependents.push(item.id);
      downstream.set(id, dependents);
    }
  }
  // Set iteration visits newly added IDs once. Missing and cyclic chains stay unresolved.
  for (const id of accepted) {
    for (const child of downstream.get(id) ?? []) {
      const count = remaining.get(child)! - 1;
      remaining.set(child, count);
      if (count === 0) accepted.add(child);
    }
  }
  return accepted;
}

function countItem(counts: ProgressCounts, item: WorkItem, accepted: Set<string>) {
  if (item.status === 'cancelled') {
    counts.cancelled += 1;
    return;
  }
  counts.total += 1;
  if (item.status === 'in_review' || item.status === 'verified') counts.executed += 1;
  if (accepted.has(item.id)) {
    counts.verified += 1;
  }
}

export function workItemProgress(items: readonly WorkItem[]) {
  const accepted = acceptedWork(items);
  const project = emptyCounts();
  const milestones = new Map<string, ProgressCounts>();
  for (const item of items) {
    countItem(project, item, accepted);
    if (!item.milestone_id) continue;
    const counts = milestones.get(item.milestone_id) ?? emptyCounts();
    countItem(counts, item, accepted);
    milestones.set(item.milestone_id, counts);
  }
  return { project, milestones, accepted };
}

export function progressPercent(done: number, total: number) {
  if (total === 0) return 0;
  // Reserve 100% for complete scopes even when a large project's ratio rounds up.
  return done === total ? 100 : Math.min(99, Math.round((done / total) * 100));
}
