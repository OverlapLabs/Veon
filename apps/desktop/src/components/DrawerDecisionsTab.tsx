import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Copy,
  FilePenLine,
  FolderGit2,
  GitBranchPlus,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { decisionAgentName, decisionSource } from '../utils/decisionAgent';
import { handoffInstruction } from '../utils/handoff';
import { handoffSignoffs } from '../utils/handoffSignoffs';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type {
  DecisionAck,
  DecisionRecord,
  HandoffStrategy,
  RoomSnapshotPayload,
} from '../types/protocol';
import { DecisionProgress, HandoffChip, handoffReceipt, verification } from './DecisionProgress';
import { formatShortTime } from './Avatar';

type Signoff = HandoffStrategy | 'ack_only';

interface DrawerDecisionsTabProps {
  snapshot: RoomSnapshotPayload;
  focus: { id: string } | null;
  currentUserId: string;
  onTakeDecision: (decision: DecisionRecord, assignedId?: string) => void;
  onOpenDraftModal: (decision?: DecisionRecord) => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onGenerateRoadmapPatch?: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function DrawerDecisionsTab({
  snapshot,
  focus,
  currentUserId,
  onTakeDecision,
  onOpenDraftModal,
  onDecisionSaved,
  onGenerateRoadmapPatch,
  onToast,
}: DrawerDecisionsTabProps) {
  const { room, participants, decisions } = snapshot;
  const participantById = new Map(participants.map((p) => [p.id, p]));
  const isArchived = room.state === 'archived';
  const myAgents = participants.filter(
    (p) => p.kind === 'agent' && p.status !== 'detached' && p.owner_user_id === currentUserId,
  );
  const desktop = isTauriRuntime();

  const [manualCopy, setManualCopy] = useState<{ key: string; text: string } | null>(null);

  const [expandedId, setExpandedId] = useState<string | null>(() =>
    focus?.id ?? [...decisions].reverse().find((d) => d.status !== 'superseded')?.id ?? null);
  useEffect(() => {
    if (focus) setExpandedId(focus.id);
  }, [focus]);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [autoWriteback, setAutoWriteback] = useState<boolean | null>(null);
  const [settingsError, setSettingsError] = useState(false);
  const [strategyByKey, setStrategyByKey] = useState<Record<string, Signoff>>({});
  const [rejectingKey, setRejectingKey] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [evKind, setEvKind] = useState('human_signoff');
  const [passed, setPassed] = useState(true);
  const [evRef, setEvRef] = useState('');
  const [evSummary, setEvSummary] = useState('');
  const [expandedAck, setExpandedAck] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    if (!desktop || !settingsOpen) return;
    let cancelled = false;
    setSettingsError(false);
    setAutoWriteback(null);
    void veonClient.getRoomAutoWriteback(room.id)
      .then((enabled) => { if (!cancelled) setAutoWriteback(enabled); })
      .catch(() => { if (!cancelled) setSettingsError(true); });
    return () => { cancelled = true; };
  }, [room.id, desktop, settingsOpen]);

  const toggleAutoWriteback = async () => {
    if (autoWriteback === null || busyKey) return;
    const next = !autoWriteback;
    setBusyKey('settings');
    try {
      await veonClient.setRoomAutoWriteback(room.id, next);
      setAutoWriteback(next);
      onToast('info', next ? '已开启自动回写，仍需手动采纳' : '已恢复手动签收');
    } catch (err) {
      onToast('error', `切换自动写入偏好失败：${String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRebuildProjections = async () => {
    setBusyKey('rebuild');
    try {
      const results = await Promise.allSettled(
        myAgents.map((agent) => veonClient.rebuildRoomDecisionProjections(room.id, agent.id)),
      );
      const failed = myAgents.filter((_, i) => results[i].status === 'rejected');
      if (failed.length) {
        onToast('error', `${failed.map((a) => a.display_name).join('、')} 重建失败，请检查当前设备的会话绑定`);
      } else {
        onToast('success', `已为 ${results.length} 个 Agent 重建生效决策与交接文件`);
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleAmend = async (decision: DecisionRecord) => {
    setBusyKey(`amend:${decision.id}`);
    try {
      const nextDraft = await veonClient.amendDecision(room.id, decision.id, {
        title: `${decision.title || '决策'}（修订 v${decision.version + 1}）`,
      });
      onDecisionSaved(nextDraft);
      onOpenDraftModal(nextDraft);
      onToast('info', '已创建范围变更锚点与新版本修订草案');
    } catch (err) {
      onToast('error', `发起修订失败：${String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleVerify = async (decisionId: string) => {
    if ((evKind !== 'human_signoff' && !evRef.trim()) || !evSummary.trim()) {
      onToast('error', '请填写证据引用与摘要（如测试命令 / PR 链接）');
      return;
    }
    setBusyKey(`verify:${decisionId}`);
    try {
      const updated = await veonClient.verifyDecision(room.id, decisionId, {
        evidences: [
          {
            kind: evKind,
            reference: evKind === 'human_signoff' ? `user:${currentUserId}` : evRef.trim(),
            summary: evSummary.trim(),
            verification_status: passed ? 'verified' : 'failed',
          },
        ],
      });
      onDecisionSaved(updated);
      setVerifyingId(null);
      setEvRef('');
      setEvSummary('');
      onToast('success', passed ? '已记录验收通过' : '已记录验收失败，等待重新验收');
    } catch (err) {
      onToast('error', `记录验收结果失败：${String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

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

  const isDraftOverdue = (d: DecisionRecord): boolean => {
    const limitMin = room.governance_policy.escalation_timeout_minutes;
    if (d.status !== 'draft' || !limitMin) return false;
    const elapsedMin = (Date.now() - new Date(d.created_at).getTime()) / 60_000;
    return elapsedMin >= limitMin;
  };

  return (
    <>
      {!isArchived && (
        <div className="decision-tools">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => onOpenDraftModal()}>
            <Plus size={13} /> 起草决策
          </button>
          {desktop && (
            <button type="button" className="btn btn-ghost btn-sm" aria-expanded={settingsOpen}
              disabled={busyKey === 'settings'} onClick={() => setSettingsOpen((v) => !v)}>
              <SlidersHorizontal size={13} /> 回写设置
              {settingsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
          )}
          {desktop && settingsOpen && (
            <div className="decision-settings">
              <label className="trusted-room-toggle">
                <input type="checkbox" checked={autoWriteback ?? false}
                  disabled={autoWriteback === null || Boolean(busyKey)}
                  onChange={() => void toggleAutoWriteback()} />
                信任此群，自动回写
              </label>
              {settingsError ? <span role="alert">读取失败，请重新展开设置重试</span> : (
                <span>{autoWriteback === null ? '读取中…' : '仅收到本人分工邀请时写入文件并尝试送入原会话，采纳仍需本人确认。'}</span>
              )}
              {myAgents.length > 0 && (
                <button type="button" className="btn btn-secondary btn-sm" disabled={Boolean(busyKey)}
                  onClick={() => void handleRebuildProjections()}
                  title="从服务端重建本地契约与个人交接文件">
                  <RefreshCw size={12} /> {busyKey === 'rebuild' ? '重建中…' : '重建投影'}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {decisions.length === 0 ? (
        <div className="drawer-card" style={{ textAlign: 'center', color: 'var(--text-muted)' }}>
          <p style={{ margin: 0 }}>暂无决策</p>
        </div>
      ) : (
        [...decisions].reverse().map((d) => {
          const isEffective = d.status === 'confirmed';
          const signoffs = handoffSignoffs(d, participants);
          const myChoices = signoffs.choices.filter((p) => p.owner_user_id === currentUserId);
          const expanded = expandedId === d.id;
          const overdue = isDraftOverdue(d);
          const { assigned } = signoffs;
          const assigneeName = (pid: string | null, owner: string | null) => {
            if (pid) {
              const agent = assigned.find((p) => p.id === pid);
              return agent ? decisionAgentName(agent, participants) : '会话不可用';
            }
            if (!owner) return '待分配';
            return participants.find((p) => p.kind === 'human' && p.owner_user_id === owner)?.display_name ?? '原成员';
          };
          return (
            <div
              key={d.id}
              id={`decision-${d.id}`}
              className={`drawer-card decision-card-v2 ${d.status}`}
            >
              <button
                type="button"
                className="decision-disclosure"
                aria-expanded={expanded}
                onClick={() => setExpandedId(expanded ? null : d.id)}
              >
                {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <strong title={d.title || d.content}>{d.title || d.content}</strong>
                <span className="msg-time">{formatShortTime(d.created_at)}</span>
              </button>
              <div className="governance-summary-pills">
                <DecisionProgress decision={d} signoffs={signoffs} />
                {d.emergency_override && (
                  <span className="workflow-pill red" title={d.emergency_reason ?? ''}>
                    紧急覆盖
                  </span>
                )}
                {overdue && (
                  <span className="workflow-pill red">
                    <AlertTriangle size={11} />
                    会签已超时
                  </span>
                )}
                {expanded && d.ai_provenance && (
                  <span className="workflow-pill neutral decision-source">
                    <Sparkles size={10} />
                    <span>提炼 · {decisionSource(d.ai_provenance, participants)}</span>
                  </span>
                )}
              </div>

              <div className="decision-body" hidden={!expanded}>
                <p>{d.content}</p>

                {d.rejected_options.length > 0 && (
                  <div className="decision-subblock">
                    <strong>已否决方案</strong>
                    <ul>
                      {d.rejected_options.map((o, idx) => (
                        <li key={idx}>
                          <b>{o.option}</b>：{o.reason}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {d.agent_actions.length > 0 && (
                  <div className="decision-subblock">
                    <strong>分工 ({d.agent_actions.length})</strong>
                    <ul>
                      {d.agent_actions.map((act, idx) => (
                        <li key={idx}>
                          <b>{assigneeName(act.participant_id, act.owner_user_id)} · {act.title || act.expected_output}</b>
                          {act.target_modules.length > 0 && <div>{act.target_modules.join('、')}</div>}
                          {act.title && act.expected_output && <div>交付 · {act.expected_output}</div>}
                          {act.boundary && <div>边界 · {act.boundary}</div>}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {d.evidences.length > 0 && (
                  <div className="decision-subblock">
                    <strong>验收证据 ({d.evidences.length})</strong>
                    <ul>
                      {d.evidences.map((ev) => (
                        <li key={ev.id}>
                          <span className={`verification-result ${ev.verification_status}`}>
                            {verification[ev.verification_status]}
                          </span> · {ev.summary} <code>{ev.reference}</code>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="decision-action-row">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => onTakeDecision(d)}>
                    <ArrowUpRight size={13} />带回我的 Agent
                  </button>
                  {d.status === 'draft' && !isArchived && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => onOpenDraftModal(d)}
                    >
                      <FilePenLine size={12} />
                      <span>审阅草案</span>
                    </button>
                  )}
                  {isEffective && !isArchived && (
                    <>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleAmend(d)}
                      >
                        <GitBranchPlus size={12} />
                        <span>修订</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setEvKind('human_signoff');
                          setEvRef('');
                          setEvSummary('');
                          setPassed(true);
                          setVerifyingId(verifyingId === d.id ? null : d.id);
                        }}
                      >
                        <ShieldCheck size={12} />
                        <span>验收</span>
                      </button>
                      {room.project_id && onGenerateRoadmapPatch && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => onGenerateRoadmapPatch(d)}
                        >
                          <FolderGit2 size={12} />
                          <span>更新路线图</span>
                        </button>
                      )}
                    </>
                  )}
                </div>

                {verifyingId === d.id && isEffective && !isArchived && (
                  <div className="inline-verify-box">
                    <select className="select" aria-label="验收方式" value={evKind}
                      onChange={(e) => setEvKind(e.target.value)}>
                      <option value="human_signoff">人工验收</option>
                      <option value="test">测试记录</option>
                      <option value="build">构建记录</option>
                      <option value="pr">合并请求</option>
                      <option value="artifact">交付物</option>
                    </select>
                    <select className="select" aria-label="验收结果" value={passed ? 'verified' : 'failed'}
                      onChange={(e) => setPassed(e.target.value === 'verified')}>
                      <option value="verified">验收通过</option>
                      <option value="failed">验收失败</option>
                    </select>
                    {evKind !== 'human_signoff' && (
                      <input className="input" value={evRef} onChange={(e) => setEvRef(e.target.value)}
                        placeholder="链接、命令或提交号" aria-label="证据引用" />
                    )}
                    <input
                      className="input"
                      value={evSummary}
                      onChange={(e) => setEvSummary(e.target.value)}
                      aria-label="验收说明"
                      placeholder={passed ? '说明通过了哪些验收标准' : '记录未通过的原因'}
                    />
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={Boolean(busyKey) || !evSummary.trim() || (evKind !== 'human_signoff' && !evRef.trim())}
                      onClick={() => void handleVerify(d.id)}
                    >
                      记录验收结果
                    </button>
                  </div>
                )}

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
              </div>
            </div>
          );
        })
      )}
    </>
  );
}
