import type { DecisionRecord, UpsertDecisionDraftRequest } from '../types/protocol';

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
  const stale = Boolean(live && (live.status !== 'draft' || reviewTerms(live) !== baseline));
  const edited = Boolean(saved && reviewTerms(input) !== baseline);
  const received = (live ?? saved)?.approved_by_user_ids ?? [];
  const signed = edited || stale ? [] : received;
  const pending = input.required_approver_user_ids.filter((id) => id !== userId && !signed.includes(id));
  const canSign = Boolean(saved && !stale && !edited &&
    input.required_approver_user_ids.includes(userId) && !signed.includes(userId));
  return { stale, edited, signed, pending, canSign };
}
