import type { RoomSnapshotPayload, WorkItem } from '../types/protocol';

type Task = Pick<WorkItem, 'id' | 'project_id' | 'status' | 'task_room_id'>;

// Never repeat a create on an ambiguous response. Check both ends before opening a room.
export async function resolveTaskRoom(
  current: Task | undefined,
  created: RoomSnapshotPayload | undefined,
  read: (id: string) => Promise<RoomSnapshotPayload>,
) {
  if (!current) return { error: '暂时无法核对任务群，请刷新项目。' };
  if (current.status === 'cancelled') return { error: '工单已取消，已保留现有记录。' };
  if (!current.task_room_id) {
    return { error: created ? '任务群已解除关联，请查看最新工单。' : '尚未创建任务群，请检查连接后重试。' };
  }
  const snapshot = created ?? await read(current.task_room_id).catch(() => null);
  if (!snapshot) return { error: '工单已关联任务群，请刷新群聊列表或确认入群权限。' };
  const { room } = snapshot;
  if (room.id !== current.task_room_id || room.work_item_id !== current.id || room.project_id !== current.project_id) {
    return { error: '任务群关联已变化，请查看最新工单。' };
  }
  return { snapshot };
}
