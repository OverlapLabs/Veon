import assert from 'node:assert/strict';
import test from 'node:test';
import { groupedRoomTitle, nextRoomId } from '../src/utils/roomList.ts';

const project = 'Veon · Desktop';
const task = { project_id: 'p', work_item_id: 't', title: 'Veon · Desktop · 分页 · 验收' };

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
