import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canSubmitInviteItems,
  l0SummarySourceBadge,
  splitNonEmptyLines,
} from '../src/utils/l0Draft.ts';

test('l0SummarySourceBadge distinguishes agent summary, cached summary, and quick draft', () => {
  assert.deepEqual(l0SummarySourceBadge('agent_self_summary'), {
    label: 'Agent 已总结',
    tone: 'blue',
  });
  assert.deepEqual(l0SummarySourceBadge('cached_agent_summary'), {
    label: '已命中缓存',
    tone: 'green',
  });
  assert.deepEqual(l0SummarySourceBadge('rule_based'), {
    label: '快速摘要',
    tone: 'neutral',
  });
  assert.deepEqual(l0SummarySourceBadge(undefined), {
    label: '快速摘要',
    tone: 'neutral',
  });
});

test('canSubmitInviteItems blocks loading, failed, and incomplete drafts', () => {
  assert.equal(canSubmitInviteItems([]), false);
  assert.equal(
    canSubmitInviteItems([{ extractStatus: 'loading', goal: 'G', summary: 'S' }]),
    false,
  );
  assert.equal(
    canSubmitInviteItems([{ extractStatus: 'error', goal: 'G', summary: 'S' }]),
    false,
  );
  assert.equal(
    canSubmitInviteItems([{ extractStatus: 'ready', goal: 'G', summary: '   ' }]),
    false,
  );
  assert.equal(
    canSubmitInviteItems([
      { extractStatus: 'ready', goal: 'Align pagination', summary: 'Cursor API ready' },
    ]),
    true,
  );
});

test('splitNonEmptyLines trims and drops empty lines', () => {
  assert.deepEqual(splitNonEmptyLines('  first \n\n  second  \n'), ['first', 'second']);
});
