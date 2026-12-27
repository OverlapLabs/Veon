import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionAgentFor, decisionAgentName, decisionSource } from '../src/utils/decisionAgent.ts';

const user = { id: 'h', room_id: 'r', owner_user_id: 'me', kind: 'human', display_name: 'Lin' };
const first = { ...user, id: 'z', kind: 'agent', adapter_kind: 'codex', display_name: 'Zeta', status: 'live', device_id: 'desktop' };
const next = { ...first, id: 'a', display_name: 'Alpha' };
function choose(members, id = null, device = 'desktop') {
  const room = { id: 'r', governance_policy: { decision_agent_id: id } };
  return decisionAgentFor({ room, participants: [user, ...members] }, 'me', device);
}

test('default follows join order across renames and filters detached or foreign members', () => {
  const renamed = { ...first, display_name: 'ZZZ' };
  const removed = { ...next, id: 'gone', status: 'detached' };
  const other = { ...next, id: 'other', room_id: 'elsewhere' };
  for (const id of [null, 'h', 'other', 'gone']) {
    const result = choose([other, removed, renamed, next], id);
    assert.equal(result.pinnedId, '');
    assert.equal(result.localId, first.id);
    assert.deepEqual(result.agents, [renamed, next]);
  }
  assert.equal(choose([removed]).localId, null);
});

test('pinning targets exactly one participant and removal restores automatic selection', () => {
  const agents = [first, next];
  assert.equal(choose(agents, next.id).localId, next.id);
  assert.equal(choose(agents, next.id).target, next.display_name);
  assert.equal(choose(agents).localId, first.id);
  assert.equal(choose([first, { ...next, status: 'detached' }], next.id).localId, first.id);
  assert.equal(choose([{ ...first, status: 'detached' }, next]).localId, next.id);
});

test('an invitation identifies the owner even for a unique name without leaking private identifiers', () => {
  assert.equal(decisionAgentName(first, [first, user], true), 'Zeta · Lin');
  assert.equal(decisionAgentName(first, [first, { ...user, room_id: 'other' }], true), 'Zeta · 成员');
});

test('an unavailable selection stays visible and cannot silently invoke a different agent', () => {
  for (const props of [{ status: 'dormant' }, { status: 'offline' }, { owner_user_id: 'peer' },
    { device_id: 'other' }, { device_id: null }, { adapter_kind: 'claude_code' }]) {
    const unavailable = { ...first, ...props };
    for (const result of [choose([unavailable, next]), choose([next, unavailable], first.id)]) {
      assert.equal(result.selected.id, first.id);
      assert.equal(result.localId, null);
      assert.equal(result.target, '本地规则');
      assert.ok(result.reason);
    }
  }
  assert.equal(choose([first, next], next.id, null).localId, null);
  assert.equal(choose([first, next], next.id).localId, next.id);
});

test('saved provenance uses the actual participant even after removal and never infers a legacy id', () => {
  const participants = [user, { ...first, status: 'detached' }, next];
  const source = { synthesizer: 'local_agent', synthesizer_participant_id: first.id };
  assert.equal(decisionSource(source, participants), 'Zeta');
  assert.equal(decisionSource({ synthesizer: 'local_agent' }, participants), '本地 Agent');
  assert.equal(decisionSource({ ...source, synthesizer: 'local_runner' }, participants), '本地规则');
  const duplicate = { ...first, id: 'b' };
  const sameName = [user, first, duplicate];
  assert.notEqual(decisionAgentName(first, sameName), decisionAgentName(duplicate, sameName));
  const peer = { ...user, owner_user_id: 'peer' };
  const remote = { ...duplicate, owner_user_id: 'peer' };
  const sameOwnerName = [user, peer, first, remote];
  assert.notEqual(decisionAgentName(first, sameOwnerName), decisionAgentName(remote, sameOwnerName));
});

test('same-owner sessions mounted in the same minute use distinct identifiers', () => {
  const a = { ...first, id: '01a2b771-7fb5-7267-95c9-3ae72199c9c9' };
  const b = { ...first, id: '01a2b771-7daf-711e-b563-64c7d3587c34' };
  const group = [a, b, user];
  assert.equal(decisionAgentName(a, group), 'Zeta · Lin · #1');
  assert.equal(decisionAgentName(b, group), 'Zeta · Lin · #2');
  const unsupported = { ...first, adapter_kind: 'claude_code' };
  assert.equal(choose([unsupported, next]).selected.id, unsupported.id);
  assert.equal(choose([unsupported, next]).target, '本地规则');
});
