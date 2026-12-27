import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AlertCircle, ArrowUpRight, Check, Link2, Unlink } from 'lucide-react';
import type { ProjectAccess } from '../utils/projectAccess';
import type {
  Milestone, ProjectMember, RoomSummary, UncertaintyLevel, UpdateWorkItemRequest, WorkItem, WorkItemStatus,
} from '../types/protocol';
import { scopeChanged } from '../utils/workItemProgress';
import { WORK_ITEM_STATUSES, statusLabel } from '../utils/workItemStatus';

export interface WorkItemEditorProps {
  item: WorkItem;
  access: ProjectAccess;
  members: ProjectMember[];
  allWorkItems: WorkItem[];
  milestones: Milestone[];
  rooms: RoomSummary[];
  projectNameById: Record<string, string>;
  saving: boolean;
  roomBusy: boolean;
  onToggleEdit: () => void;
  onUpdate: (workItemId: string, request: UpdateWorkItemRequest) => Promise<void>;
  onLinkExistingRoom: (workItemId: string, roomId: string) => Promise<void>;
  onUnlinkRoom: (workItemId: string) => Promise<void>;
  onOpenRoom: (roomId: string) => void;
}

interface Props extends WorkItemEditorProps {
  linkedRoom: RoomSummary | null;
  hasEvidence: boolean;
  allowStatus: (status: WorkItemStatus) => boolean;
}

export function WorkItemEditor({
  item, access, members, allWorkItems, milestones, rooms, projectNameById, saving, roomBusy,
  onToggleEdit, onUpdate, onLinkExistingRoom, onUnlinkRoom, onOpenRoom, linkedRoom, hasEvidence, allowStatus,
}: Props) {
  const [draftOwner, setDraftOwner] = useState(item.owner_user_id ?? '');
  const [draftDue, setDraftDue] = useState(item.due_date ?? '');
  const [reason, setReason] = useState(item.blocked_reason ?? '');
  const [draftTitle, setDraftTitle] = useState(item.title);
  const [draftOutcome, setDraftOutcome] = useState(item.target_outcome);
  const [draftMilestoneId, setDraftMilestoneId] = useState(item.milestone_id ?? '');
  const [draftStatus, setDraftStatus] = useState<WorkItemStatus>(item.status);
  const [draftCriteriaText, setDraftCriteriaText] = useState(item.acceptance_criteria.join('\n'));
  const [draftUncertainty, setDraftUncertainty] = useState<UncertaintyLevel>(item.uncertainty);
  const [draftEffort, setDraftEffort] = useState(item.effort_estimate ?? '');
  const [draftDeps, setDraftDeps] = useState<string[]>(item.depends_on_work_item_ids);
  const [selectedRoomId, setSelectedRoomId] = useState('');
  const [editError, setEditError] = useState<{ field: 'title' | 'outcome'; message: string } | null>(
    null,
  );

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const outcomeInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraftTitle(item.title);
    setDraftOwner(item.owner_user_id ?? '');
    setDraftDue(item.due_date ?? '');
    setReason(item.blocked_reason ?? '');
    setDraftOutcome(item.target_outcome);
    setDraftMilestoneId(item.milestone_id ?? '');
    setDraftStatus(item.status);
    setDraftCriteriaText(item.acceptance_criteria.join('\n'));
    setDraftUncertainty(item.uncertainty);
    setDraftEffort(item.effort_estimate ?? '');
    setDraftDeps(item.depends_on_work_item_ids);
    setSelectedRoomId('');
    setEditError(null);
  }, [
    item.owner_user_id,
    item.due_date,
    item.blocked_reason,
    item.acceptance_criteria,
    item.depends_on_work_item_ids,
    item.effort_estimate,
    item.milestone_id,
    item.status,
    item.target_outcome,
    item.title,
    item.uncertainty,
  ]);

  const criteria = draftCriteriaText.split('\n').map((line) => line.trim()).filter(Boolean);
  const dependenciesChanged = draftDeps.length !== item.depends_on_work_item_ids.length ||
    draftDeps.some((id) => !item.depends_on_work_item_ids.includes(id));
  const needsReview = scopeChanged(item, draftOutcome, criteria) || dependenciesChanged;
  const canVerify = hasEvidence && !needsReview;
  const editedStatus = draftStatus === 'verified' && !canVerify ? 'in_review' : draftStatus;
  const otherWorkItems = allWorkItems.filter((w) => w.id !== item.id);
  const selectableRooms = rooms.filter((room) => room.id !== item.task_room_id);

  const handleSaveEdit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedTitle = draftTitle.trim();
    const trimmedOutcome = draftOutcome.trim();
    if (!trimmedTitle) {
      setEditError({ field: 'title', message: '请填写工单标题（必填）。' });
      titleInputRef.current?.focus();
      return;
    }
    if (!trimmedOutcome) {
      setEditError({ field: 'outcome', message: '请填写可验收目标结果（必填）。' });
      outcomeInputRef.current?.focus();
      return;
    }
    setEditError(null);
    const request: UpdateWorkItemRequest = {
      title: trimmedTitle,
      target_outcome: trimmedOutcome,
      acceptance_criteria: criteria,
      ...(editedStatus !== item.status ? { status: editedStatus } : {}),
      uncertainty: draftUncertainty,
      effort_estimate: draftEffort.trim(),
      ...(draftOwner ? { owner_user_id: draftOwner } : { clear_owner: true }),
      due_date: draftDue,
      blocked_reason: editedStatus === 'blocked' ? reason.trim() : undefined,
      depends_on_work_item_ids: draftDeps,
      ...(draftMilestoneId ? { milestone_id: draftMilestoneId } : { clear_milestone: true }),
    };
    try {
      await onUpdate(item.id, request);
      onToggleEdit();
    } catch {
      // Keep the draft open for correction after the error toast.
    }
  };

  return (
    <form className="work-item-editor" onSubmit={(event) => void handleSaveEdit(event)}>
      <div className="work-editor-grid">
        <label className="form-field">
          <span className="form-field-label">
            工单标题 <span className="required-mark">*</span>
          </span>
          <input
            ref={titleInputRef}
            className={editError?.field === 'title' ? 'is-invalid' : ''}
            value={draftTitle}
            aria-required="true"
            aria-invalid={editError?.field === 'title'}
            onChange={(event) => {
              setDraftTitle(event.target.value);
              if (editError?.field === 'title') setEditError(null);
            }}
          />
        </label>

        <label className="form-field">
          <span className="form-field-label">所属里程碑</span>
          <select
            value={draftMilestoneId}
            onChange={(event) => setDraftMilestoneId(event.target.value)}
          >
            <option value="">未分配里程碑</option>
            {milestones.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.title}
              </option>
            ))}
          </select>
        </label>

        <label className="form-field">
          <span className="form-field-label">工单状态</span>
          <select
            value={editedStatus}
            onChange={(event) => setDraftStatus(event.target.value as WorkItemStatus)}
          >
            {WORK_ITEM_STATUSES.map((value) => (
              <option
                key={value}
                value={value}
                disabled={!allowStatus(value) || (value === 'verified' && !canVerify)}
              >
                {statusLabel(item.status, value, hasEvidence, canVerify)}
              </option>
            ))}
          </select>
        </label>

        <label className="form-field form-field-wide">
          <span className="form-field-label">
            目标结果 <span className="required-mark">*</span>
            <span className="field-required-tag">必填</span>
          </span>
          <input
            ref={outcomeInputRef}
            className={editError?.field === 'outcome' ? 'is-invalid' : ''}
            value={draftOutcome}
            aria-required="true"
            aria-invalid={editError?.field === 'outcome'}
            onChange={(event) => {
              setDraftOutcome(event.target.value);
              if (editError?.field === 'outcome') setEditError(null);
            }}
          />
        </label>

        {editedStatus === 'blocked' && (
          <label className="form-field form-field-wide">
            <span className="form-field-label">阻塞原因</span>
            <input required value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
        )}
        <label className="form-field">
          <span className="form-field-label">工单负责人</span>
          <select value={draftOwner} onChange={(e) => setDraftOwner(e.target.value)}>
            <option value="">未指派</option>
            {draftOwner && !members.some((m) => m.user_id === draftOwner) &&
              <option value={draftOwner}>非项目成员</option>}
            {members.map((m) => <option key={m.user_id} value={m.user_id}>{m.display_name}</option>)}
          </select>
        </label>
        <label className="form-field">
          <span className="form-field-label">截止日期</span>
          <input type="date" value={draftDue} onChange={(e) => setDraftDue(e.target.value)} />
        </label>
        <label className="form-field">
          <span className="form-field-label">不确定性</span>
          <select
            value={draftUncertainty}
            onChange={(e) => setDraftUncertainty(e.target.value as UncertaintyLevel)}
          >
            <option value="low">低不确定性</option>
            <option value="medium">中不确定性</option>
            <option value="high">高不确定性</option>
          </select>
        </label>

        <label className="form-field">
          <span className="form-field-label">估量（可选，如 S / M / L / 2d）</span>
          <input
            value={draftEffort}
            onChange={(e) => setDraftEffort(e.target.value)}
            placeholder="例如 M / 1d"
          />
        </label>

        <label className="form-field form-field-wide">
          <span className="form-field-label">验收标准（每行一条）</span>
          <textarea
            className="textarea"
            style={{ minHeight: 54 }}
            value={draftCriteriaText}
            onChange={(e) => setDraftCriteriaText(e.target.value)}
          />
          {needsReview && hasEvidence && (
            <span className="muted" role="status">目标、验收标准或依赖已变更，保存后原证据需复核。</span>
          )}
        </label>

        {otherWorkItems.length > 0 && (
          <div className="form-field form-field-wide">
            <span className="form-field-label">前置工单 · 验收后解锁</span>
            <div className="file-toggle-grid">
              {otherWorkItems.map((other) => {
                const on = draftDeps.includes(other.id);
                return (
                  <button
                    key={other.id}
                    type="button"
                    aria-pressed={on}
                    className={`file-toggle${on ? ' selected' : ''}`}
                    onClick={() =>
                      setDraftDeps((prev) =>
                        on ? prev.filter((id) => id !== other.id) : [...prev, other.id],
                      )
                    }
                  >
                    {other.title}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {editError && (
        <div className="form-error-hint" role="alert">
          <AlertCircle size={14} />
          <span>{editError.message}</span>
        </div>
      )}

      {access.manage && item.status !== 'cancelled' && <div className="work-editor-room-bar">
        <div className="work-editor-room-info">
          <span className="form-field-label">任务群聊</span>
          {item.task_room_id ? (
            <div className="work-editor-room-current">
              <span>{linkedRoom ? linkedRoom.title : '已关联任务群'}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onOpenRoom(item.task_room_id!)}
              >
                <ArrowUpRight size={12} />
                <span>进入群聊</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={roomBusy}
                onClick={() => void onUnlinkRoom(item.id)}
              >
                <Unlink size={12} />
                <span>取消关联</span>
              </button>
            </div>
          ) : (
            <span className="muted">尚未关联任务群，可绑定已有群聊或点击上方创建任务群</span>
          )}
        </div>

        {selectableRooms.length > 0 && (
          <div className="work-editor-room-link">
            <select
              value={selectedRoomId}
              onChange={(event) => setSelectedRoomId(event.target.value)}
              aria-label="选择要关联到此工单的已有群聊"
            >
              <option value="">选择已有群聊...</option>
              {selectableRooms.map((room) => {
                const otherProject =
                  room.project_id && room.project_id !== item.project_id
                    ? projectNameById[room.project_id]
                    : null;
                return (
                  <option key={room.id} value={room.id}>
                    {room.title}
                    {otherProject ? `（当前属：${otherProject}）` : ''}
                  </option>
                );
              })}
            </select>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!selectedRoomId || roomBusy}
              onClick={async () => {
                if (!selectedRoomId) return;
                await onLinkExistingRoom(item.id, selectedRoomId);
                setSelectedRoomId('');
              }}
            >
              <Link2 size={13} />
              <span>关联已有群聊</span>
            </button>
          </div>
        )}
      </div>}

      <div className="work-editor-footer">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onToggleEdit}>
          取消
        </button>
        <button type="submit" className="btn btn-primary btn-sm"
          disabled={saving || (editedStatus === 'blocked' && !reason.trim())}>
          <Check size={13} />
          <span>保存修改</span>
        </button>
      </div>
    </form>
  );
}
