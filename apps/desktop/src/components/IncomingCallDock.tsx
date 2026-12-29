import { PhoneCall } from 'lucide-react';
import { useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { RoomInvitations } from '../store/useRoomInvitations';
import type { RoomInvitation } from '../types/protocol';
import { formatShortTime } from './Avatar';

interface Props {
  invitations: RoomInvitations;
  selectedId?: string;
  onPreview: (invite: RoomInvitation) => void;
  onOpenRoom: (roomId: string) => void;
  onError: (message: string) => void;
}

export function IncomingCallDock({ invitations, selectedId, onPreview, onOpenRoom, onError }: Props) {
  const [busy, setBusy] = useState('');
  const { incoming, outgoing, refresh, status } = invitations;
  const outgoingCalls = outgoing.filter(i => i.opening_brief);

  async function withdrawCall(invite: RoomInvitation) {
    if (busy) return;
    setBusy(invite.id);
    try {
      await veonClient.dismissInvitation(invite.id);
      await refresh();
    } catch {
      onError('撤回失败');
    } finally {
      setBusy('');
    }
  }

  if (!incoming.length && !outgoingCalls.length && status !== 'error') return null;
  return (
    <div className="call-dock">
      {status === 'error' && <div role="alert" className="call-muted">邀请列表刷新失败
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => void refresh()}>重试</button>
      </div>}
      {incoming.length > 0 && (
        <section className="call-dock-section" aria-label="待回复">
          <div className="room-group-heading call-group-label">
            <span>待回复</span><span className="room-group-count">{incoming.length}</span>
          </div>
          {incoming.map(invite => (
            <button key={invite.id} type="button" className="incoming-call-card"
              aria-pressed={selectedId === invite.id} onClick={() => onPreview(invite)}>
              <span className="incoming-call-head">
                <strong className="incoming-call-sender">{invite.sender_name}</strong>
                {invite.state === 'waiting' ? <span className="call-muted">继续回复</span>
                  : invite.updated_at && <time>{formatShortTime(invite.updated_at)}</time>}
              </span>
              <span className="incoming-call-title">{invite.room_title}</span>
              <span className="incoming-call-question">{invite.opening_brief?.question || '邀请你加入群聊'}</span>
            </button>
          ))}
        </section>
      )}
      {outgoingCalls.length > 0 && (
        <div className="call-dock-section">
          <div className="room-group-heading call-group-label">
            <span>呼叫中</span>
            <span className="room-group-count">{outgoingCalls.length}</span>
          </div>
          {outgoingCalls.map((invite) => (
            <div key={invite.id} className="outgoing-call-row">
              <button
                type="button"
                className="outgoing-call-main"
                onClick={() => onOpenRoom(invite.room_id)}
                title={invite.room_title}
              >
                <PhoneCall size={12} />
                <span>{invite.room_title}</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                disabled={busy === invite.id}
                onClick={() => void withdrawCall(invite)}
              >
                撤回
              </button>
            </div>
          ))}
        </div>
      )}

    </div>
  );
}
