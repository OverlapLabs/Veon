import type { AiProvenance, ParticipantSummary, RoomSnapshotPayload } from '../types/protocol';

// Snapshots preserve join order. Availability affects execution, never the group's choice.
export function decisionAgentFor(
  { room, participants }: RoomSnapshotPayload,
  currentUserId: string,
  localDeviceId: string | null,
) {
  const agents = participants.filter((p) =>
    p.room_id === room.id && p.kind === 'agent' && p.status !== 'detached');
  const pinned = agents.find((p) => p.id === room.governance_policy.decision_agent_id);
  const selected = pinned ?? agents.at(0);
  let reason = '';
  if (!selected) reason = '群内暂无 Agent';
  else if (!localDeviceId) reason = '浏览器无法调用 Agent';
  else if (selected.status === 'dormant') reason = '决策 Agent 已休眠';
  else if (selected.status !== 'live') reason = '决策 Agent 已离线';
  else if (selected.owner_user_id !== currentUserId) reason = '仅拥有者可调用此 Agent';
  else if (selected.device_id !== localDeviceId) reason = '此 Agent 未接入本机';
  else if (selected.adapter_kind !== 'codex') reason = '此 Agent 暂不支持独立提炼';
  return {
    agents, selected, pinnedId: pinned?.id ?? '',
    target: selected && !reason ? decisionAgentName(selected, participants) : '本地规则',
    localId: selected && !reason ? selected.id : null,
    reason,
  };
}

export type DecisionAgent = ReturnType<typeof decisionAgentFor>;

export function decisionAgentName(agent: ParticipantSummary, participants: ParticipantSummary[], showOwner = false) {
  const sameName = participants.filter((p) =>
    p.room_id === agent.room_id && p.kind === 'agent' && p.display_name === agent.display_name);
  if (!showOwner && sameName.length <= 1) return agent.display_name;
  const owner = participants.find((p) =>
    p.room_id === agent.room_id && p.kind === 'human' && p.owner_user_id === agent.owner_user_id);
  const label = owner?.display_name ?? '成员';
  const ambiguous = sameName.length > 1 && (!owner || participants.some((p) =>
    p.room_id === agent.room_id && p.kind === 'human' && p.owner_user_id !== owner.owner_user_id && p.display_name === label) ||
    sameName.some((p) => p.id !== agent.id && p.owner_user_id === agent.owner_user_id));
  const position = sameName.findIndex((p) => p.id === agent.id) + 1;
  return [agent.display_name, label, ambiguous && position > 0 && `#${position}`].filter(Boolean).join(' · ');
}

// A saved draft can predate the current assignment, or even the provenance id field.
export function decisionSource(source: AiProvenance, participants: ParticipantSummary[]) {
  if (source.synthesizer === 'local_runner') return '本地规则';
  if (source.synthesizer !== 'local_agent') return source.synthesizer;
  const agent = participants.find((p) =>
    p.kind === 'agent' && p.id === source.synthesizer_participant_id);
  return agent ? decisionAgentName(agent, participants) : '本地 Agent';
}
