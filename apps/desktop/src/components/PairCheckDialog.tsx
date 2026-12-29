import { X } from 'lucide-react';
import { useState } from 'react';
import { newCreationId } from '../utils/writeRecovery';
import { reviewedReceipt } from '../utils/reviewedReceipt';
import { veonClient } from '../api/veonClient';
import type { ParticipantSummary, RoomMessage, RoomSnapshotPayload } from '../types/protocol';
import { MarkdownMessage } from './MarkdownMessage';
import { ReplyAudience, useReplyAudience } from './ReplyAudience';
import { useEditorDialog } from './useEditorDialog';

interface Props {
  message: RoomMessage;
  snapshot: RoomSnapshotPayload;
  userId: string;
  suspended: boolean;
  onClose: () => void;
  onSent: (snapshot: RoomSnapshotPayload) => void;
}

export function checkCandidates(participants: ParticipantSummary[], userId: string) {
  const agents = participants.filter(p => p.kind === 'agent' && p.status === 'live'
    && p.capability_mode === 'active' && !!p.device_id);
  const mine = agents.filter(p => p.owner_user_id === userId);
  const others = agents.filter(p => p.owner_user_id !== userId);
  return { mine, others, available: mine.length > 0 && others.length > 0 };
}

export function PairCheckDialog({ message, snapshot, userId, suspended, onClose, onSent }: Props) {
  const dialog = useEditorDialog(suspended);
  const { room, participants } = snapshot;
  const range = useReplyAudience(room.id);
  const { mine, others } = checkCandidates(participants, userId);
  const [left, setLeft] = useState(() => mine.length === 1 ? mine[0].id : '');
  const [right, setRight] = useState(() => others.length === 1 ? others[0].id : '');
  const first = mine.find(p => p.id === left);
  const second = others.find(p => p.id === right);
  const [id] = useState(newCreationId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const blocked = room.state === 'archived' || !!snapshot.active_turn || !!snapshot.active_turns?.length;
  const disabled = busy || blocked || !range.audience || !first || !second;

  async function submit() {
    if (disabled || !range.audience || !first || !second) return;
    setBusy(true);
    setError('');
    try {
      const content = '请双方各核对一次，给出依据和待确认项。';
      const updated = await veonClient.postReviewedReply(room.id, id, {
        audience: range.audience, reply_to_seq: message.seq, check_with: [first.id, second.id],
        content,
      }).catch(async cause => {
        const check = await veonClient.getRoomSnapshot(room.id, { omitAttachmentData: true }).catch(() => null);
        if (check?.messages.some(m => m.id === id)) return check;
        throw cause;
      });
      if (!reviewedReceipt(updated, room.id, id, userId, {
        content, reply_to_seq: message.seq, check_with: [first.id, second.id],
      })) throw new Error('无法核对本次请求，请先查看原群。');
      onSent(updated);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      void range.refresh();
    } finally {
      setBusy(false);
    }
  }

  function option(p: ParticipantSummary) {
    const owner = participants.find(h => h.kind === 'human' && h.owner_user_id === p.owner_user_id);
    return <option key={p.id} value={p.id}>{owner?.display_name ?? '群成员'} · {p.display_name}</option>;
  }
  if (suspended) return null;
  return (
    <dialog className="discussion-dialog summary-dialog" aria-label="让双方核对一次" ref={dialog}
      onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
      <div className="modal-card">
        <header className="modal-head">
          <h3>让双方核对一次 · #{message.seq}</h3>
          <button type="button" className="icon-btn" aria-label="关闭" title="关闭 (Esc)"
            disabled={busy} onClick={onClose}><X size={17} /></button>
        </header>
        <div className="modal-body">
          <div className="msg-text private-source"><MarkdownMessage text={message.content} participantNames={[]} /></div>
          <ReplyAudience state={range} userId={userId} />
          <label>我的 Agent
            <select className="select" disabled={busy} value={first?.id ?? ''} onChange={e => setLeft(e.target.value)}>
              <option value="">选择已接入的 Agent</option>{mine.map(option)}
            </select>
          </label>
          <label>另一位成员的 Agent
            <select className="select" disabled={busy} value={second?.id ?? ''} onChange={e => setRight(e.target.value)}>
              <option value="">选择已接入的 Agent</option>{others.map(option)}
            </select>
          </label>
          <p className="call-muted">两位 Agent 将在群里依次只读核对，各回复一次。你可以插话暂停或随时停止。</p>
          {blocked && <p role="status">{room.state === 'archived' ? '群聊已归档' : '请等待当前发言结束'}</p>}
          {error && <p className="form-error" role="alert">{error}</p>}
        </div>
        <footer className="modal-footer">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="btn btn-primary" disabled={disabled} onClick={() => void submit()}>
            {busy ? '正在发起…' : '在群里核对一次'}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
