import type { AgentActionItem, ParticipantSummary, SynthesizedDecisionDraft } from '../types/protocol';
import { decisionAgentName } from './decisionAgent.ts';

type Fields = Omit<SynthesizedDecisionDraft, 'source_message_ids' | 'ai_provenance'>;

export const DECISION_KIND_LABELS = {
  implementation: '实现方案',
  api_contract: '接口契约',
  architecture_migration: '架构与迁移',
};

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
      a.track_in_roadmap !== false,
    ]),
  ]);
}

// Keep unfinished edits usable without copying private session references, approvals or instructions to send.
export function draftNotes(fields: Fields, members: ParticipantSummary[], pendingFile: string) {
  return [
    `草案摘录 · ${DECISION_KIND_LABELS[fields.decision_kind]} · 待核对`,
    fields.title, fields.content,
    ...fields.agent_actions.filter(hasAssignmentInput).map((action) => {
      const person = draftAssignee(action, members);
      const owner = person?.kind === 'agent' ? decisionAgentName(person, members, true)
        : person?.display_name ?? (action.participant_id || action.owner_user_id ? '需重新指定' : '待分配');
      return [
        `分工 · ${owner}`, action.title,
        action.target_modules.some((m) => m.trim()) && `负责模块 · ${action.target_modules.join('，')}`,
        action.expected_output && `预期产出 · ${action.expected_output}`,
        action.boundary && `改动边界 · ${action.boundary}`,
      ].filter(Boolean).join('\n');
    }),
    ...fields.rejected_options.filter((o) => o.option.trim() || o.reason.trim()).map((o) =>
      [o.option && `否决方案 · ${o.option}`, o.reason && `否决原因 · ${o.reason}`].filter(Boolean).join('\n')),
    fields.referenced_files.length && `关联文件\n${fields.referenced_files.join('\n')}`,
    pendingFile.trim() && `尚未添加的路径 · ${pendingFile}`,
  ].filter(Boolean).join('\n\n');
}
