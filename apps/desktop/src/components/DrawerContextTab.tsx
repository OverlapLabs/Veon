import { useState } from 'react';
import {
  AlertTriangle,
  BookmarkCheck,
  CheckCircle2,
  FileCode2,
  Flag,
  GitBranch,
  GitCommitHorizontal,
  Pin,
  Plus,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { activePin, discussionForDraft, latestBoundary } from '../utils/round';
import { veonClient } from '../api/veonClient';
import type {
  AiProvenance,
  Checkpoint,
  CheckpointKind,
  ContextStalenessReport,
  ParticipantSummary,
  RoomSnapshotPayload,
} from '../types/protocol';
import { formatShortTime } from './Avatar';
import { verification } from './DecisionProgress';

interface DrawerContextTabProps {
  snapshot: RoomSnapshotPayload;
  currentUserId: string;
  stalenessByParticipant: Record<string, ContextStalenessReport>;
  onUpdateAgentContext: (agent: ParticipantSummary) => void;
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
  onUpdateAgentContext,
  onCheckpointSaved,
  onRefreshStaleness,
  onToast,
}: DrawerContextTabProps) {
  const { room, participants, contexts, checkpoints, inherited_decisions, upstream_evidences } =
    snapshot;
  const participantById = new Map(participants.map((p) => [p.id, p]));
  const isArchived = room.state === 'archived';

  const [cpFormOpen, setCpFormOpen] = useState(false);
  const [cpKind, setCpKind] = useState<CheckpointKind>('manual_checkpoint');
  const [cpTitle, setCpTitle] = useState('');
  const [cpSummary, setCpSummary] = useState('');
  const [cpSourceIds, setCpSourceIds] = useState<string[]>([]);
  const [cpProvenance, setCpProvenance] = useState<AiProvenance | null>(null);
  const [synthesizing, setSynthesizing] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const discussion = discussionForDraft(snapshot);
  const currentRound = latestBoundary(checkpoints)?.round_id ?? 0;
  const [resolving, setResolving] = useState('');
  const handleSynthesizeCheckpoint = async () => {
    if (!discussion.messages.length) return;
    setSynthesizing(true);
    try {
      const localAgent = participants.find(
        (p) => p.kind === 'agent' && p.status === 'live' && p.owner_user_id === currentUserId,
      );
      const synth = await veonClient.synthesizeCheckpointSummary(
        {
          kind: cpKind,
          ...discussion,
          participants,
        },
        room.id,
        localAgent?.id ?? null,
      );
      setCpTitle(synth.title);
      setCpSummary(synth.summary);
      setCpSourceIds(synth.source_message_ids);
      setCpProvenance(synth.ai_provenance);
      onToast('success', '已由本地 Runner 生成检查点摘要，确认后发布');
    } catch (err) {
      onToast('error', `生成检查点摘要失败：${String(err)}`);
    } finally {
      setSynthesizing(false);
    }
  };

  const handleCreateCheckpoint = async () => {
    if (!cpTitle.trim() || !cpSummary.trim()) {
      onToast('error', '请填写检查点标题与摘要');
      return;
    }
    setSubmitting(true);
    try {
      const created = await veonClient.createCheckpoint(room.id, {
        kind: cpKind,
        title: cpTitle.trim(),
        summary: cpSummary.trim(),
        source_message_ids: cpSourceIds,
        ai_provenance: cpProvenance ?? undefined,
      });
      onCheckpointSaved(created);
      setCpTitle('');
      setCpSummary('');
      setCpSourceIds([]);
      setCpProvenance(null);
      setCpFormOpen(false);
      onToast(
        'success',
        created.resets_context ? '已创建封口检查点，后续讨论开启新轮次' : '已钉选检查点信号',
      );
    } catch (err) {
      onToast('error', `创建检查点失败：${String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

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
            title="检测本地 Git HEAD 与未提交变更漂移"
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
            const stale = stalenessByParticipant[ctx.participant_id];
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
                    {stale?.is_stale && (
                      <span
                        className="workflow-pill amber"
                        title={`捕获于 ${stale.captured_head_commit ?? '未知'}，当前 ${stale.current_head_commit ?? '未知'}`}
                      >
                        <AlertTriangle size={11} />
                        L0 已过期
                      </span>
                    )}
                    <span className="role-tag">v{ctx.version}</span>
                  </span>
                </summary>

                {stale?.is_stale && isMine && agent && !isArchived && (
                  <div className="stale-l0-banner">
                    <span>
                      代码状态已变化
                      {stale.head_changed
                        ? `（HEAD → ${stale.current_head_commit ?? '变更'}）`
                        : '（工作区文件变更）'}
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onUpdateAgentContext(agent)}
                    >
                      刷新 L0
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
        <div className="drawer-section-head">
          <div className="drawer-section-title">检查点时间线 ({checkpoints.length})</div>
          {!isArchived && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              aria-expanded={cpFormOpen}
              onClick={() => setCpFormOpen((v) => !v)}
            >
              <Plus size={12} />
              <span>{cpFormOpen ? '取消' : '新建检查点'}</span>
            </button>
          )}
        </div>

        {cpFormOpen && !isArchived && (
          <div className="drawer-card checkpoint-form-card">
            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
              <select
                className="select"
                aria-label="检查点类型" disabled={synthesizing || submitting} value={cpKind}
                onChange={(e) => setCpKind(e.target.value as CheckpointKind)}
              >
                <option value="manual_checkpoint">阶段摘要（封口）</option>
                <option value="scope_change">范围变更（封口）</option>
                <option value="handoff">交接换棒（封口）</option>
                <option value="blocked">阻塞钉选（不封口）</option>
                <option value="artifact">关键工件（不封口）</option>
              </select>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={synthesizing || submitting || !discussion.messages.length}
                onClick={() => void handleSynthesizeCheckpoint()}
                title={discussion.messages.length ? '汇总本轮讨论' : '本轮暂无讨论，可手动填写'}
              >
                <Sparkles size={12} />
                <span>{synthesizing ? '生成中' : 'AI 摘要'}</span>
              </button>
            </div>
            <input
              className="input"
              style={{ marginBottom: 6 }}
              disabled={synthesizing || submitting} value={cpTitle}
              onChange={(e) => setCpTitle(e.target.value)}
              aria-label="检查点标题" placeholder="检查点标题"
            />
            <textarea
              className="textarea"
              style={{ minHeight: 68, marginBottom: 8 }}
              disabled={synthesizing || submitting} value={cpSummary}
              onChange={(e) => setCpSummary(e.target.value)}
              aria-label="检查点摘要" placeholder="记录当前轮次已收敛结论或阻塞说明…"
            />
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={synthesizing || submitting || !cpTitle.trim() || !cpSummary.trim()}
              onClick={() => void handleCreateCheckpoint()}
            >
              <Flag size={12} />
              <span>{submitting ? '发布中…' : '发布检查点'}</span>
            </button>
          </div>
        )}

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
                  {cp.ai_provenance && <span className="workflow-pill neutral">AI 辅助</span>}
                  {cp.kind === 'artifact' && !cp.resolved_at && !isPinned && (
                    <span className="workflow-pill neutral">已随本轮结束</span>
                  )}
                  {cp.resolved_at && <span className="workflow-pill green">已解除</span>}
                </div>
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
