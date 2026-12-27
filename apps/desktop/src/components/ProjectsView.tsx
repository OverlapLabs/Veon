import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { ArrowUpRight, CheckCircle2, FileDiff, FolderKanban, Plus, RefreshCw } from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type {
  CreateWorkItemRequest,
  Project,
  ProjectSnapshot,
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

  const loadProjects = async () => {
    setLoading(true);
    try {
      const result = await veonClient.listProjects();
      setProjects(result.projects);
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
    if (!selectedId || !milestoneTitle.trim() || !milestoneOutcome.trim() || saving) return;
    setSaving(true);
    try {
      const result = await veonClient.createMilestone(selectedId, {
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
      await refreshSnapshot();
      onOpenRoom(room.room.id);
      onToast('success', '已打开任务群');
    } catch (err) {
      onToast('error', `打开任务群失败：${String(err)}`);
    } finally {
      setRoomLoadingId(null);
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
          {projects.map((project) => (
            <button key={project.id} type="button" className={`project-list-item${project.id === selectedId ? ' active' : ''}`} onClick={() => { setSelectedId(project.id); void refreshSnapshot(project.id); }}>
              <FolderKanban size={17} />
              <span><strong>{project.name}</strong><small>{project.repository ?? '未绑定仓库'}</small></span>
            </button>
          ))}
          {projects.length === 0 && <div className="empty-list">还没有项目，从左侧创建一个。</div>}
        </div>
      </aside>

      <main className="project-main">
        {loading && !snapshot ? (
          <div className="empty-state"><RefreshCw size={28} className="spin" /><h3>正在加载项目</h3><p>同步项目路线图和决策变更记录。</p></div>
        ) : snapshot ? (
          <>
            <header className="project-header">
              <div><span className="eyebrow">PROJECT WORKSPACE</span><h1>{snapshot.project.name}</h1><p>{snapshot.project.repository ?? '独立项目容器'}</p></div>
              <button className="btn btn-secondary" type="button" onClick={() => void refreshSnapshot()}><RefreshCw size={15} /> 刷新</button>
            </header>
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
                  <form className="inline-form" onSubmit={createMilestone}><input value={milestoneTitle} onChange={(event) => setMilestoneTitle(event.target.value)} placeholder="里程碑标题" aria-label="里程碑标题" /><input value={milestoneOutcome} onChange={(event) => setMilestoneOutcome(event.target.value)} placeholder="目标结果" aria-label="里程碑目标结果" /><button className="btn btn-secondary btn-sm" type="submit" disabled={saving}><Plus size={14} /> 添加</button></form>
                </section>
                <section className="project-section">
                  <div className="section-heading"><div><span className="eyebrow">WORK ITEMS</span><h2>功能工单</h2></div><span className="muted">{snapshot.work_items.length} 项</span></div>
                  <div className="work-item-list">{snapshot.work_items.map((item) => <article className="work-item-card" key={item.id}><div><strong>{item.title}</strong><p>{item.target_outcome}</p></div><span className={`work-status status-${item.status}`}>{statusLabel[item.status] ?? item.status}</span>{item.status === 'verified' && <CheckCircle2 size={16} className="verified-icon" />}<button className="btn btn-ghost btn-sm work-room-btn" type="button" disabled={roomLoadingId !== null} onClick={() => void openWorkItemRoom(item.id)}>{roomLoadingId === item.id ? <RefreshCw size={13} className="spin" /> : <ArrowUpRight size={13} />}{item.task_room_id ? '打开任务群' : '创建任务群'}</button></article>)}</div>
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
