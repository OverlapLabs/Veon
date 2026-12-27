import type { AddWorkItemEvidenceRequest, UpdateWorkItemRequest, WorkItem, WorkItemReview } from '../types/protocol';
import { changedWorkFields, workItemReview } from './workItemReview.ts';

export interface WorkEvidenceDraft {
  base: WorkItemReview;
  kind: string;
  reference: string;
  summary: string;
  busy?: 'saving' | 'checking';
  uncertain?: boolean;
}

export type WorkEvidenceResult = 'recorded' | 'review' | 'unknown';
export type WorkEvidenceRequest = { signoff: UpdateWorkItemRequest } | { evidence: AddWorkItemEvidenceRequest };

export function beginWorkEvidence(item: WorkItem, canReview: boolean): WorkEvidenceDraft {
  return {
    base: workItemReview(item), reference: '', summary: '',
    kind: canReview && item.status !== 'verified' ? 'human_signoff' : 'test_pass',
  };
}

export function workEvidenceRequest(
  item: WorkItem, draft: WorkEvidenceDraft, canReview: boolean,
): WorkEvidenceRequest | undefined {
  const { base, kind } = draft;
  const summary = draft.summary.trim();
  const reference = draft.reference.trim();
  if (!summary || draft.busy || draft.uncertain || item.status === 'cancelled' ||
    base.id !== item.id || changedWorkFields(base, workItemReview(item)).length) return;
  if (kind === 'human_signoff') {
    if (!canReview) return;
    return { signoff: {
      status: 'verified', expected_work_item: base, manual_signoff: summary,
      target_outcome: item.target_outcome, acceptance_criteria: item.acceptance_criteria,
    } };
  }
  if (!kind.trim() || !reference) return;
  return { evidence: {
    expected_work_item: base, kind, reference, summary, verification_status: 'verified',
  } };
}

// A lost response may hide a successful append. Only a *new* matching record
// counts, and someone else's sign-off can never satisfy the current reviewer.
export function hasNewWorkEvidence(item: WorkItem, draft: WorkEvidenceDraft, userId: string) {
  const { base, kind } = draft;
  if (item.id !== base.id || item.status === 'cancelled') return false;
  if (changedWorkFields(base, workItemReview(item)).some((key) =>
    ['target_outcome', 'acceptance_criteria', 'depends_on_work_item_ids', 'linked_decision_ids'].includes(key))) {
    return false;
  }
  const known = new Set(base.evidence.map(([id]) => id));
  return item.verification_evidences.some((record) => {
    if (known.has(record.id) || record.kind !== kind || record.verification_status !== 'verified' ||
      record.summary !== draft.summary.trim()) return false;
    if (kind !== 'human_signoff') return record.reference === draft.reference.trim();
    return item.status === 'verified' && (record.reference === 'user:' + userId ||
      record.reference.endsWith(' (' + userId + ')'));
  });
}
