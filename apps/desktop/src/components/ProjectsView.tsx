import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  FileDiff,
  Flag,
  FolderKanban,
  Link2,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Unlink,
} from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type {
  AddEvidenceRequest,
  CreateWorkItemRequest,
  DecisionRecord,
  Project,
  ProjectSnapshot,
  RoomSnapshotPayload,
  RoomSummary,
  UpdateWorkItemRequest,
} from '../types/protocol';
import { RoadmapPatchModal } from './RoadmapPatchModal';
import { WORK_ITEM_STATUS_LABEL, WorkItemCard } from './WorkItemCard';

interface ProjectsViewProps {
  projects: Project[];
  projectsLoading: boolean;
  projectsLoaded: boolean;
  rooms: RoomSummary[];
  selectedProjectId: string | null;
  onSelectProjectId: (projectId: string | null) => void;
  onRefreshProjects: () => Promise<Project[]>;
  onProjectCreated: (project: Project) => void;
  onRoomSnapshot: (snapshot: RoomSnapshotPayload) => void;
  onRefreshRooms: () => Promise<RoomSummary[]>;
  onLinkProjectRoom: (projectId: string, roomId: string) => Promise<RoomSnapshotPayload>;
  onUnlinkProjectRoom: (projectId: string, roomId: string) => Promise<RoomSnapshotPayload>;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
  onOpenRoom: (roomId: string) => void;
}

export function ProjectsView({
  projects,
  projectsLoading,
  projectsLoaded,
  rooms,
  selectedProjectId,
  onSelectProjectId,
  onRefreshProjects,
  onProjectCreated,
  onRoomSnapshot,
  onRefreshRooms,
  onLinkProjectRoom,
  onUnlinkProjectRoom,
  onToast,
  onOpenRoom,
}: ProjectsViewProps) {
  const [snapshot, setSnapshot] = useState<ProjectSnapshot | null>(null);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [projectName, setProjectName] = useState('');
  const [repository, setRepository] = useState('');
  const [projectError, setProjectError] = useState<string | null>(null);

  const [milestoneTitle, setMilestoneTitle] = useState('');
  const [milestoneOutcome, setMilestoneOutcome] = useState('');
  const [milestoneError, setMilestoneError] = useState<{
    field: 'title' | 'outcome';
    message: string;
  } | null>(null);

  const [workItemTitle, setWorkItemTitle] = useState('');
  const [workItemOutcome, setWorkItemOutcome] = useState('');
  const [workItemMilestoneId, setWorkItemMilestoneId] = useState('');
  const [workItemError, setWorkItemError] = useState<{
    field: 'title' | 'outcome';
    message: string;
  } | null>(null);

  const [editingWorkItemId, setEditingWorkItemId] = useState<string | null>(null);
  const [selectedRoomToLink, setSelectedRoomToLink] = useState('');
  const [linkingRoom, setLinkingRoom] = useState(false);
  const [activeView, setActiveView] = useState<'roadmap' | 'decisions'>('roadmap');
  const [saving, setSaving] = useState(false);
  const [roomLoadingId, setRoomLoadingId] = useState<string | null>(null);
  const [patchModalDecision, setPatchModalDecision] = useState<DecisionRecord | null>(null);
  const [rollingBackPatchId, setRollingBackPatchId] = useState<string | null>(null);

  const projectNameInputRef = useRef<HTMLInputElement | null>(null);
  const milestoneTitleInputRef = useRef<HTMLInputElement | null>(null);
  const milestoneOutcomeInputRef = useRef<HTMLInputElement | null>(null);
  const workItemTitleInputRef = useRef<HTMLInputElement | null>(null);
  const workItemOutcomeInputRef = useRef<HTMLInputElement | null>(null);

  const isListLoading = projectsLoading || !projectsLoaded;

  const projectNameById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const project of projects) {
      map[project.id] = project.name;
    }
    return map;
  }, [projects]);

  const loadSnapshot = async (projectId: string | null) => {
    if (!projectId) {
      setSnapshot(null);
      return;
    }
    setSnapshotLoading(true);
    try {
      const result = await veonClient.getProject(projectId);
      setSnapshot(result.snapshot);
    } catch (err) {
      onToast('error', `加载项目详情失败：${String(err)}`);
    } finally {
      setSnapshotLoading(false);
    }
  };

  const loadProjects = async () => {
    try {
      const list = await onRefreshProjects();
      const nextId =
        selectedProjectId && list.some((project) => project.id === selectedProjectId)
          ? selectedProjectId
          : list[0]?.id ?? null;
      onSelectProjectId(nextId);
      await loadSnapshot(nextId);
    } catch (err) {
      onToast('error', `加载项目失败：${String(err)}`);
    }
  };

  useEffect(() => {
    void loadProjects();
    // Refresh projects once when entering the Projects workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!selectedProjectId) {
      if (projects.length > 0 && projectsLoaded) {
        onSelectProjectId(projects[0].id);
      } else {
        setSnapshot(null);
      }
      return;
    }
    if (snapshot?.project.id !== selectedProjectId) {
      setEditingWorkItemId(null);
      setSelectedRoomToLink('');
      void loadSnapshot(selectedProjectId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProjectId, projectsLoaded]);

  const refreshSnapshot = async (projectId = selectedProjectId) => {
    if (!projectId) return;
    await loadSnapshot(projectId);
  };

  const executionProgress = useMemo(() => {
    if (!snapshot || snapshot.work_items.length === 0) return 0;
    const complete = snapshot.work_items.filter((item) =>
      ['in_review', 'verified', 'cancelled'].includes(item.status),
    ).length;
    return Math.round((complete / snapshot.work_items.length) * 100);
  }, [snapshot]);

  const verificationProgress = useMemo(() => {
    if (!snapshot || snapshot.work_items.length === 0) return 0;
    const verified = snapshot.work_items.filter((item) => item.status === 'verified').length;
    return Math.round((verified / snapshot.work_items.length) * 100);
  }, [snapshot]);

  const workItemsByMilestone = useMemo(() => {
    const counts: Record<string, { total: number; executed: number; verified: number }> = {};
    if (!snapshot) return counts;
    for (const item of snapshot.work_items) {
      if (!item.milestone_id) continue;
      const cur = counts[item.milestone_id] ?? { total: 0, executed: 0, verified: 0 };
      cur.total += 1;
      if (['in_review', 'verified', 'cancelled'].includes(item.status)) cur.executed += 1;
      if (item.status === 'verified') cur.verified += 1;
      counts[item.milestone_id] = cur;
    }
    return counts;
  }, [snapshot]);

  const workItemById = useMemo(() => {
    const map: Record<string, string> = {};
    if (!snapshot) return map;
    for (const item of snapshot.work_items) {
      map[item.id] = item.title;
    }
    return map;
  }, [snapshot]);

  const linkedRooms = useMemo(() => {
    if (!snapshot) return [] as RoomSummary[];
    return rooms.filter((room) => room.project_id === snapshot.project.id);
  }, [rooms, snapshot]);

  const linkableRooms = useMemo(() => {
    if (!snapshot) return [] as RoomSummary[];
    return rooms.filter((room) => room.project_id !== snapshot.project.id);
  }, [rooms, snapshot]);

  const createProject = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (!projectName.trim()) {
      setProjectError('请填写项目名称（必填）。');
      projectNameInputRef.current?.focus();
      return;
    }
    setProjectError(null);
    setSaving(true);
    try {
      const result = await veonClient.createProject({
        name: projectName.trim(),
        ...(repository.trim() ? { repository: repository.trim() } : {}),
      });
      setProjectName('');
      setRepository('');
      onProjectCreated(result.snapshot.project);
      onSelectProjectId(result.snapshot.project.id);
      setSnapshot(result.snapshot);
      onToast('success', '项目已创建');
    } catch (err) {
      onToast('error', `创建项目失败：${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const createMilestone = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedProjectId || saving) return;
    if (!milestoneTitle.trim()) {
      setMilestoneError({ field: 'title', message: '请填写里程碑标题（必填）。' });
      milestoneTitleInputRef.current?.focus();
      return;
    }
    if (!milestoneOutcome.trim()) {
      setMilestoneError({
        field: 'outcome',
        message: '目标结果为必填项，请填写该里程碑的预期结果后再添加。',
      });
      milestoneOutcomeInputRef.current?.focus();
      return;
    }
    setMilestoneError(null);
    setSaving(true);
    try {
      const result = await veonClient.createMilestone(selectedProjectId, {
        title: milestoneTitle.trim(),
        target_outcome: milestoneOutcome.trim(),
      });
      setSnapshot(result.snapshot);
      setMilestoneTitle('');
      setMilestoneOutcome('');
      onToast('success', '里程碑已添加');
    } catch (err) {
      onToast('error', `添加里程碑失败：${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const createWorkItem = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedProjectId || saving) return;
    if (!workItemTitle.trim()) {
      setWorkItemError({ field: 'title', message: '请填写工单标题（必填）。' });
      workItemTitleInputRef.current?.focus();
      return;
    }
    if (!workItemOutcome.trim()) {
      setWorkItemError({
        field: 'outcome',
        message: '目标结果为必填项，请填写可验收的结果说明后再添加。',
      });
      workItemOutcomeInputRef.current?.focus();
      return;
    }
    setWorkItemError(null);
    setSaving(true);
    const request: CreateWorkItemRequest = {
      title: workItemTitle.trim(),
      target_outcome: workItemOutcome.trim(),
      acceptance_criteria: [],
      ...(workItemMilestoneId ? { milestone_id: workItemMilestoneId } : {}),
      owner_user_id: undefined,
      uncertainty: 'medium',
      effort_estimate: undefined,
      depends_on_work_item_ids: [],
    };
    try {
      const result = await veonClient.createWorkItem(selectedProjectId, request);
      setSnapshot(result.snapshot);
      setWorkItemTitle('');
      setWorkItemOutcome('');
      setWorkItemMilestoneId('');
      onToast('success', '功能工单已添加');
    } catch (err) {
      onToast('error', `添加工单失败：${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateWorkItem = async (workItemId: string, request: UpdateWorkItemRequest) => {
    if (!selectedProjectId) return;
    setSaving(true);
    try {
      const result = await veonClient.updateWorkItem(selectedProjectId, workItemId, request);
      setSnapshot(result.snapshot);
      if (request.status && !request.title && !request.target_outcome) {
        onToast('success', `工单状态已更新为「${WORK_ITEM_STATUS_LABEL[request.status]}」`);
      } else {
        onToast('success', '工单已更新');
      }
    } catch (err) {
      onToast('error', `更新工单失败：${String(err)}`);
      throw err;
    } finally {
      setSaving(false);
    }
  };

  const handleAddWorkItemEvidence = async (workItemId: string, request: AddEvidenceRequest) => {
    if (!selectedProjectId) return;
    setSaving(true);
    try {
      const result = await veonClient.addWorkItemEvidence(selectedProjectId, workItemId, request);
      setSnapshot(result.snapshot);
      onToast('success', '已添加验收证据，现在可以将该工单标记为「已验收」');
    } catch (err) {
      onToast('error', `添加验收证据失败：${String(err)}`);
      throw err;
    } finally {
      setSaving(false);
    }
  };

  const handleRollbackPatch = async (patchId: string) => {
    if (!selectedProjectId || rollingBackPatchId) return;
    setRollingBackPatchId(patchId);
    try {
      const result = await veonClient.rollbackRoadmapPatch(selectedProjectId, patchId);
      setSnapshot(result.snapshot);
      onToast('success', '已回滚该路线图补丁并恢复至应用前快照');
    } catch (err) {
      onToast('error', `回滚补丁失败：${String(err)}`);
    } finally {
      setRollingBackPatchId(null);
    }
  };

  const openWorkItemRoom = async (workItemId: string) => {
    if (!selectedProjectId || roomLoadingId) return;
    setRoomLoadingId(workItemId);
    try {
      const room = await veonClient.createWorkItemRoom(selectedProjectId, workItemId);
      onRoomSnapshot(room);
      await refreshSnapshot(selectedProjectId);
      onOpenRoom(room.room.id);
      onToast('success', '已打开任务群');
    } catch (err) {
      onToast('error', `打开任务群失败：${String(err)}`);
    } finally {
      setRoomLoadingId(null);
    }
  };

  const handleLinkWorkItemRoom = async (workItemId: string, roomId: string) => {
    if (!selectedProjectId || roomLoadingId) return;
    setRoomLoadingId(workItemId);
    try {
      const room = await veonClient.linkWorkItemRoom(selectedProjectId, workItemId, {
        room_id: roomId,
      });
      onRoomSnapshot(room);
      await refreshSnapshot(selectedProjectId);
      onToast('success', `已将群聊「${room.room.title}」关联到工单`);
    } catch (err) {
      onToast('error', `关联工单群聊失败：${String(err)}`);
    } finally {
      setRoomLoadingId(null);
    }
  };

  const handleUnlinkWorkItemRoom = async (workItemId: string) => {
    if (!selectedProjectId || roomLoadingId) return;
    setRoomLoadingId(workItemId);
    try {
      const result = await veonClient.unlinkWorkItemRoom(selectedProjectId, workItemId);
      setSnapshot(result.snapshot);
      await onRefreshRooms();
      onToast('info', '已取消工单的任务群关联');
    } catch (err) {
      onToast('error', `取消工单群聊关联失败：${String(err)}`);
    } finally {
      setRoomLoadingId(null);
    }
  };

  const handleLinkExistingRoomToProject = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedProjectId || !selectedRoomToLink || linkingRoom) return;
    setLinkingRoom(true);
    try {
      const room = await onLinkProjectRoom(selectedProjectId, selectedRoomToLink);
      setSelectedRoomToLink('');
      await refreshSnapshot(selectedProjectId);
      onToast('success', `已将已有群聊「${room.room.title}」关联到当前项目`);
    } catch (err) {
      onToast('error', `关联群聊失败：${String(err)}`);
    } finally {
      setLinkingRoom(false);
    }
  };

  const handleUnlinkRoomFromProject = async (roomId: string) => {
    if (!selectedProjectId || linkingRoom) return;
    setLinkingRoom(true);
    try {
      await onUnlinkProjectRoom(selectedProjectId, roomId);
      await refreshSnapshot(selectedProjectId);
      onToast('info', '已取消群聊与当前项目的关联');
    } catch (err) {
      onToast('error', `取消关联失败：${String(err)}`);
    } finally {
      setLinkingRoom(false);
    }
  };

  return (
    <div className="project-workspace">
      <aside className="project-list-pane" aria-label="项目列表">
        <div className="pane-heading">
          <div>
            <span className="eyebrow">ROADMAP</span>
            <h2>项目</h2>
          </div>
          <button
            className="icon-btn"
            type="button"
            onClick={() => void loadProjects()}
            title="刷新项目"
            aria-label="刷新项目"
          >
            <RefreshCw size={16} className={isListLoading ? 'spin' : ''} />
          </button>
        </div>

        <form className="project-create-form" onSubmit={(event) => void createProject(event)}>
          <input
            ref={projectNameInputRef}
            className={projectError ? 'is-invalid' : ''}
            value={projectName}
            onChange={(event) => {
              setProjectName(event.target.value);
              if (projectError) setProjectError(null);
            }}
            placeholder="项目名称（必填）"
            aria-label="项目名称"
            aria-required="true"
            aria-invalid={Boolean(projectError)}
          />
          <input
            value={repository}
            onChange={(event) => setRepository(event.target.value)}
            placeholder="仓库标识（可选）"
            aria-label="仓库标识"
          />
          {projectError && (
            <div className="form-error-hint compact" role="alert">
              <AlertCircle size={13} />
              <span>{projectError}</span>
            </div>
          )}
          <button className="btn btn-primary btn-sm" type="submit" disabled={saving}>
            <Plus size={14} /> 新建项目
          </button>
        </form>

        <div className="project-list">
          {projects.map((project) => {
            const roomCount = rooms.filter((room) => room.project_id === project.id).length;
            return (
              <button
                key={project.id}
                type="button"
                className={`project-list-item${project.id === selectedProjectId ? ' active' : ''}`}
                onClick={() => {
                  onSelectProjectId(project.id);
                  void loadSnapshot(project.id);
                }}
              >
                <FolderKanban size={16} />
                <span>
                  <strong>{project.name}</strong>
                  <small>
                    {project.repository ?? '未绑定仓库'}
                    {roomCount > 0 ? ` · ${roomCount} 个群聊` : ''}
                  </small>
                </span>
              </button>
            );
          })}
          {projects.length === 0 && isListLoading && (
            <div className="project-list-loading">
              <RefreshCw size={13} className="spin" />
              <span>正在加载项目列表...</span>
            </div>
          )}
          {projects.length === 0 && !isListLoading && (
            <div className="empty-list">还没有项目，可在上方新建。</div>
          )}
        </div>
      </aside>

      <main className="project-main">
        {(isListLoading || snapshotLoading) && !snapshot ? (
          <div className="empty-state">
            <RefreshCw size={26} className="spin" />
            <h3>正在加载项目</h3>
            <p>正在同步项目路线图、工单与关联群聊。</p>
          </div>
        ) : snapshot ? (
          <>
            <header className="project-header">
              <div>
                <span className="eyebrow">PROJECT WORKSPACE</span>
                <h1>{snapshot.project.name}</h1>
                <p>
                  {snapshot.project.repository ?? '独立项目容器'} · 已关联 {linkedRooms.length} 个群聊
                </p>
              </div>
              <button
                className="btn btn-secondary"
                type="button"
                onClick={() => void Promise.all([refreshSnapshot(), onRefreshRooms()])}
              >
                <RefreshCw size={15} className={snapshotLoading ? 'spin' : ''} /> 刷新
              </button>
            </header>

            <nav className="project-tabs" aria-label="项目工作区">
              <button
                type="button"
                className={activeView === 'roadmap' ? 'active' : ''}
                onClick={() => setActiveView('roadmap')}
              >
                路线图与工单
              </button>
              <button
                type="button"
                className={activeView === 'decisions' ? 'active' : ''}
                onClick={() => setActiveView('decisions')}
              >
                决策账本 <span>{snapshot.decisions.length}</span>
              </button>
            </nav>

            {activeView === 'roadmap' ? (
              <>
                <section className="project-progress-grid" aria-label="项目进度">
                  <ProgressCard label="执行完成度" value={executionProgress} tone="blue" />
                  <ProgressCard label="验收完成度" value={verificationProgress} tone="green" />
                </section>

                <section className="project-section">
                  <div className="section-heading">
                    <div>
                      <span className="eyebrow">LINKED CHATS</span>
                      <h2>关联群聊</h2>
                    </div>
                    <span className="muted">{linkedRooms.length} 个群聊</span>
                  </div>

                  {linkedRooms.length > 0 ? (
                    <div className="linked-room-list">
                      {linkedRooms.map((room) => {
                        const workItemTitle = room.work_item_id
                          ? workItemById[room.work_item_id] ?? null
                          : null;
                        return (
                          <div className="linked-room-card" key={room.id}>
                            <div className="linked-room-main">
                              <MessageSquare size={15} className="linked-room-icon" />
                              <div className="linked-room-info">
                                <strong>{room.title}</strong>
                                <div className="linked-room-tags">
                                  <span className="work-meta-badge">
                                    {workItemTitle ? `工单：${workItemTitle}` : '项目群聊'}
                                  </span>
                                  {room.state === 'archived' && (
                                    <span className="work-meta-badge unlinked">已归档</span>
                                  )}
                                </div>
                              </div>
                            </div>
                            <div className="linked-room-actions">
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => onOpenRoom(room.id)}
                              >
                                <ArrowUpRight size={13} />
                                <span>进入群聊</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                disabled={linkingRoom}
                                onClick={() => void handleUnlinkRoomFromProject(room.id)}
                                title="取消此群聊与当前项目的关联"
                              >
                                <Unlink size={13} />
                                <span>取消关联</span>
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="section-empty-hint">
                      当前项目还没有关联群聊，可在下方选择已有群聊直接关联，或从工单新建任务群。
                    </div>
                  )}

                  <form
                    className="inline-form room-link-form"
                    onSubmit={(event) => void handleLinkExistingRoomToProject(event)}
                  >
                    <select
                      value={selectedRoomToLink}
                      onChange={(event) => setSelectedRoomToLink(event.target.value)}
                      aria-label="选择已有群聊关联到当前项目"
                      disabled={linkableRooms.length === 0 || linkingRoom}
                    >
                      <option value="">
                        {linkableRooms.length === 0
                          ? rooms.length === 0
                            ? '暂无可关联的已有群聊'
                            : '所有已有群聊均已关联到当前项目'
                          : '选择已有群聊关联到当前项目...'}
                      </option>
                      {linkableRooms.map((room) => {
                        const otherProjectName = room.project_id
                          ? projectNameById[room.project_id] ?? '其他项目'
                          : null;
                        return (
                          <option key={room.id} value={room.id}>
                            {room.title}
                            {otherProjectName ? `（当前属：${otherProjectName}）` : ''}
                          </option>
                        );
                      })}
                    </select>
                    <button
                      className="btn btn-secondary btn-sm"
                      type="submit"
                      disabled={!selectedRoomToLink || linkingRoom}
                    >
                      <Link2 size={14} /> 关联已有群聊
                    </button>
                  </form>
                </section>

                <section className="project-section">
                  <div className="section-heading">
                    <div>
                      <span className="eyebrow">MILESTONES</span>
                      <h2>里程碑</h2>
                    </div>
                    <span className="muted">{snapshot.milestones.length} 个阶段</span>
                  </div>

                  {snapshot.milestones.map((milestone) => {
                    const stats = workItemsByMilestone[milestone.id];
                    const execPct =
                      stats && stats.total > 0
                        ? Math.round((stats.executed / stats.total) * 100)
                        : 0;
                    const verifyPct =
                      stats && stats.total > 0
                        ? Math.round((stats.verified / stats.total) * 100)
                        : 0;
                    return (
                      <article className="roadmap-card" key={milestone.id}>
                        <div className="roadmap-card-head">
                          <strong>{milestone.title}</strong>
                          <span className="work-meta-badge milestone">
                            <Flag size={11} />
                            <span>
                              {stats
                                ? `${stats.total} 项工单 · 执行 ${execPct}% · 验收 ${verifyPct}%`
                                : '0 项工单'}
                            </span>
                          </span>
                        </div>
                        <p>{milestone.target_outcome}</p>
                        {stats && stats.total > 0 && (
                          <div className="milestone-dual-bars">
                            <div className="milestone-bar-row">
                              <span>执行 {execPct}%</span>
                              <div className="progress-track blue">
                                <i style={{ width: `${execPct}%` }} />
                              </div>
                            </div>
                            <div className="milestone-bar-row">
                              <span>验收 {verifyPct}%</span>
                              <div className="progress-track green">
                                <i style={{ width: `${verifyPct}%` }} />
                              </div>
                            </div>
                          </div>
                        )}
                      </article>
                    );
                  })}

                  <form
                    className="roadmap-create-form"
                    noValidate
                    onSubmit={(event) => void createMilestone(event)}
                  >
                    <div className="roadmap-create-fields">
                      <label className="form-field">
                        <span className="form-field-label">
                          里程碑标题 <span className="required-mark">*</span>
                        </span>
                        <input
                          ref={milestoneTitleInputRef}
                          className={milestoneError?.field === 'title' ? 'is-invalid' : ''}
                          value={milestoneTitle}
                          onChange={(event) => {
                            setMilestoneTitle(event.target.value);
                            if (milestoneError?.field === 'title') setMilestoneError(null);
                          }}
                          placeholder="例如：首版联调完成"
                          aria-label="里程碑标题"
                          aria-required="true"
                          aria-invalid={milestoneError?.field === 'title'}
                        />
                      </label>
                      <label className="form-field">
                        <span className="form-field-label">
                          目标结果 <span className="required-mark">*</span>
                          <span className="field-required-tag">必填</span>
                        </span>
                        <input
                          ref={milestoneOutcomeInputRef}
                          className={milestoneError?.field === 'outcome' ? 'is-invalid' : ''}
                          value={milestoneOutcome}
                          onChange={(event) => {
                            setMilestoneOutcome(event.target.value);
                            if (milestoneError?.field === 'outcome') setMilestoneError(null);
                          }}
                          placeholder="必填：描述该阶段可验收的交付结果"
                          aria-label="里程碑目标结果"
                          aria-required="true"
                          aria-invalid={milestoneError?.field === 'outcome'}
                        />
                      </label>
                      <button
                        className="btn btn-secondary btn-sm roadmap-submit-btn"
                        type="submit"
                        disabled={saving}
                      >
                        <Plus size={14} /> 添加里程碑
                      </button>
                    </div>
                    {milestoneError && (
                      <div className="form-error-hint" role="alert">
                        <AlertCircle size={14} />
                        <span>{milestoneError.message}</span>
                      </div>
                    )}
                  </form>
                </section>

                <section className="project-section">
                  <div className="section-heading">
                    <div>
                      <span className="eyebrow">WORK ITEMS</span>
                      <h2>功能工单</h2>
                    </div>
                    <span className="muted">{snapshot.work_items.length} 项</span>
                  </div>

                  <div className="work-item-list">
                    {snapshot.work_items.map((item) => (
                      <WorkItemCard
                        key={item.id}
                        item={item}
                        allWorkItems={snapshot.work_items}
                        milestones={snapshot.milestones}
                        rooms={rooms}
                        projectNameById={projectNameById}
                        isEditing={editingWorkItemId === item.id}
                        saving={saving}
                        roomBusy={roomLoadingId === item.id}
                        onToggleEdit={() =>
                          setEditingWorkItemId((current) => (current === item.id ? null : item.id))
                        }
                        onUpdate={handleUpdateWorkItem}
                        onAddEvidence={handleAddWorkItemEvidence}
                        onOpenOrCreateRoom={openWorkItemRoom}
                        onLinkExistingRoom={handleLinkWorkItemRoom}
                        onUnlinkRoom={handleUnlinkWorkItemRoom}
                        onOpenRoom={onOpenRoom}
                      />
                    ))}
                  </div>

                  <form
                    className="roadmap-create-form"
                    noValidate
                    onSubmit={(event) => void createWorkItem(event)}
                  >
                    <div className="roadmap-create-fields work-item-fields">
                      <label className="form-field">
                        <span className="form-field-label">
                          工单标题 <span className="required-mark">*</span>
                        </span>
                        <input
                          ref={workItemTitleInputRef}
                          className={workItemError?.field === 'title' ? 'is-invalid' : ''}
                          value={workItemTitle}
                          onChange={(event) => {
                            setWorkItemTitle(event.target.value);
                            if (workItemError?.field === 'title') setWorkItemError(null);
                          }}
                          placeholder="例如：支持群聊关联项目"
                          aria-label="工单标题"
                          aria-required="true"
                          aria-invalid={workItemError?.field === 'title'}
                        />
                      </label>
                      <label className="form-field">
                        <span className="form-field-label">
                          可验收目标结果 <span className="required-mark">*</span>
                          <span className="field-required-tag">必填</span>
                        </span>
                        <input
                          ref={workItemOutcomeInputRef}
                          className={workItemError?.field === 'outcome' ? 'is-invalid' : ''}
                          value={workItemOutcome}
                          onChange={(event) => {
                            setWorkItemOutcome(event.target.value);
                            if (workItemError?.field === 'outcome') setWorkItemError(null);
                          }}
                          placeholder="必填：明确完成标准或验收结果"
                          aria-label="工单目标结果"
                          aria-required="true"
                          aria-invalid={workItemError?.field === 'outcome'}
                        />
                      </label>
                      <label className="form-field work-item-milestone-field">
                        <span className="form-field-label">所属里程碑</span>
                        <select
                          value={workItemMilestoneId}
                          onChange={(event) => setWorkItemMilestoneId(event.target.value)}
                          aria-label="所属里程碑"
                        >
                          <option value="">未分配阶段</option>
                          {snapshot.milestones.map((milestone) => (
                            <option key={milestone.id} value={milestone.id}>
                              {milestone.title}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        className="btn btn-secondary btn-sm roadmap-submit-btn"
                        type="submit"
                        disabled={saving}
                      >
                        <Plus size={14} /> 添加工单
                      </button>
                    </div>
                    {workItemError && (
                      <div className="form-error-hint" role="alert">
                        <AlertCircle size={14} />
                        <span>{workItemError.message}</span>
                      </div>
                    )}
                  </form>
                </section>
              </>
            ) : (
              <>
                <section className="project-section">
                  <div className="section-heading">
                    <div>
                      <span className="eyebrow">DECISION LEDGER</span>
                      <h2>项目决策账本</h2>
                    </div>
                    <span className="muted">
                      汇聚所有关联群聊的生效与历史决策（共 {snapshot.decisions.length} 条）
                    </span>
                  </div>
                  {snapshot.decisions.length === 0 ? (
                    <div className="empty-state compact">
                      <Sparkles size={24} />
                      <h3>还没有关联决策</h3>
                      <p>在关联群聊中拍板确认结构化决策后，会自动索引到此账本中。</p>
                    </div>
                  ) : (
                    <div className="patch-list">
                      {[...snapshot.decisions].reverse().map((dec) => {
                        const isEffective =
                          dec.status === 'confirmed' ||
                          dec.status === 'handed_off' ||
                          dec.status === 'verified';
                        const sourceRoom = rooms.find((r) => r.id === dec.room_id);
                        return (
                          <article
                            className={`patch-card${dec.status === 'superseded' ? ' superseded' : ''}`}
                            key={dec.id}
                          >
                            <div className="patch-card-heading">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <strong>{dec.title || '结构化决策'}</strong>
                                <span
                                  className={`workflow-pill ${
                                    dec.status === 'verified'
                                      ? 'green'
                                      : isEffective
                                        ? 'blue'
                                        : dec.status === 'draft'
                                          ? 'amber'
                                          : 'neutral'
                                  }`}
                                >
                                  v{dec.version} · {dec.status}
                                </span>
                                {dec.evidences.length > 0 && (
                                  <span className="workflow-pill green">
                                    {dec.evidences.length} 项证据
                                  </span>
                                )}
                              </div>
                              <time>{formatDate(dec.created_at)}</time>
                            </div>
                            <p style={{ whiteSpace: 'pre-wrap' }}>{dec.content}</p>
                            <div className="patch-meta" style={{ alignItems: 'center' }}>
                              <span>
                                来源群：{sourceRoom?.title ?? dec.room_id.slice(0, 8)}
                                {dec.rejected_options.length > 0
                                  ? ` · 否决 ${dec.rejected_options.length} 项`
                                  : ''}
                              </span>
                              <div style={{ display: 'flex', gap: 6 }}>
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  onClick={() => onOpenRoom(dec.room_id)}
                                >
                                  <ArrowUpRight size={12} />
                                  <span>进入原群</span>
                                </button>
                                {isEffective && (
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-sm"
                                    onClick={() => setPatchModalDecision(dec)}
                                  >
                                    <Sparkles size={12} />
                                    <span>生成路线图补丁</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>

                <section className="project-section">
                  <div className="section-heading">
                    <div>
                      <span className="eyebrow">ROADMAP PATCHES</span>
                      <h2>路线图变更与回滚记录</h2>
                    </div>
                    <span className="muted">{snapshot.patches.length} 条补丁</span>
                  </div>
                  {snapshot.patches.length === 0 ? (
                    <div className="empty-state compact">
                      <FileDiff size={24} />
                      <h3>还没有应用过路线图补丁</h3>
                      <p>点击上方任意生效决策的「生成路线图补丁」，经 Diff 审阅后应用。</p>
                    </div>
                  ) : (
                    <div className="patch-list">
                      {[...snapshot.patches].reverse().map((patch) => {
                        const sourceDec = snapshot.decisions.find(
                          (d) => d.id === patch.source_decision_id,
                        );
                        return (
                          <article
                            className={`patch-card${patch.rolled_back_at ? ' superseded' : ''}`}
                            key={patch.id}
                          >
                            <div className="patch-card-heading">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <strong>
                                  {sourceDec?.title || `决策 ${patch.source_decision_id.slice(0, 8)}`}
                                </strong>
                                {patch.rolled_back_at ? (
                                  <span className="workflow-pill amber">已回滚</span>
                                ) : (
                                  <span className="workflow-pill green">已生效</span>
                                )}
                              </div>
                              <time>{formatDate(patch.created_at)}</time>
                            </div>
                            <p>
                              {patch.ai_provenance?.diff_summary ??
                                `${patch.operations.length} 项路线图操作`}
                            </p>
                            <div className="patch-meta" style={{ alignItems: 'center' }}>
                              <span>
                                {patch.ai_provenance
                                  ? `${patch.ai_provenance.synthesizer} · 置信度 ${Math.round(patch.ai_provenance.confidence * 100)}%`
                                  : '人工提交'}{' '}
                                · {patch.operations.length} 项操作
                              </span>
                              {!patch.rolled_back_at && (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  disabled={rollingBackPatchId === patch.id}
                                  onClick={() => void handleRollbackPatch(patch.id)}
                                >
                                  <RotateCcw size={12} />
                                  <span>
                                    {rollingBackPatchId === patch.id ? '回滚中…' : '回滚此补丁'}
                                  </span>
                                </button>
                              )}
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              </>
            )}
          </>
        ) : projects.length === 0 ? (
          <div className="empty-state">
            <FolderKanban size={30} />
            <h3>还没有项目</h3>
            <p>从左侧创建项目后，即可关联已有群聊、规划里程碑与功能工单。</p>
          </div>
        ) : (
          <div className="empty-state">
            <FolderKanban size={30} />
            <h3>选择一个项目</h3>
            <p>从左侧选择项目以查看里程碑、工单和关联群聊。</p>
          </div>
        )}
      </main>

      {patchModalDecision && snapshot && (
        <RoadmapPatchModal
          decision={patchModalDecision}
          projectSnapshot={snapshot}
          onApplied={(nextSnap) => setSnapshot(nextSnap)}
          onToast={onToast}
          onClose={() => setPatchModalDecision(null)}
        />
      )}
    </div>
  );
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
}

function ProgressCard({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone: 'blue' | 'green';
}) {
  return (
    <div className="progress-card">
      <div>
        <span>{label}</span>
        <strong>{value}%</strong>
      </div>
      <div className={`progress-track ${tone}`}>
        <i style={{ width: `${value}%` }} />
      </div>
    </div>
  );
}
