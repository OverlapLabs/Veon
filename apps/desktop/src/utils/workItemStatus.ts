import type { WorkItemStatus } from '../types/protocol';

export const WORK_ITEM_STATUS_LABEL: Record<WorkItemStatus, string> = {
  backlog: '待排期',
  ready: '就绪',
  in_progress: '进行中',
  in_review: '评审中',
  blocked: '阻塞',
  verified: '已验收',
  cancelled: '已取消',
};

export const WORK_ITEM_STATUSES = Object.keys(WORK_ITEM_STATUS_LABEL) as WorkItemStatus[];

export function statusLabel(status: WorkItemStatus, value: WorkItemStatus, hasEvidence: boolean, canVerify = hasEvidence) {
  const label = WORK_ITEM_STATUS_LABEL[value];
  if (status === 'cancelled' && value !== 'cancelled') {
    return value === 'verified' ? '已验收（需先恢复）' : `恢复为${label}`;
  }
  if (value === 'verified' && !canVerify) {
    return status === 'verified' && !hasEvidence ? '待复核' : '已验收（需有效证据）';
  }
  return label;
}
