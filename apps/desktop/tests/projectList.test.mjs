import test from 'node:test';
import assert from 'node:assert/strict';
import { newestProject, refreshProjectRows, updateProjectRow } from '../src/utils/projectList.ts';

const project = (id, fraction = '000001') => ({ id, updated_at: `2026-11-08T12:00:00.${fraction}Z` });

test('reading a project keeps the row in place and ignores older writes', () => {
  const first = project('a');
  const saved = project('b', '000004092');
  assert.deepEqual(updateProjectRow([first, project('b')], saved), [first, saved]);
  assert.deepEqual(updateProjectRow([first, saved], project('b')), [first, saved]);
  const reload = project('b', '000004');
  assert.equal(newestProject(saved, reload), reload);
});

test('late lists retain a new project and fresh edits without reviving removed memberships', () => {
  const old = project('a');
  const removed = project('b');
  const saved = project('a', '000005');
  const created = project('c');
  const added = project('d');
  assert.deepEqual(refreshProjectRows([old, removed], [created, saved, removed], [old, added]),
    [created, saved, added]);
});
