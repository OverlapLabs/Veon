import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ArrowUpRight, CheckCircle2, FileDiff, FolderKanban, Plus, RefreshCw } from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type {
  CreateWorkItemRequest,
  Project,
  ProjectSnapshot,
  RoomSummary,
  UpdateWorkItemRequest,
  WorkItem,
} from '../types/protocol';

interface ProjectsViewProps {
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
  onOpenRoom: (roomId: string) => void;
}

const statusLabel: Record<string, string> = {
  backlog: '待排期',
  ready: '就绪',
  in_progress: '进行中',
  in_review: '评审中',
  blocked: '阻塞',
  verified: '已验收',
  cancelled: '已取消',
};

export function ProjectsView({ onToast, onOpenRoom }: ProjectsViewProps) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [snapshot, setSnapshot] = useState<ProjectSnapshot | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [projectName, setProjectName] = useState('');
  const [repository, setRepository] = useState('');
  const [milestoneTitle, setMilestoneTitle] = useState('');
  const [milestoneOutcome, setMilestoneOutcome] = useState('');
  const [workItemTitle, setWorkItemTitle] = useState('');
  const [workItemOutcome, setWorkItemOutcome] = useState('');
  const [workItemMilestoneId, setWorkItemMilestoneId] = useState('');
  const [activeView, setActiveView] = useState<'roadmap' | 'decisions'>('roadmap');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [roomLoadingId, setRoomLoadingId] = useState<string | null>(null);
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [roomPickerItemId, setRoomPickerItemId] = useState<string | null>(null);
  const [projectRoomPickerOpen, setProjectRoomPickerOpen] = useState(false);
  const [projectRoomId, setProjectRoomId] = useState('');
  const [projectRoomWorkItemId, setProjectRoomWorkItemId] = useState('');
  const [editingWorkItemId, setEditingWorkItemId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<UpdateWorkItemRequest | null>(null);
  const [milestoneError, setMilestoneError] = useState<string | null>(null);

  const loadProjects = async () => {
    setLoading(true);
    try {
      const [result, roomResult] = await Promise.all([
        veonClient.listProjects(),
        veonClient.listRooms(true),
      ]);
      setProjects(result.projects);
      setRooms(roomResult.rooms);
      const nextId = selectedId && result.projects.some((project) => project.id === selectedId)
        ? selectedId
        : result.projects[0]?.id ?? null;
      setSelectedId(nextId);
      if (nextId) setSnapshot((await veonClient.getProject(nextId)).snapshot);
      else setSnapshot(null);
    } catch (err) {
      onToast('error', `加载项目失败：${String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadProjects();
    // The project view owns its initial fetch. Subsequent refreshes are explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshSnapshot = async (projectId = selectedId) => {
    if (!projectId) return;
    try {
      setSnapshot((await veonClient.getProject(projectId)).snapshot);
    } catch (err) {
      onToast('error', `刷新项目失败：${String(err)}`);
    }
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

  const createProject = async (event: FormEvent) => {
    event.preventDefault();
    if (!projectName.trim() || saving) return;
    setSaving(true);
    try {
      const result = await veonClient.createProject({
        name: projectName.trim(),
        ...(repository.trim() ? { repository: repository.trim() } : {}),
      });
      setProjectName('');
      setRepository('');
      setProjects((current) => [...current, result.snapshot.project]);
      setSelectedId(result.snapshot.project.id);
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
    if (!selectedId || saving) return;
    if (!milestoneTitle.trim()) {
      setMilestoneError('请输入里程碑标题');
      return;
    }
    if (!milestoneOutcome.trim()) {
      setMilestoneError('请填写目标结果，这是必填项');
      return;
    }
    setSaving(true);
    try {
      const result = await veonClient.createMilestone(selectedId, {
        title: milestoneTitle.trim(),
        target_outcome: milestoneOutcome.trim(),
      });
      setSnapshot(result.snapshot);
      setMilestoneTitle('');
      setMilestoneOutcome('');
      setMilestoneError(null);
      onToast('success', '里程碑已添加');
    } catch (err) {
      onToast('error', `添加里程碑失败：${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const createWorkItem = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedId || !workItemTitle.trim() || !workItemOutcome.trim() || saving) return;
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
      const result = await veonClient.createWorkItem(selectedId, request);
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

  const openWorkItemRoom = async (workItemId: string) => {
    if (!selectedId || roomLoadingId) return;
    setRoomLoadingId(workItemId);
    try {
      const room = await veonClient.createWorkItemRoom(selectedId, workItemId);
      setRooms((current) => current.map((entry) => entry.id === room.room.id ? room.room : entry));
      await refreshSnapshot();
      onOpenRoom(room.room.id);
      onToast('success', '已打开任务群');
    } catch (err) {
      onToast('error', `打开任务群失败：${String(err)}`);
    } finally {
      setRoomLoadingId(null);
    }
  };

  const beginEditWorkItem = (item: WorkItem) => {
    setEditingWorkItemId(item.id);
    setRoomPickerItemId(null);
    setEditDraft({
      title: item.title,
      target_outcome: item.target_outcome,
      ...(item.milestone_id ? { milestone_id: item.milestone_id } : {}),
      status: item.status,
    });
  };

  const saveWorkItem = async (item: WorkItem) => {
    if (!selectedId || !editDraft || saving) return;
    setSaving(true);
    try {
      const result = await veonClient.updateWorkItem(selectedId, item.id, editDraft);
      setSnapshot(result.snapshot);
      setEditingWorkItemId(null);
      setEditDraft(null);
      onToast('success', '工单已更新');
    } catch (err) {
      onToast('error', `更新工单失败：${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const changeWorkItemStatus = async (item: WorkItem, status: WorkItem['status']) => {
    if (!selectedId || status === item.status || saving) return;
    setSaving(true);
    try {
      const result = await veonClient.updateWorkItem(selectedId, item.id, {
        title: item.title,
        target_outcome: item.target_outcome,
        ...(item.milestone_id ? { milestone_id: item.milestone_id } : {}),
        status,
      });
      setSnapshot(result.snapshot);
      onToast('success', '工单状态已更新');
    } catch (err) {
      onToast('error', `更新状态失败：${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const linkExistingRoom = async (workItemId: string, roomId: string) => {
    if (!selectedId || roomLoadingId) return;
    setRoomLoadingId(workItemId);
    try {
      const room = await veonClient.linkWorkItemRoom(selectedId, workItemId, { room_id: roomId });
      setRooms((current) => current.map((entry) => entry.id === room.room.id ? room.room : entry));
      await refreshSnapshot();
      setRoomPickerItemId(null);
      onOpenRoom(room.room.id);
      onToast('success', '已有群聊已关联到工单');
    } catch (err) {
      onToast('error', `关联群聊失败：${String(err)}`);
    } finally {
      setRoomLoadingId(null);
    }
  };

  const linkProjectRoom = async (roomId: string) => {
    if (!selectedId || roomLoadingId) return;
    setRoomLoadingId('project');
    try {
      const room = await veonClient.linkProjectRoom(selectedId, {
        room_id: roomId,
        ...(projectRoomWorkItemId ? { work_item_id: projectRoomWorkItemId } : {}),
      });
      setRooms((current) => current.map((entry) => entry.id === room.room.id ? room.room : entry));
      await refreshSnapshot();
      setProjectRoomPickerOpen(false);
      setProjectRoomId('');
      setProjectRoomWorkItemId('');
      onOpenRoom(room.room.id);
      onToast('success', '已有群聊已关联到项目');
    } catch (err) {
      onToast('error', `关联项目失败：${String(err)}`);
    } finally {
      setRoomLoadingId(null);
    }
  };

  const roomById = useMemo(() => new Map(rooms.map((room) => [room.id, room])), [rooms]);
  const availableRooms = useMemo(
    () => rooms.filter((room) => !room.project_id && room.state !== 'archived'),
    [rooms],
  );
  const linkedProjectRooms = useMemo(
    () => selectedId ? rooms.filter((room) => room.project_id === selectedId) : [],
    [rooms, selectedId],
  );

  const handleWorkItemKeyDown = (event: ReactKeyboardEvent<HTMLElement>, item: WorkItem) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      beginEditWorkItem(item);
    }
  };

  return (
    <div className="project-workspace">
      <aside className="project-list-pane">
        <div className="pane-heading">
          <div><span className="eyebrow">ROADMAP</span><h2>项目</h2></div>
          <button className="icon-btn" type="button" onClick={() => void loadProjects()} title="刷新项目">
            <RefreshCw size={16} className={loading ? 'spin' : ''} />
          </button>
        </div>
        <form className="project-create-form" onSubmit={createProject}>
          <input value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="项目名称" aria-label="项目名称" />
          <input value={repository} onChange={(event) => setRepository(event.target.value)} placeholder="仓库标识（可选）" aria-label="仓库标识" />
          <button className="btn btn-primary btn-sm" type="submit" disabled={saving}><Plus size={14} /> 新建项目</button>
        </form>
        <div className="project-list">
          {loading ? <div className="empty-list">正在加载项目…</div> : projects.map((project) => (
            <button key={project.id} type="button" className={`project-list-item${project.id === selectedId ? ' active' : ''}`} onClick={() => { setSelectedId(project.id); void refreshSnapshot(project.id); }}>
              <FolderKanban size={17} />
              <span><strong>{project.name}</strong><small>{project.repository ?? '未绑定仓库'}</small></span>
            </button>
          ))}
          {!loading && projects.length === 0 && <div className="empty-list">还没有项目，从上方创建一个。</div>}
        </div>
      </aside>

      <main className="project-main">
        {loading && !snapshot ? (
          <div className="empty-state"><RefreshCw size={28} className="spin" /><h3>正在加载项目</h3><p>同步项目路线图和决策变更记录。</p></div>
        ) : snapshot ? (
          <>
            <header className="project-header">
              <div><span className="eyebrow">PROJECT WORKSPACE</span><h1>{snapshot.project.name}</h1><p>{snapshot.project.repository ?? '独立项目容器'}</p></div>
              <div className="project-header-actions">
                <button className="btn btn-secondary" type="button" onClick={() => setProjectRoomPickerOpen((open) => !open)}>关联已有群聊</button>
                <button className="btn btn-secondary" type="button" onClick={() => void refreshSnapshot()}><RefreshCw size={15} /> 刷新</button>
              </div>
            </header>
            {projectRoomPickerOpen && <section className="project-room-link-panel" aria-label="关联已有群聊">
              <div><strong>把已有群聊关联到当前项目</strong><p>可选一个工单。选择工单后，群聊也会成为该工单的任务群。</p></div>
              <div className="project-room-link-controls"><select value={projectRoomId} onChange={(event) => setProjectRoomId(event.target.value)} aria-label="选择已有群聊"><option value="">选择未关联群聊</option>{availableRooms.map((room) => <option key={room.id} value={room.id}>{room.title}</option>)}</select><select value={projectRoomWorkItemId} onChange={(event) => setProjectRoomWorkItemId(event.target.value)} aria-label="关联工单（可选）"><option value="">仅关联项目</option>{snapshot.work_items.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select><button className="btn btn-primary btn-sm" type="button" disabled={!projectRoomId || roomLoadingId !== null} onClick={() => void linkProjectRoom(projectRoomId)}>关联</button></div>
            </section>}
            {linkedProjectRooms.length > 0 && <div className="project-linked-room-summary"><span>已关联群聊</span>{linkedProjectRooms.map((room) => <button key={room.id} type="button" className="project-linked-room" onClick={() => onOpenRoom(room.id)}>{room.title}{room.work_item_id ? ' · 工单任务群' : ' · 项目群聊'}</button>)}</div>}
            <nav className="project-tabs" aria-label="项目工作区">
              <button type="button" className={activeView === 'roadmap' ? 'active' : ''} onClick={() => setActiveView('roadmap')}>路线图与工单</button>
              <button type="button" className={activeView === 'decisions' ? 'active' : ''} onClick={() => setActiveView('decisions')}>决策变更记录 <span>{snapshot.patches.length}</span></button>
            </nav>
            {activeView === 'roadmap' ? (
              <>
                <section className="project-progress-grid" aria-label="项目进度">
                  <ProgressCard label="执行完成度" value={executionProgress} tone="purple" />
                  <ProgressCard label="验收完成度" value={verificationProgress} tone="green" />
                </section>
                <section className="project-section">
                  <div className="section-heading"><div><span className="eyebrow">MILESTONES</span><h2>里程碑</h2></div><span className="muted">{snapshot.milestones.length} 个阶段</span></div>
                  {snapshot.milestones.map((milestone) => <article className="roadmap-card" key={milestone.id}><strong>{milestone.title}</strong><p>{milestone.target_outcome}</p></article>)}
                  <form className="inline-form milestone-form" onSubmit={createMilestone} noValidate><input value={milestoneTitle} onChange={(event) => { setMilestoneTitle(event.target.value); setMilestoneError(null); }} placeholder="里程碑标题（必填）" aria-label="里程碑标题（必填）" required /><input value={milestoneOutcome} onChange={(event) => { setMilestoneOutcome(event.target.value); setMilestoneError(null); }} placeholder="目标结果（必填）" aria-label="里程碑目标结果（必填）" required aria-invalid={milestoneError ? 'true' : undefined} /><button className="btn btn-secondary btn-sm" type="submit" disabled={saving}><Plus size={14} /> 添加</button></form>
                  {milestoneError && <p className="form-error" role="alert">{milestoneError}</p>}
                </section>
                <section className="project-section">
                  <div className="section-heading"><div><span className="eyebrow">WORK ITEMS</span><h2>功能工单</h2></div><span className="muted">{snapshot.work_items.length} 项</span></div>
                  <div className="work-item-list">{snapshot.work_items.map((item) => {
                    const linkedRoom = item.task_room_id ? roomById.get(item.task_room_id) : undefined;
                    const editing = editingWorkItemId === item.id && editDraft;
                    return <article className={`work-item-card${editing ? ' editing' : ''}`} key={item.id} tabIndex={0} onClick={() => beginEditWorkItem(item)} onKeyDown={(event) => handleWorkItemKeyDown(event, item)}>
                      {editing ? <div className="work-item-edit-form" onClick={(event) => event.stopPropagation()}>
                        <input value={editDraft.title} onChange={(event) => setEditDraft({ ...editDraft, title: event.target.value })} aria-label="工单标题" />
                        <input value={editDraft.target_outcome} onChange={(event) => setEditDraft({ ...editDraft, target_outcome: event.target.value })} aria-label="工单目标结果" />
                        <div className="work-item-edit-row"><select value={editDraft.milestone_id ?? ''} onChange={(event) => setEditDraft({ ...editDraft, milestone_id: event.target.value || undefined })} aria-label="所属里程碑"><option value="">未分配阶段</option>{snapshot.milestones.map((milestone) => <option key={milestone.id} value={milestone.id}>{milestone.title}</option>)}</select><select value={editDraft.status} onChange={(event) => setEditDraft({ ...editDraft, status: event.target.value as WorkItem['status'] })} aria-label="工单状态">{Object.entries(statusLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
                        <div className="work-item-edit-actions"><button className="btn btn-primary btn-sm" type="button" disabled={saving} onClick={() => void saveWorkItem(item)}>保存</button><button className="btn btn-ghost btn-sm" type="button" onClick={() => { setEditingWorkItemId(null); setEditDraft(null); }}>取消</button></div>
                      </div> : <><div className="work-item-copy"><div className="work-item-title-row"><strong>{item.title}</strong>{item.milestone_id && <span className="work-meta-tag">{snapshot.milestones.find((milestone) => milestone.id === item.milestone_id)?.title ?? '已关联里程碑'}</span>}</div><p>{item.target_outcome}</p>{linkedRoom ? <span className="work-room-link"><span>任务群</span> {linkedRoom.title}</span> : <span className="work-room-link muted">尚未关联任务群</span>}</div><select className={`work-status status-${item.status}`} value={item.status} onClick={(event) => event.stopPropagation()} onChange={(event) => void changeWorkItemStatus(item, event.target.value as WorkItem['status'])} aria-label={`${item.title} 状态`}>{Object.entries(statusLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>{item.status === 'verified' && <CheckCircle2 size={16} className="verified-icon" />}<button className="btn btn-ghost btn-sm" type="button" onClick={(event) => { event.stopPropagation(); beginEditWorkItem(item); }}>编辑</button><button className="btn btn-ghost btn-sm work-room-btn" type="button" disabled={roomLoadingId !== null} onClick={(event) => { event.stopPropagation(); void openWorkItemRoom(item.id); }}>{roomLoadingId === item.id ? <RefreshCw size={13} className="spin" /> : <ArrowUpRight size={13} />}{item.task_room_id ? '打开任务群' : '创建任务群'}</button>{!item.task_room_id && <button className="btn btn-ghost btn-sm" type="button" onClick={(event) => { event.stopPropagation(); setRoomPickerItemId(roomPickerItemId === item.id ? null : item.id); }}>{roomPickerItemId === item.id ? '收起关联' : '关联已有群聊'}</button>}</>}
                      {roomPickerItemId === item.id && !item.task_room_id && <div className="room-link-picker" onClick={(event) => event.stopPropagation()}><select defaultValue="" onChange={(event) => { if (event.target.value) void linkExistingRoom(item.id, event.target.value); }} aria-label="选择已有群聊"><option value="">选择未关联群聊</option>{availableRooms.map((room) => <option key={room.id} value={room.id}>{room.title}</option>)}</select><span>只显示尚未关联项目的群聊</span></div>}
                    </article>;
                  })}</div>
                  <form className="inline-form work-item-form" onSubmit={createWorkItem}><input value={workItemTitle} onChange={(event) => setWorkItemTitle(event.target.value)} placeholder="工单标题" aria-label="工单标题" /><input value={workItemOutcome} onChange={(event) => setWorkItemOutcome(event.target.value)} placeholder="可验收目标结果" aria-label="工单目标结果" /><select value={workItemMilestoneId} onChange={(event) => setWorkItemMilestoneId(event.target.value)} aria-label="所属里程碑"><option value="">未分配阶段</option>{snapshot.milestones.map((milestone) => <option key={milestone.id} value={milestone.id}>{milestone.title}</option>)}</select><button className="btn btn-secondary btn-sm" type="submit" disabled={saving}><Plus size={14} /> 添加</button></form>
                </section>
              </>
            ) : (
              <section className="project-section">
                <div className="section-heading"><div><span className="eyebrow">DECISION LEDGER</span><h2>决策变更记录</h2></div><span className="muted">只展示已落库路线图补丁</span></div>
                {snapshot.patches.length === 0 ? <div className="empty-state compact"><FileDiff size={26} /><h3>还没有路线图补丁</h3><p>确认群聊决策后，路线图增量会出现在这里。</p></div> : <div className="patch-list">{snapshot.patches.map((patch) => <article className="patch-card" key={patch.id}><div className="patch-card-heading"><strong>决策 {patch.source_decision_id}</strong><time>{formatDate(patch.created_at)}</time></div><p>{patch.ai_provenance?.diff_summary ?? `${patch.operations.length} 项路线图操作`}</p><div className="patch-meta"><span>{patch.ai_provenance ? `AI 置信度 ${Math.round(patch.ai_provenance.confidence * 100)}%` : '人工提交'}</span><span>{patch.operations.length} 项操作</span></div></article>)}</div>}
              </section>
            )}
          </>
        ) : <div className="empty-state"><FolderKanban size={30} /><h3>选择或创建项目</h3><p>路线图会从确认后的群聊决策逐步展开。</p></div>}
      </main>
    </div>
  );
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}

function ProgressCard({ label, value, tone }: { label: string; value: number; tone: 'purple' | 'green' }) {
  return <div className="progress-card"><div><span>{label}</span><strong>{value}%</strong></div><div className={`progress-track ${tone}`}><i style={{ width: `${value}%` }} /></div></div>;
}
