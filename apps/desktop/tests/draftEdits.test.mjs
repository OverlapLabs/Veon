import assert from 'node:assert/strict';
import test from 'node:test';
import { draftAssignee, draftEditKey, draftInputIssue, unavailableAssignee } from '../src/utils/draftEdits.ts';

const empty = {
  title: '', content: '', decision_kind: 'implementation', referenced_files: [],
  rejected_options: [], agent_actions: [],
};
const row = { owner_user_id: null, participant_id: null, title: '', expected_output: '', boundary: null, target_modules: [] };

test('renames and offline sessions keep their assignment but unavailable owners require review', () => {
  const person = { id: 'h', owner_user_id: 'me', kind: 'human', status: 'live' };
  const agent = { ...person, id: 'p', kind: 'agent', status: 'offline', display_name: 'renamed' };
  const humanOnly = { ...row, owner_user_id: 'me' };
  const action = { ...humanOnly, participant_id: 'p' };
  const actions = [row, humanOnly, action];
  assert.equal(draftAssignee(humanOnly, [agent, person]), person);
  assert.equal(draftAssignee(action, [person, agent]), agent);
  assert.equal(unavailableAssignee(actions, [person, agent]), -1);
  assert.equal(unavailableAssignee(actions, [agent]), 1);
  for (const patch of [{ id: 'other' }, { owner_user_id: 'someone' }, { status: 'detached' }, { status: 'dormant' }]) {
    assert.equal(unavailableAssignee(actions, [person, { ...agent, ...patch }]), 2);
  }
});

test('blank rows can be skipped but named owners and pending paths cannot silently disappear', () => {
  assert.equal(draftInputIssue([], ''), undefined);
  assert.equal(draftInputIssue([row, { ...row, title: 'query' }, { ...row, expected_output: 'token' }], '  '), undefined);
  for (const field of [{ owner_user_id: 'u' }, { participant_id: 'p' }, { boundary: 'api' }, { target_modules: ['server'] }]) {
    assert.match(draftInputIssue([row, { ...row, ...field }], ''), /分工 2/);
  }
  assert.match(draftInputIssue([], './api.rs'), /文件路径/);
});

test('empty add rows and incoming changes do not count as local edits', () => {
  assert.equal(draftEditKey(empty), draftEditKey({
    ...empty, approved_by_user_ids: ['u'], source_message_ids: ['m'], required_approver_user_ids: ['u'],
    rejected_options: [{ option: '', reason: '  ' }], agent_actions: [{ ...row, target_modules: [''] }],
  }));
  const action = { ...row, title: 'client' };
  assert.equal(draftEditKey({ ...empty, agent_actions: [action] }),
    draftEditKey({ ...empty, agent_actions: [{ ...action, target_modules: [''], boundary: '' }] }));
});

test('unfinished actions, file choices and manually edited terms all deserve protection', () => {
  for (const change of [
    { title: 'API' }, { content: 'Cursor' }, { referenced_files: ['api.rs'] }, { decision_kind: 'api_contract' },
    { rejected_options: [{ option: '', reason: 'duplicates' }] },
    ...[{ owner_user_id: 'u' }, { participant_id: 'p' }, { boundary: 'no client' }, { target_modules: ['server'] },
      { title: 'query' }, { expected_output: 'token' }].map((patch) => ({ agent_actions: [{ ...row, ...patch }] })),
  ]) assert.notEqual(draftEditKey(empty), draftEditKey({ ...empty, ...change }));
});
