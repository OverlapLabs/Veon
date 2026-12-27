import { useEffect, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import type { Project, RoomMode } from '../types/protocol';

interface CreateJoinRoomModalProps {
  initialTab: 'create' | 'join';
  projects?: Project[];
  onCreate: (
    title: string,
    mode: RoomMode,
    defaultTurnLimit: number,
    projectId?: string | null,
  ) => Promise<void>;
  onJoin: (inviteToken: string, displayName?: string) => Promise<void>;
  onClose: () => void;
}

const DEFAULT_TURN_LIMIT = 2;
const MIN_TURN_LIMIT = 1;
const MAX_TURN_LIMIT = 10;

function clampTurnLimit(raw: string): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (Number.isNaN(parsed)) return DEFAULT_TURN_LIMIT;
  return Math.max(MIN_TURN_LIMIT, Math.min(MAX_TURN_LIMIT, parsed));
}

export function CreateJoinRoomModal({
  initialTab,
  projects = [],
  onCreate,
  onJoin,
  onClose,
}: CreateJoinRoomModalProps) {
  const [tab, setTab] = useState<'create' | 'join'>(initialTab);
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<RoomMode>('standalone');
  const [projectId, setProjectId] = useState('');
  const [turnLimitInput, setTurnLimitInput] = useState(String(DEFAULT_TURN_LIMIT));
  const [inviteToken, setInviteToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleTurnLimitChange = (raw: string) => {
    if (raw === '') {
      setTurnLimitInput('');
      return;
    }
    const parsed = Number.parseInt(raw, 10);
    if (Number.isNaN(parsed)) return;
    if (parsed > MAX_TURN_LIMIT) {
      setTurnLimitInput(String(MAX_TURN_LIMIT));
      return;
    }
    if (parsed < 0) {
      setTurnLimitInput(String(MIN_TURN_LIMIT));
      return;
    }
    setTurnLimitInput(String(parsed));
  };

  const handleTurnLimitBlur = () => {
    setTurnLimitInput(String(clampTurnLimit(turnLimitInput)));
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      if (tab === 'create') {
        if (!title.trim()) {
          setError('请输入群聊名称');
          return;
        }
        const resolvedTurnLimit = clampTurnLimit(turnLimitInput);
        setTurnLimitInput(String(resolvedTurnLimit));
        await onCreate(title.trim(), mode, resolvedTurnLimit, projectId || null);
      } else {
        if (!inviteToken.trim()) {
          setError('请粘贴队友分享的邀请码');
          return;
        }
        await onJoin(inviteToken.trim());
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={tab === 'create' ? '新建群聊' : '邀请码加入'}
        noValidate
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-head">
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className={`tab-pill${tab === 'create' ? ' active' : ''}`}
              onClick={() => {
                setTab('create');
                setError(null);
              }}
            >
              新建群聊
            </button>
            <button
              type="button"
              className={`tab-pill${tab === 'join' ? ' active' : ''}`}
              onClick={() => {
                setTab('join');
                setError(null);
              }}
            >
              邀请码加入
            </button>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="关闭"
            title="关闭 (Esc)"
          >
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          {tab === 'create' ? (
            <>
              <div className="field">
                <label htmlFor="roomTitle">群名称</label>
                <input
                  id="roomTitle"
                  className="input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="输入群名称"
                  autoFocus
                  required
                />
              </div>
              <div className="field-row">
                <div className="field">
                  <label htmlFor="roomMode">类型</label>
                  <select
                    id="roomMode"
                    className="select"
                    value={mode}
                    onChange={(e) => setMode(e.target.value as RoomMode)}
                  >
                    <option value="standalone">快速任务群</option>
                    <option value="work_item">工单任务群</option>
                  </select>
                  <span className="field-hint">
                    默认创建独立快速任务群，聊出决策后可随时关联到项目与工单
                  </span>
                </div>
                <div className="field">
                  <label htmlFor="turnLimit">连续发言上限</label>
                  <input
                    id="turnLimit"
                    type="number"
                    min={MIN_TURN_LIMIT}
                    max={MAX_TURN_LIMIT}
                    className="input"
                    value={turnLimitInput}
                    onChange={(e) => handleTurnLimitChange(e.target.value)}
                    onBlur={handleTurnLimitBlur}
                  />
                  <span className="field-hint">
                    1–10 轮，控制 Agent 连续自动对话轮数，避免无限循环
                  </span>
                </div>
              </div>
              {projects.length > 0 && (
                <div className="field">
                  <label htmlFor="roomProject">关联项目（可选）</label>
                  <select
                    id="roomProject"
                    className="select"
                    value={projectId}
                    onChange={(e) => setProjectId(e.target.value)}
                  >
                    <option value="">暂不关联项目（独立快速群）</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <span className="field-hint">
                    保持自底向上：默认直接开始讨论，也可立即归属到现有项目下
                  </span>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="field">
                <label htmlFor="inviteToken">邀请码</label>
                <input
                  id="inviteToken"
                  className="input"
                  value={inviteToken}
                  onChange={(e) => setInviteToken(e.target.value)}
                  placeholder="inv_..."
                  autoFocus
                  required
                />
              </div>
            </>
          )}

          {error && <div className="connect-error">{error}</div>}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? '处理中...' : tab === 'create' ? '创建' : '加入'}
          </button>
        </div>
      </form>
    </div>
  );
}
