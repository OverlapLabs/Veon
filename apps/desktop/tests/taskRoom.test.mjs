import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveTaskRoom } from '../src/utils/taskRoom.ts';

const task = { id: 't', project_id: 'p', status: 'ready', task_room_id: 'r' };
const saved = { room: { id: 'r', project_id: 'p', work_item_id: 't' } };

test('opening reuses a confirmed task room and only reads it back after a lost response', async () => {
  const reads = [];
  const read = async id => { reads.push(id); return saved; };
  assert.equal((await resolveTaskRoom(task, saved, read)).snapshot, saved);
  assert.deepEqual(reads, []);
  assert.equal((await resolveTaskRoom(task, undefined, read)).snapshot, saved);
  assert.deepEqual(reads, ['r']);
});

test('a cancellation, removal, replacement or project change during creation prevents navigation', async () => {
  for (const current of [undefined, { ...task, status: 'cancelled' }, { ...task, task_room_id: null },
    { ...task, task_room_id: 'other' }, { ...task, id: 'foreign' }, { ...task, project_id: 'other' }]) {
    const result = await resolveTaskRoom(current, saved, () => assert.fail('unexpected read'));
    assert.ok(result.error);
    assert.equal(result.snapshot, undefined);
  }
});

test('recovery distinguishes no binding, missing access and an inconsistent room', async () => {
  const empty = await resolveTaskRoom({ ...task, task_room_id: null }, undefined, () => assert.fail('unexpected read'));
  assert.match(empty.error, /尚未创建/);
  const unknown = await resolveTaskRoom(task, undefined, async () => { throw Error('offline'); });
  assert.match(unknown.error, /已关联/);
  const changed = await resolveTaskRoom(task, undefined, async () => ({ room: { ...saved.room, work_item_id: null } }));
  assert.match(changed.error, /已变化/);
});
