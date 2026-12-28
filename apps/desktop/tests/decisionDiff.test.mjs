import assert from 'node:assert/strict';
import test from 'node:test';
import { computeDecisionRevisionDiff } from '../src/utils/decisionDiff.ts';

function makeDecision(overrides = {}) {
  return {
    version: 1,
    title: '分页约定',
    content: '采用 cursor 分页。',
    decision_kind: 'api_contract',
    rejected_options: [{ option: 'offset 分页', reason: '深页漂移' }],
    referenced_files: ['api/feed.rs'],
    agent_actions: [
      {
        id: 'act-backend',
        participant_id: 'agent-be',
        owner_user_id: 'user-a',
        title: '实现后端游标分页',
        target_modules: ['api/feed.rs'],
        expected_output: '支持 next_cursor',
        boundary: '仅改 feed 接口',
        track_in_roadmap: true,
      },
      {
        id: 'act-frontend',
        participant_id: 'agent-fe',
        owner_user_id: 'user-b',
        title: '前端适配游标分页',
        target_modules: ['src/Feed.tsx'],
        expected_output: '滚动加载下一页',
        boundary: null,
        track_in_roadmap: true,
      },
    ],
    ...overrides,
  };
}

test('returns hasChanges=false when two revisions are identical', () => {
  const prev = makeDecision({ version: 1 });
  const curr = makeDecision({ version: 2 });
  const diff = computeDecisionRevisionDiff(prev, curr);
  assert.equal(diff.hasChanges, false);
  assert.equal(diff.addedActions.length, 0);
  assert.equal(diff.removedActions.length, 0);
  assert.equal(diff.changedActions.length, 0);
});

test('tracks renamed assignment by stable id and detects added/removed assignments', () => {
  const prev = makeDecision({ version: 1 });
  const curr = makeDecision({
    version: 2,
    content: '采用 cursor 分页，末页返回 null。',
    referenced_files: ['api/feed.rs', 'src/Feed.tsx'],
    agent_actions: [
      {
        id: 'act-backend',
        participant_id: 'agent-be',
        owner_user_id: 'user-a',
        title: '实现后端游标分页（含末页 null）',
        target_modules: ['api/feed.rs'],
        expected_output: '支持 next_cursor，末页返回 null',
        boundary: '仅改 feed 接口',
        track_in_roadmap: false,
      },
      {
        id: 'act-qa',
        participant_id: null,
        owner_user_id: 'user-c',
        title: '补充兼容性测试',
        target_modules: ['tests/feed.test.ts'],
        expected_output: '覆盖空列表和末页边界',
        boundary: null,
        track_in_roadmap: true,
      },
    ],
  });

  const diff = computeDecisionRevisionDiff(prev, curr);
  assert.equal(diff.hasChanges, true);
  assert.ok(diff.contentChanged);
  assert.deepEqual(diff.addedFiles, ['src/Feed.tsx']);
  assert.equal(diff.addedActions.length, 1);
  assert.equal(diff.addedActions[0].id, 'act-qa');
  assert.equal(diff.removedActions.length, 1);
  assert.equal(diff.removedActions[0].id, 'act-frontend');
  assert.equal(diff.changedActions.length, 1);
  assert.deepEqual(diff.changedActions[0].changedFields, ['任务标题', '预期产出', '路线图跟踪']);
});
