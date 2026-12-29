import { useEffect, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { RoomInvitations } from '../store/useRoomInvitations';
import type { CallAudience } from '../types/protocol';

export function PendingInvitations({ roomId, invitations }: { roomId: string; invitations: RoomInvitations }) {
  const pending = invitations.outgoing.filter(i => i.room_id === roomId);
  const keys = pending.map(i => i.id).join(',');
  const [audience, setAudience] = useState<CallAudience | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let alive = true;
    setError('');
    if (keys) {
      void veonClient.roomAudience(roomId).then(state => { if (alive) setAudience(state); })
        .catch(() => { if (alive) setError('暂时无法核对受邀人'); });
    }
    return () => { alive = false; };
  }, [keys, roomId, retry]);
  if (!keys) return null;

  async function withdraw(id: string) {
    if (busy) return;
    setBusy(id);
    try {
      await veonClient.dismissInvitation(id);
    } catch {
      setError('撤回未确认，请刷新查看');
    } finally {
      await invitations.refresh();
      setBusy('');
    }
  }

  const names = pending.map(invite => audience?.people.find(p => p.user_id === invite.recipient_id)?.display_name);
  const summary = names.every(Boolean) ? names.join('、') : pending.length + ' 人';
  return (
    <details className="pending-invitations">
      <summary title={'等回复 · ' + summary}>等回复 · {summary}</summary>
      {pending.map((invite, index) => {
        const name = names[index];
        const duplicate = names.filter(n => n === name).length > 1;
        const label = duplicate ? name + ' · ' + invite.recipient_id.slice(0, 8) : name;
        return (
          <div className="pending-invite" key={invite.id}>
            <span>{name ? label : '正在核对受邀人…'}</span>
            <button type="button" className="btn btn-ghost btn-xs" disabled={!!busy || !name}
              aria-label={'撤回对 ' + label + ' 的邀请'} onClick={() => void withdraw(invite.id)}>
              {busy === invite.id ? '撤回中…' : '撤回'}
            </button>
          </div>
        );
      })}
      {error && <div role="alert">{error}
        <button type="button" className="btn btn-ghost btn-sm"
          onClick={() => { setRetry(n => n + 1); void invitations.refresh(); }}>重试</button>
      </div>}
    </details>
  );
}
