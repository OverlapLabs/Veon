import type { Project, ProjectRole, ProjectStatus } from '../types/protocol';

export const projectStatuses: Record<ProjectStatus, string> = {
  planning: '规划中', active: '进行中', paused: '已暂停',
  in_review: '待验收', completed: '已完成', archived: '已归档',
};
export const projectRoles: Record<ProjectRole, string> = {
  owner: '项目负责人', member: '执行人', reviewer: '验收人', viewer: '只读成员',
};

export function projectAccess(project: Project | undefined, userId: string) {
  const owner = !!project && project.created_by === userId;
  const role = owner ? 'owner' : project?.members?.find((m) => m.user_id === userId)?.role;
  const locked = project?.status === 'completed' || project?.status === 'archived';
  const manage = owner && !locked;
  const edit = manage || (!locked && role === 'member');
  const review = manage || (!locked && role === 'reviewer');
  return { role, owner, locked, manage, edit, review, evidence: edit || review };
}

export type ProjectAccess = ReturnType<typeof projectAccess>;

export function localDay(now = new Date()) {
  return [String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')].join('-');
}
