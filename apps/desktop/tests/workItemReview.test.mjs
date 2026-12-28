import assert from 'node:assert/strict';
import test from 'node:test';
import {
  beginWorkEdit, changedWorkFields, hasEdits, reconcileWorkEdit, workItemReview,
} from '../src/utils/workItemReview.ts';

const proof = {
  id: 'proof', verification_status: 'verified', kind: 'test_pass',
  reference: 'private command', summary: 'private logs',
};
const item = {
  id: 'item', project_id: 'project', title: 'List', target_outcome: 'Cursor',
  acceptance_criteria: ['Fast', 'Complete'], status: 'ready', uncertainty: 'medium',
  depends_on_work_item_ids: ['a', 'b'], linked_decision_ids: ['x', 'y'], verification_evidences: [proof],
};

function editing(changes, start = item) {
  const edit = beginWorkEdit(start);
  return { ...edit, draft: { ...edit.draft, ...changes } };
}

test('a review omits private evidence, ignores room links and treats set fields like the server', () => {
  const base = workItemReview(item);
  assert.deepEqual(base.evidence, [['proof', 'verified']]);
  assert.doesNotMatch(JSON.stringify(base), /private/);
  const reordered = {
    ...item, task_room_id: 'room', acceptance_criteria: [' Complete ', 'Fast', 'Fast', ''],
    depends_on_work_item_ids: ['b', 'a'], linked_decision_ids: ['y', 'x', 'x'],
  };
  assert.deepEqual(workItemReview(reordered), base);
  assert.equal(hasEdits(editing({ depends_on_work_item_ids: ['b', 'a'] })), false);
  assert.deepEqual(changedWorkFields(base, workItemReview({
    ...item, verification_evidences: [{ ...proof, verification_status: 'pending' }],
  })), ['evidence']);
  assert.deepEqual(changedWorkFields(base, workItemReview({
    ...item, verification_evidences: [proof, { ...proof, id: 'new' }],
  })), ['evidence']);
});

test('continue editing on the latest item without overwriting untouched fields', () => {
  const edit = editing({ title: 'Local' });
  const latest = { ...item, target_outcome: 'Bidirectional', owner_user_id: 'new' };
  const { changes, conflicts, next } = reconcileWorkEdit(edit, latest);
  assert.deepEqual(changes, ['target_outcome', 'owner_user_id']);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(next.base, workItemReview(latest));
  assert.deepEqual(next.draft, { ...next.original, title: 'Local' });
  assert.equal(hasEdits(next), true);
  assert.equal(hasEdits(reconcileWorkEdit(edit, { ...latest, title: 'Local' }).next), false);
});

test('conflicting edits require a choice per field and unrelated local edits survive either choice', () => {
  const edit = editing({ title: 'Local', target_outcome: 'Local outcome', due_date: '2027-03-11' });
  const latest = { ...item, title: 'Remote', target_outcome: 'Remote outcome' };
  const result = reconcileWorkEdit(edit, latest);
  assert.deepEqual(result.conflicts, ['title', 'target_outcome']);
  assert.equal(result.next.draft.title, 'Local');
  const { next } = reconcileWorkEdit(edit, latest, ['title']);
  assert.equal(next.draft.title, 'Remote');
  assert.equal(next.draft.target_outcome, 'Local outcome');
  assert.equal(next.draft.due_date, '2027-03-11');
});

test('merge independent prerequisite additions and removals without restoring deleted edges', () => {
  const edit = editing({ depends_on_work_item_ids: ['a', 'c', 'd'] });
  const latest = { ...item, depends_on_work_item_ids: ['b', 'c', 'e'] };
  const { next, conflicts } = reconcileWorkEdit(edit, latest);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(next.draft.depends_on_work_item_ids, ['c', 'e', 'd']);
});

test('reapplying edits cannot accept a changed scope or reopen a cancelled item', () => {
  const accepted = editing({ status: 'verified', title: 'Keep this' });
  const changed = { ...item, target_outcome: 'Bidirectional' };
  assert.equal(reconcileWorkEdit(accepted, changed).next.draft.status, 'ready');
  const cancelled = { ...item, status: 'cancelled' };
  for (const status of ['in_progress', 'verified', 'blocked']) {
    const { next } = reconcileWorkEdit(editing({ status, blocked_reason: 'Stop', title: 'Keep this' }), cancelled);
    assert.equal(next.draft.status, 'cancelled');
    assert.equal(next.draft.blocked_reason, '');
    assert.equal(next.draft.title, 'Keep this');
  }
});

test('a blocker and its reason are resolved as one change when someone unblocks the item', () => {
  const initial = { ...item, status: 'blocked', blocked_reason: 'Waiting for review' };
  const edit = editing({ blocked_reason: 'Waiting for logs' }, initial);
  const { next, conflicts } = reconcileWorkEdit(edit, item);
  assert.deepEqual(conflicts, ['status']);
  assert.equal(next.draft.status, 'blocked');
  assert.equal(next.draft.blocked_reason, 'Waiting for logs');
  assert.equal(hasEdits(reconcileWorkEdit(edit, item, ['status']).next), false);
  const other = { ...initial, blocked_reason: 'Testing' };
  assert.deepEqual(reconcileWorkEdit(edit, other).conflicts, ['blocked_reason']);
  assert.equal(hasEdits(reconcileWorkEdit(edit, other, ['blocked_reason']).next), false);
});
