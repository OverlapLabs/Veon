import type { DecisionRecord, Project, RoomLinkReview, RoomSummary, RoomUnlinkReview } from '../types/protocol';

export interface RoomLinkPlan {
  room: Pick<RoomSummary, 'id' | 'title' | 'project_id' | 'work_item_id'>;
  fromProject?: string;
  fromTask?: string;
  toProject?: Pick<Project, 'id' | 'name'>;
}

export function sharedDecisions(roomId: string, decisions: DecisionRecord[]) {
  return decisions.filter((d) => d.room_id === roomId &&
    (d.status === 'confirmed' || (d.status === 'superseded' && d.confirmed_at)));
}

export function roomLinkReview(plan: RoomLinkPlan, shared?: DecisionRecord[]): RoomLinkReview {
  return {
    project_id: plan.room.project_id,
    work_item_id: plan.room.work_item_id,
    target_room_id: null,
    ...(shared && { published_decision_ids: shared.map((d) => d.id) }),
  };
}

export function roomUnlinkReview(room: RoomLinkPlan['room']): RoomUnlinkReview {
  return { expected_room_id: room.id, ...(room.work_item_id && { expected_work_item_id: room.work_item_id }) };
}
