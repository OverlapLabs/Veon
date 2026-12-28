import assert from 'node:assert/strict';
import test from 'node:test';
import { handoffSignoffs, inspectHandoffAnswer, personalHandoffs } from '../src/utils/handoffSignoffs.ts';
import { pendingHandoffs } from '../src/utils/pendingHandoffs.ts';

const room = { id: 'r', state: 'idle' };
const agent = {
  id: 'codex', kind: 'agent', display_name: 'Codex', owner_user_id: 'me',
  room_id: 'r', status: 'live',
};
const action = { participant_id: agent.id, owner_user_id: 'me' };
const receipt = { participant_id: agent.id, status: 'pending' };
const decision = {
  id: 'd', room_id: 'r', title: '分页方案', version: 2, status: 'confirmed',
  agent_actions: [action], acks: [receipt],
};
const summary = (overrides = {}, target = agent) =>
  pendingHandoffs(room, [{ ...decision, ...overrides }], [target], 'me');

test('before verification, a pending, delivered or failed invitation is actionable until the owner responds', () => {
  for (const status of ['pending', 'delivered', 'failed']) {
    assert.equal(summary({ acks: [{ ...receipt, status }] })[0].count, 1);
  }
  for (const status of ['adopted', 'rejected', 'unknown']) {
    assert.deepEqual(summary({ acks: [{ ...receipt, status }] }), []);
  }
  assert.deepEqual(summary({ acks: [receipt, { ...receipt, status: 'adopted' }] }), []);
  assert.deepEqual(summary({ acks: [] }), []);
  assert.deepEqual(summary({ acks: [{ ...receipt, participant_id: 'other' }] }), []);
});

test('archive, inactive versions, unrelated rooms and invalid assignments stay silent', () => {
  assert.deepEqual(pendingHandoffs({ ...room, state: 'archived' }, [decision], [agent], 'me'), []);
  for (const status of ['draft', 'superseded']) assert.deepEqual(summary({ status }), []);
  const superseding = { ...decision, id: 'new', supersedes_decision_id: decision.id, acks: [] };
  assert.deepEqual(pendingHandoffs(room, [decision, superseding], [agent], 'me'), []);
  assert.deepEqual(summary({ room_id: 'another' }), []);
  for (const override of [{ status: 'dormant' }, { status: 'detached' }, { kind: 'human' },
    { room_id: 'another' }, { owner_user_id: 'another' }]) {
    assert.deepEqual(summary({}, { ...agent, ...override }), []);
  }
  const wrong = { ...action, owner_user_id: 'another' };
  for (const agent_actions of [[], [{}], [{ participant_id: agent.id }], [{ owner_user_id: 'me' }],
    [wrong], [action, wrong]]) assert.deepEqual(summary({ agent_actions }), []);
});

test('one decision row counts only my invited work across live and offline sessions', () => {
  const team = [agent, { ...agent, id: 'b', display_name: 'Claude', status: 'offline' },
    { ...agent, id: 'c', display_name: 'Peer', owner_user_id: 'other' }];
  const draft = {
    ...decision,
    agent_actions: [action, action, { ...action, participant_id: 'b' },
      { participant_id: 'c', display_name: 'Peer', owner_user_id: 'other' }, { participant_id: null, owner_user_id: null }],
    acks: [receipt, { ...receipt, participant_id: 'b' }, { ...receipt, participant_id: 'c' }],
  };
  assert.deepEqual(pendingHandoffs(room, [draft], team, 'me'), [{
    decisionId: 'd', title: '分页方案', version: 2, agents: ['Codex', 'Claude'], count: 3,
  }]);
});

test('the invitation uses owner names when two people mount agents with identical names', () => {
  const team = [agent, { ...agent, id: 'another', owner_user_id: 'other' },
    { id: 'h', room_id: room.id, kind: 'human', owner_user_id: 'me', display_name: '林夕' }];
  assert.deepEqual(pendingHandoffs(room, [decision], team, 'me')[0].agents, ['Codex · 林夕']);
});

test('verification clears only that decision’s outstanding work without changing any receipt', () => {
  const tasks = { ...decision, agent_actions: [action, action] };
  const other = { ...tasks, id: 'other', verification_status: 'unknown' };
  const pending = (...items) => pendingHandoffs(room, items, [agent], 'me').map((item) => [item.decisionId, item.count]);
  assert.deepEqual(pending(tasks, other), [['other', 2], ['d', 2]]);
  for (const status of ['pending', 'delivered', 'failed']) {
    const ack = Object.freeze({ ...receipt, status });
    const done = { ...tasks, acks: Object.freeze([ack]), verification_status: 'verified' };
    assert.deepEqual(pending(done, other), [['other', 2]]);
    assert.deepEqual(pending(done, { ...other, verification_status: 'verified' }), []);
    assert.equal(done.acks[0].status, status);
  }
});

test('reassessment follows the latest verdict, and a verified successor still retires the old version', () => {
  const past = [{ verification_status: 'verified' }];
  for (const verification_status of ['pending', 'failed']) {
    assert.equal(summary({ evidences: past, verification_status })[0].count, 1);
  }
  const successor = { ...decision, id: 'new', supersedes_decision_id: decision.id, verification_status: 'verified' };
  assert.deepEqual(pendingHandoffs(room, [decision, successor], [agent], 'me'), []);
});

const sibling = { ...agent, id: 'second', display_name: 'Claude', status: 'offline' };
const peer = { ...agent, id: 'peer', owner_user_id: 'other' };
const team = [agent, sibling, peer];
const shared = {
  ...decision,
  agent_actions: team.map(({ id, owner_user_id }) => ({ participant_id: id, owner_user_id })),
  acks: team.map(({ id }) => ({ participant_id: id, status: 'pending' })),
};
function respond(record, id, status) {
  return { ...record, acks: record.acks.map((ack) => ack.participant_id === id ? { ...ack, status } : ack) };
}

test('an archived room shows only historical receipts and distinguishes other sessions of a signed owner', () => {
  const record = respond(shared, sibling.id, 'adopted');
  const active = handoffSignoffs(record, team);
  assert.equal(active.open, true);
  assert.deepEqual([...active.covered], [record.acks[0]]);
  const archived = handoffSignoffs(record, team, true);
  assert.equal(archived.open, false);
  assert.deepEqual([...archived.covered], [record.acks[0]]);
  assert.deepEqual(archived.visible, []);
  assert.deepEqual(archived.choices, []);
  assert.deepEqual(archived.history, record.acks);
  assert.equal(archived.signed.size, 1);
  assert.equal(archived.total, 2);
  assert.equal(handoffSignoffs({ ...record, verification_status: 'verified' }, team).open, false);
});

test('delivery never replaces the sign-off through a different session or an explicit refusal', () => {
  const signed = respond(shared, sibling.id, 'adopted');
  for (const status of ['delivered', 'failed']) {
    const record = respond(respond(signed, agent.id, status), peer.id, status);
    for (const verification_status of ['unknown', 'verified']) {
      const progress = handoffSignoffs({ ...record, verification_status }, team);
      assert.deepEqual([...progress.covered], [record.acks[0]]);
      assert.equal(progress.signed.size, 1);
      assert.equal(progress.history[0].status, status);
      assert.deepEqual(progress.choices, verification_status === 'verified' ? [] : [peer]);
    }
  }
  const rejected = respond(signed, agent.id, 'rejected');
  assert.equal(handoffSignoffs(rejected, team).covered.size, 0);
});

test('lost answers reconcile against this invitation, owner and decision version before a retry', () => {
  const request = { participant_id: agent.id, status: 'adopted' };
  const inspect = (updated, changes = {}, answer = request) => inspectHandoffAnswer(
    { room, decisions: [updated], participants: team, ...changes }, shared, 'me', answer,
  );
  assert.equal(inspect(shared), 'retry');
  assert.equal(inspect(respond(shared, agent.id, 'delivered')), 'retry');
  assert.equal(inspect(respond(shared, agent.id, 'adopted')), 'recorded');
  assert.equal(inspect(respond(shared, sibling.id, 'adopted')), 'signed');
  assert.equal(inspect(respond(shared, peer.id, 'adopted')), 'retry');
  const refused = respond(shared, agent.id, 'rejected');
  assert.equal(inspect(refused), 'answered');
  assert.equal(inspect(refused, {}, { ...request, status: 'rejected' }), 'recorded');
  assert.equal(inspect(refused, {}, { ...request, status: 'rejected', detail: 'other' }), 'answered');
  assert.equal(inspect(shared, {}, { ...request, participant_id: peer.id }), 'closed');
  assert.equal(inspect(shared, { room: { ...room, state: 'archived' } }), 'closed');
  assert.equal(inspect(shared, { participants: [peer] }), 'closed');
  assert.equal(inspect(shared, { decisions: [shared, { ...shared, id: 'new', supersedes_decision_id: 'd' }] }), 'closed');
  for (const changes of [{ verification_status: 'verified' }, { version: 3 }, { id: 'other' },
    { status: 'superseded' }, { acks: [...shared.acks, receipt] }]) {
    assert.equal(inspect({ ...shared, ...changes }), 'closed');
  }
});

test('my own delivery failures remain actionable without asking for another signature', () => {
  const assigned = { ...shared, agent_actions: shared.agent_actions.map((a) => ({
    ...a, title: a.participant_id, target_modules: [],
  })) };
  const mine = (record) => personalHandoffs(record, team, 'me', handoffSignoffs(record, team));
  const accepted = respond(respond(assigned, agent.id, 'adopted'), sibling.id, 'failed');
  const before = structuredClone(accepted);
  const choices = mine(accepted);
  assert.deepEqual(choices.map((c) => [c.id, c.needsHelp, c.canSign]),
    [[sibling.id, true, false], [agent.id, false, false]]);
  assert.deepEqual(choices[0].actions.map((a) => a.title), [sibling.id]);
  assert.deepEqual(mine({ ...accepted, verification_status: 'verified' }), []);
  assert.deepEqual(mine({ ...accepted, status: 'superseded' }), []);
  assert.deepEqual(mine(respond(accepted, sibling.id, 'rejected')).map((c) => c.id), [agent.id]);
  assert.deepEqual(accepted, before);
  const noInvite = mine({ ...assigned, acks: [] });
  assert.equal(noInvite.length, 2);
  assert.ok(noInvite.every((choice) => !choice.canSign && !choice.needsHelp));
});

test('one adoption covers only that owner and decision version, including offline sessions', () => {
  const accepted = respond(shared, sibling.id, 'adopted');
  assert.deepEqual(pendingHandoffs(room, [accepted], team, 'me'), []);
  assert.equal(pendingHandoffs(room, [accepted], team, 'other')[0].count, 1);
  assert.equal(pendingHandoffs(room, [respond(shared, peer.id, 'adopted')], team, 'me')[0].count, 2);
  const revision = { ...shared, id: 'v3', version: 3, supersedes_decision_id: accepted.id };
  const next = pendingHandoffs(room, [accepted, revision], team, 'me');
  assert.deepEqual(next.map((item) => item.decisionId), ['v3']);
  for (const status of ['failed', 'delivered']) {
    assert.deepEqual(pendingHandoffs(room, [respond(accepted, agent.id, status)], team, 'me'), []);
  }
});

test('leaving or sleeping after adoption does not make the owner sign again', () => {
  const accepted = respond(shared, sibling.id, 'adopted');
  for (const former of [[], [{ ...sibling, status: 'dormant' }], [{ ...sibling, status: 'detached' }]]) {
    assert.deepEqual(pendingHandoffs(room, [accepted], [agent, peer, ...former], 'me'), []);
  }
});

test('delivery, failure and refusal do not sign for the owner or block another choice', () => {
  for (const status of ['delivered', 'failed', 'rejected']) {
    const [row] = pendingHandoffs(room, [respond(shared, sibling.id, status)], team, 'me');
    assert.equal(row.count, status === 'rejected' ? 1 : 2);
    assert.match(row.agents[0], /^Codex/);
  }
});

test('signoff progress counts owners once and preserves the other sessions as history', () => {
  const record = respond(respond(shared, agent.id, 'failed'), sibling.id, 'adopted');
  const before = structuredClone(record);
  const progress = handoffSignoffs(record, team);
  assert.equal(progress.total, 2);
  assert.deepEqual([...progress.signed], ['me']);
  assert.deepEqual([...progress.unsigned.keys()], ['other']);
  assert.deepEqual(progress.choices, [peer]);
  assert.deepEqual(progress.visible, [record.acks[1], record.acks[2]]);
  assert.deepEqual(progress.history, [record.acks[0]]);
  assert.deepEqual(record, before);
  const allSigned = respond(respond(record, agent.id, 'adopted'), peer.id, 'adopted');
  const final = handoffSignoffs(allSigned, team);
  assert.equal(final.signed.size, 2);
  assert.equal(final.visible.length, 2);
  assert.deepEqual(final.choices, []);
  const verified = handoffSignoffs({ ...allSigned, verification_status: 'verified' }, team);
  assert.deepEqual(verified.visible, []);
  assert.deepEqual(verified.history, allSigned.acks);
});

test('a conflicting, duplicate or unrelated adoption cannot clear my other invitation', () => {
  const accepted = respond(shared, sibling.id, 'adopted');
  const collisions = [
    { ...sibling, room_id: 'other' }, { ...sibling, kind: 'human' }, { ...sibling, owner_user_id: 'other' },
  ];
  for (const source of collisions) {
    assert.equal(pendingHandoffs(room, [accepted], [agent, source, peer], 'me')[0].count, 1);
  }
  const duplicate = { ...accepted, acks: [...accepted.acks, shared.acks[1]] };
  assert.equal(pendingHandoffs(room, [duplicate], team, 'me')[0].count, 1);
  const legacy = { ...accepted, agent_actions: [action] };
  assert.deepEqual(pendingHandoffs(room, [legacy], team, 'me'), []);
  assert.equal(pendingHandoffs(room, [legacy], [agent], 'me')[0].count, 1);
});
