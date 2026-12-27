import type { DecisionRecord, ParticipantSummary } from '../types/protocol';

/** A clipboard handoff must work without any workspace files or session history. */
export function handoffInstruction(decision: DecisionRecord, agent: ParticipantSummary) {
  if (decision.status !== 'confirmed' || agent.room_id !== decision.room_id ||
      !decision.acks.some((ack) => ack.participant_id === agent.id)) {
    throw new Error('交接对象或版本已失效，请查看最新决策');
  }
  const lines = [
    `Veon · ${decision.title || '团队决策'} v${decision.version} · ${agent.display_name}`,
    `决策 ID ${decision.id}`,
    decision.supersedes_decision_id && `替代决策 ${decision.supersedes_decision_id}，旧结论已失效。`,
    decision.content,
    ...decision.rejected_options.map((r) => `已否决「${r.option}」。${r.reason}`),
  ];
  const assigned: string[] = [];
  const boundaries: string[] = [];
  for (const action of decision.agent_actions) {
    const modules = action.target_modules.join('、');
    if (action.participant_id === agent.id || (!action.participant_id && !action.owner_user_id)) {
      assigned.push([action.title, modules, action.expected_output, action.boundary].filter(Boolean).join(' · '));
    } else if (modules) {
      boundaries.push(`请勿修改其他成员负责的 ${modules}。`);
    }
  }
  return [
    ...lines, '你的任务', ...(assigned.length ? assigned : ['尚未分配任务，请等待明确分工。']),
    ...boundaries,
    '如已有更新版本，请停下并确认。请先复述分工及边界，等我确认后再修改代码。',
  ].filter(Boolean).join('\n');
}
