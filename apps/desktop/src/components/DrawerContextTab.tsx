import { useState } from 'react';
import {
  AlertTriangle,
  BookmarkCheck,
  CheckCircle2,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  LoaderCircle,
  Pin,
  RefreshCw,
} from 'lucide-react';
import { decisionSource } from '../utils/decisionAgent';
import { activePin, latestBoundary } from '../utils/round';
import { veonClient } from '../api/veonClient';
import type {
  BackgroundL0SummaryState,
  Checkpoint,
  CheckpointKind,
  ContextStalenessReport,
  ParticipantSummary,
  RoomSnapshotPayload,
} from '../types/protocol';
import { formatShortTime } from './Avatar';
import { CheckpointEditor } from './CheckpointEditor';
import { verification } from './DecisionProgress';

interface DrawerContextTabProps {
  snapshot: RoomSnapshotPayload;
  currentUserId: string;
  stalenessByParticipant: Record<string, ContextStalenessReport>;
  l0SummariesByParticipant: Record<string, BackgroundL0SummaryState>;
  onUpdateAgentContext: (agent: ParticipantSummary) => void;
  onRetryL0Summary: (agent: ParticipantSummary) => void;
  onCancelL0Summary: (participantId: string) => void;
  onRefresh: (snapshot: RoomSnapshotPayload) => void;
  onCheckpointSaved: (checkpoint: Checkpoint) => void;
  onRefreshStaleness: () => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

const CHECKPOINT_LABELS: Record<CheckpointKind, string> = {
  manual_checkpoint: '阶段摘要（封口）',
  scope_change: '范围变更（封口）',
  handoff: '交接换棒（封口）',
  blocked: '阻塞钉选（不封口）',
  artifact: '关键工件（不封口）',
  decision: '决策确认（封口）',
};

export function DrawerContextTab({
  snapshot,
  currentUserId,
  stalenessByParticipant,
  l0SummariesByParticipant,
  onUpdateAgentContext,
  onRetryL0Summary,
  onCancelL0Summary,
  onRefresh,
  onCheckpointSaved,
  onRefreshStaleness,
  onToast,
}: DrawerContextTabProps) {
  const { room, participants, contexts, checkpoints, inherited_decisions, upstream_evidences } =
    snapshot;
  const participantById = new Map(participants.map((p) => [p.id, p]));
  const isArchived = room.state === 'archived';

  const currentRound = latestBoundary(checkpoints)?.round_id ?? 0;
  const [resolving, setResolving] = useState('');

  const handleResolve = async (checkpointId: string) => {
    if (resolving) return;
    setResolving(checkpointId);
    try {
      const updated = await veonClient.resolveCheckpoint(room.id, checkpointId);
      onCheckpointSaved(updated);
      onToast('success', '已标记钉选信号为已解除');
    } catch (err) {
      onToast('error', `解除钉选失败：${String(err)}`);
    } finally {
      setResolving('');
    }
  };

  return (
    <>
      {(inherited_decisions.length > 0 || upstream_evidences.length > 0) && (
        <div>
          <div className="drawer-section-title">
            上游契约与回执 ({inherited_decisions.length + upstream_evidences.length})
          </div>
          {inherited_decisions.map((dec) => (
            <details key={dec.id} className="drawer-card context-detail inherited-card">
              <summary>
                <span>{dec.title || '上游决策契约'}</span>
                {dec.verification_status !== 'unknown' && (
                  <span className={`verification-result ${dec.verification_status}`}>{verification[dec.verification_status]}</span>
                )}
                <span className="workflow-pill neutral">v{dec.version}</span>
              </summary>
              <p>{dec.content}</p>
              {dec.rejected_options.map((rejected, index) => (
                <p key={index} className="muted">已否决「{rejected.option}」 · {rejected.reason}</p>
              ))}
            </details>
          ))}
          {upstream_evidences.length > 0 && (
            <details className="drawer-card context-detail inherited-card">
              <summary><span>前置验收回执</span><span className="workflow-pill neutral">{upstream_evidences.length} 条</span></summary>
              <p className="muted">这里只共享验收结果，详细证据留在来源工作区。</p>
              {[...upstream_evidences].sort((a, b) => b.created_at.localeCompare(a.created_at)).map((ev) => (
                <div key={ev.id} className="upstream-receipt">
                  <time dateTime={ev.created_at}>{new Date(ev.created_at).toLocaleString('zh-CN', {
                    dateStyle: 'medium', timeStyle: 'short',
                  })}</time>
                  <span className={`verification-result ${ev.verification_status}`}>{verification[ev.verification_status]}</span>
                </div>
              ))}
            </details>
          )}
        </div>
      )}

      <div>
        <div className="drawer-section-head">
          <div className="drawer-section-title">L0 共享上下文 ({contexts.length})</div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onRefreshStaleness}
            title="零 Token 检测本地 Git 代码状态与原会话进展变化"
          >
            <RefreshCw size={12} />
            <span>检测漂移</span>
          </button>
        </div>

        {contexts.length === 0 ? (
          <div className="drawer-card" style={{ textAlign: 'center', color: 'var(--text-muted)' }}>
            <p style={{ margin: 0 }}>暂无共享上下文</p>
          </div>
        ) : (
          contexts.map((ctx) => {
            const agent = participantById.get(ctx.participant_id);
            const contextTitle = agent?.display_name ?? ctx.tool_name;
            const bgSummary = l0SummariesByParticipant[ctx.participant_id];
            const stale = stalenessByParticipant[ctx.participant_id];
            const codeStale =
              stale?.reason === 'code_changed' ||
              stale?.reason === 'code_and_session_changed' ||
              (!stale?.reason && Boolean(stale?.head_changed || stale?.dirty_files_changed));
            const sessionStale =
              stale?.reason === 'session_progressed' ||
              stale?.reason === 'code_and_session_changed';
            const staleBadgeLabel =
              codeStale && sessionStale
                ? '代码与会话已更新'
                : sessionStale
                  ? '会话有新进展'
                  : '代码已变化';
            const isMine = agent?.owner_user_id === currentUserId;
            return (
              <details key={ctx.id} className="drawer-card context-detail">
                <summary>
                  <span
                    title={contextTitle}
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      minWidth: 0,
                    }}
                  >
                    {contextTitle}
                  </span>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 5, flex: 'none' }}>
                    {bgSummary?.status === 'running' && (
                      <span className="workflow-pill blue">
                        <LoaderCircle size={11} className="spin" />
                        后台总结中…
                      </span>
                    )}
                    {bgSummary?.status === 'failed' && (
                      <span className="workflow-pill amber">
                        <AlertTriangle size={11} />
                        总结失败
                      </span>
                    )}
                    {stale?.is_stale && (
                      <span
                        className="workflow-pill amber"
                        title={
                          sessionStale && !codeStale
                            ? '原本地会话在 L0 发布后产生了新对话进展'
                            : `捕获于 ${stale.captured_head_commit ?? '未知'}，当前 ${stale.current_head_commit ?? '未知'}`
                        }
                      >
                        <AlertTriangle size={11} />
                        {staleBadgeLabel}
                      </span>
                    )}
                    <span className="role-tag">v{ctx.version}</span>
                  </span>
                </summary>

                {bgSummary?.status === 'running' && (
                  <div className="bg-l0-banner running">
                    <span>正在后台整理原会话完整 L0，完成后将自动发布新版本…</span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onCancelL0Summary(ctx.participant_id)}
                    >
                      取消
                    </button>
                  </div>
                )}

                {bgSummary?.status === 'failed' && agent && (
                  <div className="bg-l0-banner failed">
                    <span>后台智能总结失败：{bgSummary.error}</span>
                    <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => onRetryL0Summary(agent)}
                      >
                        重试总结
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => onCancelL0Summary(ctx.participant_id)}
                      >
                        忽略
                      </button>
                    </div>
                  </div>
                )}

                {stale?.is_stale && isMine && agent && !isArchived && (
                  <div className="stale-l0-banner">
                    <span>
                      {codeStale && sessionStale
                        ? `原会话有新进展且代码状态变化${stale.head_changed ? `（HEAD → ${stale.current_head_commit ?? '变更'}）` : ''}`
                        : sessionStale
                          ? '原本地会话产生了新进展（代码未变），建议增量更新 L0'
                          : `代码状态已变化${stale.head_changed ? `（HEAD → ${stale.current_head_commit ?? '变更'}）` : '（工作区文件变更）'}`}
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onUpdateAgentContext(agent)}
                    >
                      更新 L0
                    </button>
                  </div>
                )}

                <p style={{ fontWeight: 550, color: 'var(--text-primary)' }}>{ctx.goal}</p>
                <p>{ctx.summary}</p>
                {ctx.findings.length > 0 && (
                  <ul>
                    {ctx.findings.map((f, i) => (
                      <li key={i}>{f}</li>
                    ))}
                  </ul>
                )}
                {ctx.contracts.length > 0 && (
                  <div className="context-meta-block">
                    <strong>契约：</strong>
                    {ctx.contracts.join(' · ')}
                  </div>
                )}
                {(ctx.rejected_options?.length ?? 0) > 0 && (
                  <div className="context-meta-block">
                    <strong>已排除：</strong>
                    {ctx.rejected_options.join(' · ')}
                  </div>
                )}
                {(ctx.open_questions?.length ?? 0) > 0 && (
                  <div className="context-meta-block">
                    <strong>待讨论：</strong>
                    {ctx.open_questions.join(' · ')}
                  </div>
                )}
                {ctx.assumptions.length > 0 && (
                  <div className="context-meta-block">
                    <strong>假设：</strong>
                    {ctx.assumptions.join(' · ')}
                  </div>
                )}

                <div className="context-code-meta">
                  {ctx.repo_identifier && <span className="workflow-pill neutral">{ctx.repo_identifier}</span>}
                  {ctx.branch_name && (
                    <span className="workflow-pill neutral">
                      <GitBranch size={11} />
                      {ctx.branch_name}
                    </span>
                  )}
                  {ctx.head_commit && (
                    <span className="workflow-pill neutral">
                      <GitCommitHorizontal size={11} />
                      {ctx.head_commit.slice(0, 8)}
                    </span>
                  )}
                  {ctx.dirty_files.length > 0 && (
                    <span className="workflow-pill amber">
                      {ctx.dirty_files.length} 个未提交文件
                    </span>
                  )}
                  {ctx.test_status && (
                    <span className="workflow-pill neutral">测试: {ctx.test_status}</span>
                  )}
                  {ctx.build_status && (
                    <span className="workflow-pill neutral">构建: {ctx.build_status}</span>
                  )}
                </div>

                {ctx.files.length > 0 && (
                  <div className="msg-files" style={{ marginTop: 6 }}>
                    {ctx.files.map((file) => (
                      <span key={file} className="file-pill" title={file}>
                        <FileCode2 size={11} />
                        {file}
                      </span>
                    ))}
                  </div>
                )}
              </details>
            );
          })
        )}
      </div>

      <div>
        <CheckpointEditor
          snapshot={snapshot}
          onRefresh={onRefresh}
          onCheckpointSaved={onCheckpointSaved}
          onToast={onToast}
        />

        {checkpoints.length === 0 ? (
          <div className="drawer-card" style={{ textAlign: 'center', color: 'var(--text-muted)' }}>
            <p style={{ margin: 0 }}>暂无检查点</p>
          </div>
        ) : (
          [...checkpoints].reverse().map((cp) => {
            const isPinned = activePin(cp, currentRound);
            return (
              <details key={cp.id} className="drawer-card context-detail checkpoint-item-card">
                <summary>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                    {isPinned ? <Pin size={12} /> : <BookmarkCheck size={12} />}
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={cp.title}
                    >
                      {cp.title}
                    </span>
                  </span>
                  <span className="msg-time">{formatShortTime(cp.created_at)}</span>
                </summary>
                <div className="governance-summary-pills" style={{ marginBottom: 6 }}>
                  <span
                    className={`workflow-pill ${cp.resets_context ? 'blue' : isPinned ? 'amber' : 'neutral'}`}
                  >
                    {CHECKPOINT_LABELS[cp.kind]}
                  </span>
                  <span className="workflow-pill neutral">R{cp.round_id} · #{cp.boundary_seq}</span>
                  {cp.ai_provenance && <span className="workflow-pill neutral">{decisionSource(cp.ai_provenance, participants)}</span>}
                  {cp.kind === 'artifact' && !cp.resolved_at && !isPinned && (
                    <span className="workflow-pill neutral">已随本轮结束</span>
                  )}
                  {cp.resolved_at && <span className="workflow-pill green">已解除</span>}
                </div>
                {cp.ai_provenance && <p className="muted">{cp.ai_provenance.diff_summary}</p>}
                <p style={{ whiteSpace: 'pre-wrap' }}>{cp.summary}</p>
                {isPinned && !isArchived && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={!!resolving}
                    onClick={() => void handleResolve(cp.id)}
                  >
                    <CheckCircle2 size={12} />
                    <span>{resolving === cp.id ? '处理中…' : cp.kind === 'blocked' ? '标记已解除' : '取消置顶'}</span>
                  </button>
                )}
              </details>
            );
          })
        )}
      </div>
    </>
  );
}
