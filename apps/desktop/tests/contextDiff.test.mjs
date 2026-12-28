import assert from 'node:assert/strict';
import test from 'node:test';
import { computeContextDiff } from '../src/utils/contextDiff.ts';

const basePacket = {
  id: 'ctx-1',
  room_id: 'room-1',
  participant_id: 'p-1',
  version: 1,
  goal: '对齐分页接口',
  summary: '游标分页初版完成',
  findings: ['已建组合索引', 'Redis 缓存待检查'],
  contracts: ['GET /feed -> { next_cursor }'],
  rejected_options: ['Offset 分页 — 插入重复'],
  open_questions: ['末页返回 null 吗？'],
  assumptions: ['单页上限 100'],
  files: ['src/feed.rs'],
  tool_name: 'codex',
  branch_name: 'feat/cursor',
  repo_identifier: 'org/veon',
  head_commit: 'abc1234',
  dirty_files: [],
  local_session_ref: 'thr-1',
  source_session_updated_at: '2026-12-28T01:00:00Z',
  last_handoff_at: null,
  test_status: 'pass',
  build_status: 'green',
  captured_at: '2026-12-28T01:00:00Z',
  approved_at: '2026-12-28T01:00:00Z',
};

test('computeContextDiff reports no changes when fields match', () => {
  const diff = computeContextDiff(basePacket, {
    goal: '对齐分页接口',
    summary: '游标分页初版完成',
    findings: ['已建组合索引', 'Redis 缓存待检查'],
    contracts: ['GET /feed -> { next_cursor }'],
    rejected_options: ['Offset 分页 — 插入重复'],
    open_questions: ['末页返回 null 吗？'],
    assumptions: ['单页上限 100'],
    files: ['src/feed.rs'],
    branch_name: 'feat/cursor',
    head_commit: 'abc1234',
    test_status: 'pass',
    build_status: 'green',
  });
  assert.equal(diff.hasChanges, false);
  assert.equal(diff.scalarChanges.length, 0);
  assert.equal(diff.listChanges.length, 0);
});

test('computeContextDiff tracks scalar and list additions and removals cleanly', () => {
  const diff = computeContextDiff(basePacket, {
    goal: '对齐分页接口',
    summary: '已完成游标分页并解决缓存一致性',
    findings: ['已建组合索引', '已通过缓存一致性压测'],
    contracts: ['GET /feed -> { next_cursor }'],
    rejected_options: ['Offset 分页 — 插入重复', '客户端去重 — 掩盖服务端重复'],
    open_questions: [],
    assumptions: ['单页上限 100'],
    files: ['src/feed.rs', 'src/cache.rs'],
    branch_name: 'feat/cursor',
    head_commit: 'def5678',
    test_status: 'pass',
    build_status: 'green',
  });
  assert.equal(diff.hasChanges, true);
  assert.deepEqual(
    diff.scalarChanges.map((c) => c.field),
    ['summary', 'head_commit'],
  );
  assert.deepEqual(
    diff.listChanges.map((c) => ({ field: c.field, added: c.added, removed: c.removed })),
    [
      { field: 'findings', added: ['已通过缓存一致性压测'], removed: ['Redis 缓存待检查'] },
      { field: 'rejected_options', added: ['客户端去重 — 掩盖服务端重复'], removed: [] },
      { field: 'open_questions', added: [], removed: ['末页返回 null 吗？'] },
      { field: 'files', added: ['src/cache.rs'], removed: [] },
    ],
  );
});
