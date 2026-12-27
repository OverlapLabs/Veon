import assert from 'node:assert/strict';
import test from 'node:test';
import { roomLinkReview, roomUnlinkReview, sharedDecisions } from '../src/utils/roomLinkReview.ts';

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
