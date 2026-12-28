import type { DecisionKind, DecisionRecord, RoomGovernancePolicy, RoomSnapshotPayload } from '../types/protocol';

function normalizedPath(path: string) {
  return path.trim().replace(/^(?:\.\/)+/, '');
}

/** Use the same matching and ordering as RoomGovernancePolicy::matched_required_reviewers. */
export function decisionReviewers(
  policy: RoomGovernancePolicy, kind: DecisionKind, files: string[], chosen: string[],
) {
  const reasons = new Map<string, Set<string>>();
  const add = (ids: string[], reason: string) => {
    for (const id of ids) {
      const prior = reasons.get(id) ?? new Set<string>();
      reasons.set(id, prior.add(reason));
    }
  };
  add(policy.required_reviewer_user_ids, '群规则');
  for (const rule of policy.decision_type_rules) {
    if (rule.decision_kind === kind) add(rule.required_approver_user_ids, '决策类型');
  }
  const paths = files.map(normalizedPath);
  for (const rule of policy.codeowner_rules) {
    const prefix = normalizedPath(rule.path_prefix);
    if (prefix && paths.some((path) => path.startsWith(prefix) || path.includes('/' + prefix))) {
      add(rule.required_reviewer_user_ids, '关联文件');
    }
  }
  return { required: [...new Set([...reasons.keys(), ...chosen])], reasons };
}

/** A room draft only asks for signatures from its current reviewers. */
export function draftSignatures(
  snapshot: RoomSnapshotPayload, draft: DecisionRecord, viewer: string, now = Date.now(),
) {
  const { room, participants, decisions } = snapshot;
  if (draft.status !== 'draft' || draft.room_id !== room.id || room.state === 'archived') return;
  if (draft.supersedes_decision_id && !decisions.some((d) =>
    d.id === draft.supersedes_decision_id && d.status === 'confirmed')) return;
  const people = participants.filter((p) => p.kind === 'human' && p.status !== 'detached');
  if (people.length <= 1) return;
  const policy = room.governance_policy;
  const { required } = decisionReviewers(policy, draft.decision_kind, draft.referenced_files, draft.required_approver_user_ids);
  if (required.some((id) => !draft.required_approver_user_ids.includes(id))) {
    return { label: '会签规则已变更', overdue: false };
  }
  const confirmer = viewer === policy.delegate_user_id ? viewer : room.dri_user_id ?? room.created_by;
  const pending = required.filter((id) => id !== confirmer && !draft.approved_by_user_ids.includes(id));
  if (!pending.length) {
    // Routine saved drafts never become personal reminders. Only an actual
    // co-signature on this revision hands a decision back to an eligible confirmer.
    if (viewer === confirmer && people.some((p) => p.owner_user_id === viewer)
      && required.some((id) => id !== viewer && draft.approved_by_user_ids.includes(id))) {
      return { label: '待我确认', overdue: false };
    }
    return;
  }
  const limit = policy.escalation_timeout_minutes;
  const overdue = !!limit && now - Date.parse(draft.created_at) >= limit * 60_000;
  return { label: pending.includes(viewer) ? '待我会签' : `待 ${pending.length} 人会签`, overdue };
}
