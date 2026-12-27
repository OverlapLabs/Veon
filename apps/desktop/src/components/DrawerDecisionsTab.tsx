import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  FilePenLine,
  FolderGit2,
  GitBranchPlus,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type {
  DecisionRecord,
  HandoffStrategy,
  RoomSnapshotPayload,
} from '../types/protocol';
import { DecisionProgress, HandoffChip, verification } from './DecisionProgress';
import { formatShortTime } from './Avatar';

interface DrawerDecisionsTabProps {
  snapshot: RoomSnapshotPayload;
  focus: { id: string } | null;
  currentUserId: string;
  onOpenDraftModal: (decision?: DecisionRecord) => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onCopyHandoff: (decision: DecisionRecord) => void;
  onGenerateRoadmapPatch?: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function DrawerDecisionsTab({
  snapshot,
  focus,
  currentUserId,
  onOpenDraftModal,
  onDecisionSaved,
  onCopyHandoff,
  onGenerateRoadmapPatch,
  onToast,
}: DrawerDecisionsTabProps) {
  const { room, participants, decisions } = snapshot;
  const participantById = new Map(participants.map((p) => [p.id, p]));
  const isArchived = room.state === 'archived';
  const myAgents = participants.filter(
    (p) => p.kind === 'agent' && p.status !== 'detached' && p.owner_user_id === currentUserId,
  );
  const activeDecisions = decisions.filter(
    (d) => d.status === 'confirmed',
  );

  const [expandedId, setExpandedId] = useState<string | null>(() =>
    focus?.id ?? [...decisions].reverse().find((d) => d.status !== 'superseded')?.id ?? null);
  useEffect(() => {
    if (focus) setExpandedId(focus.id);
  }, [focus]);

  const [autoWriteback, setAutoWriteback] = useState(false);
  const [strategyByKey, setStrategyByKey] = useState<Record<string, HandoffStrategy>>({});
  const [rejectingKey, setRejectingKey] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [evKind, setEvKind] = useState('human_signoff');
  const [passed, setPassed] = useState(true);
  const [evRef, setEvRef] = useState('');
  const [evSummary, setEvSummary] = useState('');
  const [expandedAckDetails, setExpandedAckDetails] = useState<Record<string, boolean>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    void veonClient
      .getRoomAutoWriteback(room.id)
      .then(setAutoWriteback)
      .catch(() => setAutoWriteback(false));
  }, [room.id]);

  const toggleAutoWriteback = async () => {
    const next = !autoWriteback;
    try {
      await veonClient.setRoomAutoWriteback(room.id, next);
      setAutoWriteback(next);
      onToast(
        'info',
        next
          ? '已开启受信任群自动写入：决策拍板后将自动回写本地投影文件'
          : '已恢复手动签收模式：需本地点击采纳后才写入投影文件',
      );
    } catch (err) {
      onToast('error', `切换自动写入偏好失败：${String(err)}`);
    }
  };

  const handleRebuildProjections = async () => {
    const target = myAgents[0];
    if (!target) return;
    setBusyKey('rebuild');
    try {
      const path = await veonClient.rebuildRoomDecisionProjections(room.id, target.id, decisions);
      onToast('success', `已按当前生效决策重建本地投影：${path}`);
    } catch (err) {
      onToast('error', `重建投影失败：${String(err)}`);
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

  const handleAdoptHandoff = async (decision: DecisionRecord, participantId: string) => {
    const key = `${decision.id}::${participantId}`;
    const strategy = strategyByKey[key] ?? 'fork_new_session';
    const agent = participantById.get(participantId);
    setBusyKey(`adopt:${key}`);
    try {
      let detail = '已手动签收交接';
      if (strategy !== 'gui_handoff_only') {
        const res = await veonClient.applyLocalDecisionWriteback({
          room_id: room.id,
          participant_id: participantId,
          decision,
          active_decisions: activeDecisions,
          attach_mode: strategy === 'continue_in_place' ? 'continue_in_place' : 'fork_new_session',
          local_session_ref: agent?.local_session_ref ?? null,
          reset_runtime_session: strategy === 'fork_new_session',
        });
        detail = `${res.decision_file_path} (${strategy})`;
        if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(res.resume_instruction).catch(() => {});
        }
      } else {
        onCopyHandoff(decision);
        detail = '仅 GUI 交接（未写入本地文件）';
      }
      const updated = await veonClient.reportHandoffAck(room.id, decision.id, {
        participant_id: participantId,
        status: 'adopted',
        detail,
        handoff_strategy: strategy,
      });
      onDecisionSaved(updated);
      onToast('success', '已确认采纳交接并同步回执');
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
        <div className="drawer-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ flex: 1 }}
              onClick={() => onOpenDraftModal()}
            >
              <Plus size={13} />
              <span>起草决策</span>
            </button>
            {myAgents.length > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busyKey === 'rebuild'}
                onClick={() => void handleRebuildProjections()}
                title="从服务端生效决策无损重建 .veon/rooms/<id>/current.md"
              >
                <RefreshCw size={12} />
                <span>重建投影</span>
              </button>
            )}
          </div>
          <label className="trusted-room-toggle">
            <input
              type="checkbox"
              checked={autoWriteback}
              onChange={() => void toggleAutoWriteback()}
            />
            <span>信任此群，自动写入本地文件</span>
          </label>
        </div>
      )}

      {decisions.length === 0 ? (
        <div className="drawer-card" style={{ textAlign: 'center', color: 'var(--text-muted)' }}>
          <p style={{ margin: 0 }}>暂无决策</p>
        </div>
      ) : (
        [...decisions].reverse().map((d) => {
          const isEffective = d.status === 'confirmed';
          const expanded = expandedId === d.id;
          const overdue = isDraftOverdue(d);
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
                <DecisionProgress decision={d} />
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
                {d.ai_provenance && (
                  <span className="workflow-pill neutral">
                    <Sparkles size={10} />
                    {Math.round(d.ai_provenance.confidence * 100)}%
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
                    <strong>分 Agent 行动 ({d.agent_actions.length})</strong>
                    <ul>
                      {d.agent_actions.map((act, idx) => (
                        <li key={idx}>
                          <b>{act.participant_id
                            ? participantById.get(act.participant_id)?.display_name ?? '原会话'
                            : '全体 Agent'} · {act.title}</b>
                          {act.target_modules.length > 0 && <div>{act.target_modules.join('、')}</div>}
                          {act.expected_output && <div>交付 · {act.expected_output}</div>}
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
                        disabled={busyKey === `amend:${d.id}`}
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
                  {isEffective && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onCopyHandoff(d)}
                      title="复制给原 GUI 会话的交接指令"
                    >
                      <Copy size={12} />
                      <span>交接指令</span>
                    </button>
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

                {d.acks.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                    {d.acks.map((ack) => {
                      const target = participantById.get(ack.participant_id);
                      const ackAgentName = target?.display_name ?? 'Agent';
                      const isOwnedByMe = target?.owner_user_id === currentUserId;
                      const ackKey = `${d.id}::${ack.participant_id}`;
                      const detailExpanded = Boolean(expandedAckDetails[ackKey]);
                      const canSignOff =
                        isOwnedByMe &&
                        !isArchived &&
                        isEffective &&
                        ack.status !== 'adopted';
                      return (
                        <div key={ack.participant_id} className="handoff-ack-row">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <HandoffChip name={ackAgentName} ack={ack} />
                            {ack.detail && (
                              <button
                                type="button"
                                className="drawer-inline-toggle"
                                style={{ margin: 0 }}
                                onClick={() =>
                                  setExpandedAckDetails((prev) => ({
                                    ...prev,
                                    [ackKey]: !prev[ackKey],
                                  }))
                                }
                              >
                                {detailExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                                <span>{detailExpanded ? '收起' : '详情'}</span>
                              </button>
                            )}
                          </div>
                          {ack.detail && detailExpanded && (
                            <div className="drawer-ack-detail">{ack.detail}</div>
                          )}
                          {canSignOff && (
                            <div className="handoff-signoff-bar">
                              <select
                                className="select"
                                value={strategyByKey[ackKey] ?? 'fork_new_session'}
                                onChange={(e) =>
                                  setStrategyByKey((prev) => ({
                                    ...prev,
                                    [ackKey]: e.target.value as HandoffStrategy,
                                  }))
                                }
                              >
                                <option value="fork_new_session">Fork 新会话换棒</option>
                                <option value="continue_in_place">Continue 原会话继续</option>
                                <option value="gui_handoff_only">仅 GUI 交接</option>
                              </select>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={busyKey === `adopt:${ackKey}`}
                                onClick={() => void handleAdoptHandoff(d, ack.participant_id)}
                              >
                                采纳
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger-soft btn-sm"
                                onClick={() =>
                                  setRejectingKey(rejectingKey === ackKey ? null : ackKey)
                                }
                              >
                                拒绝
                              </button>
                            </div>
                          )}
                          {rejectingKey === ackKey && (
                            <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                              <input
                                className="input"
                                value={rejectReason}
                                onChange={(e) => setRejectReason(e.target.value)}
                                placeholder="填写拒绝交接原因…"
                              />
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                disabled={busyKey === `reject:${ackKey}`}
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
              </div>
            </div>
          );
        })
      )}
    </>
  );
}
