import { Bot, Clock3, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { reviewedReceipt } from '../utils/reviewedReceipt';
import { uncertainWrite } from '../utils/writeRecovery';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type { RoomInvitation, RoomSnapshotPayload } from '../types/protocol';
import { invitationDraftKey, loadInvitationDraft, saveInvitationDraft } from '../utils/invitationDraft';
import { hasModKey, MOD_LABEL } from '../utils/shortcuts';
import { Avatar } from './Avatar';
import { PrivateReplyEditor, type PrivateDraft } from './PrivateReplyEditor';
import { OpeningCardMessage } from './OpeningCardMessage';
import { ReplyAudience, useReplyAudience } from './ReplyAudience';

interface Props {
  invite: RoomInvitation;
  server: string;
  owner: string;
  available: boolean;
  proposal?: { id: string; content: string };
  onClose: (reason: 'cancelled' | 'waiting' | 'declined' | 'unavailable') => void;
  onJoined: (snapshot: RoomSnapshotPayload, draft: string, seq?: number, elsewhere?: boolean) => void;
  onRefresh: () => void;
}

function openingText({ opening_brief: brief }: RoomInvitation) {
  if (!brief) return '';
  const list = (title: string, lines: string[]) => lines.length
    ? '\n\n**' + title + '**\n' + lines.map(line => '- ' + line).join('\n') : '';
  return brief.question + list('我方证据', brief.evidence) + list('待判断', brief.ask);
}

type Action = 'reply' | 'join' | 'later' | 'decline';

function savedCheck(key: string): PrivateDraft | null {
  try {
    const draft = JSON.parse(loadInvitationDraft(key + '.check') || 'null');
    if (['claude_code', 'codex', 'grok_build'].includes(draft?.adapter) && typeof draft.text === 'string') return draft;
  } catch { /* Ignore malformed drafts. */ }
  return null;
}

export function InvitationPreview({ invite, server, owner, available, proposal, onClose, onJoined, onRefresh }: Props) {
  const key = invitationDraftKey(server, invite);
  const [original] = useState(() => loadInvitationDraft(key));
  const [draft, setDraft] = useState(original || proposal?.content || '');
  const [suggestion, setSuggestion] = useState(original && original !== proposal?.content ? proposal?.content : undefined);
  const [privateDraft, setPrivateDraft] = useState(() => savedCheck(key));
  const [checking, setChecking] = useState(!!privateDraft && isTauriRuntime());
  const [unsaved, setUnsaved] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<Action | null>(null);
  const [joined, setJoined] = useState(false);
  const [external, setExternal] = useState<RoomSnapshotPayload | 'ended' | 'retry' | null>(null);
  const [error, setError] = useState('');
  const alive = useRef(false);
  const sending = useRef(false);
  const range = useReplyAudience(invite.room_id, joined ? undefined : invite.id);
  const question = openingText(invite);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // Another device may have accepted the invitation while this editor was open.
  // Recheck membership without sending anything or overriding our own in-flight reply.
  useEffect(() => {
    if (available || busy || joined || external) return;
    let active = true;
    void veonClient.getRoomSnapshot(invite.room_id, { omitAttachmentData: true })
      .then(snapshot => {
        const member = snapshot.room.id === invite.room_id && snapshot.participants.some(p =>
          p.kind === 'human' && p.owner_user_id === invite.recipient_id && p.status !== 'detached');
        if (active) setExternal(member ? snapshot : 'ended');
      })
      .catch(cause => { if (active) setExternal(uncertainWrite(cause) ? 'retry' : 'ended'); });
    return () => { active = false; };
  }, [available, busy, joined, external, invite.room_id, invite.recipient_id]);

  function enterExisting(snapshot: RoomSnapshotPayload) {
    const same = draft && reviewedReceipt(snapshot, invite.room_id, invite.id, invite.recipient_id,
      { content: draft, reply_to_seq: invite.source_seq });
    clearDrafts();
    onJoined(snapshot, same ? '' : draft, undefined, true);
  }

  useEffect(() => {
    if (external === 'ended') {
      clearDrafts();
      onClose('unavailable');
    } else if (external && external !== 'retry' && !privateDraft) {
      // A remote join alone should not move this window away from its previous conversation.
      if (!draft && !proposal) onClose('unavailable');
      else enterExisting(external);
    }
  }, [external, privateDraft, draft, proposal, onClose, onJoined]);

  function clearDrafts() {
    saveInvitationDraft(key, invite.expires_at, '');
    saveInvitationDraft(key + '.check', invite.expires_at, '');
  }

  function editCheck(next: PrivateDraft | null) {
    setPrivateDraft(next);
    setUnsaved(!saveInvitationDraft(key + '.check', invite.expires_at, next ? JSON.stringify(next) : ''));
    setError('');
  }

  function edit(text: string) {
    setDraft(text);
    setUnsaved(!saveInvitationDraft(key, invite.expires_at, text));
    setError('');
  }

  async function deliver(action: 'reply' | 'join', content: string, check?: PrivateDraft) {
    if (!range.audience) return;
    let result: RoomSnapshotPayload;
    try {
      result = action === 'reply'
        ? await veonClient.replyToInvitation(invite.id, { audience: range.audience, content, adapter_kind: check?.adapter }, proposal?.id)
        : invite.opening_brief
          ? await veonClient.answerCall(invite.id, { auto_opening_reply: false })
          : await veonClient.acceptInvitation(invite.id);
    } catch (cause) {
      if (!alive.current) return;
      if (String(cause).includes('成员已变更')) {
        void range.refresh();
        throw new Error('群聊成员已变更。请核对新的发送范围，再次发送。');
      }
      // A response can be lost after admission or after delivery. Check the stable message ID.
      const snapshot = await veonClient.getRoomSnapshot(invite.room_id, { omitAttachmentData: true }).catch(() => null);
      if (!snapshot) throw cause;
      if (action === 'reply' && !snapshot.messages.some(m => m.id === invite.id)) {
        setJoined(true);
        throw new Error('已加入，尚未确认消息送达。可保留原文重试。');
      }
      result = snapshot;
    }
    if (result.room.id !== invite.room_id) throw new Error('无法核对群聊，请刷新后重试');
    const delivered = action === 'reply' && reviewedReceipt(result, invite.room_id, invite.id, invite.recipient_id, {
      content, reply_to_seq: invite.source_seq, adapter_kind: check?.adapter,
    });
    if (action === 'reply' && !delivered) {
      setExternal(result);
      return;
    }
    const remaining = !delivered || check ? draft : '';
    clearDrafts();
    if (alive.current) onJoined(result, remaining, delivered ? delivered.seq : undefined);
  }

  async function act(action: Action, check?: PrivateDraft) {
    if (sending.current || (!available && !joined)) return;
    sending.current = true;
    setBusy(action);
    setError('');
    try {
      if (action === 'later') {
        if (proposal && !saveInvitationDraft(key, invite.expires_at, draft)) {
          setUnsaved(true);
          return;
        }
        await veonClient.snoozeInvitation(invite.id);
        if (alive.current) onClose('waiting');
        return;
      }
      const text = action === 'decline' ? note.trim() : action === 'reply' ? (check?.text ?? draft).trim() : '';
      if (action === 'reply' && !text) return;
      if (text) {
        const checked = await veonClient.scrubOutboundPreview(text);
        if (!alive.current) return;
        if (checked.redacted_text !== text) {
          if (action === 'decline') setNote(checked.redacted_text);
          else if (check) editCheck({ ...check, text: checked.redacted_text });
          else edit(checked.redacted_text);
          throw new Error('已遮盖敏感信息，请检查后再次确认。');
        }
      }
      if (action === 'decline') {
        if (invite.opening_brief) await veonClient.declineCall(invite.id, { note: text || undefined });
        else await veonClient.dismissInvitation(invite.id);
        clearDrafts();
        if (alive.current) onClose('declined');
      } else {
        await deliver(action, text, check);
      }
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      sending.current = false;
      if (alive.current) {
        setBusy(null);
        onRefresh();
      }
    }
  }

  if (external === 'retry') return (
    <section className="invitation-preview" aria-label="邀请预览">
      <header className="invitation-preview-head"><h2>{invite.room_title}</h2></header>
      <div className="invitation-content">
        <p role="alert">暂时无法确认入群状态。请检查网络，核对前可先复制草稿。</p>
        {draft && <textarea className="textarea" rows={4} aria-label="本人回复草稿" value={draft} readOnly />}
        {privateDraft && <textarea className="textarea" rows={4} aria-label="未发送的 Agent 草稿" value={privateDraft.text} readOnly />}
        <div className="reply-actions">
          <button type="button" className="btn btn-ghost" onClick={() => onClose('unavailable')}>收起邀请</button>
          <button type="button" className="btn btn-primary" onClick={() => setExternal(null)}>重新核对入群状态</button>
        </div>
      </div>
    </section>
  );
  if (external && external !== 'ended' && privateDraft) return (
    <section className="invitation-preview" aria-label="邀请预览">
      <header className="invitation-preview-head"><h2>{invite.room_title}</h2></header>
      <div className="invitation-content">
        <p role="status">已在其他设备加入。下方 Agent 草稿仅你可见，可先复制，进入群聊后将清除。</p>
        <textarea className="textarea" rows={6} aria-label="未发送的 Agent 草稿" value={privateDraft.text} readOnly />
        <div className="reply-actions">
          <button type="button" className="btn btn-primary" onClick={() => enterExisting(external)}>进入群聊</button>
        </div>
      </div>
    </section>
  );
  const disabled = !!busy || !range.audience || (!available && !joined);
  return (
    <section className="invitation-preview" aria-label="邀请预览">
      <header className="invitation-preview-head" data-tauri-drag-region>
        <div><h2>{invite.room_title}</h2><span className="call-muted">
          {joined ? '已加入 · 回复待发送' : '尚未加入 · 仅你可见草稿'}
        </span></div>
        {!joined && <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy || unsaved}
          onClick={() => void act('later')}><Clock3 size={15} />稍后</button>}
        <button type="button" aria-label="收起邀请" title="收起邀请" className="icon-btn" disabled={!!busy} onClick={() => onClose('cancelled')}>
          <X size={17} />
        </button>
      </header>
      <div className="invitation-content">
        <div className="invitation-sender"><Avatar name={invite.sender_name} size={36} round />
          <div><strong>{invite.sender_name}</strong> 邀请你加入群聊
            <ReplyAudience state={range} userId={invite.recipient_id} />
          </div>
        </div>
        {question && <OpeningCardMessage content={question} participantNames={[]} />}
        <p className="call-muted">加入后可查看群历史。受邀人加入后也能看到你的回复。</p>
        {declining ? (
          <div className="decline-invitation">
            {invite.opening_brief && <input className="input" aria-label="不参与说明" maxLength={140}
              placeholder="说明（可选）" value={note} disabled={!!busy} onChange={e => setNote(e.target.value)} />}
            <div className="reply-actions">
              <button type="button" className="btn btn-ghost" disabled={!!busy}
                onClick={() => { setDeclining(false); setError(''); }}>返回</button>
              <button type="button" className="btn btn-secondary" disabled={!!busy}
                onClick={() => void act('decline')}>确认不参与</button>
            </div>
          </div>
        ) : checking ? (
          <PrivateReplyEditor title={invite.room_title} senderId={invite.sender_id}
            question={invite.opening_brief?.question ?? ''} owner={owner} busy={!!busy} disabled={disabled}
            submit={joined ? '重试发送' : '回复并加入'} exit="改为本人回复"
            draft={privateDraft} onChange={editCheck} onSubmit={check => void act('reply', check)}
            onExit={() => { setChecking(false); setError(''); }} />
        ) : (
          <div className="reviewed-editor">
            {isTauriRuntime() && invite.opening_brief?.question && (
              <button type="button" className="btn btn-ghost btn-sm private-check-trigger" disabled={!!busy}
                onClick={() => { setChecking(true); setError(''); }}>
                <Bot size={15} />{privateDraft ? '查看 Agent 草稿' : '让我的 Agent 查一下'}
              </button>
            )}
            {proposal && (suggestion ? <details className="reply-suggestion" open>
              <summary>原会话建议 · 已保留你的草稿</summary>
              <p>{suggestion}</p>
              <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy || draft.length + suggestion.length + 1 > 8000}
                onClick={() => { edit([draft, suggestion].filter(Boolean).join('\n')); setSuggestion(undefined); }}>
                追加到草稿
              </button>
            </details> : <span className="call-muted">原会话拟稿 · 核对后以本人身份发出</span>)}
            <textarea autoFocus aria-label="邀请回复" placeholder="写下你的回复…" rows={4} value={draft} maxLength={8000}
              disabled={!!busy} onChange={e => edit(e.target.value)}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && hasModKey(e) && !disabled) {
                  e.preventDefault();
                  void act('reply');
                }
              }} />
            <div className="reply-actions">
              {!joined && <>
                <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy}
                  onClick={() => { setDeclining(true); setError(''); }}>不参与</button>
                <button type="button" className="btn btn-secondary btn-sm" disabled={disabled}
                  onClick={() => void act('join')}>先加入看看</button>
              </>}
              <button type="button" className="btn btn-primary" title={MOD_LABEL + '↵'} disabled={disabled || !draft.trim()}
                onClick={() => void act('reply')}>
                {busy === 'reply' ? '发送中…' : joined ? '重试发送' : '回复并加入'}
                <kbd aria-hidden="true">{MOD_LABEL}↵</kbd>
              </button>
            </div>
          </div>
        )}
        {unsaved && <p className="form-error" role="alert">本机无法保存草稿，请在离开前复制。</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
    </section>
  );
}
