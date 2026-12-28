import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import type { CreateRoomRequest } from '../types/protocol';
import { roomEntryError, type CreationRetry } from '../utils/roomEntry';
import { useEditorDialog } from './useEditorDialog';

interface CreateJoinRoomModalProps {
  suspended: boolean;
  initialTab: 'create' | 'join';
  newTopic: boolean;
  canPickSession: boolean;
  onCreate: (request: CreateRoomRequest, retry: CreationRetry | undefined, pickSession: boolean) => Promise<CreationRetry | null>;
  onReload: () => void;
  onJoin: (inviteToken: string) => Promise<void>;
  onClose: () => void;
}

export function CreateJoinRoomModal({
  initialTab, newTopic, canPickSession, onCreate, onJoin, onReload, onClose, suspended,
}: CreateJoinRoomModalProps) {
  const dialog = useEditorDialog(suspended);
  const entry = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState(initialTab);
  const [title, setTitle] = useState('');
  const [limit, setLimit] = useState(2);
  const [options, setOptions] = useState(false);
  const [pickSession, setPickSession] = useState(false);
  const [inviteToken, setInviteToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [retries, setRetries] = useState<Record<string, CreationRetry>>({});
  const creating = tab === 'create';
  const formKey = JSON.stringify([title.trim(), limit]);
  const retry = creating ? retries[formKey] : undefined;
  const checking = retry?.status === 'unknown';
  const canSubmit = !submitting && !!(creating ? title : inviteToken).trim();
  const action = !creating ? '加入' : checking ? '核对创建结果' : retry ? '重试创建' : '创建';

  function cancel() {
    if (submitting) return;
    if (Object.keys(retries).length) onReload();
    onClose();
  }

  useEffect(() => { entry.current?.focus(); }, [tab, suspended]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError('');
    try {
      if (creating) {
        const next = await onCreate({
          title: title.trim(), mode: 'standalone', default_turn_limit: limit,
        }, retry, canPickSession && pickSession);
        if (next) {
          setRetries((prev) => ({ ...prev, [formKey]: next }));
          setSubmitting(false);
          return;
        }
      } else {
        await onJoin(inviteToken.trim());
      }
      onClose();
    } catch (err) {
      setError(roomEntryError(tab, err));
      setSubmitting(false);
    }
  }

  if (suspended) return null;
  return (
    <dialog ref={dialog} className="discussion-dialog room-entry-dialog" aria-label={creating ? '新建群聊' : '邀请码加入'}
      onCancel={(e) => { e.preventDefault(); cancel(); }}>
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
          <button type="button" className="icon-btn" onClick={cancel} disabled={submitting}
            aria-label="关闭" title="关闭 (Esc)">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          {creating ? (
            <>
              <div className="field">
                <label htmlFor="roomTitle">群名称 <span className="field-hint">要一起解决什么问题？</span></label>
                <input ref={entry} id="roomTitle" className="input" value={title} disabled={submitting}
                  onChange={(e) => { setTitle(e.target.value); setError(''); }} placeholder="例如，列表翻到底还会重复请求" required />
                {newTopic && <span className="field-hint">新群从空白开始，成员和会话需重新选择。</span>}
              </div>
              {canPickSession && (
                <label className="room-session-option">
                  <input type="checkbox" checked={pickSession} disabled={submitting}
                    onChange={(e) => setPickSession(e.target.checked)} />
                  建群后选择本地 Agent 会话
                </label>
              )}
              <button type="button" className="room-options-toggle" aria-expanded={options}
                aria-controls="room-options" disabled={submitting} onClick={() => setOptions(!options)}>
                {options ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                更多设置
                {!options && limit !== 2 && <span>Agent 最多连续发言 {limit} 轮</span>}
              </button>
              <div id="room-options" hidden={!options}>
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
          {checking ? <div role="alert">暂时无法确认创建结果。可再次核对，或返回群聊列表查看。</div>
            : error ? <div role="alert">{error}</div>
            : retry && <div role="status">还没查到这个群。重试不会重复建群。</div>}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={cancel} disabled={submitting}>
            {checking ? '查看群聊列表' : '取消'}
          </button>
          <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
            {submitting ? (checking ? '核对中…' : '处理中…') : action}
          </button>
        </div>
      </form>
    </dialog>
  );
}
