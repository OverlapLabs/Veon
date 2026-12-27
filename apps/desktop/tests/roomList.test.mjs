import assert from 'node:assert/strict';
import test from 'node:test';
import { groupedRoomTitle } from '../src/utils/roomList.ts';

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
