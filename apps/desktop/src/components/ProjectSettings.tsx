import { useState, type FormEvent } from 'react';
import { ArrowLeft, Plus, Trash2 } from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type { ProjectSnapshot, ProjectRole, ProjectStatus, SetProjectMemberRequest } from '../types/protocol';
import { projectRoles, projectStatuses } from '../utils/projectAccess';

interface Props {
  snapshot: ProjectSnapshot;
  canComplete: boolean;
  saving: boolean;
  onBusy: (busy: boolean) => void;
  onClose: () => void;
  onSaved: (next: ProjectSnapshot, message: string) => void;
}

const options = (['member', 'reviewer', 'viewer'] as const).map((role) =>
  <option key={role} value={role}>{projectRoles[role]}</option>);

export function ProjectSettings({ snapshot, canComplete, saving, onBusy, onClose, onSaved }: Props) {
  const { project, member_candidates } = snapshot;
  const [panel, setPanel] = useState<'info' | 'members'>('info');
  const [status, setStatus] = useState(project.status);
  const [start, setStart] = useState(project.start_date ?? '');
  const [due, setDue] = useState(project.due_date ?? '');
  const [candidate, setCandidate] = useState('');
  const [role, setRole] = useState<ProjectRole>('viewer');
  const [remove, setRemove] = useState('');
  const [error, setError] = useState('');
  const available = member_candidates.filter((c) => !project.members.some((m) => m.user_id === c.user_id));
  const completionBlocked = status === 'completed' && !canComplete;
  const invalidDates = !!start && !!due && start > due;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || completionBlocked || invalidDates) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get('name')).trim();
    if (!name) return setError('请填写项目名称');
    setError('');
    onBusy(true);
    try {
      const { snapshot: next } = await veonClient.updateProject(project.id, {
        name, status, goal: String(fields.get('goal')).trim(), repository: String(fields.get('repository')).trim(),
        start_date: start, due_date: due,
      });
      onSaved(next, '项目设置已保存');
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      onBusy(false);
    }
  }

  async function change(request: SetProjectMemberRequest) {
    if (saving) return;
    onBusy(true);
    setError('');
    try {
      const { snapshot: next } = await veonClient.setProjectMember(project.id, request);
      onSaved(next, request.role ? '成员权限已更新' : '已移除项目成员');
      setRemove('');
      setCandidate('');
    } catch (err) {
      setError(String(err));
    } finally {
      onBusy(false);
    }
  }

  return (
    <section className="project-settings">
      <div className="section-heading">
        <button className="btn btn-ghost btn-sm" type="button" disabled={saving} onClick={onClose}>
          <ArrowLeft size={14} /> 返回项目
        </button>
        <h2>项目设置</h2>
      </div>
      <nav className="project-tabs" aria-label="项目设置">
        {(['info', 'members'] as const).map((tab) => (
          <button key={tab} type="button" disabled={saving} aria-pressed={panel === tab}
            className={panel === tab ? 'active' : ''}
            onClick={() => { setPanel(tab); setError(''); setRemove(''); }}>
            {tab === 'info' ? '基本信息' : `成员与权限 · ${project.members.length}`}
          </button>
        ))}
      </nav>
      {error && <p role="alert" className="form-error-hint">{error}</p>}
      <form hidden={panel !== 'info'} onSubmit={save}>
        <fieldset disabled={saving} className="settings-fields">
          <label>项目名称<input className="input" required name="name" defaultValue={project.name} /></label>
          <label>项目阶段
            <select className="select" value={status} onChange={(e) => setStatus(e.target.value as ProjectStatus)}>
              {Object.entries(projectStatuses).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          <label className="wide">项目目标<textarea className="textarea" rows={2} name="goal"
            defaultValue={project.goal ?? ''} placeholder="期望交付的结果" /></label>
          <label>开始日期<input type="date" className="input" value={start} onChange={(e) => setStart(e.target.value)} /></label>
          <label>截止日期<input type="date" className="input" value={due} onChange={(e) => setDue(e.target.value)} /></label>
          <label className="wide">关联仓库<input className="input" name="repository" defaultValue={project.repository ?? ''} /></label>
          {invalidDates && <span className="form-error-hint wide" role="alert">截止日期不能早于开始日期</span>}
          {completionBlocked ? <span className="form-error-hint wide" role="alert">结项需要至少一张有效工单，且全部通过验收。</span>
            : (status === 'completed' || status === 'archived') &&
              <span className="wide muted">工单和路线图将变为只读。可在这里重新开启项目。</span>}
          <div className="wide">
            <button className="btn btn-primary btn-sm" disabled={completionBlocked || invalidDates}>
              {saving ? '保存中…' : '保存设置'}
            </button>
          </div>
        </fieldset>
      </form>
      {panel === 'members' && (
        <>
          <p className="muted">执行人可编辑工单，验收人可签收。项目权限不包含原群聊天记录。</p>
          {project.members.map((m) => (
            <div key={m.user_id} className="member-setting">
              <strong>{m.display_name}</strong>
              {m.role === 'owner' ? projectRoles.owner : remove === m.user_id ? (
                <>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={saving} onClick={() => setRemove('')}>取消</button>
                  <button type="button" className="btn btn-danger btn-sm" disabled={saving}
                    onClick={() => void change({ user_id: m.user_id })}>确认移除</button>
                </>
              ) : (
                <>
                  <select className="select" value={m.role} disabled={saving} aria-label={`${m.display_name} 的项目角色`}
                    onChange={(e) => void change({ user_id: m.user_id, role: e.target.value as ProjectRole })}>{options}</select>
                  <button type="button" className="icon-btn" disabled={saving} title="移除项目成员"
                    aria-label={`移除 ${m.display_name}`} onClick={() => setRemove(m.user_id)}><Trash2 size={14} /></button>
                </>
              )}
            </div>
          ))}
          {available.length ? (
            <div className="member-setting">
              <select className="select" aria-label="选择关联群成员" value={candidate} disabled={saving}
                onChange={(e) => setCandidate(e.target.value)}>
                <option value="">选择关联群成员</option>
                {available.map((c) => <option key={c.user_id} value={c.user_id}>{c.display_name}</option>)}
              </select>
              <select className="select" aria-label="新成员角色" value={role} disabled={saving}
                onChange={(e) => setRole(e.target.value as ProjectRole)}>{options}</select>
              <button type="button" className="btn btn-secondary btn-sm" disabled={!candidate || saving}
                onClick={() => void change({ user_id: candidate, role })}><Plus size={13} />添加</button>
            </div>
          ) : <p className="muted">暂无其他可添加成员。关联群聊后，可以在这里邀请群成员。</p>}
        </>
      )}
    </section>
  );
}
