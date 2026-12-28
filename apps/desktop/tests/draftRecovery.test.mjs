import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectDraftWrite } from '../src/utils/draftRecovery.ts';

const room = { id: 'r' };
const terms = {
  title: '游标格式', content: '使用文本', decision_kind: 'api_contract', source_message_ids: ['m'],
  referenced_files: [], rejected_options: [], required_approver_user_ids: ['peer'],
  agent_actions: [{ title: '分页', participant_id: 'a', owner_user_id: 'peer', target_modules: ['ui'] }],
};
const review = { round_id: 1, through_seq: 5 };
const draft = {
  ...terms, id: 'd', room_id: 'r', version: 2, draft_revision: 1, author_user_id: 'me',
  status: 'draft', discussion_review: review, approved_by_user_ids: ['me'],
};
const save = {
  kind: 'save', request: { ...terms, creation_id: 'd', discussion_review: review },
  known: new Set(['earlier']), forConfirmation: false,
};
const inspect = (write, record, userId = 'me') =>
  inspectDraftWrite({ room, decisions: record ? [record] : [] }, 'r', userId, write).state;

test('recovery identifies an initial save by room, author, id and actual terms, never just its text', () => {
  assert.equal(inspect(save, draft), 'saved');
  assert.equal(inspect(save, null), 'retry');
  assert.equal(inspect(save, { ...draft, id: 'earlier' }), 'retry');
  assert.equal(inspect(save, { ...draft, id: 'unrecognized' }), 'ambiguous');
  assert.equal(inspect(save, { ...draft, author_user_id: 'peer' }), 'changed');
  assert.equal(inspect(save, { ...draft, draft_revision: 2 }), 'changed');
  assert.equal(inspect(save, { ...draft, discussion_review: { ...review, through_seq: 6 } }), 'changed');
  assert.equal(inspect(save, { ...draft, agent_actions: [] }), 'changed');
  assert.equal(inspectDraftWrite({ room, decisions: [draft] }, 'other', 'me', save).state, 'unknown');
  assert.equal(inspectDraftWrite({ room, decisions: [draft, draft] }, 'r', 'me', save).state, 'unknown');
});

test('a lost edit or approval only succeeds for the exact reviewed revision', () => {
  const edit = { ...save, request: { ...terms, decision_id: 'd', content: '新格式', expected_revision: 1 } };
  const changed = { ...draft, content: '新格式', draft_revision: 2 };
  assert.equal(inspect(edit, draft), 'retry');
  assert.equal(inspect(edit, changed), 'saved');
  assert.equal(inspect(edit, { ...changed, content: '并发修改' }), 'changed');
  assert.equal(inspect(edit, null), 'unknown');
  const approve = { kind: 'approve', draft };
  assert.equal(inspect(approve, draft, 'peer'), 'retry');
  assert.equal(inspect(approve, { ...draft, approved_by_user_ids: ['peer'] }, 'peer'), 'approved');
  assert.equal(inspect(approve, { ...changed, approved_by_user_ids: ['peer'] }, 'peer'), 'changed');
});

test('publication checks the confirmer, revision, recipients and emergency override independently of delivery', () => {
  const confirm = { kind: 'confirm', draft, request: { handoff_participant_ids: ['a', 'b'], emergency_override: false } };
  const published = {
    ...draft, status: 'confirmed', confirmed_by_user_id: 'me', emergency_override: false,
    acks: [{ participant_id: 'b', status: 'adopted' }, { participant_id: 'a', status: 'delivered' }],
  };
  assert.equal(inspect(confirm, draft), 'retry');
  assert.equal(inspect(confirm, published), 'confirmed');
  assert.equal(inspect(confirm, null), 'unknown');
  assert.equal(inspect(confirm, { ...published, content: '已更改' }), 'changed');
  for (const patch of [{ confirmed_by_user_id: 'peer' }, { draft_revision: 3 }, { status: 'superseded' },
    { acks: [] }, { acks: [published.acks[0], published.acks[0]] }, { emergency_override: true }]) {
    assert.equal(inspect(confirm, { ...published, ...patch }), 'published');
  }
});
