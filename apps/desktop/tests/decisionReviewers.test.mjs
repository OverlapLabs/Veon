import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionReviewers, draftSignatures } from '../src/utils/decisionReviewers.ts';

const policy = {
  required_reviewer_user_ids: ['lin'],
  decision_type_rules: [{ decision_kind: 'api_contract', required_approver_user_ids: ['lin','zhou'] }],
  codeowner_rules: [
    { path_prefix: ' ./desktop/src/ ', required_reviewer_user_ids: ['chen','zhou'] },
    { path_prefix: ' ./ ', required_reviewer_user_ids: ['empty'] },
  ],
  escalation_timeout_minutes: 5,
};
const draft = { status: 'draft', room_id: 'room', decision_kind: 'api_contract', referenced_files: [],
  required_approver_user_ids: ['lin','zhou'], approved_by_user_ids: [], created_at: '2026-03-01T08:00:00Z' };
const snapshot = {
  room: { id: 'room', state: 'idle', created_by: 'lin', governance_policy: policy },
  participants: ['lin','zhou'].map(owner_user_id => ({kind:'human', owner_user_id, status:'live'})),
  decisions: [draft],
};
const at = Date.parse(draft.created_at);

test('mandatory reviewers match server order and component paths, then append optional choices exactly once', () => {
  for (const path of [' ./desktop/src/feed.ts ', 'apps/desktop/src/feed.ts', '././desktop/src/file.rs']) {
    const {required, reasons} = decisionReviewers(policy, 'api_contract', [path], ['chen','mei']);
    assert.deepEqual(required, ['lin','zhou','chen','mei']);
    assert.deepEqual([...reasons.get('zhou')], ['决策类型','关联文件']);
    assert.equal(reasons.has('mei'),false);
  }
  assert.deepEqual(decisionReviewers(policy, 'implementation', ['other-desktop/src/feed.ts'], []).required,['lin']);
});

test('signatures apply to the present draft and a completed or irrelevant review never shows overdue', () => {
  const badge = (patch, viewer = 'zhou', s = snapshot) =>
    draftSignatures(s, { ...draft, ...patch }, viewer, at + 600_000);
  assert.deepEqual(badge({}), { label: '待我会签', overdue: true });
  assert.deepEqual(badge({}, 'lin'), { label: '待 1 人会签', overdue: true });
  assert.deepEqual(draftSignatures(snapshot,draft,'zhou',at), { label: '待我会签', overdue: false });
  assert.equal(badge({ approved_by_user_ids: ['zhou'] }), undefined);
  assert.equal(badge({ status: 'confirmed' }), undefined);
  assert.equal(badge({ supersedes_decision_id: 'gone' }), undefined);
  assert.equal(badge({},'zhou',{ ...snapshot,participants: snapshot.participants.slice(1) }), undefined);
  assert.equal(badge({},'zhou',{ ...snapshot,room:{...snapshot.room,state:'archived'} }), undefined);
  assert.equal(badge({ room_id: 'other' }), undefined);
  assert.deepEqual(badge({ required_approver_user_ids: ['lin'] }), { label: '会签规则已变更', overdue: false });
});

test('a generic draft or one that only requires its confirmer has no outstanding cosignatures', () => {
  for (const ids of [[],['lin']]) {
    const simple = { ...draft, decision_kind:'implementation', required_approver_user_ids: ids };
    const room = { ...snapshot.room, governance_policy: { ...policy, required_reviewer_user_ids: [] } };
    assert.equal(draftSignatures({ ...snapshot,room },simple,'zhou',at+600_000),undefined);
  }
});
