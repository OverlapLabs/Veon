import { RoadmapPatchCard } from './RoadmapPatchCard';
import { reviewOperations, selectionIssue, submittedOperation } from '../utils/roadmapPatch';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  FileDiff,
  RefreshCw,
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

  const [prompt, setPrompt] = useState<'close' | 'replace' | null>(null);
  const original = useRef<EditableOpEntry[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);
  const synthesisId = useRef(0);
  const workItemTitleById = new Map(projectSnapshot.work_items.map((w) => [w.id, w.title]));

  const runSynthesis = async () => {
    const id = ++synthesisId.current;
    setSynthesizing(true);
    setPrompt(null);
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
      original.current = review;
      setEntries(review);
      setProvenance(synth.ai_provenance);
    } catch (err) {
      if (id === synthesisId.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (id === synthesisId.current) setSynthesizing(false);
    }
  };

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    setEntries([]);
    original.current = [];
    setProvenance(null);
    void runSynthesis();
    return () => { synthesisId.current += 1; };
    // Synthesize once on open for this decision & project snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decision.id, projectSnapshot.project.id, workItemId]);

  const requestAction = (action: 'close' | 'replace') => {
    if (applying || prompt) return;
    const edited = entries.some(({ op, included }, index) => {
      if (action === 'replace' && included !== original.current[index]?.included) return true;
      const initial = original.current[index]?.op;
      return op !== initial && JSON.stringify(op) !== JSON.stringify(initial);
    });
    if (edited) setPrompt(action);
    else if (action === 'close') onClose();
    else void runSynthesis();
  };

  // A native dialog's cancel event can be non-cancelable after repeated Escape.
  // Intercept the key before the browser dismisses an in-flight edit.
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || !dialog.current?.open) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (prompt) setPrompt(null);
      else requestAction('close');
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
  });

  const selectedOps = entries.filter((e) => e.included).map((e) => submittedOperation(e.op));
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
      applying={applying || !!prompt}
      decision={decision}
      workItemTitleById={workItemTitleById}
      onToggle={() => toggleInclude(index)}
      onChange={(op) => updateOp(index, op)}
    />
  );

  const handleApply = async () => {
    if (issue || prompt || applying || synthesizing) return;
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
    <dialog
      ref={dialog}
      className="draft-dialog patch-dialog"
      aria-label="审阅路线图变更"
      onCancel={(event) => {
        event.preventDefault();
        if (prompt) setPrompt(null);
        else requestAction('close');
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) requestAction('close');
      }}
    >
      <div className="modal-card modal-card-wide">
        <div className="modal-head">
          <h3><FileDiff size={17} />审阅路线图 · {projectSnapshot.project.name}</h3>
          <div className="draft-tools">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={synthesizing || applying || !!prompt}
              onClick={() => requestAction('replace')}
            >
              <RefreshCw size={12} className={synthesizing ? 'spin' : ''} />
              <span>重新提炼</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => requestAction('close')}
              disabled={applying || !!prompt}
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
          {provenance && entries.length > 0 && !synthesizing && (
            <details className="patch-origin">
              <summary>
                {provenance.synthesizer === 'local_runner' ? '本地规则' : provenance.synthesizer}
                {provenance.inferred_fields.length > 0 && ` · 请核对 ${provenance.inferred_fields.length} 项推断`}
                {' · 查看依据'}
              </summary>
              {provenance.diff_summary && <p>{provenance.diff_summary}</p>}
              {provenance.source_message_ids.length > 0 && <p>引用 {provenance.source_message_ids.length} 条消息</p>}
              {provenance.evidence_refs.length > 0 && <p>引用 {provenance.evidence_refs.length} 项文件或证据</p>}
              {provenance.synthesizer !== 'local_runner' && <p>置信度 {Math.round(provenance.confidence * 100)}%</p>}
              {provenance.inferred_fields.map((field) => <p key={field}>{inferredLabel(field)}</p>)}
            </details>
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
        </div>
        {!synthesizing && (issue || error) && (
          <div role="alert" className="connect-error patch-error">{issue || error}</div>
        )}
        {prompt ? (
          <div className="modal-footer draft-replace" role="group" aria-label="确认放弃修改">
            <span>{prompt === 'close' ? '关闭会丢失未应用的修改。' : '重新提炼会替换你的修改。'}</span>
            <button type="button" className="btn btn-secondary" autoFocus onClick={() => setPrompt(null)}>继续编辑</button>
            <button type="button" className="btn btn-primary"
              onClick={() => prompt === 'close' ? onClose() : void runSynthesis()}>
              {prompt === 'close' ? '放弃修改' : '替换并重新提炼'}
            </button>
          </div>
        ) : (
          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={() => requestAction('close')} disabled={applying}>
              {synthesizing || (error && !entries.length) ? '关闭' : '保持路线图不变'}
            </button>
            {entries.length > 0 && !synthesizing && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={applying || !!issue || selectedOps.length === 0}
                onClick={() => void handleApply()}
              >
                <CheckCircle2 size={14} />
                <span>{applying ? '应用中…' : `应用 ${selectedOps.length} 项变更`}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}

function inferredLabel(field: string) {
  const match = field.match(/^work_items\[(\d+)\]\.(uncertainty|depends_on_work_item_ids)$/);
  if (match) return `工单 ${Number(match[1]) + 1} · ${match[2] === 'uncertainty' ? '不确定性' : '前置依赖'}`;
  return /^milestones\[\d+\]$/.test(field) ? '新增里程碑' : field;
}
