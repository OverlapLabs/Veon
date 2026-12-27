import { WorkItemSummary } from './WorkItemSummary';
import { WorkItemEvidence } from './WorkItemEvidence';
import type { QueueEntry } from '../utils/projectQueue';
import { useWorkEvidenceDraft, useWorkItemEdit } from './WorkItemEdits';
import type { WorkEvidenceDraft, WorkEvidenceRequest, WorkEvidenceResult } from '../utils/workItemVerification';
import { WorkItemChanges } from './WorkItemChanges';
import { changedWorkFields, workItemReview } from '../utils/workItemReview';
import { WorkItemEditor, type WorkItemEditorProps } from './WorkItemEditor';
import { statusLabel, WORK_ITEM_STATUSES, WORK_ITEM_STATUS_LABEL } from '../utils/workItemStatus';
import { useState } from 'react';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import type {
  DecisionRecord,
  WorkItemReview,
  WorkItemStatus,
} from '../types/protocol';
import { isVerifiedEvidence } from '../utils/workItemProgress';

export interface WorkItemCardProps extends WorkItemEditorProps {
  entry: QueueEntry;
  onReviewRevision: (decision: DecisionRecord) => void;
  isEditing: boolean;
  onWorkEvidence: (draft: WorkEvidenceDraft, request?: WorkEvidenceRequest) => Promise<WorkEvidenceResult>;
  onOpenOrCreateRoom: (workItemId: string) => Promise<void>;
}

export function WorkItemCard(props: WorkItemCardProps) {
  const {
    item, access, entry, onReviewRevision, rooms, isEditing, saving,
    roomBusy, onToggleEdit, onUpdate, onOpenOrCreateRoom, onOpenRoom,
  } = props;
  const [edit] = useWorkItemEdit(item);
  const { waiting } = entry;
  const [blockBase, setBlockBase] = useState<WorkItemReview>();
  const blockOpen = !!blockBase && access.edit;
  const latest = workItemReview(item);
  const blockChanges = blockBase ? changedWorkFields(blockBase, latest) : [];
  const cancelledWhileBlocking = item.status === 'cancelled' && blockBase?.status !== 'cancelled';
  const [reason, setReason] = useState(item.blocked_reason ?? '');
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [addingEvidence, setAddingEvidence] = useState(false);
  const [evidence] = useWorkEvidenceDraft(item);
  const [statusSaving, setStatusSaving] = useState(false);

  const verifiedCount = item.verification_evidences.filter(isVerifiedEvidence).length;
  const hasEvidence = verifiedCount > 0;
  const canAdvance = !waiting.length;
  const accepted = item.status === 'verified' && hasEvidence && canAdvance;
  const canAdd = canAdvance && access.evidence && item.status !== 'cancelled' && !isEditing;
  const allowStatus = (value: WorkItemStatus) => {
    if (value === 'verified') return item.status !== 'cancelled' && access.review && canAdvance && hasEvidence;
    if (!access.edit) return false;
    return canAdvance || !['in_progress', 'in_review'].includes(value);
  };
  const linkedRoom = item.task_room_id
    ? rooms.find((room) => room.id === item.task_room_id) ?? null
    : null;

  const handleQuickStatusChange = async (nextStatus: WorkItemStatus) => {
    if (statusSaving || saving || !allowStatus(nextStatus) || (nextStatus === item.status && !blockOpen)) return;
    if (nextStatus === 'blocked' && !blockOpen) {
      setReason('');
      setBlockBase(latest);
      setEvidenceOpen(false);
      return;
    }
    if (nextStatus === 'blocked' && (!reason.trim() || blockChanges.length)) return;
    setStatusSaving(true);
    try {
      await onUpdate(item.id, {
        expected_work_item: nextStatus === 'blocked' && blockBase ? blockBase : latest,
        status: nextStatus,
        ...(nextStatus === 'verified' && {
          target_outcome: item.target_outcome, acceptance_criteria: item.acceptance_criteria,
        }),
        ...(nextStatus === 'blocked' && { blocked_reason: reason.trim() }),
      });
      setBlockBase(undefined);
      if (nextStatus === 'verified') setAddingEvidence(false);
    } catch {
      // ProjectsView reports the error and keeps the saved status.
    } finally {
      setStatusSaving(false);
    }
  };

  return (
    <article className={`work-item-card${isEditing ? ' expanded' : ''}`}>
      <div className="work-item-top">
        <WorkItemSummary {...props} linkedRoom={linkedRoom} accepted={accepted} verifiedCount={verifiedCount}
          disabled={isEditing || saving || statusSaving || blockOpen || evidenceOpen || roomBusy}
          onReview={access.manage ? onReviewRevision : undefined} />
        <div className="work-item-actions">
          {!access.edit ? (
            <span className="work-meta-badge">{WORK_ITEM_STATUS_LABEL[item.status]}</span>
          ) : (
          <div className={`work-status-select-wrap status-${item.status}`}>
            <select
              className={`work-status-select status-${item.status}`}
              value={item.status}
              disabled={statusSaving || saving || isEditing || blockOpen || !!evidence?.busy}
              aria-label={`变更工单「${item.title}」状态`}
              title="点击切换工单状态"
              onChange={(event) => void handleQuickStatusChange(event.target.value as WorkItemStatus)}
            >
              {WORK_ITEM_STATUSES.map((value) => (
                <option
                  key={value}
                  value={value}
                  disabled={!allowStatus(value)}
                >
                  {statusLabel(item.status, value, hasEvidence)}
                </option>
              ))}
            </select>
            <ChevronDown size={12} className="work-status-caret" aria-hidden="true" />
          </div>
          )}

          <button
            type="button"
            className={`btn btn-sm ${evidenceOpen ? 'btn-filter-active' : 'btn-secondary'}`}
            disabled={isEditing || blockOpen || !!evidence?.busy}
            onClick={() => { setAddingEvidence(!accepted || !!evidence?.uncertain); setEvidenceOpen((v) => !v); }}
            title={accepted || !canAdd ? '查看验收证据' : '人工验收或添加证据'}
            aria-expanded={evidenceOpen}
          >
            <ShieldCheck size={12} />
            <span>{!access.review || accepted || !canAdd ? '证据' : '验收'}</span>
          </button>

          {access.edit && <button
            type="button"
            className={`btn btn-sm work-edit-btn ${isEditing ? 'btn-filter-active' : 'btn-secondary'}`}
            disabled={blockOpen || saving || !!edit?.saving || !!evidence?.busy}
            onClick={() => { setEvidenceOpen(false); onToggleEdit(!isEditing); }}
            aria-expanded={isEditing}
            title={isEditing ? '收起编辑' : '编辑工单、里程碑与关联群聊'}
          >
            {isEditing ? <ChevronUp size={13} /> : <Pencil size={12} />}
            <span>{isEditing ? '收起' : edit?.saving ? '保存中…' : edit ? '继续编辑' : '编辑'}</span>
          </button>}

          {(linkedRoom || (!item.task_room_id && access.manage && item.status !== 'cancelled')) && <button
            className="btn btn-ghost btn-sm work-room-btn"
            type="button"
            disabled={roomBusy}
            onClick={() => linkedRoom ? onOpenRoom(linkedRoom.id) : void onOpenOrCreateRoom(item.id)}
            title={item.task_room_id ? '进入该工单关联的任务群' : '为该工单新建专属任务群'}
          >
            {roomBusy ? (
              <RefreshCw size={13} className="spin" />
            ) : item.task_room_id ? (
              <ArrowUpRight size={13} />
            ) : (
              <MessageSquarePlus size={13} />
            )}
            <span>{item.task_room_id ? '打开任务群' : '创建任务群'}</span>
          </button>}
        </div>
      </div>

      {blockOpen && (
        <form className="work-block-form" onSubmit={(e) => {
          e.preventDefault();
          void handleQuickStatusChange('blocked');
        }}>
          {cancelledWhileBlocking ? (
            <span className="waiting-note" role="status">工单已取消，请先恢复工单。</span>
          ) : !!blockChanges.length && !statusSaving && (
            <WorkItemChanges {...props} key={JSON.stringify(latest)} changes={blockChanges}
              action="已核对，继续填写" onContinue={() => setBlockBase(latest)} />
          )}
          <input autoFocus className="input" required aria-label="阻塞原因"
            readOnly={statusSaving || !!blockChanges.length}
            value={reason} placeholder="说明卡在哪里，需要谁协助" onChange={(e) => setReason(e.target.value)} />
          <button type="button" className="btn btn-secondary btn-sm" disabled={statusSaving}
            onClick={() => setBlockBase(undefined)}>取消</button>
          <button className="btn btn-primary btn-sm" disabled={!reason.trim() || statusSaving || !!blockChanges.length}>
            {item.status === 'blocked' ? '更新阻塞原因' : '确认阻塞'}
          </button>
        </form>
      )}
      {evidenceOpen && <WorkItemEvidence {...props}
        onClose={() => setEvidenceOpen(false)}
        canAdvance={canAdvance} canAdd={canAdd} accepted={accepted}
        canAccept={allowStatus('verified') && item.status !== 'verified'}
        onAccept={() => void handleQuickStatusChange('verified')} statusSaving={statusSaving}
        addingEvidence={addingEvidence} setAddingEvidence={setAddingEvidence} />}

      {access.edit && isEditing && (
        <WorkItemEditor {...props} linkedRoom={linkedRoom} hasEvidence={hasEvidence} allowStatus={allowStatus} />
      )}
    </article>
  );
}
