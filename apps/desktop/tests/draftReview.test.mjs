import assert from 'node:assert/strict';
import test from 'node:test';
import { draftReview } from '../src/utils/draftReview.ts';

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
