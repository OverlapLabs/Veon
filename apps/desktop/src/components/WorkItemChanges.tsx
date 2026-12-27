import { useEffect, useRef, useState } from 'react';
import type { Milestone, ProjectMember, WorkItem } from '../types/protocol';
import { reviewLabels, type ReviewField } from '../utils/workItemReview';
import { WORK_ITEM_STATUS_LABEL } from '../utils/workItemStatus';

interface Props {
  item: WorkItem;
  members: ProjectMember[];
  milestones: Milestone[];
  allWorkItems: WorkItem[];
  changes: ReviewField[];
  conflicts?: ReviewField[];
  action: string;
  onContinue: (takeLatest: ReviewField[]) => void;
}

export function WorkItemChanges({
  item, members, milestones, allWorkItems, changes, conflicts = [], action, onContinue,
}: Props) {
  const [choices, setChoices] = useState<Partial<Record<ReviewField, string>>>({});
  const ready = conflicts.every((field) => !!choices[field]);
  const summary = useRef<HTMLElement>(null);
  useEffect(() => { summary.current?.scrollIntoView({ block: 'nearest' }); }, []);

  function value(key: ReviewField) {
    switch (key) {
      case 'status': return WORK_ITEM_STATUS_LABEL[item.status];
      case 'owner_user_id': return members.find((m) => m.user_id === item.owner_user_id)?.display_name ??
        (item.owner_user_id ? '非项目成员' : '未指派');
      case 'milestone_id': return milestones.find((m) => m.id === item.milestone_id)?.title ?? '未分配';
      case 'uncertainty': return { low: '低', medium: '中', high: '高' }[item.uncertainty];
      case 'acceptance_criteria': return item.acceptance_criteria.join('\n');
      case 'depends_on_work_item_ids': return item.depends_on_work_item_ids
        .map((id) => allWorkItems.find((w) => w.id === id)?.title ?? '前置工单不可用').join('、');
      case 'linked_decision_ids': return `当前关联 ${item.linked_decision_ids.length} 项，请核对最新契约`;
      case 'evidence': return item.verification_evidences.at(-1)?.summary ?? '无证据';
      default: return item[key];
    }
  }

  return (
    <details className="draft-updates work-item-changes">
      <summary ref={summary}><span aria-live="polite">工单有 {changes.length} 处更新 · 请核对</span></summary>
      <dl className="draft-update-list">
        {changes.map((key) => (
          <div key={key}>
            <dt>{reviewLabels[key]}</dt>
            <dd>{value(key) || '已清空'}</dd>
            {conflicts.includes(key) && (
              <select aria-label={`${reviewLabels[key]}冲突处理`} value={choices[key] ?? ''}
                onChange={(e) => setChoices({ ...choices, [key]: e.target.value })}>
                <option disabled value="">双方都修改了此项</option>
                <option value="latest">采用新版</option>
                <option value="mine">保留我的修改</option>
              </select>
            )}
          </div>
        ))}
      </dl>
      <button type="button" className="btn btn-secondary btn-sm" disabled={!ready}
        onClick={() => onContinue(conflicts.filter((key) => choices[key] === 'latest'))}>
        {action}
      </button>
    </details>
  );
}
