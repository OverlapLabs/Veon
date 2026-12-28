import type { DecisionRecord, VerifyDecisionRequest } from '../types/protocol';

interface Review {
  reviewedCount: number;
  kind: string;
  reference: string;
  summary: string;
  passed: boolean;
}

export function decisionVerification(
  decision: DecisionRecord, archived: boolean, userId: string, review: Review,
) {
  const { reviewedCount, kind, passed } = review;
  const readOnly = archived ? '群聊已归档，无法提交验收。'
    : decision.status !== 'confirmed' ? '此版本已失效，请前往最新决策验收。' : '';
  const updates = decision.evidences.slice(reviewedCount);
  const incomplete = decision.evidences.length < reviewedCount;
  const summary = review.summary.trim();
  const reference = kind === 'human_signoff' ? `user:${userId}` : review.reference.trim();
  const request: VerifyDecisionRequest | undefined =
    readOnly || updates.length || incomplete || !summary || !reference ? undefined : {
      expected_evidence_count: reviewedCount,
      evidences: [{ kind, reference, summary, verification_status: passed ? 'verified' : 'failed' }],
    };
  return { readOnly, updates, incomplete, request };
}
