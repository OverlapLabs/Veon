import assert from 'node:assert/strict';
import test from 'node:test';
import { draftOrigin, draftReview, mergeDecision, mergeRoomDecisions, pendingAmendment } from '../src/utils/draftReview.ts';

const draft = {
  status: 'draft', title: 'Pagination', content: 'Cursor',
  required_approver_user_ids: ['zhou'], approved_by_user_ids: [],
  rejected_options: [], agent_actions: [{ title: 'Add token', boundary: 'API only' }],
};

test('confirmation reuses an unchanged draft with fresh signatures and never reuses stale terms', () => {
  const signed = { ...draft, draft_revision: 2, approved_by_user_ids: ['zhou'] };
  const original = { ...signed, approved_by_user_ids: [], ai_provenance: null };
  const latestRead = { ...signed, discussion_review: { round_id: 0, through_seq: 18 } };
  const review = draftReview(original, signed, latestRead, 'lin');
  assert.equal(review.ready, signed);
  assert.equal(review.needsSave, false);
  assert.deepEqual(review.pending, []);
  assert.equal(draftReview(original, { ...signed, status: 'confirmed' }, latestRead, 'lin').ready, undefined);
  assert.equal(draftReview(original, { ...signed, draft_revision: 3 }, latestRead, 'lin').ready, undefined);
  assert.equal(draftReview(undefined, undefined, signed, 'lin').needsSave, true);
  for (const edit of [{ title: 'Changed' }, { required_approver_user_ids: [] }, { ai_provenance: { source_message_ids: ['new'] } }]) {
    const changed = draftReview(original, signed, { ...latestRead, ...edit }, 'lin');
    assert.equal(changed.needsSave, true);
    assert.equal(changed.ready, undefined);
  }
});

test('signatures apply to the reviewed terms, including agent boundaries', () => {
  const signed = { ...draft, discussion_summary: 'More chat', approved_by_user_ids: ['zhou'] };
  assert.deepEqual(draftReview(draft, signed, draft, 'lin').pending, []);
  const edit = { ...draft, agent_actions: [{ ...draft.agent_actions[0], boundary: 'Include UI' }] };
  assert.deepEqual(draftReview(draft, signed, edit, 'lin').pending, ['zhou']);
  assert.equal(draftReview(draft, draft, edit, 'zhou').canSign, false);
  assert.equal(draftReview(draft, draft, draft, 'zhou').canSign, true);
  assert.equal(draftReview(draft, signed, draft, 'zhou').canSign, false);
});

test('remote changes block signing a different or closed draft', () => {
  for (const change of [{ content: 'Offset' }, { status: 'confirmed' }, { draft_revision: 3 }]) {
    const state = draftReview(draft, { ...draft, ...change }, draft, 'zhou');
    assert.equal(state.stale, true);
    assert.equal(state.canSign, false);
  }
});

test('late saves cannot undo signatures, restore older terms or reopen a closed draft', () => {
  const before = { ...draft, draft_revision: 1, approved_by_user_ids: ['zhou'] };
  const edited = { ...draft, draft_revision: 2, content: 'new terms' };
  assert.equal(mergeDecision(edited, before), edited);
  assert.deepEqual(mergeDecision(before, edited).approved_by_user_ids, []);
  const same = { ...before, approved_by_user_ids: ['lin'] };
  assert.deepEqual(mergeDecision(before, same).approved_by_user_ids, ['zhou', 'lin']);
  const confirmed = { ...edited, status: 'confirmed' };
  const retired = { ...confirmed, status: 'superseded' };
  assert.equal(mergeDecision(confirmed, edited), confirmed);
  assert.equal(mergeDecision(retired, confirmed), retired);
});

test('a slow handoff response cannot revive reminders after verification', () => {
  const pending = { participant_id: 'p', status: 'pending' };
  const complete = { status: 'confirmed', evidences: [{ id: 'e' }], verification_status: 'verified', acks: [pending] };
  const signed = { ...pending, status: 'adopted', updated_at: '2' };
  const late = { status: 'confirmed', evidences: [], verification_status: 'unknown', acks: [signed] };
  for (const merged of [mergeDecision(complete, late), mergeDecision(late, complete)]) {
    assert.equal(merged.verification_status, 'verified');
    assert.deepEqual(merged.acks, [signed]);
  }
});

test('opening an amendment starts locally and resumes an existing draft for that revision only', () => {
  const base = { ...draft, room_id: 'r', id: 'v2', supersedes_decision_id: 'v1',
    status: 'confirmed', approved_by_user_ids: ['zhou'] };
  const pending = { ...draft, room_id: 'r', id: 'next', supersedes_decision_id: 'v2' };
  assert.deepEqual(draftOrigin(base), { saved: undefined, baseId: 'v2' });
  assert.equal(pendingAmendment(base, [base]), undefined);
  const found = pendingAmendment(base, [pending, base, { ...pending, room_id: 'x' },
    { ...pending, supersedes_decision_id: 'v1' }, { ...pending, status: 'confirmed' }]);
  assert.deepEqual(draftOrigin(found), { saved: pending, baseId: 'v2' });
  assert.deepEqual(draftOrigin(), { saved: undefined, baseId: undefined });
});

test('old snapshots cannot revive a predecessor, lose a signed draft or reinsert inherited work', () => {
  const old = { ...draft, id: 'v1', room_id: 'r', status: 'confirmed', created_at: '2026-03-01' };
  const next = { ...old, id: 'v2', supersedes_decision_id: old.id, created_at: '2026-03-02' };
  const review = { ...draft, id: 'd', room_id: 'r', draft_revision: 2, created_at: '2026-03-03',
    approved_by_user_ids: ['lin'], discussion_review: { round_id: 2, through_seq: 12 } };
  const late = { ...review, discussion_review: { round_id: 1, through_seq: 10 }, approved_by_user_ids: [] };
  const unrelated = { ...old, room_id: 'foreign', id: 'private' };
  const live = mergeRoomDecisions('r', [old, review], [next]);
  assert.deepEqual(live.map(d => d.status), ['superseded', 'confirmed', 'draft']);
  const after = mergeRoomDecisions('r', live, [old, late, unrelated]);
  assert.deepEqual(after, live);
  assert.deepEqual(mergeRoomDecisions('r', [next, unrelated], [old, review]), live);
  assert.equal(mergeRoomDecisions('r', [old], [{ ...next, status: 'draft' }])[0].status, 'confirmed');
});

test('a complete receipt and a later failed reassessment survive stale or partial room snapshots', () => {
  const pending = { participant_id: 'a', status: 'pending' };
  const signed = { ...pending, status: 'adopted', updated_at: '2026-03-03T10:00:00Z' };
  const verified = { ...draft, id: 'v', room_id: 'r', status: 'confirmed', acks: [pending],
    evidences: [{ id: 'pass' }], verification_status: 'verified' };
  const failed = { ...verified, acks: [signed], evidences: [...verified.evidences, { id: 'fail' }], verification_status: 'failed' };
  for (const stale of [verified, { ...verified, acks: [] }, { ...verified, status: 'draft' }]) {
    assert.deepEqual(mergeRoomDecisions('r', [failed], [stale]), [failed]);
  }
});

test('a tracking-only edit invalidates signatures and requires saving both directions', () => {
  const off = { ...draft, agent_actions: [{ ...draft.agent_actions[0], track_in_roadmap: false }] };
  const on = { ...draft, agent_actions: [{ ...draft.agent_actions[0], track_in_roadmap: true }] };
  assert.equal(draftReview(draft, draft, on, 'lin').needsSave, false);
  for (const [before, after] of [[draft, off], [off, on]]) {
    const review = draftReview(before, { ...before, approved_by_user_ids: ['zhou'] }, after, 'lin');
    assert.equal(review.needsSave, true);
    assert.equal(review.ready, undefined);
    assert.deepEqual(review.pending, ['zhou']);
  }
});
