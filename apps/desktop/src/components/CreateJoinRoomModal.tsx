import { useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import type { RoomMode } from '../types/protocol';

interface CreateJoinRoomModalProps {
  initialTab: 'create' | 'join';
  onCreate: (title: string, mode: RoomMode, defaultTurnLimit: number) => Promise<void>;
  onJoin: (inviteToken: string, displayName?: string) => Promise<void>;
  onClose: () => void;
}

export function CreateJoinRoomModal({
  initialTab,
  onCreate,
  onJoin,
  onClose,
}: CreateJoinRoomModalProps) {
  const [tab, setTab] = useState<'create' | 'join'>(initialTab);
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<RoomMode>('persistent');
  const [turnLimit, setTurnLimit] = useState(2);
  const [inviteToken, setInviteToken] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
        await onCreate(title.trim(), mode, turnLimit);
      } else {
        if (!inviteToken.trim()) {
          setError('请粘贴队友分享的邀请码');
          return;
        }
        await onJoin(inviteToken.trim(), displayName.trim() || undefined);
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
      <form className="modal-card" onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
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
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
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
                    <option value="persistent">持久群聊</option>
                    <option value="ephemeral">临时群聊</option>
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="turnLimit">连续发言上限</label>
                  <input
                    id="turnLimit"
                    type="number"
                    min={1}
                    max={10}
                    className="input"
                    value={turnLimit}
                    onChange={(e) => setTurnLimit(Math.max(1, Math.min(10, Number(e.target.value) || 2)))}
                  />
                </div>
              </div>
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
              <div className="field">
                <label htmlFor="joinDisplayName">群昵称（可选）</label>
                <input
                  id="joinDisplayName"
                  className="input"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="默认沿用当前昵称"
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
