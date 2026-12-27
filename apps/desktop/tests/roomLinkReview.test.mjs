import assert from 'node:assert/strict';
import test from 'node:test';
import { needsLinkReview, roomLinkReview, roomUnlinkReview, sharedDecisions } from '../src/utils/roomLinkReview.ts';

const room = { id: 'r', title: 'Design', project_id: 'p', work_item_id: 'item' };
const decision = { room_id: 'r', id: 'v2', status: 'confirmed', content: 'contract', referenced_files: ['private'] };

test('review includes published versions of this room, omitting drafts and unpublished replacements', () => {
  const previous = { ...decision, id: 'v1', status: 'superseded', confirmed_at: '2026-01-01' };
  const records = sharedDecisions(room.id, [
    previous, decision, { ...decision, id: 'draft', status: 'draft' },
    { ...previous, id: 'withdrawn-draft', confirmed_at: null },
    { ...decision, id: 'foreign', room_id: 'other' },
  ]);
  assert.deepEqual(records, [previous, decision]);
  const expected = roomLinkReview({ room }, records);
  assert.deepEqual(expected, {
    project_id: 'p', work_item_id: 'item', target_room_id: null, published_decision_ids: ['v1', 'v2'],
  });
  assert.doesNotMatch(JSON.stringify(expected), /private|contract/);
});

test('empty publication lists and project-only links have explicit preconditions', () => {
  const standalone = { ...room, project_id: null, work_item_id: null };
  assert.deepEqual(roomLinkReview({ room: standalone }, []), {
    project_id: null, work_item_id: null, target_room_id: null, published_decision_ids: [],
  });
  assert.deepEqual(roomUnlinkReview(room), { expected_room_id: 'r', expected_work_item_id: 'item' });
  assert.deepEqual(roomUnlinkReview({ ...room, work_item_id: null }), { expected_room_id: 'r' });
});

const toProject = { id: 'p', name: 'Platform' };
const toTask = {
  id: 'next', title: 'Client', task_room_id: null, depends_on_work_item_ids: [], linked_decision_ids: [],
};

test('only a free room in the same project can join an empty task without a second confirmation', () => {
  const free = { ...room, work_item_id: null };
  const plan = { room: free, toProject, toTask };
  assert.equal(needsLinkReview(plan), false);
  assert.equal(needsLinkReview({ room: free }), true);
  assert.equal(needsLinkReview({ room, toProject }), true);
  assert.equal(needsLinkReview({ ...plan, room }), true);
  for (const project_id of [null, 'elsewhere']) {
    assert.equal(needsLinkReview({ ...plan, room: { ...free, project_id } }), true);
  }
  for (const change of [{ task_room_id: 'old' }, { depends_on_work_item_ids: ['api'] }, { linked_decision_ids: ['v1'] }]) {
    assert.equal(needsLinkReview({ ...plan, toTask: { ...toTask, ...change } }), true);
  }
});

test('a replacement guards both ends, while a move to a project alone has no target task', () => {
  const plan = { room, toProject, toTask: { ...toTask, task_room_id: 'old' } };
  assert.deepEqual(roomLinkReview(plan), { project_id: 'p', work_item_id: 'item', target_room_id: 'old' });
  assert.deepEqual(roomLinkReview({ room, toProject }), {
    project_id: 'p', work_item_id: 'item', target_room_id: null,
  });
  assert.deepEqual(roomLinkReview(plan, [decision]).published_decision_ids, ['v2']);
});
