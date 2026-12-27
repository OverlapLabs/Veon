import type { AgentActionItem, DecisionAck, DecisionDelivery, DecisionRecord, ParticipantSummary } from '../types/protocol';

export function deliveryOf(ack: DecisionAck): DecisionDelivery | undefined {
  if (ack.delivery) return ack.delivery;
  if (ack.status === 'delivered' || ack.status === 'failed') {
    return { status: ack.status, detail: ack.detail, updated_at: ack.updated_at };
  }
}

// UTC timestamps can omit their fractional part. Compare sub-millisecond
// digits too, since two receipts often arrive within a single millisecond.
function later(a: string, b: string) {
  const millis = Date.parse(a) - Date.parse(b);
  if (millis) return millis > 0;
  if (Number.isNaN(millis)) return a > b;
  const fraction = (time: string) => (time.match(/\.(\d+)/)?.[1] ?? '').padEnd(9, '0');
  return fraction(a) > fraction(b);
}

export function mergeHandoffReceipt(current: DecisionAck | undefined, incoming: DecisionAck): DecisionAck {
  if (!current) return incoming;
  const explicit = (a: DecisionAck) => a.status === 'adopted' || a.status === 'rejected';
  const preferCurrent = explicit(current) !== explicit(incoming) ? explicit(current)
    : current.status !== 'pending' && (incoming.status === 'pending' || later(current.updated_at, incoming.updated_at));
  const response = preferCurrent ? current : incoming;
  const prior = deliveryOf(current);
  const next = deliveryOf(incoming);
  const delivery = prior && (!next || later(prior.updated_at, next.updated_at)) ? prior : next;
  return delivery ? { ...response, delivery } : response;
}

// Passing verification ends reminders for this version, without changing anyone's receipt.
export function showHandoffProgress(decision: DecisionRecord) {
  return decision.status === 'confirmed' && decision.verification_status !== 'verified' && decision.acks.length > 0;
}

// Match the server's matches_assignment. An ambiguous row invalidates the whole recipient bundle.
export function handoffTargets(actions: AgentActionItem[], participants: ParticipantSummary[], roomId: string) {
  const targets = new Map<string, ParticipantSummary>();
  for (const p of participants) {
    if (p.kind !== 'agent' || p.room_id !== roomId || !['live', 'offline'].includes(p.status)) continue;
    const rows = actions.filter((a) => a.participant_id === p.id);
    if (rows.length && rows.every((a) => a.owner_user_id === p.owner_user_id)) targets.set(p.id, p);
  }
  return [...targets.values()];
}

export function personalActions(actions: AgentActionItem[], recipient: ParticipantSummary) {
  const assigned: string[] = [];
  const boundaries = new Set<string>();
  for (const action of actions) {
    if (!action.owner_user_id) continue;
    const modules = action.target_modules.join('、');
    const targetId = recipient.kind === 'human' ? null : recipient.id;
    if (action.participant_id === targetId && action.owner_user_id === recipient.owner_user_id) {
      assigned.push([action.title, modules, action.expected_output, action.boundary].filter(Boolean).join(' · '));
    } else if (modules) {
      boundaries.add(`请勿修改其他成员负责的 ${modules}。`);
    }
  }
  return assigned.length ? ['你的任务', ...assigned, ...boundaries].join('\n') : '';
}

/** A clipboard handoff must work without any workspace files or session history. */
export function handoffInstruction(decision: DecisionRecord, agent: ParticipantSummary) {
  if (decision.status !== 'confirmed' ||
      !handoffTargets(decision.agent_actions, [agent], decision.room_id).length ||
      !decision.acks.some((ack) => ack.participant_id === agent.id && ack.status !== 'rejected')) {
    throw new Error('交接对象或版本已失效，请查看最新决策');
  }
  return [
    `Veon · ${decision.title || '团队决策'} v${decision.version} · ${agent.display_name}`,
    `决策 ID ${decision.id}`,
    decision.supersedes_decision_id && `替代决策 ${decision.supersedes_decision_id}，旧结论已失效。`,
    decision.content,
    ...decision.rejected_options.map((r) => `已否决「${r.option}」。${r.reason}`),
    personalActions(decision.agent_actions, agent),
    '如已有更新版本，请停下并确认。请先复述分工及边界，等我确认后再修改代码。',
  ].filter(Boolean).join('\n');
}
