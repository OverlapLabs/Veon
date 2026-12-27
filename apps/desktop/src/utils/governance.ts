import type { CodeownerRule, RoomGovernancePolicy, RoomSummary, UpdateRoomGovernanceRequest } from '../types/protocol';

type Settings = Pick<RoomSummary, 'dri_user_id' | 'created_by' | 'governance_policy'>;

export function ruleDraft(room: Settings) {
  const dri = room.dri_user_id ?? room.created_by;
  const policy = room.governance_policy;
  return {
    base: { dri, policy }, dri, policy,
    timeout: String(policy.escalation_timeout_minutes ?? ''),
    prefix: '', owner: '',
  };
}
export type RuleDraft = ReturnType<typeof ruleDraft>;

function ruleKey(dri: string, policy: RoomGovernancePolicy) {
  // The decision Agent has its own selector and independent precondition.
  return JSON.stringify([
    dri, policy.delegate_user_id, policy.required_reviewer_user_ids, policy.emergency_override_user_ids,
    policy.escalation_timeout_minutes,
    policy.decision_type_rules.map((r) => [r.decision_kind, r.required_approver_user_ids, r.require_dri]),
    policy.codeowner_rules.map((r) => [r.path_prefix, r.required_reviewer_user_ids]),
  ]);
}

export function normalizedPrefix(path: string) {
  return path.trim().replace(/^(?:\.\/)+/, '').trim();
}

export function addPathOwner(rules: CodeownerRule[], prefix: string, owner: string) {
  const path = normalizedPrefix(prefix);
  if (!path || !owner) return rules;
  const matches = (r: CodeownerRule) => normalizedPrefix(r.path_prefix) === path;
  if (rules.some((r) => matches(r) && r.required_reviewer_user_ids.includes(owner))) return rules;
  const index = rules.findIndex(matches);
  if (index < 0) return [...rules, { path_prefix: path, required_reviewer_user_ids: [owner] }];
  return rules.map((r, i) => i !== index ? r : {
    ...r, required_reviewer_user_ids: [...r.required_reviewer_user_ids, owner],
  });
}

export function ruleReview(room: Settings, draft: RuleDraft) {
  const { base, timeout, prefix, dri } = draft;
  const text = timeout.trim();
  const minutes = text ? Number(text) : null;
  const policy = {
    ...draft.policy, escalation_timeout_minutes: minutes,
    decision_agent_id: room.governance_policy.decision_agent_id,
  };
  const issue = minutes !== null && (!/^\d+$/.test(text) || minutes < 1 || minutes > 0xffff_ffff)
    ? '会签提醒需填写正整数分钟，留空可关闭。'
    : prefix.trim() ? normalizedPrefix(prefix) ? '请添加或清空路径规则。' : '请填写有效的路径前缀。'
    : '';
  const before = ruleKey(base.dri, base.policy);
  const current = ruleKey(room.dri_user_id ?? room.created_by, room.governance_policy);
  const proposed = ruleKey(dri, policy);
  const changed = proposed !== before || !!issue;
  const applied = !issue && proposed === current;
  const stale = changed && before !== current && !applied;
  const request: UpdateRoomGovernanceRequest | undefined = !changed || issue || stale || applied ? undefined : {
    expected_dri_user_id: base.dri,
    expected_governance_policy: base.policy,
    dri_user_id: dri,
    governance_policy: policy,
  };
  return { changed, stale, issue, applied, request };
}
