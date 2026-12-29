import { ChevronRight, Copy, LockKeyhole, Send, X } from 'lucide-react';
import { useContext, useEffect, useMemo, useState } from 'react';
import { GrokCliAvailable } from './GrokRuntime';
import { deliverHandoff } from '../api/deliverHandoff';
import { useEditorDialog } from './useEditorDialog';
import { activeDelivery, fromReceipt, nextAttempt, type LastAttempt } from '../utils/localDelivery';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type { DecisionRecord, DiscoveredSession, ParticipantSummary } from '../types/protocol';
import { decisionAgentName } from '../utils/decisionAgent';
import { extractWorkspaceName, sessionDisplayTitle } from '../utils/sessionTree';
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
  onReceipt?: (decision: DecisionRecord) => void;
}

interface Props {
  suspended: boolean;
  seed: TakeawaySeed;
  userId: string;
  deviceId: string;
  participants: ParticipantSummary[];
  decisions: DecisionRecord[];
  sessions: DiscoveredSession[];
  onClose: () => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

const receipt: Record<LocalDelivery | 'unavailable', string> = {
  unavailable: '暂时无法读取本机回执，请重查或复制内容。',
  busy: '原会话正忙。请稍后重试，或复制内容手动继续。',
  unconfirmed: '上次送达待确认。请先查看原会话，避免重复发送。',
  manual: '无法直发到这个会话。请复制内容后手动继续。',
  delivered: '相同内容已送入这个会话。',
};

export function TakeawayDialog({ seed, userId, deviceId, participants, decisions, sessions, onClose, onToast, suspended }: Props) {
  const desktop = isTauriRuntime();
  const { decision } = seed;
  const choices = decision ? assignmentChoices(decision, participants, userId) : [];
  const [assignmentId, setAssignmentId] = useState(seed.assignedId ?? '');
  const choice = choices.find((item) => item.id === assignmentId);
  const [changed, setChanged] = useState(false);
  const stale = changed || Boolean(assignmentId && !choice) || Boolean(decision && !decisions.some((d) =>
    d.id === decision.id && d.room_id === seed.roomId && d.version === decision.version &&
    d.status === decision.status && d.draft_revision === decision.draft_revision && d.title === decision.title && d.content === decision.content &&
    JSON.stringify(d.rejected_options) === JSON.stringify(decision.rejected_options) &&
    JSON.stringify(d.agent_actions) === JSON.stringify(decision.agent_actions)));
  const grokCli = useContext(GrokCliAvailable);
  const local = localTargets(participants, seed.roomId, userId, desktop ? deviceId : null, grokCli);
  const candidates = local.filter((p) => !choice?.targetId || p.id === choice.targetId);
  const [sources, setSources] = useState(seed.sources);
  const [destination, setDestination] = useState(candidates.length === 1 ? candidates[0] : null);
  const target = candidates.find((p) => p.id === destination?.id &&
    p.local_session_ref === destination.local_session_ref && p.adapter_kind === destination.adapter_kind);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const noteKey = (p?: ParticipantSummary) =>
    JSON.stringify([userId, deviceId, assignmentId, p?.id, p?.adapter_kind, p?.local_session_ref]);
  const instruction = notes[noteKey(target)] ?? '';
  const [expanded, setExpanded] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [attempt, setAttempt] = useState<{ key: string; last: LastAttempt | null } | null>(null);
  const [syncFailed, setSyncFailed] = useState('');
  const [sending, setSending] = useState('');
  const [repeat, setRepeat] = useState(false);
  const [lookup, setLookup] = useState(0);
  const dialog = useEditorDialog(suspended);
  const text = takeawayText(choice ? [...sources, choice] : sources,
    instruction.trim() || (choice ? '请复述我的任务和改动边界，指出需要先确认的问题。' : ''));
  const tooLong = text.length > MAX_TAKEAWAY_LENGTH;
  const preview = useMemo(() => target?.local_session_ref && !stale && !tooLong && !text.includes('\0') ? {
    room_id: seed.roomId, participant_id: target.id, expected_session_id: target.local_session_ref,
    source_ids: [...sources.map((s) => s.id), assignmentId,
      decision ? [decision.id, decision.version, decision.status, decision.draft_revision].join('/') : ''],
    text,
  } : null, [seed.roomId, target?.id, target?.local_session_ref, sources, assignmentId, decision, text, stale, tooLong]);
  const key = preview && JSON.stringify([userId, deviceId, preview]);
  const receiptTarget = decision && target && choice?.targetId === target.id
    && seed.assignedId === target.id && seed.onReceipt
    && decisions.some((d) => d.id === decision.id && d.status === 'confirmed'
      && d.acks.some((ack) => ack.participant_id === target.id && ack.status !== 'rejected'
        && ack.delivery?.detail !== 'veon:original')) ? target.id : null;
  const last = attempt?.key === key ? attempt.last : null;
  const checking = Boolean(key && attempt?.key !== key && sending !== key);
  const result = key && sending === key ? 'sending' : last?.status;
  const locked = stale || result === 'sending';
  const previous = result === 'unconfirmed' || result === 'delivered';
  const canCheck = result === 'unavailable' || result === 'unconfirmed' || result === 'manual';
  const showSend = candidates.length > 0 && !tooLong && !text.includes('\0') &&
    result !== 'manual' && result !== 'unavailable' && !stale;
  const canSend = Boolean(preview && showSend && !locked && !checking && result !== 'changed');

  useEffect(() => {
    setRepeat(false);
    setAttempt(null);
    if (suspended || !preview || !key) return;
    let cancelled = false;
    const active = activeDelivery(key);
    setSending(active ? key : '');
    if (active) {
      void active.then((value) => {
        if (cancelled) return;
        setSending('');
        if (value.status === 'changed') setChanged(true);
        setAttempt({ key, last: value });
      });
    }
    const timer = !active && window.setTimeout(() => {
      void veonClient.localHandoffReceipt(preview).then((value) => {
        if (!cancelled) setAttempt({ key, last: fromReceipt(value) });
      }).catch(() => {
        if (!cancelled) setAttempt({ key, last: { status: 'unavailable', requestId: '' } });
      });
    }, 120);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [key, preview, lookup, suspended]);

  function resetAttempt() {
    setRepeat(false);
    setCopyFailed(false);
  }

  function finish(message: string) {
    onToast('success', message);
    if (dialog.current?.open) {
      seed.onDone?.();
      onClose();
    }
  }

  async function syncDelivery() {
    if (!decision || !receiptTarget || !key) return true;
    try {
      // Only the delivery outcome leaves the device. Private notes and replies stay local.
      const updated = await veonClient.reportHandoffAck(seed.roomId, decision.id, {
        participant_id: receiptTarget, status: 'delivered', detail: 'veon:original',
      });
      seed.onReceipt?.(updated);
      setSyncFailed('');
      return true;
    } catch {
      setSyncFailed(key);
      onToast('info', '已送入原会话，回执尚未同步。可单独重试同步。');
      return false;
    }
  }

  async function deliver() {
    if (!canSend || !key || !preview || !target || activeDelivery(key)) return;
    if (previous && !repeat) {
      setRepeat(true);
      return;
    }
    const request = nextAttempt(last, repeat);
    if (!request) return;
    setSending(key);
    setRepeat(false);
    const attempt = await deliverHandoff(key, preview, request, decision, Boolean(choice?.targetId));
    if (attempt.status === 'delivered' && !await syncDelivery()) {
      setSending('');
      setAttempt({ key, last: attempt });
      return;
    }
    const { status } = attempt;
    setSending('');
    if (status === 'changed') {
      if (dialog.current?.open) setChanged(true);
      else onToast('info', '决策已变化，未发送。');
      return;
    }
    if (status === 'delivered') {
      finish(attempt.requestId === request.requestId
        ? `已送入 ${target.display_name} 的原会话` : '已找到送达回执，未重复发送');
    } else if (dialog.current?.open) setAttempt({ key, last: attempt });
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
    const workspace = session?.workspace_path ? extractWorkspaceName(session.workspace_path) : '';
    const name = session ? sessionDisplayTitle(session) : '';
    return [...new Set([adapterLabel(p.adapter_kind), workspace, name, decisionAgentName(p, participants)].filter(Boolean))].join(' · ');
  }

  if (suspended) return null;
  return (
    <dialog ref={dialog} className="discussion-dialog takeaway-dialog" aria-labelledby="take-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <div className="modal-card">
        <header className="modal-head">
          <h3 id="take-title">带回我的 Agent</h3>
          <button type="button" className="icon-btn" aria-label="关闭" title="关闭" onClick={onClose}><X size={17} /></button>
        </header>
        <div className="modal-body">
          <div className="takeaway-sources" role="group" aria-label="选中的内容">
            {(choice ? [...sources, choice] : sources).map((source) => (
              <div key={source.id} className="takeaway-source">
                <div>
                  <strong>{source.label}</strong>
                  {sources.length > 1 && source !== choice && (
                    <button className="icon-btn" type="button" title="从本次带回中移除"
                      aria-label={`移除 ${source.label}`} disabled={locked}
                      onClick={() => { setSources(sources.filter((s) => s.id !== source.id)); resetAttempt(); }}>
                      <X size={13} />
                    </button>
                  )}
                </div>
                <p>{source.content}</p>
              </div>
            ))}
          </div>
          {choices.length > 0 && (
            <div className="field">
              <label htmlFor="take-scope">带回内容</label>
              <select id="take-scope" className="select" value={assignmentId} disabled={locked}
                onChange={(e) => {
                  const next = choices.find((item) => item.id === e.target.value);
                  const matches = local.filter((p) => !next?.targetId || p.id === next.targetId);
                  setAssignmentId(e.target.value);
                  setDestination(matches.length === 1 ? matches[0] : null);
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
                  const next = candidates.find((p) => p.id === e.target.value);
                  if (!destination && instruction && next && !Object.hasOwn(notes, noteKey(next))) {
                    setNotes({ ...notes, [noteKey()]: '', [noteKey(next)]: instruction });
                  }
                  setDestination(next ?? null);
                  resetAttempt();
                }}>
                <option disabled value="">选择本机的原会话</option>
                {candidates.map((p) => <option key={p.id} value={p.id}>{targetLabel(p)}</option>)}
              </select>
              {destination && !target && <span role="alert">会话已变更，请重新选择。</span>}
            </div>
          ) : (
            <p className="discussion-hint">
              {desktop ? '暂无可直发的原会话。可先复制，或接入自己的 Codex、Claude Code 或 Grok Build 终端会话（需 CLI）。'
                : '浏览器可复制到自己的会话。使用桌面端可直接发送。'}
            </p>
          )}
          <div className="field">
            <label htmlFor="take-note">我的下一步 <span className="field-hint">选填 · 仅自己可见</span></label>
            <textarea id="take-note" className="textarea" rows={2} value={instruction} disabled={locked}
              placeholder={choice ? '默认请 Agent 复述任务、边界和待确认的问题。' : decision?.status === 'confirmed'
                ? '例如，帮我检查这条约定对现有接口和测试的影响。' : '例如，帮我对比这两种方案，还有哪些问题需要问清？'}
              onChange={(e) => { setNotes({ ...notes, [noteKey(target)]: e.target.value }); resetAttempt(); }} />
          </div>
          <p className="discussion-private"><LockKeyhole size={13} />{receiptTarget ? '只读讨论。仅向群内同步送达回执。' : choice ? '只读讨论，不会签收或回传进度。' : '只读讨论，不修改文件，回复不会自动回群。'}</p>
          <button className="discussion-preview-toggle" type="button" aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            <ChevronRight size={15} />查看完整发送内容
            {sources.some((s) => s.hasAttachments) && '（仅文字）'}
          </button>
          {expanded && (
            <div className="discussion-preview">
              <textarea readOnly value={text} rows={7} aria-label="完整发送内容" className="textarea" onFocus={(e) => e.target.select()} />
            </div>
          )}
          {tooLong && <p role="alert">内容超过 {MAX_TAKEAWAY_LENGTH} 字符，请缩减选区或复制。</p>}
          {copyFailed && <p role="alert">剪贴板不可用，请在预览中手动复制。</p>}
        </div>
        <footer className="modal-footer">
          {result && result !== 'changed' && (
            <div className="takeaway-receipt" role="status" data-state={repeat ? 'repeat' : result}>
              <span>{result === 'sending' ? '正在发送，关闭后会继续…'
                : repeat ? '将再次向同一会话发送这份内容。' : receipt[result]}</span>
              {!repeat && canCheck && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
                  setAttempt(null);
                  setLookup((n) => n + 1);
                }}>检查回执</button>
              )}
              {!repeat && result === 'delivered' && receiptTarget && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={async () => {
                  if (await syncDelivery()) finish('已同步送达回执');
                }}>{syncFailed === key ? '重试同步回执' : '同步送达回执'}</button>
              )}
              {!repeat && result === 'delivered' && !receiptTarget && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={deliver}>再发一次</button>
              )}
            </div>
          )}
          {result === 'sending' ? (
            <button type="button" className="btn btn-secondary" onClick={onClose}>后台发送</button>
          ) : stale ? (
            <button type="button" className="btn btn-primary" onClick={onClose}>返回查看</button>
          ) : (
            <>
              {(!previous || repeat) && (
                <button type="button" className="btn btn-ghost" onClick={repeat ? () => setRepeat(false) : onClose}>
                  {repeat ? '取消重发' : '取消'}
                </button>
              )}
              {!repeat && (
                <button type="button" className={`btn ${showSend ? 'btn-secondary' : 'btn-primary'}`}
                  onClick={copy}><Copy size={14} />复制内容</button>
              )}
              {showSend && (result !== 'delivered' || repeat) && (
                <button type="button" className={`btn ${previous && !repeat ? 'btn-ghost' : 'btn-primary'}`}
                  disabled={!canSend} onClick={deliver}>
                  <Send size={14} />{checking ? '核对中…' : result === 'busy' ? '重试原会话'
                    : previous ? repeat ? '确认重发' : '已核对，未收到' : '发送到会话'}
                </button>
              )}
              {previous && !repeat && (
                <button type="button" className="btn btn-primary" onClick={() => {
                  if (result === 'delivered') seed.onDone?.();
                  onClose();
                }}>
                  {result === 'delivered' ? '完成' : '稍后核对'}
                </button>
              )}
            </>
          )}
        </footer>
      </div>
    </dialog>
  );
}
