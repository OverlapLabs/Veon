import assert from 'node:assert/strict';
import test from 'node:test';
import { addPathOwner, ruleDraft, ruleReview } from '../src/utils/governance.ts';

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
