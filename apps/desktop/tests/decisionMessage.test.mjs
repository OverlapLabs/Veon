import assert from 'node:assert/strict';
import test from 'node:test';
import { findDecisionForMessage, latestRevision, messageMatchesAgent } from '../src/utils/decisionMessage.ts';

const old = { room_id: 'r', status: 'superseded', id: 'a', content: '同一结论', source_checkpoint_id: 'first' };
const second = { ...old, id: 'b', supersedes_decision_id: 'a', source_checkpoint_id: 'middle' };
const latest = { ...second, status: 'confirmed', id: 'c', supersedes_decision_id: 'b', source_checkpoint_id: 'last' };
const message = { kind: 'decision', room_id: 'r', content: old.content, seq: 8 };
const seal = { id: 'first', room_id: 'r', kind: 'decision', boundary_seq: 7 };

test('a focused feed follows sender and mention IDs across renames, overlapping names and quoted @text', () => {
  const agent = { room_id: 'r', id: 'a', owner_user_id: 'lin', display_name: '分页助手' };
  const chat = { kind: 'chat', room_id: 'r', sender_participant_id: 'me', content: '@分页助手 看这里', mentions: ['b'] };
  const matches = patch => messageMatchesAgent({ ...chat, ...patch }, agent, [], []);
  assert.equal(matches({}), false);
  assert.equal(matches({ mentions: [], content: '转述 @分页助手' }), false);
  assert.equal(matches({ content: '@分页助手 进度 看这里' }), false);
  assert.equal(matches({ mentions: ['a'], content: '@旧名称' }), true);
  assert.equal(matches({ sender_participant_id: 'a' }), true);
  assert.equal(matches({ room_id: 'other', mentions: ['a'] }), false);
  assert.equal(matches({ kind: 'system', mentions: ['a'] }), false);
});

test('filtering a published decision checks the exact version, invitation and assignment owner', () => {
  const agent = { room_id: 'r', id: 'agent', owner_user_id: 'lin' };
  const assignment = { participant_id: agent.id, owner_user_id: 'lin' };
  const v = { ...latest, acks: [], agent_actions: [] };
  const matches = changes => messageMatchesAgent({ ...message, decision_id: v.id, mentions: [] },
    agent, [{ ...old, agent_actions: [assignment] }, { ...v, ...changes }], []);
  assert.equal(matches({}), false);
  assert.equal(matches({ acks: [{ participant_id: agent.id }] }), true);
  assert.equal(matches({ agent_actions: [assignment] }), true);
  assert.equal(matches({ agent_actions: [{ ...assignment, owner_user_id: 'zhou' }] }), false);
});

test('explicit message links take priority and never guess while the exact revision loads', () => {
  const linked = { ...message, decision_id: 'c' };
  assert.equal(findDecisionForMessage(linked, [old, latest], [seal]), latest);
  for (const other of [old, { ...latest, room_id: 'other' }, { ...latest, status: 'draft' }]) {
    assert.equal(findDecisionForMessage(linked, [other], [seal]), undefined);
  }
});

test('legacy messages resolve only unique same-room text or a matching seal', () => {
  assert.equal(findDecisionForMessage(message, [old, latest], [seal]), old);
  assert.equal(findDecisionForMessage(message, [old, latest], []), undefined);
  assert.equal(findDecisionForMessage(message, [old], []), old);
  assert.equal(findDecisionForMessage({ ...message, kind: 'chat' }, [old], []), undefined);
});

test('the latest link follows confirmed successors and stops at ambiguous or cyclic records', () => {
  assert.equal(latestRevision(old, [old, second, latest]), latest);
  assert.equal(latestRevision(old, [old, second, { ...latest, status: 'draft' }]), undefined);
  assert.equal(latestRevision(old, [old, second, { ...latest, room_id: 'another' }]), undefined);
  assert.equal(latestRevision(old, [old, second, latest, { ...latest, id: 'fork' }]), undefined);
  assert.equal(latestRevision(old, [{ ...old, supersedes_decision_id: 'b' }, second]), undefined);
});
