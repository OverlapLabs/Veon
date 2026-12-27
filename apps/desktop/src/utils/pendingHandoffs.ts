import type { DecisionRecord, ParticipantSummary, RoomSummary } from '../types/protocol';
import { decisionAgentName } from './decisionAgent.ts';
import { handoffTargets, showHandoffProgress } from './handoff.ts';

export interface PendingHandoff {
  decisionId: string;
  title: string;
  version: number;
  agents: string[];
  count: number;
}

/** Count outstanding assignments, but open each decision only once. */
export function pendingHandoffs(
  room: Pick<RoomSummary, 'id' | 'state'>,
  decisions: DecisionRecord[],
  participants: ParticipantSummary[],
  userId: string,
): PendingHandoff[] {
  if (!userId || room.state === 'archived') return [];
  const mine = participants.filter((p) => p.owner_user_id === userId);
  const confirmed = decisions.filter((d) => d.room_id === room.id && d.status === 'confirmed');
  const replaced = new Set(confirmed.map((d) => d.supersedes_decision_id));
  const pending: PendingHandoff[] = [];
  for (const decision of confirmed) {
    if (replaced.has(decision.id) || !showHandoffProgress(decision)) continue;
    const agents = handoffTargets(decision.agent_actions, mine, room.id).filter((agent) => {
      const acks = decision.acks.filter((ack) => ack.participant_id === agent.id);
      return acks.length === 1 && ['pending', 'delivered', 'failed'].includes(acks[0].status);
    });
    if (!agents.length) continue;
    const recipients = new Set(agents.map((agent) => agent.id));
    pending.push({
      decisionId: decision.id,
      title: decision.title.trim() || decision.content.split('\n')[0] || '团队决策',
      version: decision.version,
      agents: agents.map((agent) => decisionAgentName(agent, participants)),
      count: decision.agent_actions.filter((a) => a.participant_id && recipients.has(a.participant_id)).length,
    });
  }
  return pending.reverse();
}
