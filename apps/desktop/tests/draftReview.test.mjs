import assert from 'node:assert/strict';
import test from 'node:test';
import { draftOrigin, draftReview, pendingAmendment } from '../src/utils/draftReview.ts';

const draft = {
  status: 'draft', title: 'Pagination', content: 'Cursor',
  required_approver_user_ids: ['zhou'], approved_by_user_ids: [],
  rejected_options: [], agent_actions: [{ title: 'Add token', boundary: 'API only' }],
};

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
  for (const change of [{ content: 'Offset' }, { status: 'confirmed' }]) {
    const state = draftReview(draft, { ...draft, ...change }, draft, 'zhou');
    assert.equal(state.stale, true);
    assert.equal(state.canSign, false);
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
