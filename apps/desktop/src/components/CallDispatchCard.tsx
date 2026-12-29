import { Bot, ChevronDown, ChevronRight, MessagesSquare, Pencil, X } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { suggestedRoomTitle } from '../utils/callPeople';
import { newCreationId } from '../utils/writeRecovery';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type {
  DesktopDispatch,
  CreateCallRequest,
  DiscoveredSession,
  SessionAttachMode,
  StagedCallEventPayload,
} from '../types/protocol';
import type { ContactPreferences } from '../store/useTrustedContacts';
import { sameContact } from '../utils/directQuestion';
import { isInternalVeonSession, sessionKey } from '../utils/sessionTree';
import type { NewDiscussion } from './InviteWithQuestionDialog';
import { CallSessionPicker } from './CallSessionPicker';
import { reviewedSummary } from '../utils/callSharing';
import { hasModKey, MOD_LABEL } from '../utils/shortcuts';
import { adapterLabel } from './Avatar';
import { CallRecipients, choice, resolvedRecipients } from './CallRecipients';
import { useEditorDialog } from './useEditorDialog';

interface Props {
  suspended: boolean;
  owner: string;
  contacts: ContactPreferences;
  staged?: StagedCallEventPayload | null;
  seed?: NewDiscussion;
  localSessions: DiscoveredSession[];
  defaultAttachMode: SessionAttachMode;
  onSent: (created: DesktopDispatch) => void;
  onClose: () => void;
}

export function CallDispatchCard({
  suspended,
  owner,
  contacts,
  staged,
  seed,
  localSessions,
  defaultAttachMode,
  onSent,
  onClose,
}: Props) {
  const dialog = useEditorDialog(suspended);
  const desktop = isTauriRuntime();
  const review = staged?.review.action === 'new' ? staged.review : null;
  const available = useMemo(() => localSessions.filter(s =>
    s.capability_mode === 'active' && !!s.workspace_path && !isInternalVeonSession(s)), [localSessions]);
  const matching = available.filter(s => s.session_id === review?.recommended_session_id);
  const [choices, setChoices] = useState(() => [
    choice(review?.request.to ?? seed?.to, review?.request.recipient_id ?? seed?.recipientId),
    ...(review?.request.also ?? []).map(name => choice(name)),
  ]);
  const recipients = resolvedRecipients(choices);
  const recipient = recipients[0];
  const submitted = useRef<{ body: string; id: string } | null>(null);
  const [aliasEditing, setAliasEditing] = useState(false);
  const [title, setTitle] = useState(review?.request.title ?? '');
  const questionInput = useRef<HTMLTextAreaElement>(null);
  const [question, setQuestion] = useState(review?.request.question ?? seed?.question ?? '');
  const questionLength = Array.from(question.trim()).length;
  const suggestedTitle = suggestedRoomTitle(question);
  const [evidenceText, setEvidenceText] = useState((review?.request.evidence ?? []).join('\n'));
  const [askText, setAskText] = useState((review?.request.ask ?? []).join('\n'));
  const hasSupplement = !!(evidenceText.trim() || askText.trim());
  const [showDetails, setShowDetails] = useState(
    hasSupplement || !!review?.recommended_session_id,
  );
  const [sessionId, setSessionId] = useState('');
  const [summary, setSummary] = useState<string | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const resolvedRef = useRef(false);

  useLayoutEffect(() => {
    if (suspended) return;
    if (staged || seed) questionInput.current?.focus();
    else dialog.current?.querySelector<HTMLInputElement>('[id^="call-recipient-search-"]')?.focus();
  }, [dialog, suspended, staged, seed]);

  const selectedSession = useMemo(() =>
    available.find(s => sessionKey(s) === sessionId) ?? null, [available, sessionId]);
  const summaryVersion = useRef(0);
  function resetSharing() {
    summaryVersion.current++;
    setSummary(null);
    setLoadingSummary(false);
  }
  async function reviewSummary() {
    if (!selectedSession) return;
    const version = ++summaryVersion.current;
    setLoadingSummary(true);
    try {
      const draft = await veonClient.extractL0Draft(selectedSession.adapter_kind, selectedSession.session_id);
      const preview = await veonClient.scrubOutboundPreview(draft.summary || draft.goal || '');
      if (version === summaryVersion.current) setSummary(preview.redacted_text);
    } catch (err) {
      if (version === summaryVersion.current) setError(String(err));
    } finally {
      if (version === summaryVersion.current) setLoadingSummary(false);
    }
  }

  function resolveCancelled() {
    if (staged && !resolvedRef.current) {
      resolvedRef.current = true;
      void veonClient.resolveStagedCall(staged.stage_id, {
        status: 'cancelled',
        message: '已取消发起群聊',
      });
    }
    onClose();
  }

  async function submit() {
    if (sending) return;
    const cleanTitle = title.trim() || suggestedTitle;
    const cleanQuestion = question.trim();
    if (!recipient) {
      setError('请确认队友账号');
      return;
    }
    if (sessionId && !selectedSession) {
      setError('原会话已不可用，请重新选择或只发送问题');
      return;
    }
    if (!cleanTitle || !cleanQuestion) {
      setError('请填写开场问题');
      return;
    }
    setSending(true);
    setError('');
    try {
      const evidence = evidenceText.split('\n').map((s) => s.trim()).filter(Boolean);
      const ask = askText.split('\n').map((s) => s.trim()).filter(Boolean);
      const senderAgentLabel = selectedSession ? owner + '的 ' + adapterLabel(selectedSession.adapter_kind) : undefined;
      const fields = [cleanTitle, cleanQuestion, evidenceText, askText, summary ?? ''];
      const reviewed = await Promise.all(fields.map(text => veonClient.scrubOutboundPreview(text)));
      if (reviewed.some(r => r.findings.length)) {
        setTitle(title.trim() ? reviewed[0].redacted_text : '');
        setQuestion(reviewed[1].redacted_text);
        setEvidenceText(reviewed[2].redacted_text);
        setAskText(reviewed[3].redacted_text);
        if (summary !== null) setSummary(reviewed[4].redacted_text);
        if (hasSupplement || sessionId) setShowDetails(true);
        throw new Error('已遮盖敏感信息，请核对后再发出');
      }
      if (loadingSummary || (summary !== null && !summary.trim())) {
        throw new Error('请核对或移除摘要');
      }
      if (Array.from(cleanQuestion).length > 300 || evidence.length > 5 || ask.length > 5 ||
          evidence.some(v => Array.from(v).length > 200) || ask.some(v => Array.from(v).length > 160)) {
        throw new Error('开场问题最多 300 字，证据和待判断各 5 条，每条分别最多 200 和 160 字');
      }
      const attachMode: SessionAttachMode =
        selectedSession?.recommended_attach_mode ?? defaultAttachMode;

      const request: CreateCallRequest = {
        title: cleanTitle,
        recipient_id: recipient.user_id,
        additional_recipients: recipients.slice(1).map(p => p.user_id),
        sender_agent_label: senderAgentLabel,
        opening_brief: { question: cleanQuestion, evidence, ask },
        sender_agent: selectedSession
          ? {
              display_name: senderAgentLabel,
              adapter_kind: selectedSession.adapter_kind,
              capability_mode: selectedSession.capability_mode,
              attach_mode: attachMode,
              local_session_ref: selectedSession.session_id,
              status: 'live',
            }
          : undefined,
        sender_context: selectedSession ? reviewedSummary(summary, cleanQuestion) : undefined,
      };
      const body = JSON.stringify(request);
      if (submitted.current?.body !== body) submitted.current = { body, id: newCreationId() };
      const created = await veonClient.createCall(
        { ...request, creation_id: submitted.current.id }, selectedSession?.workspace_path, staged?.stage_id,
      );

      if (staged && !resolvedRef.current) {
        resolvedRef.current = true;
        void veonClient.resolveStagedCall(staged.stage_id, {
          status: 'sent',
          call_id: created.call.id,
          invitations: (created.invitations ?? [created.call]).map(i => ({
            call_id: i.id, recipient_id: i.recipient_id,
            display_name: recipients.find(p => p.user_id === i.recipient_id)?.display_name ?? '',
          })),
          room_id: created.room.room.id,
          state: created.call.state,
          message: ['已邀请 ' + recipients.map(p => p.display_name).join('、'), created.agent_warning].filter(Boolean).join('。'),
        });
      }
      onSent(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSending(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (hasModKey(e) && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      setShowDetails((v) => !v);
      return;
    }
    const target = e.target as HTMLElement;
    if (target.id.startsWith('call-recipient-search')) {
      if (e.key === 'Enter' && recipient && !hasModKey(e)) {
        e.preventDefault();
        questionInput.current?.focus();
      }
      return;
    }
    if (e.key === 'Enter' && !['BUTTON', 'SELECT'].includes(target.tagName)
      && !aliasEditing && hasModKey(e)) {
      e.preventDefault();
      void submit();
    }
  }

  if (suspended) return null;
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
            <MessagesSquare size={15} />
            <h3 id="call-dispatch-title">发起群聊</h3>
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

        <div className="modal-body call-dispatch-body" inert={sending}>
          <CallRecipients choices={choices} setChoices={setChoices}
            aliasEditing={aliasEditing} setAliasEditing={setAliasEditing}
            onChosen={() => questionInput.current?.focus()}
            onEdit={() => { resetSharing(); setSessionId(''); setError(''); }} onError={setError} />

          <div className="call-field">
            <div className="call-field-row">
              <label htmlFor="call-question">开场问题</label>
              {questionLength >= 250 && <span className={questionLength > 300 ? 'form-error' : 'call-muted'}>
                {questionLength} / 300
              </span>}
            </div>
            <textarea
              ref={questionInput}
              id="call-question"
              className="textarea"
              rows={3}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="想和队友聊什么？"
            />
          </div>

          <label className="call-inline-title" htmlFor="call-title">
            <span>群名</span>
            <input
              id="call-title"
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={suggestedTitle || '自动使用问题开头'}
            />
            <Pencil size={13} aria-hidden />
          </label>

          <button
            type="button"
            className="call-disclosure"
            aria-expanded={showDetails}
            onClick={() => setShowDetails((v) => !v)}
          >
            {showDetails ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>更多选项</span>
            <kbd>{MOD_LABEL}E</kbd>
          </button>

          {(showDetails || hasSupplement) && (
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

          {desktop && (showDetails || sessionId) && (
            <div className="call-session-box">
              <div className="call-session-row">
                <Bot size={14} />
                <CallSessionPicker sessions={available} value={sessionId}
                  suggested={matching.length === 1 ? matching[0] : null} onChange={key => { resetSharing(); setSessionId(key); }}
                  label="带上会话" empty="仅发送开场，不接入 Agent" />
                {selectedSession && summary === null && (
                  <button type="button" className="btn btn-ghost btn-xs"
                    disabled={loadingSummary} onClick={() => void reviewSummary()}>
                    {loadingSummary ? '提取中…' : '附上摘要'}
                  </button>
                )}
              </div>
              {selectedSession && <small className="call-muted">
                群内显示 {owner}的 {adapterLabel(selectedSession.adapter_kind)} · {selectedSession.adapter_kind === 'grok_build' && selectedSession.surface === 'gui'
                  ? '新开只读讨论，不读取窗口聊天记录' : '可被点名查证'} · {summary === null ? '不发旧摘要' : '只发下方摘要和开场'}
              </small>}
              {summary !== null && <div className="call-field">
                <div className="call-field-row">
                  <label htmlFor="call-shared-summary">将公开的摘要</label>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={resetSharing}>移除摘要</button>
                </div>
                <textarea id="call-shared-summary" className="textarea" rows={3} value={summary}
                  onChange={e => setSummary(e.target.value)} />
              </div>}
            </div>
          )}

          {showDetails && !staged && !seed && recipient && recipients.length === 1 && (
            <label className="trust-person">
              <input type="checkbox" checked={contacts.people.some(p => sameContact(p, recipient))}
                onChange={e => {
                  if (e.nativeEvent.isTrusted && !contacts.configure(recipient, e.target.checked)) setError('无法更新本机授权');
                }} />
              <span>在本机允许给 @{recipient.handle} 直发本人原话
                <small className="call-muted">仅限侧栏手写文字，Agent 拟稿仍需确认。勾选即生效。</small>
              </span>
            </label>
          )}
          {!selectedSession && <small className="call-muted">
            {hasSupplement ? '将公开群名、问题和填写的补充内容' : '只发群名和问题，不带入私人会话'}
          </small>}
        </div>

        {error && <div className="form-error call-dispatch-error" role="alert">{error}</div>}
        <div className="modal-footer">
          {recipient && recipients.length === 1 && <span className="call-send-target" dir="auto">
            发给 @{recipient.handle}
          </span>}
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
            disabled={sending || loadingSummary || !recipient || !questionLength || questionLength > 300}
            onClick={() => void submit()}
          >
            {sending ? '发送中…' : recipients.length > 1 ? '发给 ' + recipients.length + ' 人' : '发送邀请'} <kbd>{MOD_LABEL}↵</kbd>
          </button>
        </div>
      </div>
    </dialog>
  );
}
