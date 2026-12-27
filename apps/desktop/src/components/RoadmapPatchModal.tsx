import { useEffect, useState } from 'react';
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
  UncertaintyLevel,
} from '../types/protocol';

interface RoadmapPatchModalProps {
  decision: DecisionRecord;
  projectSnapshot: ProjectSnapshot;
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

function opBadge(op: RoadmapPatchOp): { label: string; cls: string } {
  if ('CreateMilestone' in op) return { label: '+ 新增里程碑', cls: 'green' };
  if ('CreateWorkItem' in op) return { label: '+ 新增功能工单', cls: 'green' };
  if ('UpdateWorkItemScope' in op) return { label: '~ 修订工单范围', cls: 'blue' };
  if ('UpdateDependencies' in op) return { label: '~ 更新前置依赖', cls: 'blue' };
  if ('ReassignOwner' in op) return { label: '~ 指派负责人', cls: 'blue' };
  if ('MarkBlocked' in op) return { label: '! 标记阻塞', cls: 'amber' };
  return { label: '× 关闭 / 取消工单', cls: 'red' };
}

export function RoadmapPatchModal({
  decision,
  projectSnapshot,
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

  const workItemTitleById = new Map(projectSnapshot.work_items.map((w) => [w.id, w.title]));

  const runSynthesis = async () => {
    setSynthesizing(true);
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
      setEntries(synth.operations.map((op) => ({ included: true, op })));
      setProvenance(synth.ai_provenance);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSynthesizing(false);
    }
  };

  useEffect(() => {
    void runSynthesis();
    // Synthesize once on open for this decision & project snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decision.id, projectSnapshot.project.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const selectedOps = entries.filter((e) => e.included).map((e) => e.op);

  const updateOp = (index: number, nextOp: RoadmapPatchOp) => {
    setEntries((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, op: nextOp } : item)),
    );
  };

  const toggleInclude = (index: number) => {
    setEntries((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, included: !item.included } : item)),
    );
  };

  const handleApply = async () => {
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
        `已应用 ${selectedOps.length} 项路线图变更到项目「${projectSnapshot.project.name}」（支持一键回滚）`,
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card modal-card-wide"
        role="dialog"
        aria-modal="true"
        aria-label="审阅路线图变更补丁"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FileDiff size={17} style={{ color: 'var(--accent-primary)' }} />
            <h3>审阅路线图补丁 · {projectSnapshot.project.name}</h3>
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
              aria-label="关闭"
              title="关闭 (Esc)"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="modal-body modal-body-scroll">
          <div className="roadmap-patch-source">
            <strong>来源决策：</strong>
            <span>
              [v{decision.version}] {decision.title || decision.content.slice(0, 60)}
            </span>
          </div>

          {provenance && (
            <div className="ai-provenance-box">
              <div className="ai-provenance-head">
                <span className="ai-provenance-badge">
                  <Sparkles size={12} />
                  来源：{provenance.synthesizer}
                </span>
                <span className="workflow-pill neutral">
                  置信度 {Math.round(provenance.confidence * 100)}%
                </span>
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
                  <span>AI 推断字段（请核对）：</span>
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
              <p>正在由本地 Runner 分析决策与现有路线图，生成增量 Diff…</p>
            </div>
          ) : entries.length === 0 ? (
            <div className="empty-state compact">
              <p>当前决策未产生需要新增或修改的路线图操作。</p>
            </div>
          ) : (
            <div className="patch-diff-list">
              {entries.map((entry, idx) => {
                const badge = opBadge(entry.op);
                const { op } = entry;
                return (
                  <div
                    key={idx}
                    className={`patch-diff-card${entry.included ? '' : ' excluded'}`}
                  >
                    <div className="patch-diff-head">
                      <label className="patch-diff-check">
                        <input
                          type="checkbox"
                          checked={entry.included}
                          onChange={() => toggleInclude(idx)}
                        />
                        <span className={`workflow-pill ${badge.cls}`}>{badge.label}</span>
                      </label>
                      <span className="muted" style={{ fontSize: 11.5 }}>
                        操作 #{idx + 1}
                      </span>
                    </div>

                    {'CreateMilestone' in op && (
                      <div className="patch-diff-fields">
                        <input
                          className="input"
                          value={op.CreateMilestone.title}
                          onChange={(e) =>
                            updateOp(idx, {
                              CreateMilestone: { ...op.CreateMilestone, title: e.target.value },
                            })
                          }
                          placeholder="里程碑标题"
                        />
                        <input
                          className="input"
                          value={op.CreateMilestone.target_outcome}
                          onChange={(e) =>
                            updateOp(idx, {
                              CreateMilestone: {
                                ...op.CreateMilestone,
                                target_outcome: e.target.value,
                              },
                            })
                          }
                          placeholder="里程碑目标结果"
                        />
                      </div>
                    )}

                    {'CreateWorkItem' in op && (
                      <div className="patch-diff-fields">
                        <div className="field-row">
                          <input
                            className="input"
                            style={{ flex: 2 }}
                            value={op.CreateWorkItem.title}
                            onChange={(e) =>
                              updateOp(idx, {
                                CreateWorkItem: { ...op.CreateWorkItem, title: e.target.value },
                              })
                            }
                            placeholder="功能工单标题"
                          />
                          <select
                            className="select"
                            style={{ flex: 1 }}
                            value={op.CreateWorkItem.uncertainty}
                            onChange={(e) =>
                              updateOp(idx, {
                                CreateWorkItem: {
                                  ...op.CreateWorkItem,
                                  uncertainty: e.target.value as UncertaintyLevel,
                                },
                              })
                            }
                          >
                            <option value="low">低不确定性</option>
                            <option value="medium">中不确定性</option>
                            <option value="high">高不确定性</option>
                          </select>
                        </div>
                        <input
                          className="input"
                          value={op.CreateWorkItem.target_outcome}
                          onChange={(e) =>
                            updateOp(idx, {
                              CreateWorkItem: {
                                ...op.CreateWorkItem,
                                target_outcome: e.target.value,
                              },
                            })
                          }
                          placeholder="可验收目标结果"
                        />
                        <textarea
                          className="textarea"
                          style={{ minHeight: 52 }}
                          value={op.CreateWorkItem.acceptance_criteria.join('\n')}
                          onChange={(e) =>
                            updateOp(idx, {
                              CreateWorkItem: {
                                ...op.CreateWorkItem,
                                acceptance_criteria: e.target.value
                                  .split('\n')
                                  .map((l) => l.trim())
                                  .filter(Boolean),
                              },
                            })
                          }
                          placeholder="验收标准（每行一条）"
                        />
                      </div>
                    )}

                    {'UpdateWorkItemScope' in op && (
                      <div className="patch-diff-fields">
                        <div className="muted" style={{ fontSize: 12 }}>
                          目标工单：
                          <strong>
                            {workItemTitleById.get(op.UpdateWorkItemScope.work_item_id) ??
                              op.UpdateWorkItemScope.work_item_id}
                          </strong>
                        </div>
                        <input
                          className="input"
                          value={op.UpdateWorkItemScope.target_outcome}
                          onChange={(e) =>
                            updateOp(idx, {
                              UpdateWorkItemScope: {
                                ...op.UpdateWorkItemScope,
                                target_outcome: e.target.value,
                              },
                            })
                          }
                          placeholder="更新后的目标结果"
                        />
                        <textarea
                          className="textarea"
                          style={{ minHeight: 48 }}
                          value={op.UpdateWorkItemScope.acceptance_criteria.join('\n')}
                          onChange={(e) =>
                            updateOp(idx, {
                              UpdateWorkItemScope: {
                                ...op.UpdateWorkItemScope,
                                acceptance_criteria: e.target.value
                                  .split('\n')
                                  .map((l) => l.trim())
                                  .filter(Boolean),
                              },
                            })
                          }
                          placeholder="更新后的验收标准（每行一条）"
                        />
                      </div>
                    )}

                    {'UpdateDependencies' in op && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        更新工单「
                        {workItemTitleById.get(op.UpdateDependencies.work_item_id) ??
                          op.UpdateDependencies.work_item_id}
                        」的前置依赖为 {op.UpdateDependencies.depends_on_work_item_ids.length} 项
                      </div>
                    )}

                    {'ReassignOwner' in op && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        变更工单「
                        {workItemTitleById.get(op.ReassignOwner.work_item_id) ??
                          op.ReassignOwner.work_item_id}
                        」负责人
                      </div>
                    )}

                    {'MarkBlocked' in op && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        标记阻塞：{op.MarkBlocked.reason}
                      </div>
                    )}

                    {'CloseOrCancelWorkItem' in op && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        {op.CloseOrCancelWorkItem.cancelled ? '取消' : '关闭'}工单：
                        {op.CloseOrCancelWorkItem.reason}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {error && <div className="connect-error">{error}</div>}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            拒绝并关闭
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={synthesizing || applying || selectedOps.length === 0}
            onClick={() => void handleApply()}
          >
            <CheckCircle2 size={14} />
            <span>
              {applying ? '应用中…' : `应用勾选变更 (${selectedOps.length} 项)`}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
