import assert from 'node:assert/strict';
import test from 'node:test';
import { addPathOwner, applyRules, latestRules, reconcileRules, ruleDraft, ruleReview } from '../src/utils/governance.ts';

const policy = {
  decision_agent_id: null, required_reviewer_user_ids: [], delegate_user_id: null,
  emergency_override_user_ids: [], escalation_timeout_minutes: null,
  decision_type_rules: [{ decision_kind: 'api_contract', required_approver_user_ids: ['z'], require_dri: false }],
  codeowner_rules: [],
};
const room = { created_by: 'l', dri_user_id: null, governance_policy: policy };
const draft = { ...ruleDraft(room), timeout: '15' };

test('unrelated room changes and Agent selection do not replace the form or change its review scope', () => {
  const change = { ...room, updated_at: 'newer', governance_policy: { ...policy, decision_agent_id: 'p' } };
  const { request, stale } = ruleReview(change, draft);
  assert.equal(stale, false);
  assert.deepEqual(request, {
    expected_dri_user_id: 'l', expected_governance_policy: policy, dri_user_id: 'l',
    governance_policy: { ...change.governance_policy, escalation_timeout_minutes: 15 },
  });
  assert.equal(ruleReview(change, ruleDraft(room)).request, undefined);
});

test('a different saved rule or DRI blocks an old edit, identical writes reconcile without retrying', () => {
  for (const change of [
    { ...room, dri_user_id: 'z' },
    { ...room, governance_policy: { ...policy, required_reviewer_user_ids: ['z'] } },
    { ...room, governance_policy: { ...policy, decision_type_rules: [] } },
  ]) {
    const review = ruleReview(change, draft);
    assert.ok(review.stale);
    assert.equal(review.request, undefined);
    assert.equal(ruleReview(change, ruleDraft(room)).stale, false);
  }
  const saved = { ...room, governance_policy: { ...policy, escalation_timeout_minutes: 15 } };
  assert.ok(ruleReview(saved, draft).applied);
  assert.equal(ruleReview(saved, draft).request, undefined);
  assert.equal(ruleReview(saved, { ...ruleDraft(saved), timeout: '' }).request.governance_policy.escalation_timeout_minutes, null);
});

test('partial paths and invalid reminder times cannot be silently submitted', () => {
  for (const timeout of ['0', '0.5', '1.2', '-3', '5e1', '1分钟', '4294967296']) {
    const review = ruleReview(room, { ...draft, timeout });
    assert.ok(review.issue);
    assert.equal(review.request, undefined);
  }
  for (const prefix of ['src/lib', './', '././ ']) {
    const review = ruleReview(room, { ...draft, prefix });
    assert.match(review.issue, /路径/);
    assert.equal(review.request, undefined);
  }
});

test('multiple reviewers for one path are merged once, without touching the saved rules', () => {
  const initial = [{ path_prefix: './app/', required_reviewer_user_ids: ['z'] }];
  const next = addPathOwner(initial, ' ./app/ ', 'l');
  assert.deepEqual(next, [{ path_prefix: './app/', required_reviewer_user_ids: ['z', 'l'] }]);
  assert.equal(addPathOwner(next, 'app/', 'l'), next);
  assert.equal(addPathOwner(next, './', 'l'), next);
  assert.deepEqual(initial[0].required_reviewer_user_ids, ['z']);
});

test('reconciling two edits carries over only my changes, preserves other reviewers and flags overlapping fields', () => {
  const previous = { ...policy, emergency_override_user_ids: ['l', 'z'], codeowner_rules: addPathOwner([], 'api/', 'z') };
  const mine = {
    ...ruleDraft({ ...room, governance_policy: previous }), timeout: '12', prefix: 'client/',
    policy: { ...previous, emergency_override_user_ids: ['l'], required_reviewer_user_ids: ['z'], codeowner_rules: [] },
  };
  const saved = {
    ...policy, escalation_timeout_minutes: 30, required_reviewer_user_ids: ['l'],
    delegate_user_id: 'z', emergency_override_user_ids: ['z'], decision_agent_id: 'new',
    codeowner_rules: addPathOwner(addPathOwner(previous.codeowner_rules, 'api/', 'l'), 'app/', 'l'),
  };
  const latest = { ...room, governance_policy: saved };
  const { next, conflicts } = reconcileRules(latest, mine);
  assert.deepEqual(conflicts, ['提醒时间']);
  assert.equal(next.timeout, '12');
  assert.equal(next.prefix, 'client/');
  assert.equal(next.policy.delegate_user_id, 'z');
  assert.deepEqual(next.policy.required_reviewer_user_ids, ['l', 'z']);
  assert.deepEqual(next.policy.emergency_override_user_ids, []);
  assert.deepEqual(next.policy.codeowner_rules, addPathOwner(addPathOwner([], 'app/', 'l'), 'api/', 'l'));
  assert.equal(ruleReview(latest, next).request, undefined);
  const { request } = ruleReview(latest, { ...next, prefix: '' });
  assert.deepEqual(request.expected_governance_policy, saved);
  assert.equal(request.governance_policy.decision_agent_id, 'new');
  assert.equal(request.governance_policy.escalation_timeout_minutes, 12);
  assert.equal(ruleReview({ ...latest, dri_user_id: 'z' }, next).stale, true);
});

test('delayed settings responses preserve a newer selection, room state, messages and project links', () => {
  const saved = { ...room, id: 'r', updated_at: '2026-06-01T12:10:00.000111Z',
    governance_policy: { ...policy, decision_agent_id: 'a' } };
  const latest = { ...saved, updated_at: '2026-06-01T12:10:00.000112Z',
    governance_policy: { ...policy, decision_agent_id: 'b' } };
  const current = { ...saved, state: 'archived', project_id: 'team', updated_at: '2026-06-01T12:10:01Z' };
  assert.equal(latestRules(saved, latest), latest);
  assert.equal(latestRules(latest, saved), latest);
  assert.equal(latestRules({ ...latest, id: 'other' }, saved), saved);
  assert.deepEqual(applyRules(current, latest), { ...current, governance_policy: latest.governance_policy });
  assert.equal(applyRules(current, { ...latest, id: 'other' }), current);
  const detached = { ...saved, governance_policy: policy };
  assert.equal(latestRules(detached, saved), detached);
  assert.equal(latestRules(saved, detached), detached);
});
