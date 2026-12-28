import { Mail, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { RoomInvitations } from '../store/useRoomInvitations';
import type { RoomInvitation, RoomSnapshotPayload } from '../types/protocol';
import { Avatar } from './Avatar';

interface Props {
  invitations: RoomInvitations;
  onJoined: (snapshot: RoomSnapshotPayload) => void;
  onError: (message: string) => void;
}

export function IncomingInvitations({ invitations, onJoined, onError }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState('');
  const { incoming, refresh } = invitations;
  async function respond(invite: RoomInvitation, join: boolean) {
    if (busy) return;
    setBusy(invite.id);
    try {
      if (join) {
        // Confirm membership after a lost response without replaying acceptance.
        const snapshot = await veonClient.acceptInvitation(invite.id)
          .catch(() => veonClient.getRoomSnapshot(invite.room_id, { limit: 80, omitAttachmentData: true }));
        if (snapshot.room.id !== invite.room_id) throw new Error();
        dialog.current?.close();
        onJoined(snapshot);
      } else {
        await veonClient.dismissInvitation(invite.id);
      }
    } catch {
      dialog.current?.close();
      onError('邀请可能已失效或网络中断，请刷新群聊列表核对。');
    } finally {
      await refresh();
      setBusy('');
    }
  }
  if (!incoming.length) return null;
  return (
    <>
      <button className="invitation-trigger" type="button" aria-haspopup="dialog"
        onClick={() => { dialog.current?.showModal(); void refresh(); }}>
        <Mail size={15} />群聊邀请<span className="unread-pill">{incoming.length}</span>
      </button>
      <dialog className="discussion-dialog" ref={dialog} aria-labelledby="invitation-list-title"
        onCancel={(event) => { if (busy) event.preventDefault(); }}>
        <div className="modal-card">
          <div className="modal-head">
            <h3 id="invitation-list-title">群聊邀请</h3>
            <button type="button" className="icon-btn" title="关闭" aria-label="关闭" disabled={!!busy}
              onClick={() => dialog.current?.close()}><X size={16} /></button>
          </div>
          <div className="modal-body">
            <p className="modal-sub">加入后可以查看群内历史。分享本地会话需要你另行确认。</p>
            {incoming.map((invite) => (
              <div key={invite.id} className="invitation-person">
                <Avatar name={invite.sender_name} size={32} kind="human" round />
                <div>
                  <strong title={invite.room_title}>{invite.room_title}</strong>
                  <small>{invite.sender_name} 邀请 · {new Date(invite.expires_at).toLocaleString('zh-CN', {
                    month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit',
                  })} 前有效</small>
                </div>
                <button className="btn btn-ghost btn-sm" type="button" disabled={!!busy}
                  onClick={() => void respond(invite, false)}>拒绝</button>
                <button className="btn btn-primary btn-sm" type="button" disabled={!!busy}
                  onClick={() => void respond(invite, true)}>{busy === invite.id ? '处理中…' : '加入'}</button>
              </div>
            ))}
          </div>
        </div>
      </dialog>
    </>
  );
}
