import { useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { RoomInvitations } from '../store/useRoomInvitations';
import type { Teammate } from '../utils/teammates';
import { Avatar } from './Avatar';

interface Props {
  people: Teammate[];
  invitations: RoomInvitations;
  roomId: string;
}

export function RecentTeammates({ people, invitations, roomId }: Props) {
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [showAll, setShowAll] = useState(false);
  const outgoing = invitations.outgoing.filter((i) => i.room_id === roomId);
  async function toggle(peer: Teammate, id?: string) {
    if (pending) return;
    setError('');
    setPending(peer.userId);
    try {
      if (id) await veonClient.dismissInvitation(id);
      else await veonClient.inviteTeammate(roomId, { shared_room_id: peer.sharedRoomId, recipient_id: peer.userId });
    } catch {
      setError('暂未确认结果，请核对当前邀请状态。');
    } finally {
      await invitations.refresh();
      setPending('');
    }
  }
  if (!people.length) return null;
  return (
    <section className="invitation-people" aria-label="最近合作">
      <h4>最近合作</h4>
      {invitations.status === 'loading' ? <p role="status">正在核对邀请…</p>
        : invitations.status === 'error' ? (
          <div role="alert">无法核对近期邀请 <button className="btn btn-ghost btn-sm" type="button"
            onClick={() => void invitations.refresh()}>重试</button></div>
        ) : (showAll ? people : people.slice(0, 4)).map((peer) => {
          const invite = outgoing.find((i) => i.recipient_id === peer.userId);
          return (
            <div key={peer.userId} className="invitation-person">
              <Avatar name={peer.displayName} kind="human" size={30} round />
              <div><strong>{peer.displayName}</strong>
                <small title={peer.roomTitle}>{invite ? '已邀请，等待对方加入' : peer.roomTitle}</small>
              </div>
              <button type="button" className="btn btn-sm btn-secondary" disabled={!!pending}
                aria-label={(invite ? '撤回邀请 ' : '邀请 ') + peer.displayName}
                onClick={() => void toggle(peer, invite?.id)}>
                {pending === peer.userId ? '处理中…' : invite ? '撤回' : '邀请'}
              </button>
            </div>
          );
        })}
      {people.length > 4 && <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowAll(!showAll)}>
        {showAll ? '收起' : '查看全部 ' + people.length + ' 人'}</button>}
      {error && <div role="alert">{error}</div>}
    </section>
  );
}
