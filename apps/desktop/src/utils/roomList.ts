import type { RoomSummary } from '../types/protocol';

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
