import { WorkItemRevisions } from './WorkItemRevisions';
import { EvidenceList } from './EvidenceList';
import type { QueueEntry } from '../utils/projectQueue';
import type { ProjectAccess } from '../utils/projectAccess';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Flag,
  GitFork,
  Link2,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Unlink,
} from 'lucide-react';
import type {
  AddWorkItemEvidenceRequest,
  DecisionRecord,
  Milestone,
  ProjectMember,
  RoomSummary,
  UncertaintyLevel,
  UpdateWorkItemRequest,
  WorkItem,
  WorkItemStatus,
} from '../types/protocol';
import { isVerifiedEvidence, scopeChanged } from '../utils/workItemProgress';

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
  access: ProjectAccess;
  entry: QueueEntry;
  members: ProjectMember[];
  onReviewRevision: (decision: DecisionRecord) => void;
  allWorkItems: WorkItem[];
  milestones: Milestone[];
  rooms: RoomSummary[];
  projectNameById: Record<string, string>;
  isEditing: boolean;
  saving: boolean;
  roomBusy: boolean;
  onToggleEdit: () => void;
  onUpdate: (workItemId: string, request: UpdateWorkItemRequest) => Promise<void>;
  onAddEvidence: (workItemId: string, request: AddWorkItemEvidenceRequest) => Promise<void>;
  onOpenOrCreateRoom: (workItemId: string) => Promise<void>;
  onLinkExistingRoom: (workItemId: string, roomId: string) => Promise<void>;
  onUnlinkRoom: (workItemId: string) => Promise<void>;
  onOpenRoom: (roomId: string) => void;
}

const UNCERTAINTY_LABELS: Record<UncertaintyLevel, string> = {
  low: '低不确定性',
  medium: '中不确定性',
  high: '高不确定性',
};

export function WorkItemCard({
  item,
  access,
  entry,
  members,
  onReviewRevision,
  allWorkItems,
  milestones,
  rooms,
  projectNameById,
  isEditing,
  saving,
  roomBusy,
  onToggleEdit,
  onUpdate,
  onAddEvidence,
  onOpenOrCreateRoom,
  onLinkExistingRoom,
  onUnlinkRoom,
  onOpenRoom,
}: WorkItemCardProps) {
  const { waiting, revisions, assignee, overdue } = entry;
  const [draftOwner, setDraftOwner] = useState(item.owner_user_id ?? '');
  const [draftDue, setDraftDue] = useState(item.due_date ?? '');
  const [blockOpen, setBlockOpen] = useState(false);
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
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [addingEvidence, setAddingEvidence] = useState(false);
  const [evKind, setEvKind] = useState(access.review && item.status !== 'verified' ? 'human_signoff' : 'test_pass');
  const [evRef, setEvRef] = useState('');
  const [evSummary, setEvSummary] = useState('');
  const [evSubmitting, setEvSubmitting] = useState(false);
  const [editError, setEditError] = useState<{ field: 'title' | 'outcome'; message: string } | null>(
    null,
  );
  const [statusSaving, setStatusSaving] = useState(false);

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const outcomeInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isEditing) return;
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
    isEditing,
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

  const verifiedCount = item.verification_evidences.filter(isVerifiedEvidence).length;
  const hasEvidence = verifiedCount > 0;
  const manual = access.review && evKind === 'human_signoff';
  const canAdvance = !waiting.length;
  const accepted = item.status === 'verified' && hasEvidence && canAdvance;
  const canAdd = canAdvance && access.evidence && item.status !== 'cancelled' && !isEditing;
  const showForm = canAdd && (!accepted || addingEvidence);
  const allowStatus = (value: WorkItemStatus) => {
    if (value === 'verified') return item.status !== 'cancelled' && access.review && canAdvance && hasEvidence;
    if (!access.edit) return false;
    return canAdvance || !['in_progress', 'in_review'].includes(value);
  };
  const criteria = draftCriteriaText.split('\n').map((line) => line.trim()).filter(Boolean);
  const dependenciesChanged = draftDeps.length !== item.depends_on_work_item_ids.length ||
    draftDeps.some((id) => !item.depends_on_work_item_ids.includes(id));
  const needsReview = isEditing && (scopeChanged(item, draftOutcome, criteria) || dependenciesChanged);
  const canVerify = hasEvidence && !needsReview;
  function statusLabel(value: WorkItemStatus) {
    const label = WORK_ITEM_STATUS_LABEL[value];
    if (item.status === 'cancelled' && value !== 'cancelled') {
      return value === 'verified' ? '已验收（需先恢复）' : `恢复为${label}`;
    }
    if (value === 'verified' && !canVerify) {
      return item.status === 'verified' && !hasEvidence ? '待复核' : '已验收（需有效证据）';
    }
    return label;
  }
  const editedStatus = draftStatus === 'verified' && !canVerify ? 'in_review' : draftStatus;
  const canSubmitEvidence = showForm && !evSubmitting && !saving && !statusSaving && !!evSummary.trim() &&
    (manual || (evKind !== 'human_signoff' && !!evRef.trim()));

  const otherWorkItems = allWorkItems.filter((w) => w.id !== item.id);
  const workItemTitleMap = new Map(allWorkItems.map((w) => [w.id, w.title]));

  const milestone = item.milestone_id
    ? milestones.find((entry) => entry.id === item.milestone_id) ?? null
    : null;
  const linkedRoom = item.task_room_id
    ? rooms.find((room) => room.id === item.task_room_id) ?? null
    : null;
  const selectableRooms = rooms.filter((room) => room.id !== item.task_room_id);

  const handleQuickStatusChange = async (nextStatus: WorkItemStatus) => {
    if (nextStatus === item.status || statusSaving || !allowStatus(nextStatus)) return;
    if (nextStatus === 'blocked' && !blockOpen) {
      setReason('');
      setBlockOpen(true);
      setEvidenceOpen(false);
      return;
    }
    if (nextStatus === 'blocked' && !reason.trim()) return;
    setStatusSaving(true);
    try {
      await onUpdate(item.id, nextStatus === 'verified' ? {
        status: nextStatus, target_outcome: item.target_outcome, acceptance_criteria: item.acceptance_criteria,
      } : { status: nextStatus, blocked_reason: nextStatus === 'blocked' ? reason.trim() : undefined });
      setBlockOpen(false);
    } catch {
      // ProjectsView reports the error and keeps the saved status.
    } finally {
      setStatusSaving(false);
    }
  };

  const handleAddEvidenceSubmit = async () => {
    if (!canSubmitEvidence) return;
    setEvSubmitting(true);
    try {
      if (manual) {
        // Include the scope the reviewer saw so a stale view cannot sign off changed criteria.
        await onUpdate(item.id, {
          status: 'verified',
          manual_signoff: evSummary.trim(),
          target_outcome: item.target_outcome,
          acceptance_criteria: item.acceptance_criteria,
        });
      } else {
        await onAddEvidence(item.id, {
          kind: evKind,
          reference: evRef.trim(),
          summary: evSummary.trim(),
          verification_status: 'verified',
        });
      }
      setEvRef('');
      setEvSummary('');
      setEvKind('test_pass');
      setAddingEvidence(false);
      setEvidenceOpen(false);
    } catch {
      // Keep the note for retry after the error toast.
    } finally {
      setEvSubmitting(false);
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
    <article className={`work-item-card${isEditing ? ' expanded' : ''}`}>
      <div className="work-item-top">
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
            onReview={access.manage ? onReviewRevision : undefined}
            disabled={isEditing || saving || statusSaving || blockOpen || evidenceOpen || roomBusy}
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

        <div className="work-item-actions">
          {!access.edit ? (
            <span className="work-meta-badge">{WORK_ITEM_STATUS_LABEL[item.status]}</span>
          ) : (
          <div className={`work-status-select-wrap status-${item.status}`}>
            <select
              className={`work-status-select status-${item.status}`}
              value={item.status}
              disabled={statusSaving || saving || isEditing || blockOpen}
              aria-label={`变更工单「${item.title}」状态`}
              title="点击切换工单状态"
              onChange={(event) => void handleQuickStatusChange(event.target.value as WorkItemStatus)}
            >
              {WORK_ITEM_STATUSES.map((option) => (
                <option
                  key={option.value}
                  value={option.value}
                  disabled={!allowStatus(option.value)}
                >
                  {statusLabel(option.value)}
                </option>
              ))}
            </select>
            <ChevronDown size={12} className="work-status-caret" aria-hidden="true" />
          </div>
          )}

          <button
            type="button"
            className={`btn btn-sm ${evidenceOpen ? 'btn-filter-active' : 'btn-secondary'}`}
            disabled={isEditing || blockOpen || evSubmitting}
            onClick={() => { setAddingEvidence(false); setEvidenceOpen((v) => !v); }}
            title={accepted || !canAdd ? '查看验收证据' : '人工验收或添加证据'}
            aria-expanded={evidenceOpen}
          >
            <ShieldCheck size={12} />
            <span>{!access.review || accepted || !canAdd ? '证据' : '验收'}</span>
          </button>

          {access.edit && <button
            type="button"
            className={`btn btn-sm work-edit-btn ${isEditing ? 'btn-filter-active' : 'btn-secondary'}`}
            disabled={blockOpen || saving}
            onClick={() => { setEvidenceOpen(false); onToggleEdit(); }}
            aria-expanded={isEditing}
            title={isEditing ? '收起编辑' : '编辑工单、里程碑与关联群聊'}
          >
            {isEditing ? <ChevronUp size={13} /> : <Pencil size={12} />}
            <span>{isEditing ? '收起' : '编辑'}</span>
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

      {blockOpen && access.edit && (
        <form className="work-block-form" onSubmit={(e) => {
          e.preventDefault();
          void handleQuickStatusChange('blocked');
        }}>
          <input autoFocus className="input" required aria-label="阻塞原因"
            value={reason} placeholder="说明卡在哪里，需要谁协助" onChange={(e) => setReason(e.target.value)} />
          <button type="button" className="btn btn-secondary btn-sm" disabled={statusSaving}
            onClick={() => setBlockOpen(false)}>取消</button>
          <button className="btn btn-primary btn-sm" disabled={!reason.trim() || statusSaving}>确认阻塞</button>
        </form>
      )}
      {evidenceOpen && (
        <div className="work-item-evidence-panel">
          <div className="workflow-section-head">
            <strong>验收证据 ({item.verification_evidences.length})</strong>
            {accepted && canAdd ? (
              <button type="button" className="btn btn-ghost btn-sm" aria-expanded={addingEvidence}
                disabled={evSubmitting} onClick={() => setAddingEvidence(!addingEvidence)}>
                {addingEvidence ? '收起表单' : evSummary.trim() || evRef.trim() ? '继续填写' : '补充证据'}
              </button>
            ) : <span className="muted">
              {item.status === 'cancelled' ? '已取消，不计入进度'
                : !access.evidence ? '只读'
                : !canAdvance ? '请先完成前置验收'
                : !access.review ? '提交证据后由验收人确认'
                : isEditing ? '请先完成工单编辑'
                : !manual ? '添加有效证据后可将工单标记为已验收'
                : '人工验收会记录验收人和时间'}
            </span>}
          </div>
          {item.verification_evidences.length > 0 && (
            <EvidenceList records={item.verification_evidences} people={members} workItem />
          )}
          {!showForm && !item.verification_evidences.length && <span className="muted">暂无验收证据</span>}
          {access.review && canAdvance && hasEvidence && item.status !== 'cancelled' && item.status !== 'verified' && (
            <button className="btn btn-secondary btn-sm" type="button" disabled={statusSaving || saving}
              onClick={() => void handleQuickStatusChange('verified')}>按已有证据通过验收</button>
          )}
          {showForm && (
            <div className={`evidence-inline-form${manual ? ' manual' : ''}`}>
              <select
                className="select"
                value={evKind}
                aria-label="验收方式"
                disabled={evSubmitting}
                onChange={(e) => setEvKind(e.target.value)}
              >
                {access.review && <option value="human_signoff">{accepted ? '人工复验' : '人工验收'}</option>}
                <option value="test_pass">测试通过</option>
                <option value="build_pass">构建通过</option>
                <option value="pr_merged">PR 已合并</option>
                <option value="artifact">关键工件</option>
                <option value="prod_verified">线上验证</option>
              </select>
              {!manual && (
                <input
                  className="input"
                  value={evRef}
                  disabled={evSubmitting}
                  onChange={(e) => setEvRef(e.target.value)}
                  aria-label="证据引用"
                  placeholder="测试命令、PR 或提交"
                />
              )}
              <input
                className="input"
                value={evSummary}
                disabled={evSubmitting}
                onChange={(e) => setEvSummary(e.target.value)}
                aria-label="验收说明"
                placeholder={manual ? '简述你核对的标准和结果' : '验收结果说明'}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!canSubmitEvidence}
                onClick={() => void handleAddEvidenceSubmit()}
              >
                {manual ? <Check size={12} /> : <Plus size={12} />}
                <span>{evSubmitting ? '提交中…' : !manual ? '添加证据' : accepted ? '记录复验' : '确认验收'}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {access.edit && isEditing && (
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
                {WORK_ITEM_STATUSES.map((option) => (
                  <option
                    key={option.value}
                    value={option.value}
                    disabled={!allowStatus(option.value) || (option.value === 'verified' && !canVerify)}
                  >
                    {statusLabel(option.value)}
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
      )}
    </article>
  );
}
