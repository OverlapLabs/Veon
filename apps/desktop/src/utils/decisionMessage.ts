import type { Checkpoint, DecisionRecord, ParticipantSummary, RoomMessage } from '../types/protocol';

// The server resolves typed and selected mentions. A name in prose can refer to another session.
export function messageMatchesAgent(
  message: RoomMessage, agent: ParticipantSummary, decisions: DecisionRecord[], checkpoints: Checkpoint[],
) {
  if (message.room_id !== agent.room_id || message.kind === 'system') return false;
  if (message.sender_participant_id === agent.id || message.mentions.includes(agent.id)) return true;
  const version = findDecisionForMessage(message, decisions, checkpoints);
  return !!version && (version.acks.some((ack) => ack.participant_id === agent.id) ||
    version.agent_actions.some((action) => action.participant_id === agent.id && action.owner_user_id === agent.owner_user_id));
}

export function findDecisionForMessage(msg: RoomMessage, decisions: DecisionRecord[], checkpoints: Checkpoint[]) {
  if (msg.kind !== 'decision') return;
  const published = decisions.filter((d) => d.room_id === msg.room_id && d.status !== 'draft');
  // A message can arrive before its decision update. Never guess a different version in that window.
  if (msg.decision_id != null) return published.find((d) => d.id === msg.decision_id);
  const seals = checkpoints.filter((cp) => cp.room_id === msg.room_id &&
    cp.kind === 'decision' && cp.boundary_seq + 1 === msg.seq);
  const linked = published.filter((d) => seals.some((cp) => cp.id === d.source_checkpoint_id));
  if (linked.length === 1) return linked[0];
  const legacy = published.filter((d) => d.content === msg.content);
  return legacy.length === 1 ? legacy[0] : undefined;
}

export function latestRevision(decision: DecisionRecord, decisions: DecisionRecord[]) {
  if (decision.status !== 'superseded') return;
  const seen = new Set<string>();
  let current = decision;
  while (current.status === 'superseded') {
    if (seen.has(current.id)) return;
    seen.add(current.id);
    const candidates = decisions.filter((d) => d.room_id === decision.room_id &&
      d.status !== 'draft' && d.supersedes_decision_id === current.id);
    if (candidates.length !== 1) return;
    current = candidates[0];
  }
  return current.status === 'confirmed' ? current : undefined;
}
