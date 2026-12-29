import { X } from 'lucide-react';
import { useState } from 'react';
import { reviewedReceipt } from '../utils/reviewedReceipt';
import { veonClient } from '../api/veonClient';
import type { RoomSnapshotPayload, StagedCallEventPayload } from '../types/protocol';
import { hasModKey, MOD_LABEL } from '../utils/shortcuts';
import { MarkdownMessage } from './MarkdownMessage';
import { ReplyAudience, useReplyAudience } from './ReplyAudience';
import { useEditorDialog } from './useEditorDialog';

interface Props {
  review: Extract<StagedCallEventPayload['review'], { action: 'continue' }>;
  stageId: string;
  userId: string;
  onSent: (result: RoomSnapshotPayload, seq: number) => void;
  onClose: () => void;
}

export function ContinueDiscussionDialog({ review, stageId, userId, onSent, onClose }: Props) {
  const { room, source } = review;
  const dialog = useEditorDialog(false);
  const range = useReplyAudience(room.id);
  const [draft, setDraft] = useState(review.content);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const content = draft.trim();
  const disabled = busy || !content || !range.audience || Array.from(content).length > 8000;

  async function send() {
    if (!range.audience || disabled) return;
    setBusy(true);
    setError('');
    try {
      const scrub = await veonClient.scrubOutboundPreview(content);
      if (scrub.redacted_text !== content) {
        setDraft(scrub.redacted_text);
        throw new Error('已遮盖敏感信息，请检查后再次确认。');
      }
      const result = await veonClient.postReviewedReply(room.id, stageId, {
        content, reply_to_seq: source?.seq, audience: range.audience,
      }, stageId).catch(async cause => {
        const current = await veonClient.getRoomSnapshot(room.id, { omitAttachmentData: true }).catch(() => null);
        if (current?.messages.some(m => m.id === stageId)) return current;
        if (String(cause).includes('成员已变更')) {
          void range.refresh();
          throw new Error('群聊成员已变更，请核对新的范围后再发送。');
        }
        throw cause;
      });
      const posted = reviewedReceipt(result, room.id, stageId, userId, { content, reply_to_seq: source?.seq });
      if (!posted) {
        throw new Error('无法核对这条消息，请先查看原群。');
      }
      onSent(result, posted.seq);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  }

  return (
    <dialog className="discussion-dialog call-dispatch-dialog" aria-label="继续群聊" ref={dialog}
      onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
      <div className="modal-card">
        <header className="modal-head">
          <h3>继续聊「{room.title}」</h3>
          <button type="button" className="icon-btn" title="关闭 (Esc)" aria-label="关闭"
            disabled={busy} onClick={onClose}><X size={17} /></button>
        </header>
        <div className="modal-body call-dispatch-body" inert={busy}>
          <ReplyAudience state={range} userId={userId} />
          {source && <div className="call-field">
            <span className="call-muted">引用 #{source.seq}</span>
            <div className="msg-text private-source"><MarkdownMessage text={source.content} participantNames={[]} /></div>
          </div>}
          <div className="call-field">
            <label htmlFor="continued-message">以本人身份发送 · 不唤醒 Agent</label>
            <textarea className="textarea" autoFocus id="continued-message" aria-label="续聊消息" rows={4} maxLength={8000}
              value={draft} onChange={e => { setDraft(e.target.value); setError(''); }}
              onKeyDown={e => {
                if (!e.nativeEvent.isComposing && hasModKey(e) && e.key === 'Enter') {
                  e.preventDefault();
                  void send();
                }
              }} />
          </div>
          {error && <p role="alert" className="form-error">{error}</p>}
        </div>
        <footer className="modal-footer">
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void send()}
            title={MOD_LABEL + '↵'} disabled={disabled}>{busy ? '发送中…' : '发送到原群'}</button>
        </footer>
      </div>
    </dialog>
  );
}
