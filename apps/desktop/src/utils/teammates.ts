import type { RoomSnapshotPayload, RoomSummary } from '../types/protocol';

export interface Teammate {
  userId: string;
  displayName: string;
  sharedRoomId: string;
  roomTitle: string;
}

export function recentTeammates(
  rooms: RoomSummary[], snapshots: Record<string, RoomSnapshotPayload>, target: RoomSnapshotPayload, userId: string,
): Teammate[] {
  const seen = new Set(target.participants.filter((p) => p.kind === 'human').map((p) => p.owner_user_id));
  seen.add(userId);
  const results: Teammate[] = [];
  for (const room of rooms) {
    const people = snapshots[room.id]?.participants.filter((p) =>
      p.room_id === room.id && p.kind === 'human' && p.status !== 'detached');
    if (!people?.some((p) => p.owner_user_id === userId)) continue;
    for (const person of people) {
      if (seen.has(person.owner_user_id)) continue;
      seen.add(person.owner_user_id);
      results.push({ userId: person.owner_user_id, displayName: person.display_name, sharedRoomId: room.id, roomTitle: room.title });
    }
  }
  return results;
}
