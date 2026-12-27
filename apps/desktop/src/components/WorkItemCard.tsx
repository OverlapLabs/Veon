import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Flag,
  Link2,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  Unlink,
} from 'lucide-react';
import type {
  Milestone,
  RoomSummary,
  UpdateWorkItemRequest,
  WorkItem,
  WorkItemStatus,
} from '../types/protocol';

export const WORK_ITEM_STATUSES: Array<{ value: WorkItemStatus; label: string }> = [
  { value: 'backlog', label: '待排期' },
  { value: 'ready', label: '就绪' },
  { value: 'in_progress', label: '进行中' },
  { value: 'in_review', label: '评审中' },
  { value: 'blocked', label: '阻塞' },
  { value: 'verified', label: '已验收' },
  { value: 'cancelled', label: '已取消' },
];

export const WORK_ITEM_STATUS_LABEL: Record<WorkItemStatus, string> = {
  backlog: '待排期',
  ready: '就绪',
  in_progress: '进行中',
  in_review: '评审中',
  blocked: '阻塞',
  verified: '已验收',
  cancelled: '已取消',
};

interface WorkItemCardProps {
  item: WorkItem;
  milestones: Milestone[];
  rooms: RoomSummary[];
  projectNameById: Record<string, string>;
  isEditing: boolean;
  saving: boolean;
  roomBusy: boolean;
  onToggleEdit: () => void;
  onUpdate: (workItemId: string, request: UpdateWorkItemRequest) => Promise<void>;
  onOpenOrCreateRoom: (workItemId: string) => Promise<void>;
  onLinkExistingRoom: (workItemId: string, roomId: string) => Promise<void>;
  onUnlinkRoom: (workItemId: string) => Promise<void>;
  onOpenRoom: (roomId: string) => void;
}

export function WorkItemCard({
  item,
  milestones,
  rooms,
  projectNameById,
  isEditing,
  saving,
  roomBusy,
  onToggleEdit,
  onUpdate,
  onOpenOrCreateRoom,
  onLinkExistingRoom,
  onUnlinkRoom,
  onOpenRoom,
}: WorkItemCardProps) {
  const [draftTitle, setDraftTitle] = useState(item.title);
  const [draftOutcome, setDraftOutcome] = useState(item.target_outcome);
  const [draftMilestoneId, setDraftMilestoneId] = useState(item.milestone_id ?? '');
  const [draftStatus, setDraftStatus] = useState<WorkItemStatus>(item.status);
  const [selectedRoomId, setSelectedRoomId] = useState('');
  const [editError, setEditError] = useState<{ field: 'title' | 'outcome'; message: string } | null>(
    null,
  );
  const [statusSaving, setStatusSaving] = useState(false);

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const outcomeInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isEditing) return;
    setDraftTitle(item.title);
    setDraftOutcome(item.target_outcome);
    setDraftMilestoneId(item.milestone_id ?? '');
    setDraftStatus(item.status);
    setSelectedRoomId('');
    setEditError(null);
  }, [isEditing, item.milestone_id, item.status, item.target_outcome, item.title]);

  const milestone = item.milestone_id
    ? milestones.find((entry) => entry.id === item.milestone_id) ?? null
    : null;
  const linkedRoom = item.task_room_id
    ? rooms.find((room) => room.id === item.task_room_id) ?? null
    : null;
  const selectableRooms = rooms.filter((room) => room.id !== item.task_room_id);

  const handleQuickStatusChange = async (nextStatus: WorkItemStatus) => {
    if (nextStatus === item.status || statusSaving) return;
    setStatusSaving(true);
    try {
      await onUpdate(item.id, { status: nextStatus });
    } finally {
      setStatusSaving(false);
    }
  };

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
    await onUpdate(item.id, {
      title: trimmedTitle,
      target_outcome: trimmedOutcome,
      status: draftStatus,
      ...(draftMilestoneId ? { milestone_id: draftMilestoneId } : { clear_milestone: true }),
    });
    onToggleEdit();
  };

  return (
    <article className={`work-item-card${isEditing ? ' expanded' : ''}`}>
      <div className="work-item-top">
        <div
          className="work-item-summary"
          role="button"
          tabIndex={0}
          aria-expanded={isEditing}
          onClick={onToggleEdit}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onToggleEdit();
            }
          }}
          title={isEditing ? '点击收起编辑面板' : '点击展开编辑工单与里程碑关联'}
        >
          <div className="work-item-title-row">
            <strong>{item.title}</strong>
            {item.status === 'verified' && <CheckCircle2 size={15} className="verified-icon" />}
          </div>
          <p>{item.target_outcome}</p>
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
          </div>
        </div>

        <div
          className="work-item-actions"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <div className={`work-status-select-wrap status-${item.status}`}>
            <select
              className={`work-status-select status-${item.status}`}
              value={item.status}
              disabled={statusSaving || saving}
              aria-label={`变更工单「${item.title}」状态`}
              title="点击切换工单状态"
              onChange={(event) => void handleQuickStatusChange(event.target.value as WorkItemStatus)}
            >
              {WORK_ITEM_STATUSES.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <ChevronDown size={12} className="work-status-caret" aria-hidden="true" />
          </div>

          <button
            type="button"
            className={`btn btn-sm work-edit-btn ${isEditing ? 'btn-filter-active' : 'btn-secondary'}`}
            onClick={onToggleEdit}
            aria-expanded={isEditing}
            title={isEditing ? '收起编辑' : '编辑工单、里程碑与关联群聊'}
          >
            {isEditing ? <ChevronUp size={13} /> : <Pencil size={12} />}
            <span>{isEditing ? '收起' : '编辑'}</span>
          </button>

          <button
            className="btn btn-ghost btn-sm work-room-btn"
            type="button"
            disabled={roomBusy}
            onClick={() => void onOpenOrCreateRoom(item.id)}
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
          </button>
        </div>
      </div>

      {isEditing && (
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
                value={draftStatus}
                onChange={(event) => setDraftStatus(event.target.value as WorkItemStatus)}
              >
                {WORK_ITEM_STATUSES.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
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
          </div>

          {editError && (
            <div className="form-error-hint" role="alert">
              <AlertCircle size={14} />
              <span>{editError.message}</span>
            </div>
          )}

          <div className="work-editor-room-bar">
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
          </div>

          <div className="work-editor-footer">
            <button type="button" className="btn btn-secondary btn-sm" onClick={onToggleEdit}>
              取消
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              <Check size={13} />
              <span>保存修改</span>
            </button>
          </div>
        </form>
      )}
    </article>
  );
}
