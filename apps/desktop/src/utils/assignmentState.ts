import type { AgentActionItem, Checkpoint, DecisionRecord, RoomSummary } from '../types/protocol';

export function canReview(room: RoomSummary, decision: DecisionRecord, userId: string) {
  return Boolean(userId) && ((room.dri_user_id ?? room.created_by) === userId
    || room.governance_policy?.delegate_user_id === userId || decision.confirmed_by_user_id === userId);
}

export function assignmentState(decision: DecisionRecord, task: AgentActionItem, pins: Checkpoint[] = []) {
  const evidence = task.id
    ? [...(decision.evidences ?? [])].reverse().find((e) => e.assignment_id === task.id)
    : undefined;
  const blocker = task.id ? pins.find((pin) => !pin.resolved_at
    && pin.assignment?.decision_id === decision.id && pin.assignment.assignment_id === task.id) : undefined;
  const verified = decision.verification_status === 'verified' || evidence?.verification_status === 'verified';
  const pending = !verified && evidence?.verification_status === 'pending';
  const label = verified ? '已验收' : blocker ? '受阻' : pending ? '待验收'
    : evidence?.verification_status === 'failed' ? '需修改' : '待提交';
  return { evidence, blocker, verified, pending, label };
}

export function reviewChoices(decision: DecisionRecord, pins: Checkpoint[]) {
  const choices = decision.agent_actions.filter((task) => task.id).map((task) => ({
    task, ...assignmentState(decision, task, pins),
  }));
  const rank = (item: typeof choices[number]) =>
    item.verified ? 3 : item.blocker ? 2 : item.pending ? 0 : 1;
  return choices.sort((a, b) => rank(a) - rank(b));
}
