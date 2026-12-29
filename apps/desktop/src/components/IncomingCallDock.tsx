import type { RoomInvitations } from '../store/useRoomInvitations';
import type { RoomInvitation } from '../types/protocol';
import { suggestedRoomTitle } from '../utils/callPeople';
import { formatShortTime } from './Avatar';

interface Props {
  invitations: RoomInvitations;
  selectedId?: string;
  onPreview: (invite: RoomInvitation) => void;
}

export function IncomingCallDock({ invitations, selectedId, onPreview }: Props) {
  const { incoming, refresh, status } = invitations;
  if (!incoming.length && status !== 'error') return null;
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
              {suggestedRoomTitle(invite.opening_brief?.question ?? '') !== invite.room_title && (
                <span className="incoming-call-title">{invite.room_title}</span>
              )}
              <span className="incoming-call-question">{invite.opening_brief?.question || '邀请你加入群聊'}</span>
            </button>
          ))}
        </section>
      )}
    </div>
  );
}
