import { useRef, useState, type FormEvent } from 'react';
import { AlertCircle, ArrowUpRight, Check, Link2, Unlink } from 'lucide-react';
import type { ProjectAccess } from '../utils/projectAccess';
import type {
  Milestone, ProjectMember, RoomSummary, UncertaintyLevel, UpdateWorkItemRequest, WorkItem, WorkItemStatus,
} from '../types/protocol';
import { beginWorkEdit, reconcileWorkEdit, type WorkFields } from '../utils/workItemReview';
import { WorkItemChanges } from './WorkItemChanges';
import { useWorkItemEdit } from './WorkItemEdits';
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
  onToggleEdit: (open: boolean) => void;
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
  const [savedEdit, setEdit] = useWorkItemEdit(item);
  const edit = savedEdit ?? beginWorkEdit(item);
  const { draft, base } = edit;
  const { changes, conflicts, next } = reconcileWorkEdit(edit, item);
  const stale = changes.length > 0;
  const busy = !!edit.saving || saving || roomBusy;
  function update(patch: Partial<WorkFields>) {
    setEdit({ ...edit, draft: { ...draft, ...patch } });
  }
  const [selectedRoomId, setSelectedRoomId] = useState('');
  const [editError, setEditError] = useState<{ field: 'title' | 'outcome'; message: string } | null>(
    null,
  );

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const outcomeInputRef = useRef<HTMLInputElement | null>(null);

  const criteria = draft.acceptance_criteria.split('\n').map((line) => line.trim()).filter(Boolean);
  const dependenciesChanged = draft.depends_on_work_item_ids.length !== item.depends_on_work_item_ids.length ||
    draft.depends_on_work_item_ids.some((id) => !item.depends_on_work_item_ids.includes(id));
  const needsReview = scopeChanged(item, draft.target_outcome, criteria) || dependenciesChanged;
  const canVerify = hasEvidence && !needsReview;
  const editedStatus = draft.status === 'verified' && !canVerify ? 'in_review' : draft.status;
  const otherWorkItems = allWorkItems.filter((w) => w.id !== item.id);
  const selectableRooms = rooms.filter((room) => room.id !== item.task_room_id);

  const handleSaveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || stale) return;
    const trimmedTitle = draft.title.trim();
    const trimmedOutcome = draft.target_outcome.trim();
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
      expected_work_item: base,
      title: trimmedTitle,
      target_outcome: trimmedOutcome,
      acceptance_criteria: criteria,
      ...(editedStatus !== item.status ? { status: editedStatus } : {}),
      uncertainty: draft.uncertainty,
      effort_estimate: draft.effort_estimate.trim(),
      ...(draft.owner_user_id ? { owner_user_id: draft.owner_user_id } : { clear_owner: true }),
      due_date: draft.due_date,
      blocked_reason: editedStatus === 'blocked' ? draft.blocked_reason.trim() : undefined,
      depends_on_work_item_ids: draft.depends_on_work_item_ids,
      ...(draft.milestone_id ? { milestone_id: draft.milestone_id } : { clear_milestone: true }),
    };
    try {
      setEdit({ ...edit, saving: true });
      await onUpdate(item.id, request);
      setEdit();
      onToggleEdit(false);
    } catch {
      setEdit({ ...edit, saving: false });
    }
  };

  return (
    <form className="work-item-editor" onSubmit={(event) => void handleSaveEdit(event)}>
      {stale && (
        <WorkItemChanges key={JSON.stringify(next.base)}
          item={item} members={members} milestones={milestones} allWorkItems={allWorkItems}
          changes={changes} conflicts={conflicts} action="在新版上继续编辑"
          onContinue={(fields) => {
            setEdit(fields.length ? reconcileWorkEdit(edit, item, fields).next : next);
            setEditError(null);
          }} />
      )}
      <fieldset className="work-editor-grid" disabled={busy || stale}>
        <label className="form-field">
          <span className="form-field-label">
            工单标题 <span className="required-mark">*</span>
          </span>
          <input
            ref={titleInputRef}
            className={editError?.field === 'title' ? 'is-invalid' : ''}
            value={draft.title}
            aria-required="true"
            aria-invalid={editError?.field === 'title'}
            onChange={(event) => {
              update({ title: event.target.value });
              if (editError?.field === 'title') setEditError(null);
            }}
          />
        </label>

        <label className="form-field">
          <span className="form-field-label">所属里程碑</span>
          <select
            value={draft.milestone_id}
            onChange={(event) => update({ milestone_id: event.target.value })}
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
            onChange={(event) => update({ status: event.target.value as WorkItemStatus })}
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
            value={draft.target_outcome}
            aria-required="true"
            aria-invalid={editError?.field === 'outcome'}
            onChange={(event) => {
              update({ target_outcome: event.target.value });
              if (editError?.field === 'outcome') setEditError(null);
            }}
          />
        </label>

        {editedStatus === 'blocked' && (
          <label className="form-field form-field-wide">
            <span className="form-field-label">阻塞原因</span>
            <input required value={draft.blocked_reason} onChange={(e) => update({ blocked_reason: e.target.value })} />
          </label>
        )}
        <label className="form-field">
          <span className="form-field-label">工单负责人</span>
          <select value={draft.owner_user_id} onChange={(e) => update({ owner_user_id: e.target.value })}>
            <option value="">未指派</option>
            {draft.owner_user_id && !members.some((m) => m.user_id === draft.owner_user_id) &&
              <option value={draft.owner_user_id}>非项目成员</option>}
            {members.map((m) => <option key={m.user_id} value={m.user_id}>{m.display_name}</option>)}
          </select>
        </label>
        <label className="form-field">
          <span className="form-field-label">截止日期</span>
          <input type="date" value={draft.due_date} onChange={(e) => update({ due_date: e.target.value })} />
        </label>
        <label className="form-field">
          <span className="form-field-label">不确定性</span>
          <select
            value={draft.uncertainty}
            onChange={(e) => update({ uncertainty: e.target.value as UncertaintyLevel })}
          >
            <option value="low">低不确定性</option>
            <option value="medium">中不确定性</option>
            <option value="high">高不确定性</option>
          </select>
        </label>

        <label className="form-field">
          <span className="form-field-label">估量（可选，如 S / M / L / 2d）</span>
          <input
            value={draft.effort_estimate}
            onChange={(e) => update({ effort_estimate: e.target.value })}
            placeholder="例如 M / 1d"
          />
        </label>

        <label className="form-field form-field-wide">
          <span className="form-field-label">验收标准（每行一条）</span>
          <textarea
            className="textarea"
            style={{ minHeight: 54 }}
            value={draft.acceptance_criteria}
            onChange={(e) => update({ acceptance_criteria: e.target.value })}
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
                const on = draft.depends_on_work_item_ids.includes(other.id);
                return (
                  <button
                    key={other.id}
                    type="button"
                    aria-pressed={on}
                    className={`file-toggle${on ? ' selected' : ''}`}
                    onClick={() => update({
                      depends_on_work_item_ids: on
                        ? draft.depends_on_work_item_ids.filter((id) => id !== other.id)
                        : [...draft.depends_on_work_item_ids, other.id],
                    })}
                  >
                    {other.title}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </fieldset>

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
                disabled={busy || stale}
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
              disabled={!selectedRoomId || busy || stale}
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
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
          onClick={() => { setEdit(); onToggleEdit(false); }}>
          {savedEdit ? '放弃修改' : '取消'}
        </button>
        <button type="submit" className="btn btn-primary btn-sm"
          disabled={busy || stale || (editedStatus === 'blocked' && !draft.blocked_reason.trim())}>
          <Check size={13} />
          <span>保存修改</span>
        </button>
      </div>
    </form>
  );
}
