import { X } from 'lucide-react';
import { useCallback, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { DirectoryPerson, RoomInvitation, RoomMessage, RoomSummary } from '../types/protocol';
import type { Teammate } from '../utils/teammates';
import { CallRecipientPicker } from './CallRecipientPicker';
import { choice } from './CallRecipients';
import { ReplyAudience, useReplyAudience } from './ReplyAudience';
import { useEditorDialog } from './useEditorDialog';

export interface InviteDraft {
  room: RoomSummary;
  source?: RoomMessage;
  stageId?: string;
  to?: string;
  question?: string;
}

export interface NewDiscussion {
  to: string;
  recipientId: string;
  question: string;
}

interface Props {
  draft: InviteDraft;
  userId: string;
  recent: Teammate[];
  onSent: (invite: RoomInvitation) => void;
  onClose: () => void;
  onNew: (draft: NewDiscussion) => void;
}

export function InviteWithQuestionDialog({ draft, userId, recent, onSent, onClose, onNew }: Props) {
  const { room, source } = draft;
  const dialog = useEditorDialog(false);
  const range = useReplyAudience(room.id);
  const [question, setQuestion] = useState(draft.question ?? source?.content.replace(/^\*\*开场问题\*\*\s*\n+/, '') ?? '');
  const [slot, setSlot] = useState(() => choice(draft.to));
  const [aliasEditing, setAliasEditing] = useState(false);
  const [peer, setPeer] = useState<Teammate | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const match = useCallback((_: string, person: DirectoryPerson | null) => {
    setSlot(previous => ({ ...previous, person }));
  }, []);
  const recipientId = peer?.userId ?? slot.person?.user_id;
  const known = range.audience?.people.find(p => p.user_id === recipientId);
  const text = question.trim();
  const valid = !!text && Array.from(text).length <= 300;
  const disabled = busy || !valid || !recipientId || !!known || !range.audience;

  async function send() {
    if (disabled || !recipientId || !range.audience) return;
    setBusy(true);
    setError('');
    try {
      const scrub = await veonClient.scrubOutboundPreview(text);
      if (scrub.redacted_text !== text) {
        setQuestion(scrub.redacted_text);
        throw new Error('已遮盖敏感信息，请检查后再次确认。');
      }
      const invite = await veonClient.inviteTeammate(room.id, {
        recipient_id: recipientId, shared_room_id: peer?.sharedRoomId, question: text,
        source_seq: source?.seq, audience: range.audience,
      }, draft.stageId);
      onSent(invite);
    } catch (cause) {
      void range.refresh();
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} className="discussion-dialog call-dispatch-dialog" aria-label="带问题邀请"
      onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
      <div className="modal-card">
        <header className="modal-head">
          <h3>邀请到「{room.title}」</h3>
          <button type="button" className="icon-btn" title="关闭 (Esc)" aria-label="关闭" disabled={busy}
            onClick={onClose}><X size={17} /></button>
        </header>
        <div className="modal-body call-dispatch-body" inert={busy}>
          <ReplyAudience state={range} userId={userId} />
          {peer ? <div className="call-field-row">
            <span>发给 {peer.displayName} · {peer.roomTitle}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPeer(null)}>更换</button>
          </div> : <>
            <CallRecipientPicker slot={slot} onMatch={match} aliasEditing={aliasEditing}
              setAliasEditing={setAliasEditing} onEdit={() => setError('')} onError={setError} />
            {!!recent.length && <details>
              <summary className="call-disclosure">从最近合作中选择</summary>
              {recent.map(p => <button key={p.userId} type="button" className="btn btn-ghost btn-sm"
                onClick={() => { setPeer(p); match(slot.key, null); setError(''); }}>{p.displayName} · {p.roomTitle}</button>)}
            </details>}
          </>}
          {known && <span role="status" className="call-muted">{known.pending ? '这位队友已收到邀请' : '这位队友已在群里'}</span>}
          <div className="call-field">
            <div className="call-field-row">
              <label htmlFor="invite-question">对方加入前能看到的问题</label>
              <span className={valid || !text ? 'call-muted' : 'form-error'}>{Array.from(text).length} / 300</span>
            </div>
            <textarea id="invite-question" className="textarea" rows={3} placeholder="想请对方一起讨论什么？"
              value={question} onChange={e => { setQuestion(e.target.value); setError(''); }} />
            {source && <small className="call-muted">首条回复引用 #{source.seq} · 不附带原消息附件</small>}
          </div>
          <strong>加入后可查看本群全部历史和已分享的上下文。</strong>
          {error && <p className="form-error" role="alert">{error}</p>}
        </div>
        <footer className="modal-footer">
          {!peer && <button type="button" className="btn btn-ghost btn-sm" disabled={busy || !slot.person || !valid}
            onClick={() => slot.person && onNew({ to: '@' + slot.person.handle, recipientId: slot.person.user_id, question: text })}>
            只带问题另开小群
          </button>}
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void send()} disabled={disabled}>
            {busy ? '邀请中…' : '邀请到本群'}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
