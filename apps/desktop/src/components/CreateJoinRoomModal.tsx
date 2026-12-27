import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import type { CreateRoomRequest, Project } from '../types/protocol';
import { roomEntryError } from '../utils/roomEntry';

interface CreateJoinRoomModalProps {
  initialTab: 'create' | 'join';
  projects?: Project[];
  onCreate: (request: CreateRoomRequest) => Promise<void>;
  onJoin: (inviteToken: string) => Promise<void>;
  onClose: () => void;
}

export function CreateJoinRoomModal({
  initialTab, projects = [], onCreate, onJoin, onClose,
}: CreateJoinRoomModalProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const entry = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState(initialTab);
  const [title, setTitle] = useState('');
  const [projectId, setProjectId] = useState('');
  const [limit, setLimit] = useState(2);
  const [options, setOptions] = useState(false);
  const [inviteToken, setInviteToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const creating = tab === 'create';
  const project = projects.find((p) => p.id === projectId);
  const missing = creating && !!projectId && !project;
  const canSubmit = !submitting && !missing && !!(creating ? title : inviteToken).trim();

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);

  useEffect(() => { entry.current?.focus(); }, [tab]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError('');
    try {
      if (creating) {
        await onCreate({
          title: title.trim(), mode: 'standalone', default_turn_limit: limit, project_id: project?.id,
        });
      } else {
        await onJoin(inviteToken.trim());
      }
      onClose();
    } catch (err) {
      setError(roomEntryError(tab, err));
      setSubmitting(false);
    }
  }

  return (
    <dialog ref={dialog} className="discussion-dialog room-entry-dialog" aria-label={creating ? '新建群聊' : '邀请码加入'}
      onCancel={(e) => { e.preventDefault(); if (!submitting) onClose(); }}>
      <form className="modal-card" onSubmit={handleSubmit} aria-busy={submitting}>
        <div className="modal-head">
          <div className="room-entry-tabs">
            {(['create', 'join'] as const).map((value) => (
              <button key={value} type="button" className={`tab-pill${tab === value ? ' active' : ''}`}
                aria-pressed={tab === value} disabled={submitting}
                onClick={() => { setTab(value); setError(''); }}>
                {value === 'create' ? '新建群聊' : '邀请码加入'}
              </button>
            ))}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} disabled={submitting}
            aria-label="关闭" title="关闭 (Esc)">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          {creating ? (
            <>
              <div className="field">
                <label htmlFor="roomTitle">群名称</label>
                <input ref={entry} id="roomTitle" className="input" value={title} disabled={submitting}
                  onChange={(e) => { setTitle(e.target.value); setError(''); }} placeholder="例如，分页接口讨论" required />
              </div>
              <button type="button" className="room-options-toggle" aria-expanded={options}
                aria-controls="room-options" disabled={submitting} onClick={() => setOptions(!options)}>
                {options ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                更多设置
                <span title={project?.name}>{missing ? '项目不可用' : project?.name ?? '独立快速群'} · {limit} 轮</span>
              </button>
              <div id="room-options" hidden={!options}>
                {(projects.length > 0 || missing) && (
                  <div className="field">
                    <label htmlFor="roomProject">关联项目（可选）</label>
                    <select id="roomProject" className="select" value={projectId} disabled={submitting}
                      onChange={(e) => { setProjectId(e.target.value); setError(''); }}>
                      <option value="">暂不关联</option>
                      {missing && <option value={projectId} disabled>项目不可用</option>}
                      {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                    <span className="field-hint">
                      {project ? '项目成员可见已确认的结论和否决理由，原讨论保留在群内。'
                        : '可稍后关联项目。需要任务群时，在工单内创建或关联。'}
                    </span>
                  </div>
                )}
                <div className="field">
                  <label htmlFor="turnLimit">Agent 连续发言上限</label>
                  <select id="turnLimit" className="select" value={limit} disabled={submitting}
                    onChange={(e) => setLimit(Number(e.target.value))}>
                    {Array.from({ length: 10 }, (_, i) => <option value={i + 1} key={i}>{i + 1} 轮</option>)}
                  </select>
                </div>
              </div>
            </>
          ) : (
            <div className="field">
              <label htmlFor="inviteToken">邀请码</label>
              <input ref={entry} id="inviteToken" className="input" value={inviteToken} disabled={submitting}
                autoComplete="off" spellCheck={false} required placeholder="粘贴队友分享的邀请码"
                onChange={(e) => { setInviteToken(e.target.value); setError(''); }} />
            </div>
          )}
          {missing ? <div role="alert">项目已不可用，请在更多设置中重新选择。</div>
            : error && <div role="alert">{error}</div>}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={submitting}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
            {submitting ? '处理中…' : creating ? '创建' : '加入'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
