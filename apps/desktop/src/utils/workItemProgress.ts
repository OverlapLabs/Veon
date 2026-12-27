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

function countItem(counts: ProgressCounts, item: WorkItem) {
  if (item.status === 'cancelled') {
    counts.cancelled += 1;
    return;
  }
  counts.total += 1;
  if (item.status === 'in_review' || item.status === 'verified') counts.executed += 1;
  if (item.status === 'verified' && item.verification_evidences.some(isVerifiedEvidence)) {
    counts.verified += 1;
  }
}

export function workItemProgress(items: readonly WorkItem[]) {
  const project = emptyCounts();
  const milestones = new Map<string, ProgressCounts>();
  for (const item of items) {
    countItem(project, item);
    if (!item.milestone_id) continue;
    const counts = milestones.get(item.milestone_id) ?? emptyCounts();
    countItem(counts, item);
    milestones.set(item.milestone_id, counts);
  }
  return { project, milestones };
}

export function progressPercent(done: number, total: number) {
  if (total === 0) return 0;
  // Reserve 100% for complete scopes even when a large project's ratio rounds up.
  return done === total ? 100 : Math.min(99, Math.round((done / total) * 100));
}
