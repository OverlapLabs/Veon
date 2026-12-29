import { X } from 'lucide-react';
import { useState } from 'react';
import { newCreationId } from '../utils/writeRecovery';
import { reviewedReceipt } from '../utils/reviewedReceipt';
import { veonClient } from '../api/veonClient';
import type { RoomMessage, RoomSnapshotPayload } from '../types/protocol';
import { DiscardChanges, useDiscardChanges } from './DiscardChanges';
import { MarkdownMessage } from './MarkdownMessage';
import { PrivateReplyEditor, type PrivateDraft } from './PrivateReplyEditor';
import { ReplyAudience, useReplyAudience } from './ReplyAudience';
import { useEditorDialog } from './useEditorDialog';

interface Props {
  message: RoomMessage;
  snapshot: RoomSnapshotPayload;
  userId: string;
  owner: string;
  suspended: boolean;
  onClose: () => void;
  onSent: (snapshot: RoomSnapshotPayload) => void;
}

export function CheckMessageDialog({ message, snapshot, userId, owner, suspended, onClose, onSent }: Props) {
  const dialog = useEditorDialog(suspended);
  const [draft, setDraft] = useState<PrivateDraft | null>(null);
  const [messageId] = useState(newCreationId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = useDiscardChanges(dialog, !!draft, busy, onClose);
  const source = snapshot.participants.find(p => p.id === message.sender_participant_id);
  const { room } = snapshot;
  const range = useReplyAudience(room.id);
  const question = message.content.replace(/^\*\*开场问题\*\*\s*\n+/, '');
  const disabled = room.state === 'archived' || !range.audience;

  async function send(approved: PrivateDraft) {
    if (busy || disabled || !range.audience || !approved.text.trim()) return;
    setBusy(true);
    setError('');
    try {
      const content = approved.text.trim();
      const scrub = await veonClient.scrubOutboundPreview(content);
      if (scrub.redacted_text !== content) {
        setDraft({ ...approved, text: scrub.redacted_text });
        throw new Error('已遮盖敏感信息，请检查后再次确认。');
      }
      const updated = await veonClient.postReviewedReply(room.id, messageId, {
        content, audience: range.audience, reply_to_seq: message.seq, adapter_kind: approved.adapter,
      }).catch(async cause => {
        if (String(cause).includes('成员已变更')) {
          void range.refresh();
          throw new Error('群聊成员已变更，请核对后再次发送。');
        }
        const check = await veonClient.getRoomSnapshot(room.id, { omitAttachmentData: true }).catch(() => null);
        if (check?.messages.some(m => m.id === messageId)) return check;
        throw cause;
      });
      if (!reviewedReceipt(updated, room.id, messageId, userId, {
        content, reply_to_seq: message.seq, adapter_kind: approved.adapter,
      })) throw new Error('无法核对本次署名回复，请先查看原群。');
      onSent(updated);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  if (suspended) return null;
  return (
    <dialog className="discussion-dialog summary-dialog" aria-label="核对群消息" ref={dialog}
      onCancel={e => { e.preventDefault(); close.cancel(); }}>
      <div className="modal-card">
        <header className="modal-head">
          <h3>核对群消息 · {room.title}</h3>
          <button type="button" className="icon-btn" aria-label="关闭" title="关闭 (Esc)"
            disabled={busy || close.confirming} onClick={close.requestClose}><X size={17} /></button>
        </header>
        <div className="modal-body" inert={close.confirming} onFocusCapture={close.rememberField}>
          <div className="call-muted">#{message.seq} · {source?.display_name ?? '原消息'} · 仅核对文字</div>
          <div className="msg-text private-source"><MarkdownMessage text={question} participantNames={[]} /></div>
          <ReplyAudience state={range} userId={userId} />
          {room.state === 'archived' ? <p role="status">群聊已归档</p> : (
            <PrivateReplyEditor title={room.title} senderId={source?.owner_user_id} question={question} owner={owner}
              busy={busy} disabled={disabled} submit="回复" exit="取消" draft={draft}
              onChange={next => { setDraft(next); setError(''); }}
              onSubmit={check => void send(check)} onExit={close.requestClose} />
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
        </div>
        {close.confirming && <DiscardChanges onResume={close.resume} onDiscard={onClose} />}
      </div>
    </dialog>
  );
}
