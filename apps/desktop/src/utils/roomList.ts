import type { RoomSummary } from '../types/protocol';
import { later } from './timestamp.ts';

export type RoomListState = 'loading' | 'ready' | 'error';

export function refreshRoomRows(before: RoomSummary[], current: RoomSummary[], response: RoomSummary[]) {
  if (before === current) return response;
  const start = new Map(before.map((room) => [room.id, room]));
  const live = new Map(current.map((room) => [room.id, room]));
  const received = new Set(response.map((room) => room.id));
  // Preserve a new membership, but never restore a previously listed room the server omitted.
  const added = current.filter((room) => !start.has(room.id) && !received.has(room.id));
  const refreshed = response.map((row) => {
    const changed = live.get(row.id);
    return changed && changed !== start.get(row.id) && !later(row.updated_at, changed.updated_at)
      ? changed : row;
  });
  return [...added, ...refreshed].sort((a, b) =>
    later(a.updated_at, b.updated_at) ? -1 : later(b.updated_at, a.updated_at) ? 1 : 0);
}

// Use only beside a visible project label. The canonical title stays searchable and unchanged.
export function groupedRoomTitle(
  room: Pick<RoomSummary, 'project_id' | 'work_item_id' | 'title'>,
  projectName?: string | null,
) {
  if (!room.project_id || !room.work_item_id || !projectName) return room.title;
  const prefix = `${projectName} · `;
  if (!room.title.startsWith(prefix)) return room.title;
  return room.title.slice(prefix.length).trim() || room.title;
}

export function nextRoomId(rooms: Pick<RoomSummary, 'id'>[], current: string | null, step: 1 | -1) {
  if (!rooms.length) return null;
  const index = rooms.findIndex((room) => room.id === current);
  if (index < 0) return rooms[step === 1 ? 0 : rooms.length - 1].id;
  return rooms[(index + step + rooms.length) % rooms.length].id;
}
