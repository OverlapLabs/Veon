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

test('a revision review follows each linked contract to the right room and deduplicates old links', () => {
  const first = { id: '1', room_id: 'r', version: 1, title: 'API', status: 'superseded' };
  const second = { ...first, id: '2', supersedes_decision_id: '1', version: 2 };
  const latest = { ...second, id: '3', supersedes_decision_id: '2', version: 3, status: 'confirmed' };
  const other = { ...latest, id: 'other', room_id: 'z' };
  const draft = { ...latest, id: 'draft', status: 'draft' };
  const item = { ...task('A', 'verified'), linked_decision_ids: ['2', '1', 'unresolved'] };
  const retired = { ...first, id: 'unresolved' };
  const project = { decisions: [first, other, draft, latest, second, retired], work_items: [item] };
  assert.deepEqual(projectQueue(project)[0].revisions, [
    { linkedId: '2', linked: second, latest },
    { linkedId: 'unresolved', linked: retired, latest: undefined },
  ]);
  project.decisions.push({ ...latest, id: 'ambiguous' });
  assert.equal(projectQueue(project)[0].revisions[0].latest, undefined);
  item.status = 'cancelled';
  assert.equal(projectQueue(project)[0].revision, false);
});

test('a missing old record never exposes a draft or guesses between conflicting replacements', () => {
  const item = { ...task('A', 'ready'), linked_decision_ids: ['old'] };
  const next = { id: 'next', status: 'confirmed', supersedes_decision_id: 'old' };
  const project = { decisions: [{ ...next, status: 'draft' }], work_items: [item] };
  assert.equal(projectQueue(project)[0].revision, false);
  project.decisions.push(next);
  assert.equal(projectQueue(project)[0].revisions[0].latest, next);
  project.decisions.push({ ...next, id: 'other' });
  assert.equal(projectQueue(project)[0].revisions[0].latest, undefined);
});
