import { CheckCircle2, Flag, GitFork, MessageSquare, ShieldCheck } from 'lucide-react';
import type { DecisionRecord, RoomSummary, UncertaintyLevel } from '../types/protocol';
import type { QueueEntry } from '../utils/projectQueue';
import type { WorkItemEditorProps } from './WorkItemEditor';
import { WorkItemRevisions } from './WorkItemRevisions';

interface Props extends Pick<WorkItemEditorProps, 'item' | 'allWorkItems' | 'milestones' | 'rooms'> {
  entry: QueueEntry;
  linkedRoom: RoomSummary | null;
  verifiedCount: number;
  accepted: boolean;
  disabled: boolean;
  onReview?: (decision: DecisionRecord) => void;
}

const UNCERTAINTY_LABELS: Record<UncertaintyLevel, string> = {
  low: '低不确定性',
  medium: '中不确定性',
  high: '高不确定性',
};

export function WorkItemSummary({
  item, entry, allWorkItems, milestones, rooms, linkedRoom, verifiedCount, accepted, disabled, onReview,
}: Props) {
  const { waiting, revisions, assignee, overdue } = entry;
  const hasEvidence = verifiedCount > 0;
  const canAdvance = !waiting.length;
  const workItemTitleMap = new Map(allWorkItems.map((w) => [w.id, w.title]));

  const milestone = item.milestone_id
    ? milestones.find((entry) => entry.id === item.milestone_id) ?? null
    : null;

  return (
    <div className="work-item-summary">
      <div className="work-item-title-row">
        <strong>{item.title}</strong>
        {accepted && (
          <CheckCircle2 size={15} className="verified-icon" />
        )}
      </div>
      <div className="work-details-line">
        {assignee || '未指派'}{item.due_date && ` · ${item.due_date} ${overdue ? '已逾期' : '截止'}`}
      </div>
      <p>{item.target_outcome}</p>
      {item.status === 'blocked' && <p className="waiting-note">阻塞原因 · {item.blocked_reason || '待补充'}</p>}
      <WorkItemRevisions
        revisions={revisions}
        onReview={onReview}
        disabled={disabled}
        rooms={rooms}
      />
      {!canAdvance && item.status !== 'cancelled' && (
        <p className="waiting-note">等待前置验收 · {waiting.join('、')}</p>
      )}
      <div className="work-item-meta">
        <span className={`work-meta-badge${milestone ? ' milestone' : ' unlinked'}`}>
          <Flag size={11} />
          <span>{milestone ? `里程碑：${milestone.title}` : '未分配里程碑'}</span>
        </span>
        {item.task_room_id && (
          <span className="work-meta-badge room">
            <MessageSquare size={11} />
            <span>{linkedRoom ? `群聊：${linkedRoom.title}` : '已关联任务群'}</span>
          </span>
        )}
        {item.uncertainty === 'high' && <span className="work-meta-badge">{UNCERTAINTY_LABELS.high}</span>}
        {item.effort_estimate && (
          <span className="work-meta-badge">
            <span>估量：{item.effort_estimate}</span>
          </span>
        )}
        {item.depends_on_work_item_ids.length > 0 && (
          <span className="work-meta-badge">
            <GitFork size={11} />
            <span>
              前置：{item.depends_on_work_item_ids
                .map((id) => workItemTitleMap.get(id) ?? id.slice(0, 6))
                .join('、')}
            </span>
          </span>
        )}
        <span
          className={`work-meta-badge${item.status !== 'cancelled' && hasEvidence ? ' verified-pill' : ''}`}
          title={item.status === 'cancelled' ? '取消的工单不计入进度' : '已绑定验收证据数'}
        >
          {item.status !== 'cancelled' && <ShieldCheck size={11} />}
          <span>
            {item.status === 'cancelled' ? '不计入进度' : hasEvidence
              ? `${verifiedCount} 条有效证据`
              : item.verification_evidences.length > 0 ? '待复核' : '待补验收证据'}
          </span>
        </span>
      </div>
      {item.acceptance_criteria.length > 0 && (
        <ul className="work-item-criteria-list">
          {item.acceptance_criteria.map((c, idx) => (
            <li key={idx}>{c}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
