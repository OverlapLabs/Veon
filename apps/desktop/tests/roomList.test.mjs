import assert from 'node:assert/strict';
import test from 'node:test';
import { groupedRoomTitle, nextRoomId, refreshRoomRows } from '../src/utils/roomList.ts';

const project = 'Veon · Desktop';
const task = { project_id: 'p', work_item_id: 't', title: 'Veon · Desktop · 分页 · 验收' };

const room = (id, fraction, extra) => ({
  id, title: '同名群', updated_at: `2026-12-27T00:00:00.${fraction}Z`, ...extra,
});

test('a slow list keeps new and joined rooms by ID and drops inaccessible memberships', () => {
  const existing = room('old', '001');
  const revoked = room('removed', '002');
  const created = room('new', '003');
  const joined = room('joined', '004');
  const before = [revoked, existing];
  assert.deepEqual(refreshRoomRows(before, [joined, created, ...before], [created, existing]),
    [joined, created, existing]);
  assert.deepEqual(refreshRoomRows(before, before, []), []);
});

test('activity, archives and task moves made during loading survive an older list', () => {
  const before = [room('moved', '000123'), room('archived', '001'), room('message', '002')];
  const moved = room('moved', '000123999', { project_id: 'next', work_item_id: 'new' });
  const archived = { ...before[1], state: 'archived' };
  const message = room('message', '003');
  const current = [moved, archived, message];
  assert.deepEqual(refreshRoomRows(before, current, before), [message, archived, moved]);
  const newer = room('moved', '000124', { project_id: 'later' });
  assert.deepEqual(refreshRoomRows(before, current, [newer]), [newer]);
  assert.deepEqual(refreshRoomRows(current, current, before), before);
});

test('a grouped task shows its distinct name without renaming the room', () => {
  assert.equal(groupedRoomTitle(task, project), '分页 · 验收');
  assert.equal(task.title, 'Veon · Desktop · 分页 · 验收');
});

test('unbound rooms and rooms without a visible matching project keep their full name', () => {
  for (const entry of [{ ...task, project_id: null }, { ...task, work_item_id: null },
    { ...task, title: 'Veon · Desktop · ' }, { ...task, title: 'Veon · Desktop 进展' }]) {
    assert.equal(groupedRoomTitle(entry, project), entry.title);
  }
  for (const name of [null, undefined, '', 'Other']) {
    assert.equal(groupedRoomTitle(task, name), task.title);
  }
});

test('keyboard navigation follows the selected room through reordering and wraps at both ends', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(id => ({ id, title: 'Discussion' }));
  const selected = nextRoomId([a, b, c], 'a', 1);
  assert.equal(selected, 'b');
  assert.equal(nextRoomId([c, a, b], selected, 1), 'c');
  assert.equal(nextRoomId([c, a, b], selected, -1), 'a');
  assert.equal(nextRoomId([c, a, b], 'c', -1), 'b');
  assert.equal(nextRoomId([a, c], selected, -1), 'c');
  assert.equal(nextRoomId([a, c], null, 1), 'a');
  assert.equal(nextRoomId([], selected, 1), null);
});
