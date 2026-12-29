import { Bot, ChevronDown, ChevronUp, Mail, PhoneCall, X, Zap } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type { RoomInvitations } from '../store/useRoomInvitations';
import type {
  ContextPacketDraft,
  RoomInvitation,
  RoomSnapshotPayload,
  ScoredSession,
  SessionAttachMode,
} from '../types/protocol';
import { extractProjectName, sessionDisplayTitle } from '../utils/sessionTree';
import { hasModKey, isEditableElement, MOD_LABEL } from '../utils/shortcuts';
import { Avatar, adapterLabel, formatShortTime } from './Avatar';

interface Props {
  invitations: RoomInvitations;
  defaultAttachMode: SessionAttachMode;
  onJoined: (snapshot: RoomSnapshotPayload) => void;
  onOpenRoom: (roomId: string) => void;
  onError: (message: string) => void;
}

function IncomingCallCard({
  invite,
  defaultAttachMode,
  isPrimary,
  onJoined,
  onDeclined,
  onError,
}: {
  invite: RoomInvitation;
  defaultAttachMode: SessionAttachMode;
  isPrimary: boolean;
  onJoined: (snapshot: RoomSnapshotPayload) => void;
  onDeclined: () => void;
  onError: (message: string) => void;
}) {
  const desktop = isTauriRuntime();
  const [candidates, setCandidates] = useState<ScoredSession[]>([]);
  const [selectedIdx, setSelectedIdx] = useState<number>(-1);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [l0Draft, setL0Draft] = useState<ContextPacketDraft | null>(null);
  const [declining, setDeclining] = useState(false);
  const [declineNote, setDeclineNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void veonClient
      .matchCallSessions(invite.room_title, invite.opening_brief, invite.sender_id)
      .then((res) => {
        if (!active) return;
        setCandidates(res.candidates.slice(0, 8));
        setSelectedIdx(res.recommended ? 0 : -1);
      })
      .catch(() => {
        if (active) setCandidates([]);
      });
    return () => {
      active = false;
    };
  }, [desktop, invite.id, invite.opening_brief, invite.room_title, invite.sender_id]);

  const current = selectedIdx >= 0 ? candidates[selectedIdx] ?? null : null;

  useEffect(() => {
    if (!previewOpen || !current) {
      setL0Draft(null);
      return;
    }
    let cancelled = false;
    void veonClient
      .extractL0Draft(current.session.adapter_kind, current.session.session_id)
      .then((draft) => {
        if (!cancelled) setL0Draft({ ...draft, files: [], dirty_files: [] });
      })
      .catch(() => {
        if (!cancelled) setL0Draft(null);
      });
    return () => {
      cancelled = true;
    };
  }, [previewOpen, current]);

  async function answer(withAgent: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      const chosen = withAgent ? current?.session ?? null : null;
      let draft = l0Draft;
      if (chosen && !draft) {
        draft = await veonClient
          .extractL0Draft(chosen.adapter_kind, chosen.session_id)
          .then((d) => ({ ...d, files: [], dirty_files: [] }))
          .catch(() => null);
      }
      const attachMode: SessionAttachMode =
        chosen?.recommended_attach_mode ?? defaultAttachMode;
      const snap = await veonClient.answerCall(
        invite.id,
        {
          attach_agent: chosen
            ? {
                display_name: sessionDisplayTitle(chosen),
                adapter_kind: chosen.adapter_kind,
                capability_mode: chosen.capability_mode,
                attach_mode: attachMode,
                local_session_ref: chosen.session_id,
                status: 'live',
              }
            : undefined,
          initial_context:
            chosen && draft
              ? {
                  participant_id: '00000000-0000-0000-0000-000000000000',
                  summary: draft.summary || invite.room_title,
                  goal: draft.goal || invite.room_title,
                  findings: draft.findings,
                  contracts: draft.contracts,
                  rejected_options: draft.rejected_options ?? [],
                  open_questions: draft.open_questions ?? [],
                  assumptions: draft.assumptions,
                  files: [],
                  dirty_files: [],
                  tool_name: adapterLabel(chosen.adapter_kind),
                  branch_name: chosen.git_branch ?? undefined,
                  repo_identifier: draft.repo_identifier ?? undefined,
                  head_commit: draft.head_commit ?? undefined,
                  local_session_ref: chosen.session_id,
                  source_session_updated_at: chosen.updated_at,
                }
              : undefined,
          auto_opening_reply: Boolean(chosen),
        },
        chosen?.workspace_path,
        invite.sender_id,
      );
      onJoined(snap);
    } catch (err) {
      onError(err instanceof Error ? err.message : '接入失败');
    } finally {
      setBusy(false);
    }
  }

  async function submitDecline() {
    if (busy) return;
    setBusy(true);
    try {
      await veonClient.declineCall(invite.id, { note: declineNote.trim() || undefined });
      onDeclined();
    } catch (err) {
      onError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!isPrimary) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target) || e.isComposing || busy) return;
      if (hasModKey(e) && e.key === 'Enter') {
        e.preventDefault();
        void answer(!e.shiftKey && Boolean(current));
        return;
      }
      if (hasModKey(e) && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && candidates.length) {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setSelectedIdx((prev) => {
          if (prev < 0) return 0;
          return (prev + step + candidates.length) % candidates.length;
        });
        return;
      }
      if (hasModKey(e) && e.key.toLowerCase() === 'p' && current) {
        e.preventDefault();
        setPreviewOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const project = current ? extractProjectName(current.session.workspace_path) : '';

  return (
    <div className="incoming-call-card" role="region" aria-label={`呼叫：${invite.room_title}`}>
      <div className="incoming-call-head">
        <i className="status-dot" />
        <strong className="incoming-call-sender">{invite.sender_name}</strong>
        {invite.sender_agent_label && (
          <span className="incoming-call-agent" title={invite.sender_agent_label}>
            {invite.sender_agent_label}
          </span>
        )}
        <time>{formatShortTime(invite.updated_at ?? invite.expires_at)}</time>
      </div>

      <div className="incoming-call-title" title={invite.room_title}>
        {invite.room_title}
      </div>
      {invite.opening_brief?.question && (
        <div className="incoming-call-question">{invite.opening_brief.question}</div>
      )}

      {desktop && candidates.length > 0 && (
        <div className="incoming-call-match">
          <div className="incoming-call-match-row">
            {current ? (
              <>
                <Zap size={12} />
                <span className="incoming-call-match-name" title={sessionDisplayTitle(current.session)}>
                  {adapterLabel(current.session.adapter_kind)}
                  {project ? ` · ${project}` : ''}
                </span>
              </>
            ) : (
              <>
                <Bot size={12} />
                <span className="incoming-call-match-name">未预选会话</span>
              </>
            )}
            <div className="incoming-call-match-ctrls">
              {candidates.length > 1 && (
                <button
                  type="button"
                  className="icon-btn"
                  title={`切换会话 (${MOD_LABEL}↑↓)`}
                  aria-label="切换候选会话"
                  onClick={() => setSelectedIdx((prev) => (prev + 1) % candidates.length)}
                >
                  {selectedIdx < 0 ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
                </button>
              )}
              {current && (
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  title={`预览摘要 (${MOD_LABEL}P)`}
                  onClick={() => setPreviewOpen((v) => !v)}
                >
                  摘要
                </button>
              )}
            </div>
          </div>
          {previewOpen && l0Draft && (
            <div className="call-l0-preview">{l0Draft.summary || l0Draft.goal}</div>
          )}
        </div>
      )}

      {declining ? (
        <div className="incoming-call-decline">
          <input
            className="input"
            value={declineNote}
            onChange={(e) => setDeclineNote(e.target.value)}
            placeholder="说明（可选）"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submitDecline();
              if (e.key === 'Escape') setDeclining(false);
            }}
          />
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            disabled={busy}
            onClick={() => void submitDecline()}
          >
            确定
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="取消"
            title="取消 (Esc)"
            disabled={busy}
            onClick={() => setDeclining(false)}
          >
            <X size={13} />
          </button>
        </div>
      ) : (
        <div className="incoming-call-actions">
          {current ? (
            <>
              <button
                type="button"
                className="btn btn-primary btn-xs"
                disabled={busy}
                onClick={() => void answer(true)}
                title={`${MOD_LABEL}↵`}
              >
                {busy ? '接入中…' : '带会话进群并回答'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                disabled={busy}
                onClick={() => void answer(false)}
                title={`⇧${MOD_LABEL}↵`}
              >
                仅本人
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={busy}
              onClick={() => void answer(false)}
              title={`${MOD_LABEL}↵`}
            >
              {busy ? '接入中…' : '进群'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            disabled={busy}
            onClick={() => setDeclining(true)}
          >
            稍后
          </button>
        </div>
      )}
    </div>
  );
}

export function IncomingCallDock({
  invitations,
  defaultAttachMode,
  onJoined,
  onOpenRoom,
  onError,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState('');
  const { incoming, outgoing, refresh } = invitations;

  const incomingCalls = incoming.filter((i) => Boolean(i.opening_brief));
  const plainInvites = incoming.filter((i) => !i.opening_brief);
  const outgoingCalls = outgoing.filter((i) => Boolean(i.opening_brief));

  async function respondPlain(invite: RoomInvitation, join: boolean) {
    if (busy) return;
    setBusy(invite.id);
    try {
      if (join) {
        const snapshot = await veonClient
          .acceptInvitation(invite.id)
          .catch(() =>
            veonClient.getRoomSnapshot(invite.room_id, { limit: 80, omitAttachmentData: true }),
          );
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

  if (!incomingCalls.length && !outgoingCalls.length && !plainInvites.length) {
    return null;
  }

  return (
    <div className="call-dock">
      {incomingCalls.length > 0 && (
        <div className="call-dock-section">
          <div className="room-group-heading call-group-label">
            <span>待接入</span>
            <span className="room-group-count">{incomingCalls.length}</span>
          </div>
          {incomingCalls.map((invite, idx) => (
            <IncomingCallCard
              key={invite.id}
              invite={invite}
              defaultAttachMode={defaultAttachMode}
              isPrimary={idx === 0}
              onJoined={(snap) => {
                void refresh();
                onJoined(snap);
              }}
              onDeclined={() => void refresh()}
              onError={onError}
            />
          ))}
        </div>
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

      {plainInvites.length > 0 && (
        <>
          <button
            className="invitation-trigger"
            type="button"
            aria-haspopup="dialog"
            onClick={() => {
              dialog.current?.showModal();
              void refresh();
            }}
          >
            <Mail size={15} />群聊邀请<span className="unread-pill">{plainInvites.length}</span>
          </button>
          <dialog
            className="discussion-dialog"
            ref={dialog}
            aria-labelledby="invitation-list-title"
            onCancel={(event) => {
              if (busy) event.preventDefault();
            }}
          >
            <div className="modal-card">
              <div className="modal-head">
                <h3 id="invitation-list-title">群聊邀请</h3>
                <button
                  type="button"
                  className="icon-btn"
                  title="关闭"
                  aria-label="关闭"
                  disabled={!!busy}
                  onClick={() => dialog.current?.close()}
                >
                  <X size={16} />
                </button>
              </div>
              <div className="modal-body">
                {plainInvites.map((invite) => (
                  <div key={invite.id} className="invitation-person">
                    <Avatar name={invite.sender_name} size={32} kind="human" round />
                    <div>
                      <strong title={invite.room_title}>{invite.room_title}</strong>
                      <small>{invite.sender_name}</small>
                    </div>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      disabled={!!busy}
                      onClick={() => void respondPlain(invite, false)}
                    >
                      拒绝
                    </button>
                    <button
                      className="btn btn-primary btn-sm"
                      type="button"
                      disabled={!!busy}
                      onClick={() => void respondPlain(invite, true)}
                    >
                      {busy === invite.id ? '处理中…' : '加入'}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </dialog>
        </>
      )}
    </div>
  );
}
