import { RoadmapPatchCard } from './RoadmapPatchCard';
import { reviewOperations, selectionIssue } from '../utils/roadmapPatch';
import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  FileDiff,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type {
  AiProvenance,
  DecisionRecord,
  ProjectSnapshot,
  RoadmapPatchOp,
} from '../types/protocol';

interface RoadmapPatchModalProps {
  decision: DecisionRecord;
  projectSnapshot: ProjectSnapshot;
  workItemId?: string;
  roomId?: string | null;
  localAgentId?: string | null;
  onApplied: (nextSnapshot: ProjectSnapshot) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
  onClose: () => void;
}

interface EditableOpEntry {
  included: boolean;
  op: RoadmapPatchOp;
}

export function RoadmapPatchModal({
  decision,
  projectSnapshot,
  workItemId,
  roomId,
  localAgentId,
  onApplied,
  onToast,
  onClose,
}: RoadmapPatchModalProps) {
  const [entries, setEntries] = useState<EditableOpEntry[]>([]);
  const [provenance, setProvenance] = useState<AiProvenance | null>(null);
  const [synthesizing, setSynthesizing] = useState(true);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const synthesisId = useRef(0);
  const workItemTitleById = new Map(projectSnapshot.work_items.map((w) => [w.id, w.title]));

  const runSynthesis = async () => {
    const id = ++synthesisId.current;
    setSynthesizing(true);
    setEntries([]);
    setProvenance(null);
    setError(null);
    try {
      const synth = await veonClient.synthesizeRoadmapPatch(
        {
          decision,
          project_snapshot: projectSnapshot,
        },
        roomId ?? decision.room_id,
        localAgentId ?? null,
      );
      if (id !== synthesisId.current) return;
      const review = reviewOperations(synth.operations, workItemId);
      if (workItemId && !review.length) {
        setError('未找到这张工单对应的变更，请刷新项目后重新核对。');
        return;
      }
      setEntries(review);
      setProvenance(synth.ai_provenance);
    } catch (err) {
      if (id === synthesisId.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (id === synthesisId.current) setSynthesizing(false);
    }
  };

  useEffect(() => {
    void runSynthesis();
    return () => { synthesisId.current += 1; };
    // Synthesize once on open for this decision & project snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decision.id, projectSnapshot.project.id, workItemId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!applying && event.key === 'Escape' && !event.isComposing) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, applying]);

  const selectedOps = entries.filter((e) => e.included).map((e) => e.op);

  const issue = selectionIssue(projectSnapshot, selectedOps);

  const updateOp = (index: number, nextOp: RoadmapPatchOp) => {
    setError(null);
    setEntries((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, op: nextOp } : item)),
    );
  };

  const toggleInclude = (index: number) => {
    setError(null);
    setEntries((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, included: !item.included } : item)),
    );
  };

  const renderCard = (entry: EditableOpEntry, index: number) => (
    <RoadmapPatchCard
      key={index}
      index={index}
      op={entry.op}
      included={entry.included}
      applying={applying}
      decision={decision}
      workItemTitleById={workItemTitleById}
      onToggle={() => toggleInclude(index)}
      onChange={(op) => updateOp(index, op)}
    />
  );

  const handleApply = async () => {
    if (issue || applying || synthesizing) return;
    if (selectedOps.length === 0) {
      setError('请至少勾选一项路线图变更后再应用');
      return;
    }
    setApplying(true);
    setError(null);
    try {
      const res = await veonClient.applyRoadmapPatch(projectSnapshot.project.id, {
        source_decision_id: decision.id,
        operations: selectedOps,
        ai_provenance: provenance,
      });
      onApplied(res.snapshot);
      onToast(
        'success',
        `已应用 ${selectedOps.length} 项路线图变更到项目「${projectSnapshot.project.name}」`,
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={applying ? undefined : onClose}>
      <div
        className="modal-card modal-card-wide"
        role="dialog"
        aria-modal="true"
        aria-label="审阅路线图变更"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FileDiff size={17} style={{ color: 'var(--accent-primary)' }} />
            <h3>审阅路线图 · {projectSnapshot.project.name}</h3>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={synthesizing || applying}
              onClick={() => void runSynthesis()}
            >
              <RefreshCw size={12} className={synthesizing ? 'spin' : ''} />
              <span>重新提炼</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              disabled={applying}
              aria-label="关闭"
              title="关闭 (Esc)"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="modal-body modal-body-scroll roadmap-review">
          <div className="roadmap-patch-source">
            <strong>来源决策 · </strong>
            <span>
              [v{decision.version}] {decision.title || decision.content.slice(0, 60)}
            </span>
          </div>

          {decision.supersedes_decision_id && <p>{decision.content}</p>}
          {provenance && entries.length > 0 && (
            <div className="ai-provenance-box">
              <div className="ai-provenance-head">
                <span className="ai-provenance-badge">
                  <Sparkles size={12} />
                  {provenance.synthesizer === 'local_runner' ? '本地规则' : provenance.synthesizer}
                </span>
                {provenance.synthesizer !== 'local_runner' && (
                  <span className="workflow-pill neutral">
                    置信度 {Math.round(provenance.confidence * 100)}%
                  </span>
                )}
                <span className="workflow-pill neutral">
                  引用 {provenance.source_message_ids.length} 条消息 ·{' '}
                  {provenance.evidence_refs.length} 项文件/证据
                </span>
              </div>
              {provenance.diff_summary && (
                <p className="ai-provenance-summary">{provenance.diff_summary}</p>
              )}
              {provenance.inferred_fields.length > 0 && (
                <div className="ai-inferred-row">
                  <span>请核对推断字段</span>
                  {provenance.inferred_fields.map((field) => (
                    <span key={field} className="workflow-pill amber">
                      {field}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {synthesizing ? (
            <div className="empty-state compact">
              <RefreshCw size={20} className="spin" />
              <p>正在比对决策和现有工单…</p>
            </div>
          ) : entries.length === 0 && error ? null : entries.length === 0 ? (
            <p role="status">当前决策无需变更路线图。</p>
          ) : (
            <div className="patch-diff-list">
              {workItemId ? (
                <>
                  {renderCard(entries[0], 0)}
                  {entries.length > 1 && (
                    <details className="patch-others">
                      <summary>其他变更 · 已选 {entries.slice(1).filter((entry) => entry.included).length}/{entries.length - 1}</summary>
                      <div className="patch-diff-list">
                        {entries.slice(1).map((entry, idx) => renderCard(entry, idx + 1))}
                      </div>
                    </details>
                  )}
                </>
              ) : entries.map(renderCard)}
            </div>
          )}

          {(issue || error) && <div role="alert" className="connect-error">{issue || error}</div>}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={applying}>
            {synthesizing || error ? '关闭' : '保持路线图不变'}
          </button>
          {entries.length > 0 && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={synthesizing || applying || !!issue || selectedOps.length === 0}
              onClick={() => void handleApply()}
            >
              <CheckCircle2 size={14} />
              <span>{applying ? '应用中…' : `应用 ${selectedOps.length} 项变更`}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
