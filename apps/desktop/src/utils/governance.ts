import type { CodeownerRule, RoomGovernancePolicy, RoomSummary, UpdateRoomGovernanceRequest } from '../types/protocol';
import { later } from './timestamp.ts';

// Track room snapshots and governance events separately from message timestamps.
// A late PATCH must never undo a newer selection, archive or project link.
export function latestRules(previous: RoomSummary | undefined, incoming: RoomSummary) {
  if (previous?.id === incoming.id && (later(previous.updated_at, incoming.updated_at) ||
    (previous.updated_at === incoming.updated_at && !previous.governance_policy.decision_agent_id &&
      incoming.governance_policy.decision_agent_id))) return previous;
  return incoming;
}

export function applyRules(room: RoomSummary, rules: RoomSummary) {
  if (room.id !== rules.id || room === rules) return room;
  return {
    ...room,
    dri_user_id: rules.dri_user_id,
    governance_policy: rules.governance_policy,
    updated_at: later(rules.updated_at, room.updated_at) ? rules.updated_at : room.updated_at,
  };
}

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

// Replay only the toggles made by this editor. In particular, do not drop a
// newly required reviewer or restore an emergency permission another editor removed.
function mergeMembers(base: string[], mine: string[], current: string[]) {
  const kept = current.filter((id) => !base.includes(id) || mine.includes(id));
  const added = mine.filter((id) => !base.includes(id) && !kept.includes(id));
  return [...kept, ...added];
}

function mergePaths(base: CodeownerRule[], mine: CodeownerRule[], current: CodeownerRule[]) {
  const key = (r: CodeownerRule) => normalizedPrefix(r.path_prefix);
  const reviewers = (rules: CodeownerRule[], path: string) =>
    rules.filter((r) => key(r) === path).flatMap((r) => r.required_reviewer_user_ids);
  let result = current;
  for (const path of new Set([...base, ...mine].map(key))) {
    const before = reviewers(base, path);
    const after = reviewers(mine, path);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    const retained = mergeMembers(before, after, reviewers(current, path));
    result = result.filter((r) => key(r) !== path);
    if (retained.length) result.push({ path_prefix: path, required_reviewer_user_ids: retained });
  }
  return result;
}

export function reconcileRules(room: Settings, draft: RuleDraft) {
  const latest = ruleDraft(room);
  const { base, policy } = draft;
  const previous = base.policy;
  const active = latest.policy;
  const conflicts: string[] = [];
  function choose<T>(name: string, initial: T, local: T, remote: T) {
    if (local === initial) return remote;
    if (remote !== initial && local !== remote) conflicts.push(name);
    return local;
  }
  const next: RuleDraft = {
    ...draft, base: latest.base,
    dri: choose('拍板人', base.dri, draft.dri, latest.dri),
    timeout: choose('提醒时间', String(previous.escalation_timeout_minutes ?? ''), draft.timeout, latest.timeout),
    policy: {
      ...active,
      delegate_user_id: choose('代理人', previous.delegate_user_id, policy.delegate_user_id, active.delegate_user_id),
      required_reviewer_user_ids: mergeMembers(previous.required_reviewer_user_ids,
        policy.required_reviewer_user_ids, active.required_reviewer_user_ids),
      emergency_override_user_ids: mergeMembers(previous.emergency_override_user_ids,
        policy.emergency_override_user_ids, active.emergency_override_user_ids),
      codeowner_rules: mergePaths(previous.codeowner_rules, policy.codeowner_rules, active.codeowner_rules),
    },
  };
  return { next, conflicts };
}
