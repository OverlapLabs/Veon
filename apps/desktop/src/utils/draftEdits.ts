import type { AgentActionItem, ParticipantSummary, SynthesizedDecisionDraft } from '../types/protocol';

type Fields = Omit<SynthesizedDecisionDraft, 'source_message_ids' | 'ai_provenance'>;

function hasAssignmentInput(action: AgentActionItem) {
  return Boolean(action.title.trim() || action.expected_output.trim() ||
    action.owner_user_id || action.participant_id || action.boundary?.trim() ||
    action.target_modules.some((name) => name.trim()));
}

export function draftInputIssue(actions: AgentActionItem[], pendingFile: string) {
  const incomplete = actions.findIndex((a) =>
    hasAssignmentInput(a) && !a.title.trim() && !a.expected_output.trim());
  if (incomplete >= 0) return `请补充分工 ${incomplete + 1} 的任务或预期产出。`;
  if (pendingFile.trim()) return '请先添加或清空文件路径。';
}

export function draftAssignee(action: AgentActionItem, members: ParticipantSummary[]) {
  return members.find((p) => p.owner_user_id === action.owner_user_id && (action.participant_id
    ? p.kind === 'agent' && p.id === action.participant_id && (p.status === 'live' || p.status === 'offline')
    : p.kind === 'human' && p.status !== 'detached'));
}

export function unavailableAssignee(actions: AgentActionItem[], members: ParticipantSummary[]) {
  return actions.findIndex((a) => (a.owner_user_id || a.participant_id) && !draftAssignee(a, members));
}

// Compare only editable values. Opening a section, adding an empty row or
// receiving signatures, messages and policy updates should not block closing.
export function draftEditKey(fields: Fields) {
  return JSON.stringify([
    fields.title, fields.content, fields.decision_kind, fields.referenced_files,
    fields.rejected_options.filter((o) => o.option.trim() || o.reason.trim()),
    fields.agent_actions.filter(hasAssignmentInput).map((a) => [
      a.participant_id, a.owner_user_id, a.title, a.target_modules.join('，'), a.expected_output, a.boundary ?? '',
    ]),
  ]);
}
