import { ChevronRight, Copy, LockKeyhole, Send, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type { DecisionRecord, DiscoveredSession, ParticipantSummary } from '../types/protocol';
import { decisionAgentName } from '../utils/decisionAgent';
import { extractProjectName, sessionDisplayTitle } from '../utils/sessionTree';
import {
  assignmentChoices, localTargets, MAX_TAKEAWAY_LENGTH, takeawayText, type LocalDelivery, type TakeawaySource,
} from '../utils/takeaway';
import { adapterLabel } from './Avatar';

export interface TakeawaySeed {
  roomId: string;
  sources: TakeawaySource[];
  decision?: DecisionRecord;
  assignedId?: string;
  onDone?: () => void;
}

interface Props {
  seed: TakeawaySeed;
  userId: string;
  deviceId: string;
  participants: ParticipantSummary[];
  decisions: DecisionRecord[];
  sessions: DiscoveredSession[];
  onClose: () => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

const receipt: Record<LocalDelivery, string> = {
  busy: '原会话正忙。请稍后重试，或复制内容手动继续。',
  unconfirmed: '送达待确认。请先查看原会话，避免重复发送。',
  manual: '无法直发到这个会话。请复制内容后手动继续。',
  delivered: '已送入原会话',
};

export function TakeawayDialog({ seed, userId, deviceId, participants, decisions, sessions, onClose, onToast }: Props) {
  const desktop = isTauriRuntime();
  const { decision } = seed;
  const choices = decision ? assignmentChoices(decision, participants, userId) : [];
  const [assignmentId, setAssignmentId] = useState(seed.assignedId ?? '');
  const choice = choices.find((item) => item.id === assignmentId);
  const [changed, setChanged] = useState(false);
  const stale = changed || Boolean(assignmentId && !choice) || Boolean(decision && !decisions.some((d) =>
    d.id === decision.id && d.room_id === seed.roomId && d.version === decision.version &&
    d.status === decision.status && d.title === decision.title && d.content === decision.content &&
    JSON.stringify(d.rejected_options) === JSON.stringify(decision.rejected_options) &&
    JSON.stringify(d.agent_actions) === JSON.stringify(decision.agent_actions)));
  const local = localTargets(participants, seed.roomId, userId, desktop ? deviceId : null);
  const candidates = local.filter((p) => !choice?.targetId || p.id === choice.targetId);
  const [sources, setSources] = useState(seed.sources);
  const [destination, setDestination] = useState(candidates.length === 1 ? candidates[0] : null);
  const target = candidates.find((p) => p.id === destination?.id &&
    p.local_session_ref === destination.local_session_ref && p.adapter_kind === destination.adapter_kind);
  const [instruction, setInstruction] = useState('');
  const [expanded, setExpanded] = useState(Boolean(seed.assignedId));
  const [copyFailed, setCopyFailed] = useState(false);
  const [result, setResult] = useState<LocalDelivery | 'sending' | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const requestId = useRef<string | null>(null);
  const sending = useRef(false);
  const text = takeawayText(choice ? [...sources, choice] : sources,
    instruction.trim() || (choice ? '请复述我的任务和改动边界，指出需要先确认的问题。' : ''));
  const tooLong = text.length > MAX_TAKEAWAY_LENGTH;
  const locked = stale || result === 'sending' || result === 'unconfirmed';
  const canSend = target && !locked && !tooLong && !text.includes('\0') && result !== 'manual';

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function resetAttempt() {
    requestId.current = null;
    setResult(null);
    setCopyFailed(false);
  }

  function finish(message: string) {
    onToast('success', message);
    if (dialog.current?.open) {
      seed.onDone?.();
      onClose();
    }
  }

  async function deliver() {
    if (sending.current || !canSend || !target?.local_session_ref) return;
    sending.current = true;
    requestId.current ??= crypto.randomUUID();
    setResult('sending');
    const status = await veonClient.sendLocalHandoff(
      seed.roomId, target.id, target.local_session_ref, requestId.current, text,
      decision && {
        id: decision.id, version: decision.version, status: decision.status, assigned: Boolean(choice?.targetId),
      },
    ).catch((error) => String(error) === 'veon:decision-changed' ? 'changed' as const : 'unconfirmed' as const);
    sending.current = false;
    if (status === 'changed') {
      if (dialog.current?.open) { setChanged(true); setResult(null); }
      else onToast('info', '决策已变化，未发送。');
      return;
    }
    if (status === 'delivered') finish(`已送入 ${target.display_name} 的原会话`);
    else if (dialog.current?.open) setResult(status);
    else onToast('info', receipt[status]);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      finish('已复制，请粘贴到自己的会话');
    } catch {
      setCopyFailed(true);
      setExpanded(true);
    }
  }

  function targetLabel(p: ParticipantSummary) {
    const session = sessions.find((s) => s.session_id === p.local_session_ref && s.adapter_kind === p.adapter_kind);
    const project = session?.workspace_path ? extractProjectName(session.workspace_path) : '';
    const name = session ? sessionDisplayTitle(session) : '';
    return [...new Set([adapterLabel(p.adapter_kind), project, name, decisionAgentName(p, participants)].filter(Boolean))].join(' · ');
  }

  return (
    <dialog ref={dialog} className="discussion-dialog" aria-labelledby="take-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <div className="modal-card">
        <header className="modal-head">
          <h3 id="take-title">带回我的 Agent</h3>
          <button type="button" className="icon-btn" aria-label="关闭" title="关闭" onClick={onClose}><X size={17} /></button>
        </header>
        <div className="modal-body">
          {choices.length > 0 && (
            <div className="field">
              <label htmlFor="take-scope">带回内容</label>
              <select id="take-scope" className="select" value={assignmentId} disabled={locked}
                onChange={(e) => {
                  const next = choices.find((item) => item.id === e.target.value);
                  const matches = local.filter((p) => !next?.targetId || p.id === next.targetId);
                  setAssignmentId(e.target.value);
                  setDestination(matches.length === 1 ? matches[0] : null);
                  setExpanded(true);
                  resetAttempt();
                }}>
                <option value="">仅结论与否决理由</option>
                {choices.map((item) => <option key={item.id} value={item.id}>结论 + {item.label}</option>)}
              </select>
            </div>
          )}
          {stale ? <p role="alert">决策或分工已变化，请关闭后重新查看。</p> : candidates.length > 0 ? (
            <div className="field">
              <label htmlFor="take-target">目标会话</label>
              <select id="take-target" className="select" disabled={locked} value={target?.id ?? ''}
                onChange={(e) => {
                  setDestination(candidates.find((p) => p.id === e.target.value) ?? null);
                  resetAttempt();
                }}>
                <option disabled value="">选择本机的原会话</option>
                {candidates.map((p) => <option key={p.id} value={p.id}>{targetLabel(p)}</option>)}
              </select>
              {destination && !target && <span role="alert">会话已变更，请重新选择。</span>}
            </div>
          ) : (
            <p className="discussion-hint">
              {desktop ? '暂无可直发的原会话。可先复制，或在本群接入自己的 Codex 或 Claude Code。'
                : '浏览器可复制到自己的会话。使用桌面端可直接发送。'}
            </p>
          )}
          <div className="field">
            <label htmlFor="take-note">补充说明 <span className="field-hint">选填</span></label>
            <textarea id="take-note" className="textarea" rows={3} value={instruction} disabled={locked}
              placeholder={choice ? '默认请 Agent 复述任务、边界和待确认的问题。' : '例如，帮我分析这两个想法的可行性。'}
              onChange={(e) => { setInstruction(e.target.value); resetAttempt(); }} />
          </div>
          <button className="discussion-preview-toggle" type="button" aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            <ChevronRight size={15} />预览内容 · {choice ? '含本人分工' : `${sources.length} 项`}
            {sources.some((s) => s.hasAttachments) && '（仅文字）'}
          </button>
          {expanded && (
            <div className="discussion-preview">
              {sources.length > 1 && <div className="discussion-chips">
                {sources.map((source) => (
                  <button key={source.id} className="btn btn-secondary btn-sm" type="button" title={source.content.slice(0, 80)}
                    aria-label={`移除 ${source.label}`} disabled={locked}
                    onClick={() => { setSources(sources.filter((s) => s.id !== source.id)); resetAttempt(); }}>
                    {source.label}<X size={12} />
                  </button>
                ))}
              </div>}
              <textarea readOnly value={text} rows={7} aria-label="完整发送内容" className="textarea" onFocus={(e) => e.target.select()} />
            </div>
          )}
          <p className="discussion-private"><LockKeyhole size={13} />{choice ? '仅本人可见，不会签收或回传进度。' : '仅供本人只读讨论，回复不会自动回群。'}</p>
          {tooLong && <p role="alert">内容超过 {MAX_TAKEAWAY_LENGTH} 字符，请缩减选区或复制。</p>}
          {copyFailed && <p role="alert">剪贴板不可用，请在预览中手动复制。</p>}
          {result && <p role="status">{result === 'sending' ? '正在发送，关闭后会继续…' : receipt[result]}</p>}
        </div>
        <footer className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{result === 'sending' ? '后台发送' : '取消'}</button>
          <button type="button" className={`btn ${candidates.length && !tooLong ? 'btn-secondary' : 'btn-primary'}`}
            disabled={stale || result === 'sending'} onClick={copy}><Copy size={14} />复制内容</button>
          {candidates.length > 0 && !tooLong && (
            <button type="button" className="btn btn-primary" disabled={!canSend} onClick={deliver}>
              <Send size={14} />{result === 'busy' ? '重试原会话' : result === 'sending' ? '发送中…' : '发送到会话'}
            </button>
          )}
        </footer>
      </div>
    </dialog>
  );
}
