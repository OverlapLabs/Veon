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

test('per-assignment roadmap generation allows incremental creation after partial apply and respects track_in_roadmap', () => {
  const withAssignments = {
    ...decision,
    id: 'dec-3-tasks',
    title: '分页协议',
    agent_actions: [
      {
        id: 'asg-1',
        participant_id: 'p1',
        owner_user_id: 'u1',
        title: '后端接口分页',
        target_modules: ['api/feed.rs'],
        expected_output: '支持 next_cursor',
        boundary: '仅后端',
        track_in_roadmap: true,
      },
      {
        id: 'asg-2',
        participant_id: 'p2',
        owner_user_id: 'u2',
        title: '前端列表滚动',
        target_modules: ['src/Feed.tsx'],
        expected_output: '适配 next_cursor',
        boundary: null,
        track_in_roadmap: true,
      },
      {
        id: 'asg-3',
        participant_id: null,
        owner_user_id: 'u3',
        title: '同步更新文档',
        target_modules: [],
        expected_output: '更新 README',
        boundary: null,
        track_in_roadmap: false,
      },
    ],
  };

  // Initial generation splits into 2 tracked work items (skips track_in_roadmap: false).
  const initialOps = generate(withAssignments, []);
  assert.equal(initialOps.length, 2);
  assert.equal(initialOps[0].CreateWorkItem.source_assignment_id, 'asg-1');
  assert.equal(initialOps[1].CreateWorkItem.source_assignment_id, 'asg-2');
  assert.deepEqual(initialOps[1].CreateWorkItem.depends_on_work_item_ids, [initialOps[0].CreateWorkItem.id]);

  // Applying only the first assignment still allows generating the remaining assignment on re-run!
  const remainingOps = generate(withAssignments, [initialOps[0].CreateWorkItem]);
  assert.equal(remainingOps.length, 1);
  assert.equal(remainingOps[0].CreateWorkItem.source_assignment_id, 'asg-2');
  assert.deepEqual(remainingOps[0].CreateWorkItem.depends_on_work_item_ids, [initialOps[0].CreateWorkItem.id]);

  // After both are applied, re-running yields no duplicates.
  assert.deepEqual(generate(withAssignments, [initialOps[0].CreateWorkItem, remainingOps[0].CreateWorkItem]), []);
});
