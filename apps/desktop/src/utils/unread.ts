import type { RoomMessage, RoomSnapshotPayload } from '../types/protocol';

export type UnreadByRoom = Record<string, ReadonlySet<string>>;
type Message = Pick<RoomMessage, 'id' | 'seq' | 'room_id' | 'sender_participant_id'>;

// The first snapshot establishes the baseline. Subsequent snapshots can fill a gap in live events.
export function unreadArrivals(
  state: UnreadByRoom, before: RoomSnapshotPayload | undefined, incoming: Message[],
  userId: string | undefined, source: 'snapshot' | 'live',
) {
  const roomId = incoming[0]?.room_id;
  if (!roomId || (!before && source === 'snapshot')) return state;
  const through = Math.max(before?.messages.at(-1)?.seq ?? 0, before?.latest_seq ?? 0);
  const me = userId && before?.participants.find((p) => p.owner_user_id === userId && p.kind === 'human');
  const pending = state[roomId];
  let next: Set<string> | undefined;
  for (const message of incoming) {
    if (message.room_id !== roomId || pending?.has(message.id)) continue;
    if (me && message.sender_participant_id === me.id) continue;
    if (message.seq <= through &&
      (source === 'snapshot' || before?.messages.some((m) => m.id === message.id))) continue;
    next ??= new Set(pending);
    next.add(message.id);
  }
  return next ? { ...state, [roomId]: next } : state;
}

// Only acknowledge the messages that were rendered. A later batch may already have arrived.
export function readMessages(state: UnreadByRoom, roomId: string, messages: Pick<RoomMessage, 'id' | 'room_id'>[]) {
  const pending = state[roomId];
  if (!pending?.size) return state;
  const next = new Set(pending);
  for (const message of messages) {
    if (message.room_id === roomId) next.delete(message.id);
  }
  if (next.size === pending.size) return state;
  const result = { ...state };
  if (next.size) result[roomId] = next;
  else delete result[roomId];
  return result;
}
