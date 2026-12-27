import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryOf, handoffInstruction, handoffTargets, mergeHandoffReceipt } from '../src/utils/handoff.ts';

const agent = { id: 'codex', display_name: 'Codex', room_id: 'r', owner_user_id: 'u', kind: 'agent', status: 'live' };

test('signing and delivery merge independently in either network order', () => {
  const failure = { participant_id: 'codex', status: 'failed', detail: 'veon:no-workspace', updated_at: '1' };
  const adopted = { participant_id: 'codex', status: 'adopted', detail: '本人已采纳', updated_at: '2' };
  const receipt = { status: 'delivered', detail: 'veon:original', updated_at: '3' };
  const latest = { ...adopted, delivery: receipt };
  assert.equal(deliveryOf(adopted), undefined);
  for (const merged of [mergeHandoffReceipt(adopted, failure), mergeHandoffReceipt(failure, adopted)]) {
    assert.equal(merged.status, 'adopted');
    assert.equal(merged.detail, adopted.detail);
    assert.equal(merged.delivery.detail, 'veon:no-workspace');
    assert.deepEqual(mergeHandoffReceipt(merged, latest), latest);
    assert.deepEqual(mergeHandoffReceipt(latest, merged), latest);
  }
});
const decision = {
  room_id: 'r', id: 'd2', version: 2, supersedes_decision_id: 'd1', status: 'confirmed',
  content: '游标分页', acks: [{ participant_id: 'codex' }, { participant_id: 'claude' }],
  rejected_options: [{ option: 'offset', reason: '并发插入会重复' }],
  agent_actions: [
    { participant_id: 'codex', owner_user_id: 'u', title: '实现接口', target_modules: ['api'], boundary: '保持兼容' },
    { participant_id: 'claude', owner_user_id: 'c', title: '适配列表', target_modules: ['ui'], expected_output: '消息组件' },
    { participant_id: null, title: '同步契约', target_modules: ['unknown'] },
  ],
};
test('a file-free handoff carries the contract and only the recipient’s instructions', () => {
  const text = handoffInstruction(decision, agent);
  for (const value of ['v2', 'd2', 'd1', '游标分页', 'offset', '并发插入会重复', '实现接口',
    '保持兼容', '请勿修改其他成员负责的 ui']) assert.ok(text.includes(value));
  assert.doesNotMatch(text, /同步契约|unknown|适配列表|消息组件|current\.md/);
});
test('retired revisions, unrelated rooms and non-recipients cannot be handed off', () => {
  assert.throws(() => handoffInstruction({ ...decision, status: 'superseded' }, agent));
  assert.throws(() => handoffInstruction(decision, { ...agent, room_id: 'another' }));
  assert.throws(() => handoffInstruction(decision, { ...agent, id: 'another' }));
});

test('invite only explicit, consistent, in-room assignments once per session', () => {
  const [first] = decision.agent_actions;
  const offline = { ...agent, id: 'claude', status: 'offline', owner_user_id: 'c' };
  const tasks = [...decision.agent_actions, { ...first, title: '补测试' }];
  const members = [agent, agent, offline];
  assert.deepEqual(handoffTargets(tasks, members, 'r'), [agent, offline]);
  assert.deepEqual(handoffTargets([], members, 'r'), []);
  assert.deepEqual(handoffTargets([{...first, participant_id: null}], members, 'r'), []);
  for (const change of [{ status: 'dormant' }, { status: 'detached' }, { room_id: 'else' },
    { kind: 'human' }, { owner_user_id: 'wrong' }]) {
    assert.deepEqual(handoffTargets(tasks, [{ ...agent, ...change }], 'r'), []);
  }
  for (const owner_user_id of [null, 'another']) {
    const conflict = [...tasks, { ...first, owner_user_id }];
    assert.deepEqual(handoffTargets(conflict, members, 'r'), [offline]);
    assert.throws(() => handoffInstruction({ ...decision, agent_actions: conflict }, agent));
  }
  assert.match(handoffInstruction({ ...decision, agent_actions: tasks }, agent), /补测试/);
  assert.throws(() => handoffInstruction({ ...decision, acks: [{ participant_id: 'codex', status: 'rejected' }] }, agent));
});

test('fractional UTC receipts sort after whole seconds and preserve microsecond order', () => {
  const ack = (time) => ({ participant_id: 'a', status: 'adopted', updated_at: '2026-12-27T05:00:01' + time + 'Z' });
  for (const [older, newer] of [['', '.000001'], ['.132100', '.132101'], ['.500', '.500001']]) {
    assert.deepEqual(mergeHandoffReceipt(ack(newer), ack(older)), ack(newer));
    assert.deepEqual(mergeHandoffReceipt(ack(older), ack(newer)), ack(newer));
  }
});
