import type { RoomSummary } from '../types/protocol';
import { later } from './timestamp.ts';

// Track room snapshots and governance events separately from message timestamps.
// A late PATCH must never undo a newer selection or archive.
export function latestRules(previous: RoomSummary | undefined, incoming: RoomSummary) {
  if (previous?.id === incoming.id && (later(previous.updated_at, incoming.updated_at) ||
    (previous.updated_at === incoming.updated_at && !previous.governance_policy.decision_agent_id &&
      incoming.governance_policy.decision_agent_id))) return previous;
  return incoming;
}

export function applyRules(room: RoomSummary, rules: RoomSummary) {
  if (room.id !== rules.id || room === rules) return room;
  return {
    ...room,
    dri_user_id: rules.dri_user_id,
    governance_policy: rules.governance_policy,
    updated_at: later(rules.updated_at, room.updated_at) ? rules.updated_at : room.updated_at,
  };
}
