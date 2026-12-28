import { Copy, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { RoomInvite, RoomSummary } from '../types/protocol';

interface Props {
  room: RoomSummary;
  quick: boolean;
  onClose: () => void;
  onToast: (kind: 'success', message: string) => void;
}

function expiry(invite: RoomInvite) {
  return new Date(invite.expires_at).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

export function RoomInviteDialog({ room, quick, onClose, onToast }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState(!quick);
  const [invite, setInvite] = useState<RoomInvite>();
  const [busy, setBusy] = useState<'loading' | 'copying' | 'rotating' | null>('loading');
  const [manual, setManual] = useState(false);
  const [rotated, setRotated] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const archived = room.state === 'archived';
  const alive = useRef(false);

  async function copy(value: RoomInvite) {
    if (Date.parse(value.expires_at) <= Date.now()) {
      setExpired(true);
      setVisible(true);
      setBusy(null);
      return;
    }
    setBusy('copying');
    try {
      await navigator.clipboard.writeText(value.invite_token);
      if (!alive.current) return;
      onToast('success', `邀请码已复制，${expiry(value)} 前有效`);
      onClose();
    } catch {
      setVisible(true);
      setManual(true);
      setBusy(null);
      field.current?.select();
    }
  }

  async function load(action: 'show' | 'copy' | 'rotate') {
    const rotating = action === 'rotate';
    setBusy(rotating ? 'rotating' : 'loading');
    setError('');
    setConfirm(false);
    setManual(false);
    setInvite(undefined);
    setExpired(false);
    try {
      const value = await veonClient.createInvite(room.id, { reuse_active: !rotating });
      if (!alive.current) return;
      if (value.room_id !== room.id || !value.invite_token) throw new Error();
      setInvite(value);
      setRotated(rotating);
      if (action === 'copy') await copy(value);
      else setBusy(null);
    } catch {
      if (!alive.current) return;
      setVisible(true);
      setBusy(null);
      setError(rotating ? '未确认更换结果，请重新获取当前邀请码。' : '暂时无法获取邀请码，请重试。');
    }
  }

  useEffect(() => {
    if (archived) { onClose(); return; }
    alive.current = true;
    // Defer issuing the invitation until the dialog is mounted, including Strict Mode replay.
    const request = window.setTimeout(() => void load(quick ? 'copy' : 'show'), 0);
    const timer = window.setTimeout(() => setVisible(true), 600);
    return () => { alive.current = false; clearTimeout(request); clearTimeout(timer); };
  }, [room.id, archived, quick]);

  useEffect(() => {
    if (!visible) return;
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, [visible]);

  useEffect(() => {
    if (!invite) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, Date.parse(invite.expires_at) - Date.now()));
    return () => clearTimeout(timer);
  }, [invite]);

  useEffect(() => {
    if (manual) field.current?.select();
  }, [manual]);

  function dismiss() {
    if (busy === 'rotating') return;
    if (confirm) setConfirm(false);
    else onClose();
  }

  if (!visible) return null;
  return (
    <dialog ref={dialog} className="discussion-dialog invite-dialog" aria-labelledby="invite-title"
      onCancel={(e) => { e.preventDefault(); dismiss(); }}>
      <div className="modal-card">
        <header className="modal-head">
          <h3 id="invite-title">邀请队友</h3>
          <button type="button" className="icon-btn" onClick={dismiss} disabled={busy === 'rotating'}
            title="关闭 (Esc)" aria-label="关闭"><X size={17} /></button>
        </header>
        <div className="modal-body">
          <strong>{room.title}</strong>
          {error ? <p role="alert">{error}</p>
            : !invite ? <p role="status">{busy === 'rotating' ? '正在更换邀请码…' : '正在获取邀请码…'}</p>
            : expired ? <p role="status">邀请码已过期，请重新获取。</p>
            : confirm ? <p role="alert">更换后，已发出的旧邀请码将立即失效。</p>
            : (
              <>
                <p className="invite-hint" aria-live="polite">
                  {rotated ? '已更换，旧码已失效。新码在' : '队友可在「邀请码加入」中使用，'}
                  <time dateTime={invite.expires_at}>{expiry(invite)}</time> 前有效。
                </p>
                {manual && <p role="alert">剪贴板不可用，请手动复制。</p>}
                <input className="input" aria-label="群聊邀请码" readOnly autoComplete="off" value={invite.invite_token}
                  ref={field} onFocus={(e) => e.target.select()} />
              </>
            )}
        </div>
        <footer className="modal-footer">
          {invite && !expired && (
            <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => setConfirm(!confirm)}>
              {confirm ? '保留原码' : '更换邀请码'}
            </button>
          )}
          {invite && !expired && !confirm ? (
            <button type="button" className="btn btn-primary" disabled={!!busy} onClick={() => void copy(invite)}>
              <Copy size={14} />{busy ? '复制中…' : '复制邀请码'}
            </button>
          ) : confirm && !expired ? (
            <button type="button" className="btn btn-danger" disabled={!!busy}
              onClick={() => void load('rotate')}>确认更换</button>
          ) : (
            <button type="button" className="btn btn-secondary" disabled={!!busy}
              onClick={() => void load('show')}>重新获取</button>
          )}
        </footer>
      </div>
    </dialog>
  );
}
