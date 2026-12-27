import assert from 'node:assert/strict';
import test from 'node:test';
import { handoffInstruction } from '../src/utils/handoff.ts';

const agent = { id: 'codex', display_name: 'Codex', room_id: 'r' };
const decision = {
  room_id: 'r', id: 'd2', version: 2, supersedes_decision_id: 'd1', status: 'confirmed',
  content: '游标分页', acks: [{ participant_id: 'codex' }, { participant_id: 'claude' }],
  rejected_options: [{ option: 'offset', reason: '并发插入会重复' }],
  agent_actions: [
    { participant_id: 'codex', title: '实现接口', target_modules: ['api'], boundary: '保持兼容' },
    { participant_id: 'claude', title: '适配列表', target_modules: ['ui'], expected_output: '消息组件' },
    { participant_id: null, title: '同步契约', target_modules: [] },
  ],
};
test('a file-free handoff carries the contract and only the recipient’s instructions', () => {
  const text = handoffInstruction(decision, agent);
  for (const value of ['v2', 'd2', 'd1', '游标分页', 'offset', '并发插入会重复', '实现接口',
    '保持兼容', '同步契约', '请勿修改其他成员负责的 ui']) assert.ok(text.includes(value));
  assert.doesNotMatch(text, /适配列表|消息组件|current\.md/);
});
test('retired revisions, unrelated rooms and non-recipients cannot be handed off', () => {
  assert.throws(() => handoffInstruction({ ...decision, status: 'superseded' }, agent));
  assert.throws(() => handoffInstruction(decision, { ...agent, room_id: 'another' }));
  assert.throws(() => handoffInstruction(decision, { ...agent, id: 'another' }));
});
