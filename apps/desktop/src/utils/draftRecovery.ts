import type {
  ConfirmDecisionRequest, DecisionRecord, RoomSnapshotPayload, UpsertDecisionDraftRequest,
} from '../types/protocol';
import { reviewTerms } from './draftReview.ts';

export type DraftWrite =
  | { kind: 'save'; request: UpsertDecisionDraftRequest; forConfirmation: boolean; known: Set<string> }
  | { kind: 'approve'; draft: DecisionRecord }
  | { kind: 'confirm'; draft: DecisionRecord; request: ConfirmDecisionRequest };

function matchesPublication(record: DecisionRecord, request: ConfirmDecisionRequest, userId: string) {
  const ids = request.handoff_participant_ids ?? [];
  const actual = new Set(record.acks.map((ack) => ack.participant_id));
  return record.confirmed_by_user_id === userId &&
    record.emergency_override === request.emergency_override &&
    (record.emergency_reason ?? '') === (request.emergency_reason ?? '') &&
    record.acks.length === ids.length && actual.size === ids.length && ids.every((id) => actual.has(id));
}

type Outcome =
  | { state: 'saved' | 'approved' | 'confirmed' | 'published'; record: DecisionRecord }
  | { state: 'retry' }
  | { state: 'changed' }
  | { state: 'ambiguous' }
  | { state: 'unknown' };

// Reconciliation is read-only. Matching text alone never authorizes a signature or a confirmation.
export function inspectDraftWrite(
  snapshot: RoomSnapshotPayload, roomId: string, userId: string, write: DraftWrite,
): Outcome {
  if (snapshot.room.id !== roomId) return { state: 'unknown' };
  const saving = write.kind === 'save';
  const id = saving ? write.request.decision_id ?? write.request.creation_id : write.draft.id;
  if (!id) return { state: 'unknown' };
  if (!saving && write.draft.room_id !== roomId) return { state: 'unknown' };
  const local = snapshot.decisions.filter((d) => d.room_id === roomId);
  const matches = local.filter((d) => d.id === id);
  if (matches.length > 1) return { state: 'unknown' };
  const current = matches[0];
  if (!current) {
    if (!saving || !write.request.creation_id) return { state: 'unknown' };
    // An older server can ignore the client ID and create a different record.
    const possible = local.some((d) => !write.known.has(d.id) && d.author_user_id === userId &&
      d.content === write.request.content && d.title === write.request.title);
    return { state: possible ? 'ambiguous' : 'retry' };
  }
  if (saving && write.request.creation_id && current.author_user_id !== userId) return { state: 'changed' };
  if (!saving && write.draft.author_user_id !== current.author_user_id) return { state: 'changed' };
  const termsMatch = reviewTerms(current) === reviewTerms(saving ? write.request : write.draft);
  if (current.status !== 'draft') {
    if (!termsMatch) return { state: 'changed' };
    const exact = write.kind === 'confirm' && current.status === 'confirmed' &&
      current.draft_revision === write.draft.draft_revision && current.version === write.draft.version &&
      matchesPublication(current, write.request, userId);
    return { state: exact ? 'confirmed' : 'published', record: current };
  }
  if (saving) {
    const { expected_revision: revision, discussion_review: review } = write.request;
    const sameReview = !review || (current.discussion_review?.through_seq === review.through_seq &&
      current.discussion_review.round_id === review.round_id);
    const validRevision = revision === undefined ? current.draft_revision === 1
      : current.draft_revision === revision || current.draft_revision === revision + 1;
    if (termsMatch && sameReview && validRevision) return { state: 'saved', record: current };
    return { state: revision === current.draft_revision ? 'retry' : 'changed' };
  }
  if (!termsMatch || write.draft.draft_revision !== current.draft_revision ||
    write.draft.version !== current.version) return { state: 'changed' };
  if (write.kind === 'approve' && current.approved_by_user_ids.includes(userId)) {
    return { state: 'approved', record: current };
  }
  return { state: 'retry' };
}
