import assert from 'node:assert/strict';
import test from 'node:test';
import { browserRoadmapPatch, reviewOperations, selectionIssue, submittedOperation } from '../src/utils/roadmapPatch.ts';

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
  const create = { CreateWorkItem: { id: 'w', title: '接口', target_outcome: '分页', milestone_id: 'm', depends_on_work_item_ids: ['dep'] } };
  const milestone = { CreateMilestone: { id: 'm', title: 'API', target_outcome: '分页' } };
  const update = { MarkBlocked: { work_item_id: 'w' } };
  assert.match(selectionIssue(project, [create]), /里程碑/);
  assert.match(selectionIssue(project, [milestone, create]), /前置/);
  assert.match(selectionIssue(project, [update]), /修改/);
  project.work_items.push({ id: 'dep' });
  assert.equal(selectionIssue(project, [milestone, create, update]), null);
  assert.equal(selectionIssue(project, []), null);
});

test('skipping a confirmed revision updates the original task instead of creating a duplicate', () => {
  const item = generate(decision, [])[0].CreateWorkItem;
  const v2 = { ...decision, id: 'v2', supersedes_decision_id: 'v1' };
  const v3 = { ...decision, id: 'v3', supersedes_decision_id: 'v2' };
  const { operations } = browserRoadmapPatch({ decision: v3, project_snapshot: {
    project: { id: 'feed' }, decisions: [v2], work_items: [item], milestones: [],
  } });
  assert.equal(operations.length, 1);
  assert.equal(operations[0].UpdateWorkItemScope.work_item_id, item.id);
});

test('a focused review selects only the requested scope and cannot substitute unrelated changes', () => {
  const scope = (work_item_id) => ({ UpdateWorkItemScope: { work_item_id } });
  const operations = [scope('api'), scope('ui')];
  const entries = reviewOperations(operations, 'ui');
  assert.deepEqual(entries.map((entry) => entry.included), [true, false]);
  assert.equal(entries[0].op, operations[1]);
  assert.deepEqual(reviewOperations(operations).map((e) => e.op), operations);
  assert.ok(reviewOperations(operations).every((e) => e.included));
  assert.deepEqual(reviewOperations(operations, 'missing'), []);
  assert.deepEqual(reviewOperations([...operations, scope('ui')], 'ui'), []);
  assert.deepEqual(reviewOperations([{ MarkBlocked: { work_item_id: 'ui' } }], 'ui'), []);
});

test('submitting trims only the reviewed copy without eating spaces or blank lines while typing', () => {
  for (const kind of ['CreateWorkItem', 'UpdateWorkItemScope']) {
    const raw = { [kind]: { title: ' API ', target_outcome: ' 分页 ', acceptance_criteria: ['  a b ', '', '  ', ' 测试 ', ''] } };
    const copy = structuredClone(raw);
    const submitted = submittedOperation(raw);
    assert.deepEqual(submitted[kind].acceptance_criteria, ['a b', '测试']);
    assert.equal(submitted[kind].target_outcome, '分页');
    assert.deepEqual(raw, copy);
  }
});

test('blank titles and outcomes block application only on selected operations', () => {
  const project = { work_items: [{ id: 'w' }], milestones: [] };
  const check = (op) => selectionIssue(project, [op]);
  assert.match(check({ UpdateWorkItemScope: { work_item_id: 'w', target_outcome: '  ' } }), /可验收目标/);
  assert.match(check({ CreateWorkItem: { title: ' ' } }), /工单标题/);
  assert.match(check({ CreateMilestone: { title: 'API', target_outcome: '' } }), /里程碑目标/);
  assert.match(check({ CreateMilestone: { title: '' } }), /里程碑标题/);
  assert.equal(selectionIssue(project, []), null);
});
