import assert from 'node:assert/strict';
import test from 'node:test';
import {
  groupSessionsByAgentAndWorkspace, isInternalVeonSession, localSessionBindings,
  safeSessionGoalFallback, sessionDisplayTitle, sessionKey, suggestAgentMentionName,
} from '../src/utils/sessionTree.ts';

const session = {
  adapter_kind: 'codex', session_id: 'thread-1234', workspace_path: '/work/Veon',
  name: '优化分页接口', title: 'First prompt', preview: 'Private prompt', updated_at: '2026-12-02',
};

test('the picker, search and editable alias use the complete native name', () => {
  const named = { ...session, name: '  改进工作流  和会话选择以适配新版本的界面设计和任务分配  ' };
  const expected = '改进工作流 和会话选择以适配新版本的界面设计和任务分配';
  assert.equal(sessionDisplayTitle(named), expected);
  assert.equal(suggestAgentMentionName(named, new Set()), expected);
  assert.equal(groupSessionsByAgentAndWorkspace([named], { query: '界面设计' })[0].totalCount, 1);
  assert.equal(isInternalVeonSession({ ...named, title: '[Veon Group Alignment] Test' }), true);
  assert.equal(isInternalVeonSession({ ...named, title: '[Veon L0 Summary]' }), true);
  assert.equal(isInternalVeonSession({ ...named, title: '', preview: '[Veon L0 Summary] prompt' }), true);
  assert.equal(isInternalVeonSession({ ...named, title: '', preview: '' }), false);
});

test('IDs and prompt excerpts do not become public aliases', () => {
  const hidden = { ...session, name: null, title: session.session_id, preview: '' };
  assert.equal(sessionDisplayTitle(hidden), 'Codex·Veon');
  assert.equal(suggestAgentMentionName(hidden, new Set()), 'Codex·Veon');
  const claude = { ...hidden, adapter_kind: 'claude_code', title: 'Claude Code · thread-1234', workspace_path: null };
  assert.equal(sessionDisplayTitle(claude), 'Claude Code·未命名会话');
  assert.equal(suggestAgentMentionName(claude, new Set()), 'Claude Code·未命名会话');
  for (const name of [null, undefined, session.session_id]) {
    const local = { ...session, title: 'Private...', name };
    assert.equal(suggestAgentMentionName(local, new Set()), 'Codex·Veon');
  }
});

test('name collisions use readable suffixes without changing the binding', () => {
  const named = { ...session, name: 'Veon API' };
  assert.equal(suggestAgentMentionName(named, new Set(['veon api', 'veon api#2'])), 'Veon API#3');
  assert.equal(sessionKey(named), sessionKey(session));
  assert.notEqual(sessionKey(named), sessionKey({ ...named, session_id: 'thread-5678' }));
});

test('a matching label or bare ID on another device, owner or adapter does not select a session', () => {
  const p = { id: 'p1', kind: 'agent', status: 'live', device_id: 'local', owner_user_id: 'me',
    adapter_kind: 'codex', local_session_ref: session.session_id, display_name: '手动改名' };
  const participants = [p, { ...p, id: 'p2', owner_user_id: 'other' }, { ...p, id: 'p3', device_id: 'remote' },
    { ...p, id: 'p4', status: 'detached' }, { ...p, id: 'p5', adapter_kind: 'claude_code' },
    { ...p, id: 'p6', display_name: session.name, local_session_ref: 'other' }];
  const bindings = localSessionBindings(participants, [session], 'me', 'local');
  assert.deepEqual([...bindings.entries()], [['p1', session]]);
});

test('safeSessionGoalFallback never leaks raw private preview text', () => {
  const withSecretPreview = {
    ...session,
    name: null,
    title: 'Private...',
    preview: 'Private prompt containing sk-proj-secret12345678901234567890',
  };
  assert.equal(safeSessionGoalFallback(withSecretPreview), 'Codex·Veon');
  assert.equal(safeSessionGoalFallback({ ...withSecretPreview, title: '' }), 'Codex·Veon');
  assert.equal(safeSessionGoalFallback(session), '优化分页接口');
});
