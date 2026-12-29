import assert from 'node:assert/strict';
import test from 'node:test';
import { applyRules, latestRules } from '../src/utils/governance.ts';

const policy = {
  decision_agent_id: null, required_reviewer_user_ids: [], delegate_user_id: null,
  emergency_override_user_ids: [], escalation_timeout_minutes: null,
  decision_type_rules: [{ decision_kind: 'api_contract', required_approver_user_ids: ['z'], require_dri: false }],
  codeowner_rules: [],
};
const room = { created_by: 'l', dri_user_id: null, governance_policy: policy };

test('delayed settings responses preserve a newer selection, room state, messages and title', () => {
  const saved = { ...room, id: 'r', updated_at: '2026-06-01T12:10:00.000111Z',
    governance_policy: { ...policy, decision_agent_id: 'a' } };
  const latest = { ...saved, updated_at: '2026-06-01T12:10:00.000112Z',
    governance_policy: { ...policy, decision_agent_id: 'b' } };
  const current = { ...saved, state: 'archived', title: 'team', updated_at: '2026-06-01T12:10:01Z' };
  assert.equal(latestRules(saved, latest), latest);
  assert.equal(latestRules(latest, saved), latest);
  assert.equal(latestRules({ ...latest, id: 'other' }, saved), saved);
  assert.deepEqual(applyRules(current, latest), { ...current, governance_policy: latest.governance_policy });
  assert.equal(applyRules(current, { ...latest, id: 'other' }), current);
  const detached = { ...saved, governance_policy: policy };
  assert.equal(latestRules(detached, saved), detached);
  assert.equal(latestRules(saved, detached), detached);
});
