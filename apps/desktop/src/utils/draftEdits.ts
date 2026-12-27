import type { AgentActionItem, SynthesizedDecisionDraft } from '../types/protocol';

type Fields = Omit<SynthesizedDecisionDraft, 'source_message_ids' | 'ai_provenance'>;

export function hasAssignmentInput(action: AgentActionItem) {
  return Boolean(action.title.trim() || action.expected_output.trim() ||
    action.owner_user_id || action.participant_id || action.boundary?.trim() ||
    action.target_modules.some((name) => name.trim()));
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
