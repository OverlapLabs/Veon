import { Bot, ChevronDown, ChevronRight, PhoneCall, Tag, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type {
  ContextPacketDraft,
  CreateCallResponse,
  DirectoryPerson,
  DiscoveredSession,
  SessionAttachMode,
  StagedCallEventPayload,
} from '../types/protocol';
import { extractProjectName, sessionDisplayTitle } from '../utils/sessionTree';
import { hasModKey, MOD_LABEL } from '../utils/shortcuts';
import { Avatar, adapterLabel } from './Avatar';
import { exactRecipient } from '../utils/callPeople';
import { useEditorDialog } from './useEditorDialog';

interface Props {
  suspended: boolean;
  staged?: StagedCallEventPayload | null;
  localSessions: DiscoveredSession[];
  defaultAttachMode: SessionAttachMode;
  onSent: (created: CreateCallResponse) => void;
  onClose: () => void;
}

export function CallDispatchCard({
  suspended,
  staged,
  localSessions,
  defaultAttachMode,
  onSent,
  onClose,
}: Props) {
  const dialog = useEditorDialog(suspended);
  const desktop = isTauriRuntime();
  const [people, setPeople] = useState<DirectoryPerson[]>([]);
  const [aliases, setAliases] = useState<Record<string, string[]>>({});
  const [loadingPeople, setLoadingPeople] = useState(true);
  const [query, setQuery] = useState(staged?.request.to ?? '');
  const [recipientId, setRecipientId] = useState('');
  const [directoryError, setDirectoryError] = useState('');
  const [retry, setRetry] = useState(0);
  const [title, setTitle] = useState(staged?.request.title ?? '');
  const [question, setQuestion] = useState(staged?.request.question ?? '');
  const [evidenceText, setEvidenceText] = useState((staged?.request.evidence ?? []).join('\n'));
  const [askText, setAskText] = useState((staged?.request.ask ?? []).join('\n'));
  const [showDetails, setShowDetails] = useState(
    Boolean(staged?.request.evidence.length || staged?.request.ask.length),
  );
  const [sessionId, setSessionId] = useState(
    staged?.matched_session?.session_id ?? (desktop ? localSessions[0]?.session_id ?? '' : ''),
  );
  const [l0Draft, setL0Draft] = useState<ContextPacketDraft | null>(staged?.l0_preview ?? null);
  const [previewL0, setPreviewL0] = useState(false);
  const [aliasEditing, setAliasEditing] = useState(false);
  const [aliasInput, setAliasInput] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const resolvedRef = useRef(false);

  useEffect(() => {
    let active = true;
    setLoadingPeople(true);
    setDirectoryError('');
    const timer = window.setTimeout(() => {
      void Promise.all([veonClient.listPeople(query), veonClient.listContactAliases()])
        .then(([dir, aliasMap]) => {
          if (!active) return;
          setPeople(dir.people);
          setAliases(aliasMap);
          const hint = query === staged?.request.to ? staged.request.recipient_id : null;
          setRecipientId(exactRecipient(query, dir.people, aliasMap, hint)?.user_id ?? '');
        })
        .catch((err) => {
          if (active) setDirectoryError(String(err));
        })
        .finally(() => {
          if (active) setLoadingPeople(false);
        });
    }, query ? 140 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query, retry, staged]);

  const selectedSession = useMemo(
    () =>
      (staged?.matched_session?.session_id === sessionId ? staged.matched_session : null) ??
      localSessions.find((s) => s.session_id === sessionId) ??
      null,
    [localSessions, sessionId, staged?.matched_session],
  );

  useEffect(() => {
    if (!desktop || !selectedSession) {
      setL0Draft(null);
      return;
    }
    if (staged?.matched_session?.session_id === selectedSession.session_id && staged.l0_preview) {
      setL0Draft(staged.l0_preview);
      return;
    }
    let cancelled = false;
    void veonClient
      .extractL0Draft(selectedSession.adapter_kind, selectedSession.session_id)
      .then((draft) => {
        if (!cancelled) {
          setL0Draft({ ...draft, files: [], dirty_files: [] });
        }
      })
      .catch(() => {
        if (!cancelled) setL0Draft(null);
      });
    return () => {
      cancelled = true;
    };
  }, [desktop, selectedSession, staged]);

  const recipient = people.find((p) => p.user_id === recipientId) ?? null;

  function resolveCancelled() {
    if (staged && !resolvedRef.current) {
      resolvedRef.current = true;
      void veonClient.resolveStagedCall(staged.stage_id, {
        status: 'cancelled',
        message: '已取消呼叫',
      });
    }
    onClose();
  }

  async function saveAlias() {
    if (!recipient) return;
    const next = aliasInput
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    await veonClient.saveContactAliases(recipient.user_id, next);
    setAliases((prev) => ({ ...prev, [recipient.user_id]: next }));
    setAliasEditing(false);
  }

  async function submit() {
    if (sending) return;
    const cleanTitle = title.trim();
    const cleanQuestion = question.trim();
    if (loadingPeople || !recipient) {
      setError('请确认队友账号');
      return;
    }
    if (!cleanTitle || !cleanQuestion) {
      setError('请填写群名与开场问题');
      return;
    }
    setSending(true);
    setError('');
    try {
      const evidence = evidenceText.split('\n').map((s) => s.trim()).filter(Boolean);
      const ask = askText.split('\n').map((s) => s.trim()).filter(Boolean);
      const project = selectedSession ? extractProjectName(selectedSession.workspace_path) : '';
      const senderAgentLabel = selectedSession
        ? `${adapterLabel(selectedSession.adapter_kind)}${project ? ` · ${project}` : ''}`
        : undefined;
      const attachMode: SessionAttachMode =
        selectedSession?.recommended_attach_mode ?? defaultAttachMode;

      const created = await veonClient.createCall(
        {
          title: cleanTitle,
          recipient_id: recipientId,
          sender_agent_label: senderAgentLabel,
          opening_brief: { question: cleanQuestion, evidence, ask },
          sender_agent: selectedSession
            ? {
                display_name: sessionDisplayTitle(selectedSession),
                adapter_kind: selectedSession.adapter_kind,
                capability_mode: selectedSession.capability_mode,
                attach_mode: attachMode,
                local_session_ref: selectedSession.session_id,
                status: 'live',
              }
            : undefined,
          sender_context:
            selectedSession && l0Draft
              ? {
                  participant_id: '00000000-0000-0000-0000-000000000000',
                  summary: l0Draft.summary || cleanQuestion,
                  goal: l0Draft.goal || cleanTitle,
                  findings: l0Draft.findings,
                  contracts: l0Draft.contracts,
                  rejected_options: l0Draft.rejected_options ?? [],
                  open_questions: l0Draft.open_questions ?? [],
                  assumptions: l0Draft.assumptions,
                  files: [],
                  dirty_files: [],
                  tool_name: adapterLabel(selectedSession.adapter_kind),
                  branch_name: selectedSession.git_branch ?? undefined,
                  repo_identifier: l0Draft.repo_identifier ?? undefined,
                  head_commit: l0Draft.head_commit ?? undefined,
                  local_session_ref: selectedSession.session_id,
                  source_session_updated_at: selectedSession.updated_at,
                }
              : undefined,
        },
        selectedSession?.workspace_path,
      );

      if (staged && !resolvedRef.current) {
        resolvedRef.current = true;
        await veonClient.resolveStagedCall(staged.stage_id, {
          status: 'sent',
          call_id: created.call.id,
          room_id: created.room.room.id,
          state: created.call.state,
          message: `已呼叫 ${recipient?.display_name ?? staged.request.to}`,
        });
      }
      onSent(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSending(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    if (hasModKey(e) && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      setShowDetails((v) => !v);
      return;
    }
    const target = e.target as HTMLElement;
    if (e.key === 'Enter' && !['BUTTON', 'SELECT'].includes(target.tagName)
      && !aliasEditing && (hasModKey(e) || target.tagName !== 'TEXTAREA')) {
      e.preventDefault();
      void submit();
    }
  }

  return (
    <dialog
      ref={dialog}
      className="discussion-dialog call-dispatch-dialog"
      aria-labelledby="call-dispatch-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!sending) resolveCancelled();
      }}
      onKeyDown={handleKeyDown}
    >
      <div className="modal-card">
        <div className="modal-head">
          <div className="call-head-title">
            <PhoneCall size={15} />
            <h3 id="call-dispatch-title">发起呼叫</h3>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭"
            title="关闭 (Esc)"
            disabled={sending}
            onClick={resolveCancelled}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body call-dispatch-body">
          <div className="call-field">
            <div className="call-field-row">
              <label htmlFor="call-recipient-search">呼叫</label>
              {recipient && desktop && (
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => {
                    setAliasInput((aliases[recipient.user_id] ?? []).join(' '));
                    setAliasEditing((v) => !v);
                  }}
                >
                  <Tag size={12} /> 别名
                </button>
              )}
            </div>
            {recipient && aliasEditing && (
              <div className="call-alias-row">
                <input
                  className="input"
                  value={aliasInput}
                  onChange={(e) => setAliasInput(e.target.value)}
                  placeholder="小周 客户端"
                  aria-label="本地别名"
                />
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void saveAlias().catch((err) => setError(String(err)))}>
                  保存
                </button>
              </div>
            )}
            <input
              id="call-recipient-search"
              className="input"
              value={query}
              onChange={(e) => {
                setRecipientId('');
                setPeople([]);
                setQuery(e.target.value);
                setLoadingPeople(true);
                setAliasEditing(false);
                setError('');
              }}
              placeholder="搜索队友或别名"
            />
            {directoryError && <div className="form-error">{directoryError}</div>}
            {!recipientId && people.length > 1 && query.trim() && (
              <span className="call-muted">有多位匹配，请按账号选择队友</span>
            )}
            <div className="call-people-pills" role="radiogroup" aria-label="队友列表">
              {loadingPeople ? (
                <span className="call-muted">加载中…</span>
              ) : directoryError ? (
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setRetry(retry + 1)}>
                  查找失败，重试
                </button>
              ) : people.length === 0 ? (
                <span className="call-muted">暂无可呼叫队友</span>
              ) : (
                people.map((p) => {
                  const selected = p.user_id === recipientId;
                  const personAliases = aliases[p.user_id] ?? [];
                  return (
                    <button
                      key={p.user_id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`call-person-chip${selected ? ' selected' : ''}`}
                      onClick={() => { setRecipientId(p.user_id); setAliasEditing(false); setError(''); }}
                    >
                      <Avatar name={p.display_name} kind="human" size={20} round />
                      <span>{p.display_name} · @{p.handle}</span>
                      {personAliases[0] && <small>{personAliases[0]}</small>}
                      <i className={`status-dot${p.online ? '' : ' offline'}`} />
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="call-field">
            <label htmlFor="call-title">群名</label>
            <input
              id="call-title"
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="列表末页返回值对齐"
              autoFocus={!staged}
            />
          </div>

          <div className="call-field">
            <label htmlFor="call-question">开场问题</label>
            <textarea
              id="call-question"
              className="textarea"
              rows={2}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="后端末页返回空串，客户端只在 null 停止吗？"
            />
          </div>

          <button
            type="button"
            className="call-disclosure"
            onClick={() => setShowDetails((v) => !v)}
          >
            {showDetails ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>证据与待判断</span>
            <kbd>{MOD_LABEL}E</kbd>
          </button>

          {showDetails && (
            <div className="call-details-grid">
              <div className="call-field">
                <label htmlFor="call-evidence">证据（每行一条）</label>
                <textarea
                  id="call-evidence"
                  className="textarea"
                  rows={2}
                  value={evidenceText}
                  onChange={(e) => setEvidenceText(e.target.value)}
                  placeholder="feed.rs 末页返回空串"
                />
              </div>
              <div className="call-field">
                <label htmlFor="call-ask">待判断（每行一项）</label>
                <textarea
                  id="call-ask"
                  className="textarea"
                  rows={2}
                  value={askText}
                  onChange={(e) => setAskText(e.target.value)}
                  placeholder="接口改为 null"
                />
              </div>
            </div>
          )}

          {desktop && (
            <div className="call-session-box">
              <div className="call-session-row">
                <Bot size={14} />
                <select
                  className="select"
                  aria-label="带上会话"
                  value={sessionId}
                  onChange={(e) => setSessionId(e.target.value)}
                >
                  <option value="">不带会话</option>
                  {localSessions.slice(0, 20).map((s) => (
                    <option key={s.session_id} value={s.session_id}>
                      {adapterLabel(s.adapter_kind)} · {sessionDisplayTitle(s)}
                    </option>
                  ))}
                </select>
                {l0Draft && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => setPreviewL0((v) => !v)}
                  >
                    {previewL0 ? '收起摘要' : '摘要 · 0 路径'}
                  </button>
                )}
              </div>
              {previewL0 && l0Draft && (
                <div className="call-l0-preview">{l0Draft.summary || l0Draft.goal}</div>
              )}
            </div>
          )}

          {error && <div className="form-error">{error}</div>}
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={sending}
            onClick={resolveCancelled}
          >
            取消 <kbd>Esc</kbd>
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={sending || loadingPeople || !recipient || !title.trim() || !question.trim()}
            onClick={() => void submit()}
          >
            {sending ? '发出中…' : '发出'} <kbd>↵</kbd>
          </button>
        </div>
      </div>
    </dialog>
  );
}
