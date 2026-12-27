import { useState } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, Copy } from 'lucide-react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type { DecisionAck, DecisionRecord, HandoffStrategy, RoomSnapshotPayload } from '../types/protocol';
import { decisionAgentName } from '../utils/decisionAgent';
import { handoffInstruction } from '../utils/handoff';
import type { HandoffSignoffs } from '../utils/handoffSignoffs';
import { HandoffChip, handoffReceipt } from './DecisionProgress';

type Signoff = HandoffStrategy | 'ack_only';

interface Props {
  snapshot: RoomSnapshotPayload;
  decision: DecisionRecord;
  signoffs: HandoffSignoffs;
  currentUserId: string;
  busyKey: string | null;
  setBusyKey: (key: string | null) => void;
  onTakeDecision: (decision: DecisionRecord, assignedId?: string) => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function HandoffReceipts({
  snapshot, decision: d, signoffs, currentUserId, busyKey, setBusyKey, onTakeDecision, onDecisionSaved, onToast,
}: Props) {
  const { room, participants } = snapshot;
  const { assigned } = signoffs;
  const isArchived = room.state === 'archived';
  const desktop = isTauriRuntime();
  const participantById = new Map(participants.map((p) => [p.id, p]));
  const [manualCopy, setManualCopy] = useState<{ key: string; text: string } | null>(null);
  const [strategyByKey, setStrategyByKey] = useState<Record<string, Signoff>>({});
  const [rejectingKey, setRejectingKey] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [expandedAck, setExpandedAck] = useState<string | null>(null);
  const myChoices = signoffs.choices.filter((p) => p.owner_user_id === currentUserId);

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

  const strategyFor = (key: string): Signoff => strategyByKey[key] ?? 'ack_only';

  const handleAdoptHandoff = async (decision: DecisionRecord, ack: DecisionAck, copyOnly = false) => {
    const participantId = ack.participant_id;
    const key = `${decision.id}::${participantId}`;
    const strategy = strategyFor(key);
    const agent = participantById.get(participantId);
    if (!agent || agent.status === 'detached' || agent.owner_user_id !== currentUserId) return;
    setBusyKey(`adopt:${key}`);
    try {
      let detail: string;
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
          attach_mode: strategy,
          reset_runtime_session: strategy === 'fork_new_session',
        });
        copied = await copyInstruction(key, res.resume_instruction);
        detail = copied ? '已写入文件并复制指令，请粘贴到会话继续。' : '已写入文件，请手动复制交接指令。';
      }
      const updated = await veonClient.reportHandoffAck(room.id, decision.id, {
        participant_id: participantId,
        status: 'adopted',
        file_written: strategy === 'continue_in_place' || strategy === 'fork_new_session',
        detail,
        handoff_strategy: strategy === 'ack_only' ? undefined : strategy,
      });
      onDecisionSaved(updated);
      setExpandedAck(null);
      onToast('success', strategy === 'ack_only' ? '已采纳分工' : copied ? '已采纳并复制交接指令' : '已采纳并写入文件，请手动复制下方指令');
    } catch (err) {
      onToast('error', `采纳交接失败：${String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRejectHandoff = async (decision: DecisionRecord, participantId: string) => {
    if (!rejectReason.trim()) {
      onToast('error', '请填写拒绝交接原因，以便团队在群内协调');
      return;
    }
    const key = `${decision.id}::${participantId}`;
    setBusyKey(`reject:${key}`);
    try {
      const updated = await veonClient.reportHandoffAck(room.id, decision.id, {
        participant_id: participantId,
        status: 'rejected',
        detail: rejectReason.trim(),
      });
      onDecisionSaved(updated);
      setRejectingKey(null);
      setRejectReason('');
      onToast('info', '已报告拒绝交接，系统已在群内广播提醒');
    } catch (err) {
      onToast('error', `拒绝交接失败：${String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <>
      {signoffs.visible.length > 0 && (
        <div className="decision-receipts" role="group" aria-label="Agent 交接回执">
          {!isArchived && myChoices.length > 1 && (
            <div className="handoff-receipt-note">选择你的任一会话签收即可。</div>
          )}
          {signoffs.visible.map((ack) => {
            const target = participantById.get(ack.participant_id);
            const ackAgentName = target ? decisionAgentName(target, participants) : 'Agent';
            const isOwnedByMe = target?.owner_user_id === currentUserId && ack.status !== 'rejected' &&
              assigned.some((p) => p.id === target.id);
            const ackKey = `${d.id}::${ack.participant_id}`;
            const detailExpanded = expandedAck === ackKey;
            const receipt = handoffReceipt(ack);
            const canSignOff = !isArchived && myChoices.some((p) => p.id === ack.participant_id);
            return (
              <div key={ack.participant_id} className="handoff-ack-row">
                <div className="handoff-ack-head">
                  <HandoffChip name={ackAgentName} ack={ack} />
                  {isOwnedByMe && (
                    <button type="button" className="icon-btn handoff-copy"
                      title={`复制 ${ackAgentName} 的交接指令`}
                      aria-label={`复制 ${ackAgentName} 的交接指令`}
                      disabled={Boolean(busyKey)}
                      onClick={() => void handleAdoptHandoff(d, ack, true)}>
                      <Copy size={13} />
                    </button>
                  )}
                  {(receipt.detail || canSignOff) && (
                    <button type="button" className="drawer-inline-toggle"
                      aria-expanded={detailExpanded}
                      aria-label={`${detailExpanded ? '收起' : canSignOff ? '签收' : '查看'} ${ackAgentName} 的交接详情`}
                      onClick={() => {
                        setExpandedAck(detailExpanded ? null : ackKey);
                        setRejectingKey(null);
                        setRejectReason('');
                      }}>
                      {detailExpanded ? '收起' : canSignOff ? '签收' : '详情'}
                      {detailExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                    </button>
                  )}
                </div>
                {detailExpanded && receipt.detail && (
                  <div className="handoff-receipt-note">{receipt.detail}</div>
                )}
                {manualCopy?.key === ackKey && (
                  <textarea className="input handoff-instruction" readOnly
                    aria-label={`${ackAgentName} 的交接指令`} value={manualCopy.text}
                    onFocus={(e) => e.currentTarget.select()} />
                )}
                {detailExpanded && canSignOff && (
                  <div className="handoff-signoff-bar handoff-choices">
                    <button type="button" className="btn btn-secondary btn-sm"
                      disabled={Boolean(busyKey)} onClick={() => onTakeDecision(d, ack.participant_id)}>
                      <ArrowUpRight size={13} />带回分工
                    </button>
                    <select
                      className="select"
                      aria-label={`${ackAgentName} 的交接方式`}
                      disabled={Boolean(busyKey)}
                      value={strategyFor(ackKey)}
                      onChange={(e) =>
                        setStrategyByKey((prev) => ({
                          ...prev,
                          [ackKey]: e.target.value as Signoff,
                        }))
                      }
                    >
                      <option value="ack_only">仅采纳</option>
                      <option value="gui_handoff_only">采纳并复制指令</option>
                      {desktop && <>
                        <option value="continue_in_place">写入文件 · 沿用会话</option>
                        <option value="fork_new_session">写入文件 · 分叉会话</option>
                      </>}
                    </select>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={Boolean(busyKey)}
                      onClick={() => void handleAdoptHandoff(d, ack)}
                    >
                      {busyKey === `adopt:${ackKey}` ? '签收中…'
                        : strategyFor(ackKey) === 'gui_handoff_only' ? '采纳并复制'
                          : strategyFor(ackKey) === 'ack_only' ? '采纳' : '采纳并写入'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger-soft btn-sm"
                      aria-expanded={rejectingKey === ackKey}
                      disabled={Boolean(busyKey)}
                      onClick={() => {
                        setRejectReason('');
                        setRejectingKey(rejectingKey === ackKey ? null : ackKey);
                      }}
                    >
                      拒绝
                    </button>
                  </div>
                )}
                {detailExpanded && canSignOff && rejectingKey === ackKey && (
                  <div className="handoff-signoff-bar">
                    <input
                      className="input"
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                      aria-label="拒绝交接原因" placeholder="填写拒绝交接原因…"
                    />
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={Boolean(busyKey) || !rejectReason.trim()}
                      onClick={() => void handleRejectHandoff(d, ack.participant_id)}
                    >
                      提交
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {signoffs.history.length > 0 && (
        <details className="decision-subblock handoff-history">
          <summary>{signoffs.visible.length ? '其他会话记录' : '交接记录'} ({signoffs.history.length})</summary>
          {!signoffs.visible.length && signoffs.total > 0 && (
            <div>{signoffs.signed.size}/{signoffs.total} 人已签收</div>
          )}
          <ul>
            {signoffs.history.map((ack) => {
              const agent = participantById.get(ack.participant_id);
              const name = agent ? decisionAgentName(agent, participants) : 'Agent';
              const receipt = handoffReceipt(ack);
              return (
                <li key={ack.participant_id}>
                  {name} · {ack.status === 'pending' ? '未单独签收' : receipt.label}
                  {(ack.status === 'rejected' || ack.status === 'adopted') && receipt.detail && (
                    <div>{receipt.detail}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </>
  );
}
