import assert from 'node:assert/strict';
import test from 'node:test';
import { browserRoadmapPatch, selectionIssue } from '../src/utils/roadmapPatch.ts';

const decision = {
  id: 'v1', content: 'Return cursor',
  author_user_id: '00000000-0000-0000-0000-000000000000',
};
const generate = (source, items) => browserRoadmapPatch({
  decision: source, project_snapshot: { project: { id: 'feed' }, work_items: items, milestones: [] },
}).operations;

test('a shared contract suggests an unassigned item exactly once', () => {
  const [op] = generate(decision, []);
  assert.equal(op.CreateWorkItem.owner_user_id, null);
  assert.deepEqual(generate(decision, [op.CreateWorkItem]), []);
});

test('partial revision updates keep individual goals and skip already updated or cancelled work', () => {
  const [op] = generate(decision, []);
  const item = { ...op.CreateWorkItem, target_outcome: 'Preserve reading position' };
  const revised = { ...decision, id: 'v2', supersedes_decision_id: 'v1' };
  assert.deepEqual(generate(revised, [
    item, { ...item, id: 'cancelled', status: 'cancelled' },
    { ...item, id: 'accepted', linked_decision_ids: ['v2'] },
  ]), [{ UpdateWorkItemScope: {
    work_item_id: item.id, target_outcome: item.target_outcome, acceptance_criteria: item.acceptance_criteria,
  } }]);
});

test('partial changes need the selected milestone, target and prerequisite items', () => {
  const project = { milestones: [], work_items: [] };
  const create = { CreateWorkItem: { id: 'w', title: '接口', milestone_id: 'm', depends_on_work_item_ids: ['dep'] } };
  const milestone = { CreateMilestone: { id: 'm' } };
  const update = { MarkBlocked: { work_item_id: 'w' } };
  assert.match(selectionIssue(project, [create]), /里程碑/);
  assert.match(selectionIssue(project, [milestone, create]), /前置/);
  assert.match(selectionIssue(project, [update]), /修改/);
  project.work_items.push({ id: 'dep' });
  assert.equal(selectionIssue(project, [milestone, create, update]), null);
  assert.equal(selectionIssue(project, []), null);
});
