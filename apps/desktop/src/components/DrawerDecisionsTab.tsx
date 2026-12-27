import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FilePenLine,
  FolderGit2,
  GitBranchPlus,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type {
  DecisionRecord,
  DecisionStatus,
  HandoffStrategy,
  RoomSnapshotPayload,
} from '../types/protocol';
import { formatShortTime } from './Avatar';

interface DrawerDecisionsTabProps {
  snapshot: RoomSnapshotPayload;
  currentUserId: string;
  onOpenDraftModal: (decision?: DecisionRecord) => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onCopyHandoff: (decision: DecisionRecord) => void;
  onGenerateRoadmapPatch?: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

const STATUS_META: Record<DecisionStatus, { label: string; cls: string }> = {
  draft: { label: '草案 Draft', cls: 'amber' },
  confirmed: { label: '已拍板 Confirmed', cls: 'blue' },
  handed_off: { label: '已交接 HandedOff', cls: 'blue' },
  verified: { label: '已验收 Verified', cls: 'green' },
  superseded: { label: '已替代 Superseded', cls: 'neutral' },
};

export function DrawerDecisionsTab({
  snapshot,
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
    (d) => d.status === 'confirmed' || d.status === 'handed_off' || d.status === 'verified',
  );

  const [autoWriteback, setAutoWriteback] = useState(false);
  const [strategyByKey, setStrategyByKey] = useState<Record<string, HandoffStrategy>>({});
  const [rejectingKey, setRejectingKey] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [evKind, setEvKind] = useState('test_pass');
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
    if (!evRef.trim() || !evSummary.trim()) {
      onToast('error', '请填写证据引用与摘要（如测试命令 / PR 链接）');
      return;
    }
    setBusyKey(`verify:${decisionId}`);
    try {
      const updated = await veonClient.verifyDecision(room.id, decisionId, {
        evidences: [
          {
            kind: evKind,
            reference: evRef.trim(),
            summary: evSummary.trim(),
            verification_status: 'verified',
          },
        ],
      });
      onDecisionSaved(updated);
      setVerifyingId(null);
      setEvRef('');
      setEvSummary('');
      onToast('success', '已绑定验收证据并将决策标记为 Verified');
    } catch (err) {
      onToast('error', `提交验收证据失败：${String(err)}`);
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
              <span>起草结构化决策</span>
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
            <span>受信任群自动写入本地投影文件（默认手动签收）</span>
          </label>
        </div>
      )}

      {decisions.length === 0 ? (
        <div className="drawer-card" style={{ textAlign: 'center', color: 'var(--text-muted)' }}>
          <p style={{ margin: 0 }}>暂无决策</p>
        </div>
      ) : (
        [...decisions].reverse().map((d) => {
          const meta = STATUS_META[d.status];
          const isEffective =
            d.status === 'confirmed' || d.status === 'handed_off' || d.status === 'verified';
          const overdue = isDraftOverdue(d);
          return (
            <div
              key={d.id}
              className={`drawer-card decision-card-v2${d.status === 'superseded' ? ' superseded' : ''}`}
            >
              <h4>
                <span
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    minWidth: 0,
                  }}
                  title={d.title || '决策'}
                >
                  {d.title || '结构化决策'}
                </span>
                <span className="msg-time">{formatShortTime(d.created_at)}</span>
              </h4>

              <div className="governance-summary-pills" style={{ marginBottom: 8 }}>
                <span className={`workflow-pill ${meta.cls}`}>{meta.label}</span>
                <span className="workflow-pill neutral">v{d.version}</span>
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

              <p style={{ color: 'var(--text-primary)', whiteSpace: 'pre-wrap' }}>{d.content}</p>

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
                        <b>{act.title}</b> → {act.expected_output}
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
                        <code>{ev.kind}</code> · {ev.summary} (<code>{ev.reference}</code>)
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
                    <span>审阅 / 拍板</span>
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
                      onClick={() => setVerifyingId(verifyingId === d.id ? null : d.id)}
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
                        <span>生成路线图补丁</span>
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

              {verifyingId === d.id && !isArchived && (
                <div className="inline-verify-box">
                  <select
                    className="select"
                    value={evKind}
                    onChange={(e) => setEvKind(e.target.value)}
                  >
                    <option value="test_pass">自动化测试通过 (test_pass)</option>
                    <option value="build_pass">构建通过 (build_pass)</option>
                    <option value="pr_merged">PR 已合并 (pr_merged)</option>
                    <option value="artifact">关键工件 (artifact)</option>
                    <option value="human_signoff">人工验收签字 (human_signoff)</option>
                  </select>
                  <input
                    className="input"
                    value={evRef}
                    onChange={(e) => setEvRef(e.target.value)}
                    placeholder="引用链接 / 命令 / Commit SHA"
                  />
                  <input
                    className="input"
                    value={evSummary}
                    onChange={(e) => setEvSummary(e.target.value)}
                    placeholder="验收摘要（例如 cargo test 全部通过）"
                  />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busyKey === `verify:${d.id}`}
                    onClick={() => void handleVerify(d.id)}
                  >
                    提交验收证据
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
                      (d.status === 'confirmed' || d.status === 'handed_off') &&
                      ack.status !== 'adopted';
                    const statusLabel =
                      ack.status === 'adopted'
                        ? '已采纳'
                        : ack.status === 'rejected'
                          ? '已拒绝'
                          : ack.status === 'delivered'
                            ? '待签收'
                            : ack.status === 'failed'
                              ? '失败'
                              : '同步中';
                    return (
                      <div key={ack.participant_id} className="handoff-ack-row">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span className={`ack-chip ${ack.status}`}>
                            {ack.status === 'adopted' || ack.status === 'delivered' ? (
                              <CheckCircle2 size={12} />
                            ) : ack.status === 'rejected' || ack.status === 'failed' ? (
                              <XCircle size={12} />
                            ) : (
                              <Clock size={12} />
                            )}
                            <span>
                              {ackAgentName} · {statusLabel}
                            </span>
                          </span>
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
          );
        })
      )}
    </>
  );
}
