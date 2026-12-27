import assert from 'node:assert/strict';
import test from 'node:test';
import { projectQueue } from '../src/utils/projectQueue.ts';

const proof = { verification_status: 'verified', summary: 'passed', kind: 'test', reference: 'run' };
const task = (id, status, ...deps) => ({
  id, title: id, status, depends_on_work_item_ids: deps, verification_evidences: [proof], linked_decision_ids: [],
});

test('only valid acceptance of every prerequisite unlocks dependent work', () => {
  const base = task('API', 'verified');
  const project = { decisions: [], work_items: [task('UI', 'ready', 'SDK'), task('SDK', 'verified', 'API'), base] };
  assert.equal(projectQueue(project)[0].lane, 'ready');
  base.verification_evidences = [];
  assert.deepEqual(projectQueue(project)[0].waiting, ['SDK']);
  base.status = 'cancelled';
  assert.deepEqual(projectQueue(project).map(e => e.lane), ['attention', 'attention', 'cancelled']);
});

test('only unaddressed revisions affect active work', () => {
  const item = task('API', 'verified');
  item.linked_decision_ids.push('v1');
  const project = { decisions: [{ id: 'v2', status: 'confirmed', supersedes_decision_id: 'v1' }], work_items: [item] };
  assert.equal(projectQueue(project)[0].revision, true);
  item.linked_decision_ids.push('v2');
  assert.equal(projectQueue(project)[0].lane, 'verified');
});

test('deadlines use local calendar days and never flag accepted or cancelled work', () => {
  const item = { ...task('A', 'in_progress'), due_date: '2026-02-09', owner_user_id: 'me' };
  const project = { decisions: [], project: { members: [{ user_id: 'me', display_name: 'Li' }] },
    work_items: [item, { ...item, id: 'C', status: 'cancelled' }, { ...item, id: 'V', status: 'verified' }] };
  assert.equal(projectQueue(project, '2026-02-09')[0].lane, 'ongoing');
  const result = projectQueue(project, '2026-02-10');
  assert.equal(result[0].assignee, 'Li');
  assert.deepEqual(result.map(e => e.overdue), [true, false, false]);
});

test('a later revision still alerts work linked to a much older version', () => {
  const item = { ...task('A', 'ready'), linked_decision_ids: ['1'] };
  const project = { decisions: [
    { id: '2', status: 'superseded', supersedes_decision_id: '1' },
    { id: '3', status: 'confirmed', supersedes_decision_id: '2' },
  ], work_items: [item] };
  assert.equal(projectQueue(project)[0].revision, true);
  item.linked_decision_ids.push('3');
  assert.equal(projectQueue(project)[0].revision, false);
});
