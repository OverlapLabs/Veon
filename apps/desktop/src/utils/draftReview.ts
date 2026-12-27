import { mergeHandoffReceipt } from './handoff.ts';
import type { DecisionRecord, UpsertDecisionDraftRequest } from '../types/protocol';

/** A confirmed revision supplies the form fields, never the ID or signatures of a draft. */
export function draftOrigin(seed?: DecisionRecord) {
  const saved = seed?.status === 'draft' ? seed : undefined;
  const baseId = seed?.status === 'confirmed' ? seed.id : saved?.supersedes_decision_id ?? undefined;
  return { saved, baseId };
}

export function pendingAmendment(base: DecisionRecord, decisions: DecisionRecord[]) {
  return [...decisions].reverse().find((d) => d.room_id === base.room_id &&
    d.status === 'draft' && d.supersedes_decision_id === base.id);
}

/** HTTP responses and live events for the same draft can arrive out of order. */
export function mergeDecision(current: DecisionRecord | undefined, incoming: DecisionRecord) {
  if (!current) return incoming;
  if (current.status === 'superseded' && incoming.status !== 'superseded') return current;
  if (current.status === 'confirmed' && incoming.status === 'confirmed') {
    // A slow HTTP response to adoption must not erase a newer session receipt or verification.
    const byAgent = new Map((current.acks ?? []).map((ack) => [ack.participant_id, ack]));
    const acks = (incoming.acks ?? []).map((ack) => mergeHandoffReceipt(byAgent.get(ack.participant_id), ack));
    const latest = (current.evidences?.length ?? 0) > (incoming.evidences?.length ?? 0) ? current : incoming;
    return { ...latest, acks };
  }
  if (incoming.status !== 'draft') return incoming;
  if (current.status !== 'draft' || current.draft_revision > incoming.draft_revision) return current;
  if (current.draft_revision === incoming.draft_revision && reviewTerms(current) === reviewTerms(incoming)) {
    const approved = new Set([...current.approved_by_user_ids, ...incoming.approved_by_user_ids]);
    return { ...incoming, approved_by_user_ids: [...approved] };
  }
  return incoming;
}

// Match the reviewable terms in veon-server's governance::same_review_terms.
// Ignore changes to the room summary and newly received signatures.
function reviewTerms(draft: DecisionRecord | UpsertDecisionDraftRequest) {
  return JSON.stringify([
    draft.title,
    draft.content,
    draft.decision_kind,
    draft.source_message_ids,
    draft.referenced_files,
    draft.rejected_options.map((r) => [r.option, r.reason]),
    draft.agent_actions.map((a) => [
      a.participant_id, a.owner_user_id, a.title, a.target_modules, a.expected_output, a.boundary,
    ]),
    draft.required_approver_user_ids,
    draft.supersedes_decision_id,
  ]);
}

export function draftReview(
  saved: DecisionRecord | undefined,
  live: DecisionRecord | undefined,
  input: UpsertDecisionDraftRequest,
  userId: string,
) {
  const baseline = saved && reviewTerms(saved);
  const stale = Boolean(live && (live.status !== 'draft' ||
    live.draft_revision !== saved?.draft_revision || reviewTerms(live) !== baseline));
  const edited = Boolean(saved && reviewTerms(input) !== baseline);
  const received = (live ?? saved)?.approved_by_user_ids ?? [];
  const signed = edited || stale ? [] : received;
  const pending = input.required_approver_user_ids.filter((id) => id !== userId && !signed.includes(id));
  const canSign = Boolean(saved && !stale && !edited &&
    input.required_approver_user_ids.includes(userId) && !signed.includes(userId));
  return { stale, edited, signed, pending, canSign };
}
