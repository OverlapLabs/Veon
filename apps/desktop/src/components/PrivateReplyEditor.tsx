import { Bot, Square } from 'lucide-react';
import { useContext, useEffect, useRef, useState } from 'react';
import { GrokCliAvailable } from './GrokRuntime';
import { newCreationId } from '../utils/writeRecovery';
import { veonClient } from '../api/veonClient';
import type { AdapterKind, DiscoveredSession } from '../types/protocol';
import { adapterLabel } from '../utils/adapterLabel';
import { isInternalVeonSession, sessionKey } from '../utils/sessionTree';
import { hasModKey, MOD_LABEL } from '../utils/shortcuts';
import { CallSessionPicker } from './CallSessionPicker';

export interface PrivateDraft {
  adapter: AdapterKind;
  text: string;
}

interface Props {
  title: string;
  senderId?: string;
  question: string;
  owner: string;
  busy: boolean;
  disabled: boolean;
  submit: string;
  exit: string;
  draft: PrivateDraft | null;
  onChange: (draft: PrivateDraft | null) => void;
  onSubmit: (draft: PrivateDraft) => void;
  onExit: () => void;
}

function supported(s: DiscoveredSession) {
  return s.capability_mode === 'active' && (s.adapter_kind === 'codex' || s.adapter_kind === 'claude_code' ||
    (s.adapter_kind === 'grok_build' && s.surface === 'cli'))
    && !!s.workspace_path && s.supported_attach_modes.includes('fork_new_session') && !isInternalVeonSession(s);
}

export function PrivateReplyEditor(props: Props) {
  const { title, senderId, question, draft, onChange, busy, disabled } = props;
  const [candidates, setSessions] = useState<DiscoveredSession[]>([]);
  const grokCli = useContext(GrokCliAvailable);
  const sessions = grokCli ? candidates : candidates.filter(s => s.adapter_kind !== 'grok_build');
  const [suggested, setSuggested] = useState<DiscoveredSession | null>(null);
  const [choice, setChoice] = useState('');
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<string | null>(null);
  const selected = sessions.find(s => sessionKey(s) === choice);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    void veonClient.matchCallSessions(title, { question, evidence: [], ask: [] }, senderId)
      .then(({ candidates, recommended }) => {
        if (!alive) return;
        const available = candidates.map(c => c.session).filter(supported);
        const best = available.find(s => recommended && sessionKey(s) === sessionKey(recommended.session));
        setSessions(available);
        setSuggested(best ?? null);
        setChoice(best ? sessionKey(best) : '');
      })
      .catch(() => { if (alive) setError('无法读取本机会话'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => {
      alive = false;
      if (pending.current) void veonClient.cancelPrivateReply(pending.current).catch(() => {});
      pending.current = null;
    };
  }, [title, question, senderId, attempt]);

  async function run() {
    if (!selected || busy || pending.current) return;
    const id = newCreationId();
    pending.current = id;
    setRunning(true);
    setError('');
    try {
      const text = await veonClient.draftPrivateReply(id, selected.adapter_kind, selected.session_id, question);
      if (pending.current !== id) return;
      if (!text.trim()) throw new Error('核对未返回可用内容');
      onChange({ adapter: selected.adapter_kind, text });
    } catch (cause) {
      if (pending.current === id) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (pending.current === id) {
        pending.current = null;
        setRunning(false);
      }
    }
  }

  function stop() {
    const id = pending.current;
    pending.current = null;
    setRunning(false);
    if (id) void veonClient.cancelPrivateReply(id).catch(() => setError('未确认停止，结果将被丢弃。'));
  }

  const author = draft ? props.owner + '的 ' + adapterLabel(draft.adapter) : '';
  const canSend = draft && !!draft.text.trim() && !busy && !disabled && draft.text.length <= 8000;
  return (
    <section className="private-reply" aria-label="本机单次核对">
      <div className="private-reply-head">
        <Bot size={16} /><strong>{draft ? author + ' · 仅你可见' : '让我的 Agent 查一下'}</strong>
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
          onClick={() => { stop(); props.onExit(); }}>{props.exit}</button>
      </div>
      {draft ? (
        <div className="reviewed-editor">
          <textarea aria-label="Agent 回复草稿" rows={6} autoFocus disabled={busy} value={draft.text}
            onChange={e => onChange({ ...draft, text: e.target.value })} onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && hasModKey(e) && canSend) {
                e.preventDefault();
                props.onSubmit(draft);
              }
            }} />
          <div className="reply-actions">
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
              onClick={() => onChange(null)}>重新核对</button>
            <button type="button" className="btn btn-primary" title={MOD_LABEL + '↵'} disabled={!canSend}
              onClick={() => props.onSubmit(draft)}>{busy ? '发送中…' : '以' + author + ' 身份' + props.submit}</button>
          </div>
          {draft.text.length > 8000 && <span role="alert" className="form-error">请精简至 8000 字以内</span>}
        </div>
      ) : loading ? <p role="status">正在读取本机会话…</p> : !sessions.length ? (
        <div className="private-reply-choice">
          <span>暂无可核对的 Codex、Claude Code 或 Grok Build 终端会话（需 CLI）</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAttempt(v => v + 1)}>重新查找</button>
        </div>
      ) : running ? (
        <div className="private-reply-choice">
          <span role="status">正在本机只读核对，尚未发送…</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={stop}><Square size={12} />停止核对</button>
        </div>
      ) : (
        <div className="private-reply-choice">
          <CallSessionPicker sessions={sessions} suggested={suggested} value={choice} onChange={setChoice}
            label="核对所用本机会话" empty="选择 Agent、本地工作区和会话" />
          <button type="button" className="btn btn-secondary" disabled={!selected || busy}
            onClick={() => void run()}>只读核对一次</button>
        </div>
      )}
      <p className="call-muted">{draft
        ? '请检查并删去私聊、源码和敏感信息。只发送这份答复，不接入会话。'
        : '只把这条问题交给所选会话核对。草稿由你确认后发送。'}</p>
      {error && <div role="alert" className="form-error">{error}</div>}
    </section>
  );
}
