import { useContext, useEffect, useState } from 'react';
import { GrokCliAvailable } from './GrokRuntime';
import {
  ArrowUpRight,
  Copy,
  ExternalLink,
  MessageSquareShare,
  MoreHorizontal,
} from 'lucide-react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type { DecisionAck, DecisionRecord, HandoffStrategy, RoomSnapshotPayload } from '../types/protocol';
import { decisionAgentName } from '../utils/decisionAgent';
import { deliveryOf, handoffInstruction } from '../utils/handoff';
import type { HandoffSignoffs, personalHandoffs } from '../utils/handoffSignoffs';
import { deliverHandoff } from '../api/deliverHandoff';
import { assignmentChoices, decisionSourceText, localTargets, takeawayText, type LocalDelivery } from '../utils/takeaway';
import { assignmentState, nextAssignment, nextRecipient, type DecisionFocus } from '../utils/assignmentState';
import { HandoffChip, handoffReceipt } from './DecisionProgress';
import type { ExecutionFeedbackSeed } from './ExecutionFeedbackDialog';
import { useHandoffAnswer } from './useHandoffAnswer';

type Signoff = HandoffStrategy | 'ack_only' | 'send';

async function sendAssignment(props: Props, participantId: string, grokCli: boolean): Promise<LocalDelivery> {
  const { decision, snapshot, deviceId, currentUserId } = props;
  const agent = localTargets(snapshot.participants, snapshot.room.id, currentUserId, deviceId, grokCli)
    .find((p) => p.id === participantId);
  const choice = assignmentChoices(decision, snapshot.participants, currentUserId).find((c) => c.targetId === participantId);
  if (!agent?.local_session_ref || !choice) return 'manual';
  const preview = {
    room_id: snapshot.room.id, participant_id: agent.id, expected_session_id: agent.local_session_ref,
    source_ids: [decision.id, choice.id, [decision.id, decision.version, decision.status, decision.draft_revision].join('/')],
    text: takeawayText([decisionSourceText(decision), choice], '请复述我的任务和改动边界，指出需要先确认的问题。'),
  };
  const key = JSON.stringify([currentUserId, deviceId, preview]);
  const existing = await veonClient.localHandoffReceipt(preview).catch(() => undefined);
  if (existing === undefined) return 'unconfirmed';
  if (existing) return existing.status;
  const { status } = await deliverHandoff(key, preview, { requestId: crypto.randomUUID() }, decision, true);
  if (status === 'changed') throw new Error('分工已变更，请核对最新决策');
  return status === 'unavailable' ? 'unconfirmed' : status;
}

interface Props {
  snapshot: RoomSnapshotPayload;
  decision: DecisionRecord;
  signoffs: HandoffSignoffs;
  mine: ReturnType<typeof personalHandoffs>;
  currentUserId: string;
  deviceId: string;
  focus: DecisionFocus | null;
  busyKey: string | null;
  setBusyKey: (key: string | null) => void;
  onTakeDecision: (decision: DecisionRecord, assignedId?: string) => void;
  onOpenFeedback?: (seed: ExecutionFeedbackSeed) => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onRefresh: (snapshot: RoomSnapshotPayload) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function HandoffReceipts(props: Props) {
  const {
    snapshot, decision: d, signoffs, mine, currentUserId, busyKey, setBusyKey, onTakeDecision, onOpenFeedback, onToast,
  } = props;
  const answer = useHandoffAnswer(props);
  const { room, participants } = snapshot;
  const [selectedId, setSelectedId] = useState('');
  useEffect(() => {
    if (props.focus?.participantId && !answer.pending) setSelectedId(props.focus.participantId);
  }, [props.focus]);
  const selected = mine.find((choice) => choice.id === selectedId) ?? nextRecipient(d, mine, snapshot.checkpoints);
  const next = selected && nextAssignment(d, selected.actions, snapshot.checkpoints, props.focus?.assignmentId);
  const desktop = isTauriRuntime();
  const participantById = new Map(participants.map((p) => [p.id, p]));
  const [manualCopy, setManualCopy] = useState<{ key: string; text: string } | null>(null);
  const [strategyByKey, setStrategyByKey] = useState<Record<string, Signoff>>({});
  const [rejectingKey, setRejectingKey] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [expandedAck, setExpandedAck] = useState<string | null>(null);
  const pending = selected?.canSign && selected.id === answer.pending?.request.participant_id ? answer.pending : null;
  const canSign = selected?.canSign && !pending;
  const ack = selected?.ack;
  const key = selected ? d.id + '::' + selected.id : '';
  const advanced = Boolean(key && expandedAck === key);
  const busy = Boolean(busyKey);
  const receipt = selected?.delivery && handoffReceipt(selected.delivery);
  const signed = signoffs.signed.has(currentUserId);

  const copyInstruction = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setManualCopy(null);
      return true;
    } catch {
      setManualCopy({ key, text });
      return false;
    }
  };

  const grokCli = useContext(GrokCliAvailable);
  const canDeliver = desktop && canSign && !selected.delivery
    && localTargets(participants, room.id, currentUserId, props.deviceId, grokCli).some((p) => p.id === selected.targetId);
  const preferred = advanced ? strategyByKey[key] ?? 'ack_only' : 'send';
  const strategy: Signoff = preferred === 'send' && !canDeliver ? 'ack_only' : preferred;

  const handleAdoptHandoff = async (decision: DecisionRecord, ack: DecisionAck, copyOnly = false) => {
    const participantId = ack.participant_id;
    const key = `${decision.id}::${participantId}`;
    if (busy || (!copyOnly && !canSign)) return;
    const agent = participantById.get(participantId);
    if (!agent || agent.status === 'detached' || agent.owner_user_id !== currentUserId) return;
    setSelectedId(participantId);
    setBusyKey(`adopt:${key}`);
    try {
      let detail: string;
      let delivery: LocalDelivery | undefined;
      let copied = true;
      if (copyOnly || strategy === 'gui_handoff_only') {
        const text = handoffInstruction(decision, agent);
        if (!await copyInstruction(key, text)) {
          onToast('error', '未能访问剪贴板，请手动复制下方指令。交接状态未更改');
          return;
        }
        if (copyOnly) {
          onToast('success', `已复制 ${agent.display_name} 的 v${decision.version} 交接指令`);
          return;
        }
        detail = '本次仅复制交接指令，请粘贴到会话继续。';
      } else if (strategy === 'ack_only') {
        detail = '本人已采纳分工。';
      } else {
        const res = await veonClient.applyLocalDecisionWriteback({
          room_id: room.id,
          participant_id: participantId,
          decision,
          attach_mode: strategy === 'send' ? 'continue_in_place' : strategy,
          reset_runtime_session: strategy === 'fork_new_session',
        });
        if (strategy === 'send') {
          delivery = await sendAssignment(props, participantId, grokCli);
          detail = '本人已采纳分工。';
        } else {
          copied = await copyInstruction(key, res.resume_instruction);
          detail = copied ? '已写入文件并复制指令，请粘贴到会话继续。' : '已写入文件，请手动复制交接指令。';
        }
      }
      const recorded = await answer.report({
        participant_id: participantId,
        status: 'adopted',
        session_delivery: delivery,
        file_written: strategy === 'send' || strategy === 'continue_in_place' || strategy === 'fork_new_session',
        detail,
        handoff_strategy: strategy === 'ack_only' || strategy === 'send' ? undefined : strategy,
      });
      if (!recorded) return;
      setExpandedAck(null);
      if (delivery) {
        onToast(delivery === 'delivered' ? 'success' : 'info', {
          delivered: '已采纳，原会话已接收', busy: '已采纳并写入文件，原会话正忙',
          manual: '已采纳并写入文件，请手动带回', unconfirmed: '已采纳，送达待核对，请先检查原会话',
        }[delivery]);
        return;
      }
      onToast('success', strategy === 'ack_only' ? '已采纳分工' : copied ? '已采纳并复制交接指令' : '已采纳并写入文件，请手动复制下方指令');
    } catch (err) {
      onToast('error', `本地交接失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRejectHandoff = async (decision: DecisionRecord, participantId: string) => {
    if (busy || !canSign) return;
    if (!rejectReason.trim()) {
      onToast('error', '请填写拒绝交接原因，以便团队在群内协调');
      return;
    }
    const key = `${decision.id}::${participantId}`;
    setSelectedId(participantId);
    setBusyKey(`reject:${key}`);
    try {
      const recorded = await answer.report({
        participant_id: participantId,
        status: 'rejected',
        detail: rejectReason.trim(),
      });
      if (!recorded) return;
      setRejectingKey(null);
      setRejectReason('');
      onToast('info', '已拒绝此会话的交接');
    } finally {
      setBusyKey(null);
    }
  };

  async function recoverAnswer() {
    if (busy || !pending) return;
    setBusyKey('check:' + key);
    try {
      if (!pending.checked) {
        await answer.check(pending.request);
      } else if (await answer.report(pending.request)) {
        setExpandedAck(null);
        setRejectingKey(null);
        setRejectReason('');
        onToast('success', pending.request.status === 'adopted' ? '已采纳分工' : '已拒绝此会话的交接');
      }
    } finally {
      setBusyKey(null);
    }
  }

  const toggleAdvanced = () => {
    setExpandedAck(advanced ? null : key);
    setRejectingKey(null);
    setRejectReason('');
  };

  const selectedAgent = selected?.targetId ? participantById.get(selected.targetId) : undefined;
  const [resume, setResume] = useState<{ key: string; command: string }>();
  const openOriginalSession = async () => {
    if (!selected || !selectedAgent || busy) return;
    if (!desktop) {
      onTakeDecision(d, selected.id);
      return;
    }
    setBusyKey(`open:${key}`);
    try {
      const res = await veonClient.openLocalSession(
        room.id,
        selectedAgent.id,
        selectedAgent.local_session_ref,
      );
      setResume(res.resume_command ? { key, command: res.resume_command } : undefined);
      onToast(res.opened ? 'success' : 'info', res.detail);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const openFeedback = (mode: ExecutionFeedbackSeed['mode']) => {
    if (!selected || !onOpenFeedback) return;
    onOpenFeedback({
      mode,
      decision: d,
      participant: selectedAgent,
      assignmentId: next?.id,
    });
  };

  return (
    <>
      {selected && (
        <section className="my-handoff" aria-label="我的分工">
          <div className="my-handoff-title">
            <strong>我的分工</strong>
            {signed && <span className="workflow-pill green">已签收</span>}
          </div>
          {mine.length > 1 ? (
            <select className="select" aria-label="选择我的分工" title={selected.label} value={selected.id} disabled={busy || !!pending}
              onChange={(event) => {
                setSelectedId(event.target.value);
                setExpandedAck(null);
                setRejectingKey(null);
                setRejectReason('');
              }}>
              {mine.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.label}{choice.canSign && mine.some((c) => !c.canSign) && ' · 可签收'}
                  {choice.needsHelp && choice.delivery ? ' · ' + handoffReceipt(choice.delivery).label : ''}
                </option>
              ))}
            </select>
          ) : (
            <span className="handoff-owner">{selected.label}</span>
          )}
          {selected.actions.map((task, i) => (
            <div key={i} className="handoff-task">
              <b>{task.title || task.expected_output}</b>
              {task.id && <span className="handoff-owner"> · {assignmentState(d, task, snapshot.checkpoints).label}</span>}
              {!!task.target_modules.length && <div>{task.target_modules.join('、')}</div>}
              {task.title && task.expected_output && <div>交付 · {task.expected_output}</div>}
              {task.boundary && <div>边界 · {task.boundary}</div>}
            </div>
          ))}
          {receipt && (
            <div className={selected.needsHelp ? 'handoff-attention' : 'handoff-owner'} title={receipt.detail}>
              {receipt.label}{selected.needsHelp && ' · ' + receipt.detail}
            </div>
          )}
          {canSign && (
            <span className="handoff-owner">
              {mine.filter((choice) => choice.canSign).length > 1 ? '任选一个会话签收即可。' : ''}
              {strategy === 'send' ? '写入工作区并送入原会话，只读确认任务与边界。'
                : strategy !== 'ack_only' ? '不会直接向原会话发消息。'
                : selected.delivery?.detail === 'veon:original' ? '采纳只记录签收，不会重复发送。'
                : '采纳后不会自动发送。'}
            </span>
          )}
          {pending ? (
            <>
              <div className="handoff-attention" role="alert">
                {pending.request.file_written ? '文件已写入。' :
                  pending.request.handoff_strategy === 'gui_handoff_only' ? '指令已复制。' : ''}
                {pending.checked ? '尚未记录本次回应。' : '提交结果未确认，请先核对记录。'}
              </div>
              {pending.request.status === 'rejected' && <div>拒绝原因 · {pending.request.detail}</div>}
              <div className="handoff-actions">
                <button type="button" className="btn btn-primary btn-sm" disabled={busy}
                  onClick={() => void recoverAnswer()}>
                  {busy ? '处理中…' : !pending.checked ? '刷新记录'
                    : pending.request.status === 'rejected' ? '重新提交拒绝' : '仅重试签收'}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                  onClick={answer.cancel}>返回</button>
              </div>
            </>
          ) : <div className="handoff-actions">
            {canSign && ack && (
              <button type="button" className="btn btn-primary btn-sm" disabled={busy}
                onClick={() => void handleAdoptHandoff(d, ack)}>
                {busyKey === 'adopt:' + key ? '签收中…' : strategy === 'send' ? '采纳并带回' : strategy === 'ack_only' ? '采纳'
                  : strategy === 'gui_handoff_only' ? '采纳并复制' : '采纳并写入'}
              </button>
            )}
            {!canSign && onOpenFeedback && selected.actions.some((a) => a.id) && (
              <button type="button" className="btn btn-primary btn-sm" disabled={busy}
                onClick={() => openFeedback('progress')}>
                <MessageSquareShare size={13} />更新分工
              </button>
            )}
            <button type="button" className="btn btn-secondary btn-sm"
              title="预览本人分工与边界，选择带回方式"
              disabled={busy} onClick={() => onTakeDecision(d, selected.id)}>
              <ArrowUpRight size={13} />{selected.needsHelp ? '核对送达' : strategy === 'send' ? '预览分工' : '带回分工'}
            </button>
            {canSign && (
              <button type="button" className="icon-btn" title="更多签收方式" aria-label="更多签收方式"
                aria-expanded={advanced} disabled={busy} onClick={toggleAdvanced}>
                <MoreHorizontal size={15} />
              </button>
            )}
            {!canSign && ack && (
              <button type="button" className="icon-btn" title="复制交接指令" aria-label="复制交接指令"
                disabled={busy} onClick={() => void handleAdoptHandoff(d, ack, true)}>
                <Copy size={14} />
              </button>
            )}
          </div>}
          {canSign && advanced && ack && (
            <>
              <select className="select" aria-label="交接方式" value={strategy} disabled={busy}
                onChange={(e) => setStrategyByKey({ [key]: e.target.value as Signoff })}>
                {canDeliver && <option value="send">采纳并带回原会话</option>}
                <option value="ack_only">仅采纳</option>
                <option value="gui_handoff_only">采纳并复制指令</option>
                {desktop && <>
                  <option value="continue_in_place">写入文件 · 沿用会话</option>
                  <option value="fork_new_session">写入文件 · 分叉会话</option>
                </>}
              </select>
              <div className="handoff-actions">
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                  onClick={() => void handleAdoptHandoff(d, ack, true)}>
                  <Copy size={13} />只复制指令
                </button>
                <button type="button" className="btn btn-danger-soft btn-sm" disabled={busy}
                  aria-expanded={rejectingKey === key} onClick={() => {
                    setRejectReason('');
                    setRejectingKey(rejectingKey === key ? null : key);
                  }}>拒绝</button>
              </div>
              {rejectingKey === key && (
                <div className="handoff-signoff-bar">
                  <input className="input" value={rejectReason} disabled={busy} onChange={(e) => setRejectReason(e.target.value)}
                    aria-label="拒绝交接原因" placeholder="原因将发到群聊" />
                  <button type="button" className="btn btn-danger btn-sm" disabled={busy || !rejectReason.trim()}
                    onClick={() => void handleRejectHandoff(d, ack.participant_id)}>提交</button>
                </div>
              )}
            </>
          )}
          {manualCopy?.key === key && (
            <textarea className="input handoff-instruction" readOnly aria-label="完整交接指令"
              value={manualCopy.text} onFocus={(e) => e.currentTarget.select()} />
          )}
          {!canSign && !pending && desktop && selectedAgent && (
            <div className="handoff-actions">
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                onClick={() => void openOriginalSession()}>
                <ExternalLink size={13} />打开工作区
              </button>
              {resume?.key === key && (
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                  onClick={async () => {
                    const ok = await copyInstruction(key, resume.command);
                    onToast(ok ? 'success' : 'info', ok ? '已复制恢复命令' : '请手动复制上方命令');
                  }}>复制恢复命令</button>
              )}
            </div>
          )}
        </section>
      )}

      {d.acks.length > 0 && (
        <details className="decision-subblock handoff-history">
          <summary>交接记录 ({d.acks.length})</summary>
          {!signoffs.open && signoffs.total > 0 && (
            <div><span>{signoffs.signed.size}/{signoffs.total} 人已签收</span> · 无需补签</div>
          )}
          {d.acks.map((entry) => {
            const agent = participantById.get(entry.participant_id);
            const name = agent ? decisionAgentName(agent, participants, true) : '原会话';
            const delivery = deliveryOf(entry);
            const personal = entry.status === 'rejected' || entry.status === 'adopted';
            const status = handoffReceipt(entry);
            const historical = !signoffs.visible.includes(entry);
            const label = personal ? status.label
              : signoffs.covered.has(entry) ? '已通过其他会话签收' : '未单独签收';
            return (
              <div className="handoff-history-item" key={entry.participant_id}>
                {historical ? (
                  <span>{name} · {label}</span>
                ) : <HandoffChip name={name} ack={entry} />}
                {(personal || historical) && delivery && <div>投递 · {handoffReceipt(delivery).label}</div>}
                {status.detail && (!historical || entry.status === 'rejected') && <div>{status.detail}</div>}
              </div>
            );
          })}
        </details>
      )}
    </>
  );
}
