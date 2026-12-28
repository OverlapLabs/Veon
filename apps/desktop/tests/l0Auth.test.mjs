import assert from 'node:assert/strict';
import test from 'node:test';

import {
  filterExcludedPaths,
  mergeBackgroundL0Draft,
  scopedStaleness,
  toggleExcludedFile,
} from '../src/utils/l0Auth.ts';

function baseContext(overrides = {}) {
  return {
    id: 'ctx-1',
    room_id: 'room-1',
    participant_id: 'agent-1',
    version: 1,
    summary: 'Human edited summary',
    goal: 'Human edited goal',
    findings: ['Verified cursor issue'],
    contracts: [],
    rejected_options: [],
    open_questions: [],
    assumptions: [],
    files: ['src/public.ts'],
    tool_name: 'codex',
    branch_name: 'main',
    repo_identifier: 'org/repo',
    head_commit: 'abc1234',
    dirty_files: ['src/public.ts'],
    local_session_ref: 'sess-codex-1',
    source_session_updated_at: '2026-12-28T01:00:00Z',
    last_handoff_at: null,
    test_status: null,
    build_status: null,
    captured_at: '2026-12-28T01:00:00Z',
    approved_at: '2026-12-28T01:00:00Z',
    ...overrides,
  };
}

function smartDraft(overrides = {}) {
  return {
    session_id: 'sess-codex-1',
    summary: 'Background AI summary',
    goal: 'Background AI goal',
    findings: ['AI finding 1', 'AI finding 2'],
    contracts: ['GET /feed returns next_cursor'],
    rejected_options: ['Offset pagination'],
    open_questions: ['Should last page return null?'],
    assumptions: ['Limit <= 100'],
    files: ['src/public.ts', 'src/secret-notes.ts', 'src/new-file.ts'],
    tool_name: 'codex',
    branch_name: 'main',
    repo_identifier: 'org/repo',
    head_commit: 'abc1234',
    dirty_files: ['./src/secret-notes.ts', 'src/public.ts'],
    source_session_updated_at: '2026-12-28T01:05:00Z',
    redactions: [],
    ...overrides,
  };
}

test('excluded files are stripped from both files and dirty_files across background updates', () => {
  const excluded = toggleExcludedFile([], 'src/secret-notes.ts', false);
  assert.deepEqual(
    filterExcludedPaths(['./src/secret-notes.ts', 'src/public.ts'], excluded),
    ['src/public.ts'],
  );

  const merged = mergeBackgroundL0Draft(
    baseContext(),
    smartDraft(),
    { excludedFiles: excluded, editedFields: [], autoAddFiles: true },
    'sess-codex-1',
  );
  assert.deepEqual(merged.request.files, ['src/public.ts', 'src/new-file.ts']);
  assert.deepEqual(merged.request.dirty_files, ['src/public.ts']);
  assert.deepEqual(merged.skippedExcludedFiles, ['src/secret-notes.ts']);
  assert.equal(merged.request.local_session_ref, 'sess-codex-1');
});

test('human-edited summary and restricted file scope survive background smart L0 merge', () => {
  const merged = mergeBackgroundL0Draft(
    baseContext(),
    smartDraft(),
    {
      excludedFiles: ['src/secret-notes.ts'],
      editedFields: ['summary', 'goal', 'files'],
      autoAddFiles: false,
    },
    'sess-codex-1',
  );
  assert.equal(merged.request.summary, 'Human edited summary');
  assert.equal(merged.request.goal, 'Human edited goal');
  assert.deepEqual(merged.request.files, ['src/public.ts']);
  assert.deepEqual(merged.skippedNewFiles, ['src/new-file.ts']);
  assert.deepEqual(merged.request.contracts, ['GET /feed returns next_cursor']);
  assert.deepEqual(merged.preservedEditedFields, ['goal', 'summary', 'files']);
});

test('restricting new paths covers dirty-only discoveries and staleness comparisons', () => {
  const base = baseContext({ dirty_files: ['src/public.ts', 'known.ts'] });
  const policy = { autoAddFiles: false, editedFields: [], excludedFiles: ['hidden.ts'] };
  const dirty = ['src/public.ts', './known.ts', 'hidden.ts', 'new.ts'];
  const merged = mergeBackgroundL0Draft(base, smartDraft({ files: ['new.ts'], dirty_files: dirty }), policy, 's');
  assert.deepEqual(merged.request.dirty_files, ['src/public.ts', './known.ts']);
  assert.deepEqual(merged.skippedNewFiles, ['new.ts']);
  assert.equal(merged.request.expected_version, base.version);
  const report = { head_changed: false, current_dirty_files: dirty, reason: 'code_changed' };
  assert.equal(scopedStaleness(base, report, policy).is_stale, false);
  assert.equal(scopedStaleness(base, { ...report, reason: 'code_and_session_changed' }, policy).reason, 'session_progressed');
  assert.equal(scopedStaleness(base, { ...report, current_dirty_files: [] }, policy).is_stale, true);
});
