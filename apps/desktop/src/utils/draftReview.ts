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
  if (current.status !== 'draft' && incoming.status !== 'draft') {
    // Evidence is append-only. A delayed acknowledgement may carry fewer assessments.
    const byAgent = new Map((current.acks ?? []).map((ack) => [ack.participant_id, ack]));
    for (const ack of incoming.acks ?? []) {
      byAgent.set(ack.participant_id, mergeHandoffReceipt(byAgent.get(ack.participant_id), ack));
    }
    const latest = (current.evidences?.length ?? 0) > (incoming.evidences?.length ?? 0) ? current : incoming;
    return { ...latest, status: incoming.status, acks: [...byAgent.values()] };
  }
  if (incoming.status !== 'draft') return incoming;
  if (current.status !== 'draft' || current.draft_revision > incoming.draft_revision) return current;
  if (current.draft_revision === incoming.draft_revision && reviewTerms(current) === reviewTerms(incoming)) {
    const approved = new Set([...current.approved_by_user_ids, ...incoming.approved_by_user_ids]);
    const a = current.discussion_review;
    const b = incoming.discussion_review;
    const usePrior = a && (!b || a.round_id > b.round_id ||
      (a.round_id === b.round_id && a.through_seq > b.through_seq));
    return { ...incoming, ...(usePrior && { discussion_review: a }), approved_by_user_ids: [...approved] };
  }
  return incoming;
}

/** Local decisions are append-only. Inherited contracts are revocable and must
 * always come from the latest authorized room snapshot, never this merge. */
export function mergeRoomDecisions(roomId: string, current: DecisionRecord[], received: DecisionRecord[]) {
  const local = new Map(current.filter((d) => d.room_id === roomId).map((d) => [d.id, d]));
  for (const d of received) {
    if (d.room_id === roomId) local.set(d.id, mergeDecision(local.get(d.id), d));
  }
  // The HTTP confirmation can reach the client before the retirement event.
  for (const d of local.values()) {
    if (d.status === 'draft' || !d.supersedes_decision_id) continue;
    const old = local.get(d.supersedes_decision_id);
    if (old && old.status !== 'superseded') local.set(old.id, { ...old, status: 'superseded' });
  }
  return [...local.values()].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

// Match the reviewable terms in veon-server's governance::same_review_terms.
// Ignore changes to the room summary and newly received signatures.
export function reviewTerms(draft: DecisionRecord | UpsertDecisionDraftRequest) {
  return JSON.stringify([
    draft.title,
    draft.content,
    draft.decision_kind,
    draft.source_message_ids,
    draft.referenced_files,
    draft.rejected_options.map((r) => [r.option, r.reason]),
    draft.agent_actions.map((a) => [
      a.participant_id, a.owner_user_id, a.title, a.target_modules, a.expected_output, a.boundary, a.track_in_roadmap !== false,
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
  // The confirmation endpoint can use the existing revision with the reader's
  // latest discussion position. It also rechecks the server's current signatures.
  const needsSave = !saved || edited ||
    JSON.stringify(input.ai_provenance ?? null) !== JSON.stringify(saved.ai_provenance ?? null);
  const ready = !stale && !needsSave ? live ?? saved : undefined;
  const received = (live ?? saved)?.approved_by_user_ids ?? [];
  const signed = edited || stale ? [] : received;
  const pending = input.required_approver_user_ids.filter((id) => id !== userId && !signed.includes(id));
  const canSign = Boolean(saved && !stale && !edited &&
    input.required_approver_user_ids.includes(userId) && !signed.includes(userId));
  return { stale, edited, signed, pending, canSign, needsSave, ready };
}
