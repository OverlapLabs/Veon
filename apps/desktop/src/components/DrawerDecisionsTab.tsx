import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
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
import { computeDecisionRevisionDiff } from '../utils/decisionDiff';
import { latestRevision } from '../utils/decisionMessage';
import { draftSignatures } from '../utils/decisionReviewers';
import { pendingAmendment } from '../utils/draftReview';
import { DecisionVerification } from './DecisionVerification';
import { CopyConclusion } from './CopyConclusion';
import { HandoffReceipts } from './HandoffReceipts';
import type { ExecutionFeedbackSeed } from './ExecutionFeedbackDialog';
import { handoffSignoffs, personalHandoffs } from '../utils/handoffSignoffs';
import { WORK_ITEM_STATUS_LABEL } from '../utils/workItemStatus';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type {
  DecisionRecord,
  RoomSnapshotPayload,
  WorkItem,
} from '../types/protocol';
import { assignmentState, canReview, type DecisionFocus } from '../utils/assignmentState';
import { DecisionProgress, handoffReceipt } from './DecisionProgress';
import { EvidenceList } from './EvidenceList';
import { formatShortTime } from './Avatar';

interface DrawerDecisionsTabProps {
  snapshot: RoomSnapshotPayload;
  focus: DecisionFocus | null;
  onFocusDecision: (id: string) => void;
  currentUserId: string;
  deviceId: string;
  projectWorkItems?: WorkItem[];
  onTakeDecision: (decision: DecisionRecord, assignedId?: string) => void;
  onOpenFeedback?: (seed: ExecutionFeedbackSeed) => void;
  onOpenDraftModal: (decision?: DecisionRecord) => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onRefresh: (snapshot: RoomSnapshotPayload) => void;
  onGenerateRoadmapPatch?: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function DrawerDecisionsTab({
  snapshot,
  focus,
  onFocusDecision,
  currentUserId,
  deviceId,
  projectWorkItems,
  onTakeDecision,
  onOpenFeedback,
  onOpenDraftModal,
  onDecisionSaved,
  onRefresh,
  onGenerateRoadmapPatch,
  onToast,
}: DrawerDecisionsTabProps) {
  const { room, participants, decisions } = snapshot;
  const isArchived = room.state === 'archived';
  const myAgents = participants.filter(
    (p) => p.kind === 'agent' && p.status !== 'detached' && p.owner_user_id === currentUserId,
  );
  const desktop = isTauriRuntime();


  const [expandedId, setExpandedId] = useState<string | null>(() =>
    focus?.id ?? [...decisions].reverse().find((d) => d.status !== 'superseded')?.id ?? null);
  // Keep unfinished reviews mounted when a personal request opens the same card.
  const [verifyingIds, setVerifyingIds] = useState<string[]>([]);
  const [moreId, setMoreId] = useState<string | null>(null);
  const [reviewId, setReviewId] = useState<string | null>(null);
  function startReview(id: string) {
    setMoreId(null);
    setVerifyingIds((ids) => ids.includes(id) ? ids : [...ids, id]);
    setReviewId(id);
  }
  useEffect(() => {
    if (!focus) return;
    setExpandedId(focus.id);
    if (focus.review) startReview(focus.id);
    else setReviewId(null);
  }, [focus]);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [autoWriteback, setAutoWriteback] = useState<boolean | null>(null);
  const [settingsError, setSettingsError] = useState(false);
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

  return (
    <>
      {!isArchived && (!reviewId || reviewId !== expandedId) && (
        <div className="decision-tools">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => onOpenDraftModal()}>
            <Plus size={13} /> 起草结论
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
          <p style={{ margin: 0 }}>暂无结论</p>
        </div>
      ) : (
        [...decisions].reverse().map((d) => {
          const isEffective = d.status === 'confirmed';
          const copy = isEffective && <CopyConclusion decision={d}
            onCopied={() => onToast('success', '已复制结论，未发送到其他群')} />;
          const amendment = isEffective && pendingAmendment(d, decisions);
          const signoffs = handoffSignoffs(d, participants, isArchived);
          const mine = isArchived ? [] : personalHandoffs(d, participants, currentUserId, signoffs);
          const expanded = expandedId === d.id;
          const successor = expanded && latestRevision(d, decisions);
          const previousVersion = d.supersedes_decision_id
            ? decisions.find((item) => item.id === d.supersedes_decision_id)
            : undefined;
          const revisionDiff =
            expanded && previousVersion ? computeDecisionRevisionDiff(previousVersion, d) : null;
          const reviewer = canReview(room, d, currentUserId);
          const waiting = reviewer && d.agent_actions.some((a) => {
            const state = assignmentState(d, a, snapshot.checkpoints);
            return state.pending && !state.blocker;
          });
          const hasForm = verifyingIds.includes(d.id);
          const verifying = reviewId === d.id;
          const personal = verifying ? [] : mine;
          const allInSummary = personal.length === 1 && personal[0].actions.length === d.agent_actions.length
            && !projectWorkItems?.length && !d.evidences.some((e) => e.assignment_id);
          const signatures = draftSignatures(snapshot, d, currentUserId);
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
                {successor && (
                  <button type="button" className="drawer-inline-toggle"
                    onClick={() => onFocusDecision(successor.id)}>
                    查看最新版 v{successor.version}
                  </button>
                )}
                {hasForm && !expanded && <span className="workflow-pill neutral">{isEffective ? '验收表单' : '验收表单 · 只读'}</span>}
                {d.emergency_override && (
                  <span className="workflow-pill red" title={d.emergency_reason ?? ''}>
                    紧急覆盖
                  </span>
                )}
                {signatures && (
                  <span className={`workflow-pill ${signatures.overdue ? 'red' : 'amber'}`}>
                    {signatures.overdue && <AlertTriangle size={11} />}
                    {signatures.label}{signatures.overdue && ' · 已超时'}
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

                {revisionDiff && revisionDiff.hasChanges && (
                  <details className="decision-subblock decision-revision-diff">
                    <summary>较 v{revisionDiff.previousVersion} 的修订差异</summary>
                    <ul>
                      {revisionDiff.titleChanged && (
                        <li>
                          标题变更：{revisionDiff.titleChanged.from || '（空）'} → {revisionDiff.titleChanged.to || '（空）'}
                        </li>
                      )}
                      {revisionDiff.contentChanged && <li>核心结论内容已修订</li>}
                      {revisionDiff.addedActions.map((act, idx) => (
                        <li key={`add-${act.id ?? idx}`}>
                          <span className="workflow-pill green">新增分工</span> {act.title || act.expected_output}
                        </li>
                      ))}
                      {revisionDiff.changedActions.map((entry, idx) => (
                        <li key={`chg-${entry.current.id ?? idx}`}>
                          <span className="workflow-pill blue">调整分工</span> {entry.current.title || entry.current.expected_output}（{entry.changedFields.join('、')}）
                        </li>
                      ))}
                      {revisionDiff.removedActions.map((act, idx) => (
                        <li key={`rem-${act.id ?? idx}`}>
                          <span className="workflow-pill amber">移除分工</span> {act.title || act.expected_output}
                        </li>
                      ))}
                      {revisionDiff.addedRejected.length > 0 && (
                        <li>新增否决方案 {revisionDiff.addedRejected.length} 项</li>
                      )}
                      {revisionDiff.addedFiles.length > 0 && (
                        <li>新增关联文件：{revisionDiff.addedFiles.join('、')}</li>
                      )}
                      {revisionDiff.removedFiles.length > 0 && (
                        <li>移除关联文件：{revisionDiff.removedFiles.join('、')}</li>
                      )}
                    </ul>
                  </details>
                )}

                {hasForm && (
                  <div hidden={!verifying}>
                    <DecisionVerification snapshot={snapshot} decision={d} currentUserId={currentUserId}
                      focus={focus?.id === d.id && focus.review ? focus : null}
                      busyKey={busyKey} setBusyKey={setBusyKey}
                      onClose={() => {
                        setVerifyingIds((ids) => ids.filter((id) => id !== d.id));
                        setReviewId((active) => active === d.id ? null : active);
                        if (focus?.id === d.id && focus.review) onFocusDecision(d.id);
                      }}
                      onRefresh={onRefresh} onDecisionSaved={onDecisionSaved} onToast={onToast} />
                  </div>
                )}

                <HandoffReceipts focus={focus?.id === d.id ? focus : null} deviceId={deviceId} decision={d}
                  mine={personal} snapshot={snapshot} signoffs={signoffs} currentUserId={currentUserId}
                  busyKey={busyKey} setBusyKey={setBusyKey} onTakeDecision={onTakeDecision}
                  onOpenFeedback={onOpenFeedback}
                  onDecisionSaved={onDecisionSaved} onRefresh={onRefresh} onToast={onToast} />

                {d.rejected_options.length > 0 && (
                  <details className="decision-subblock">
                    <summary>已否决方案 ({d.rejected_options.length})</summary>
                    <ul>
                      {d.rejected_options.map((o, idx) => (
                        <li key={idx}>
                          <b>{o.option}</b>：{o.reason}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}

                {d.agent_actions.length > 0 && !allInSummary && (
                  <details className="decision-subblock">
                    <summary>全部分工 ({d.agent_actions.length})</summary>
                    <ul>
                      {d.agent_actions.map((act, idx) => {
                        const ack = act.participant_id
                          ? d.acks.find((a) => a.participant_id === act.participant_id)
                          : undefined;
                        const ackInfo = ack ? handoffReceipt(ack) : null;
                        const linkedWorkItem = act.id
                          ? projectWorkItems?.find(
                              (w) =>
                                w.status !== 'cancelled' &&
                                w.source_assignment_id === act.id &&
                                w.linked_decision_ids.includes(d.id),
                            )
                          : undefined;
                        const state = assignmentState(d, act, snapshot.checkpoints);
                        const tracking = linkedWorkItem
                          ? '工单 · ' + linkedWorkItem.title + ' · ' + WORK_ITEM_STATUS_LABEL[linkedWorkItem.status]
                          : act.track_in_roadmap === false ? '不建工单' : room.project_id ? '未建工单' : null;
                        return (
                          <li key={act.id ?? idx}>
                            <b>{assigneeName(act.participant_id, act.owner_user_id)} · {act.title || act.expected_output}</b>
                            <div className="handoff-owner">
                              {[isEffective && state.label, ackInfo?.label, tracking].filter(Boolean).join(' · ')}
                            </div>
                            {state.blocker && <div className="handoff-attention">{state.blocker.title}</div>}
                            {act.target_modules.length > 0 && <div>{act.target_modules.join('、')}</div>}
                            {act.title && act.expected_output && <div>交付 · {act.expected_output}</div>}
                            {act.boundary && <div>边界 · {act.boundary}</div>}
                          </li>
                        );
                      })}
                    </ul>
                  </details>
                )}

                {d.evidences.length > 0 && (
                  <details className="decision-subblock">
                    <summary>验收证据 ({d.evidences.length})</summary>
                    <EvidenceList records={d.evidences} people={participants} assignments={d.agent_actions} />
                  </details>
                )}

                {!verifying && <div className="decision-action-row">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => onTakeDecision(d)}>
                    <ArrowUpRight size={13} />{d.status === 'superseded' ? '带回旧版参考'
                      : mine.length ? '只带回结论' : '带回我的 Agent'}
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
                  {(hasForm || (waiting && isEffective && !isArchived)) && (
                    <button type="button" className="btn btn-secondary btn-sm" disabled={!!busyKey}
                      onClick={() => startReview(d.id)}>
                      <ShieldCheck size={12} />{hasForm ? '继续验收' : '验收分工'}
                    </button>
                  )}
                  {isEffective && !isArchived && (
                    <button type="button" className="drawer-inline-toggle" aria-expanded={moreId === d.id}
                      onClick={() => setMoreId(moreId === d.id ? null : d.id)}>
                      更多 {moreId === d.id ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    </button>
                  )}
                  {isArchived && copy}
                </div>}

                {isEffective && !isArchived && !verifying && moreId === d.id && (
                  <div className="decision-more" role="group" aria-label="更多结论操作">
                    {copy}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={Boolean(busyKey)}
                      onClick={() => onOpenDraftModal(amendment || d)}
                    >
                      <GitBranchPlus size={12} />
                      <span>{amendment ? '继续修订' : '修订'}</span>
                    </button>
                    {!waiting && !hasForm && (d.agent_actions.length > 0 || d.evidences.length > 0
                      || d.verification_status !== 'unknown' || !!room.project_id) && <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={Boolean(busyKey)}
                      onClick={() => startReview(d.id)}
                    >
                      <ShieldCheck size={12} />
                      <span>{!reviewer ? '报告问题' : d.verification_status === 'verified' ? '复验' : '验收'}</span>
                    </button>}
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
