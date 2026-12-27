import type { DecisionRecord, Project, RoomLinkReview, RoomSummary, RoomUnlinkReview, WorkItem } from '../types/protocol';

export interface RoomLinkPlan {
  room: Pick<RoomSummary, 'id' | 'title' | 'project_id' | 'work_item_id'>;
  fromProject?: string;
  fromTask?: string;
  toProject?: Pick<Project, 'id' | 'name'>;
  toTask?: Pick<WorkItem, 'id' | 'title' | 'task_room_id' | 'depends_on_work_item_ids' | 'linked_decision_ids'>;
  replacedRoom?: string;
}

export function needsLinkReview({ room, toProject, toTask }: RoomLinkPlan) {
  return !toProject || !toTask || room.project_id !== toProject.id || !!room.work_item_id ||
    !!toTask.task_room_id || !!toTask.depends_on_work_item_ids.length || !!toTask.linked_decision_ids.length;
}

export function sharedDecisions(roomId: string, decisions: DecisionRecord[]) {
  return decisions.filter((d) => d.room_id === roomId &&
    (d.status === 'confirmed' || (d.status === 'superseded' && d.confirmed_at)));
}

export function roomLinkReview(plan: RoomLinkPlan, shared?: DecisionRecord[]): RoomLinkReview {
  return {
    project_id: plan.room.project_id,
    work_item_id: plan.room.work_item_id,
    target_room_id: plan.toTask?.task_room_id ?? null,
    ...(shared && { published_decision_ids: shared.map((d) => d.id) }),
  };
}

export function roomUnlinkReview(room: RoomLinkPlan['room']): RoomUnlinkReview {
  return { expected_room_id: room.id, ...(room.work_item_id && { expected_work_item_id: room.work_item_id }) };
}
