import type { DecisionRecord, RoadmapPatchOp, UncertaintyLevel } from '../types/protocol';

interface RoadmapPatchCardProps {
  op: RoadmapPatchOp;
  index: number;
  included: boolean;
  applying: boolean;
  decision: DecisionRecord;
  workItemTitleById: Map<string, string>;
  onToggle: () => void;
  onChange: (op: RoadmapPatchOp) => void;
}

function opBadge(op: RoadmapPatchOp): { label: string; cls: string } {
  if ('CreateMilestone' in op) return { label: '新增里程碑', cls: 'green' };
  if ('CreateWorkItem' in op) return { label: '新增功能工单', cls: 'green' };
  if ('UpdateWorkItemScope' in op) return { label: '修订工单范围', cls: 'blue' };
  if ('UpdateDependencies' in op) return { label: '更新前置依赖', cls: 'blue' };
  if ('ReassignOwner' in op) return { label: '指派负责人', cls: 'blue' };
  if ('MarkBlocked' in op) return { label: '标记阻塞', cls: 'amber' };
  return { label: '关闭 / 取消工单', cls: 'red' };
}

export function RoadmapPatchCard({
  op, index, included, applying, decision, workItemTitleById, onToggle, onChange,
}: RoadmapPatchCardProps) {
  const badge = opBadge(op);
  const linkedAssignment =
    'CreateWorkItem' in op && op.CreateWorkItem.source_assignment_id
      ? decision.agent_actions.find((act) => act.id === op.CreateWorkItem.source_assignment_id)
      : undefined;
  return (
    <div className={`patch-diff-card${included ? '' : ' excluded'}`}>
      <div className="patch-diff-head">
        <label className="patch-diff-check">
          <input
            type="checkbox"
            checked={included}
            disabled={applying}
            onChange={onToggle}
          />
          <span className={`workflow-pill ${badge.cls}`}>{badge.label}</span>
          {linkedAssignment && (
            <span
              className="workflow-pill neutral"
              title={`来源于分工：${linkedAssignment.title || linkedAssignment.expected_output}`}
            >
              分工拆单
            </span>
          )}
          {!included && 'CreateMilestone' in op && <strong>{op.CreateMilestone.title || '未命名里程碑'}</strong>}
          {!included && 'CreateWorkItem' in op && <strong>{op.CreateWorkItem.title || '未命名工单'}</strong>}
          {'UpdateWorkItemScope' in op && (
            <strong>{workItemTitleById.get(op.UpdateWorkItemScope.work_item_id) ??
              op.UpdateWorkItemScope.work_item_id}</strong>
          )}
        </label>
        <span className="muted" style={{ fontSize: 11.5 }}>
          操作 #{index + 1}
        </span>
      </div>

      {included && 'CreateMilestone' in op && (
        <fieldset className="patch-diff-fields" disabled={applying}>
          <input
            className="input"
            aria-label="里程碑标题"
            value={op.CreateMilestone.title}
            onChange={(e) =>
              onChange({
                CreateMilestone: { ...op.CreateMilestone, title: e.target.value },
              })
            }
            placeholder="里程碑标题"
          />
          <input
            className="input"
            aria-label="里程碑目标结果"
            value={op.CreateMilestone.target_outcome}
            onChange={(e) =>
              onChange({
                CreateMilestone: {
                  ...op.CreateMilestone,
                  target_outcome: e.target.value,
                },
              })
            }
            placeholder="里程碑目标结果"
          />
        </fieldset>
      )}

      {included && 'CreateWorkItem' in op && (
        <fieldset className="patch-diff-fields" disabled={applying}>
          <div className="field-row">
            <input
              className="input"
              style={{ flex: 2 }}
              aria-label="功能工单标题"
              value={op.CreateWorkItem.title}
              onChange={(e) =>
                onChange({
                  CreateWorkItem: { ...op.CreateWorkItem, title: e.target.value },
                })
              }
              placeholder="功能工单标题"
            />
            <select
              className="select"
              style={{ flex: 1 }}
              aria-label="工单不确定性"
              value={op.CreateWorkItem.uncertainty}
              onChange={(e) =>
                onChange({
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
            aria-label="可验收目标结果"
            value={op.CreateWorkItem.target_outcome}
            onChange={(e) =>
              onChange({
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
            rows={Math.min(6, Math.max(2, op.CreateWorkItem.acceptance_criteria.length))}
            aria-label="验收标准"
            value={op.CreateWorkItem.acceptance_criteria.join('\n')}
            onChange={(e) =>
              onChange({
                CreateWorkItem: {
                  ...op.CreateWorkItem,
                  acceptance_criteria: e.target.value.split('\n'),
                },
              })
            }
            placeholder="验收标准（每行一条）"
          />
        </fieldset>
      )}

      {included && 'UpdateWorkItemScope' in op && (
        <fieldset className="patch-diff-fields" disabled={applying}>
          {decision.supersedes_decision_id && (
            <span className="muted">应用后将关联 v{decision.version}，原验收记录需复核。</span>
          )}
          <input
            className="input"
            aria-label="更新后的目标结果"
            value={op.UpdateWorkItemScope.target_outcome}
            onChange={(e) =>
              onChange({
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
            rows={Math.min(6, Math.max(2, op.UpdateWorkItemScope.acceptance_criteria.length))}
            aria-label="更新后的验收标准"
            value={op.UpdateWorkItemScope.acceptance_criteria.join('\n')}
            onChange={(e) =>
              onChange({
                UpdateWorkItemScope: {
                  ...op.UpdateWorkItemScope,
                  acceptance_criteria: e.target.value.split('\n'),
                },
              })
            }
            placeholder="更新后的验收标准（每行一条）"
          />
        </fieldset>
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
}
