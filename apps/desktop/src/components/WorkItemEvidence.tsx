import { useState } from 'react';
import { Check, Plus } from 'lucide-react';
import { EvidenceList } from './EvidenceList';
import type { WorkItemCardProps } from './WorkItemCard';

interface Props extends Pick<WorkItemCardProps,
  'item' | 'members' | 'access' | 'isEditing' | 'saving' | 'onUpdate' | 'onAddEvidence'> {
  open: boolean;
  onClose: () => void;
  canAdvance: boolean;
  canAdd: boolean;
  accepted: boolean;
  canAccept: boolean;
  onAccept: () => void;
  statusSaving: boolean;
  addingEvidence: boolean;
  setAddingEvidence: (adding: boolean) => void;
  evSubmitting: boolean;
  setEvSubmitting: (submitting: boolean) => void;
}

export function WorkItemEvidence({
  item, members, access, isEditing, saving, onUpdate, onAddEvidence,
  open, onClose, canAdvance, canAdd, accepted, canAccept, onAccept, statusSaving,
  addingEvidence, setAddingEvidence, evSubmitting, setEvSubmitting,
}: Props) {
  const [evKind, setEvKind] = useState(access.review && item.status !== 'verified' ? 'human_signoff' : 'test_pass');
  const [evRef, setEvRef] = useState('');
  const [evSummary, setEvSummary] = useState('');
  const manual = access.review && evKind === 'human_signoff';
  const showForm = canAdd && (!accepted || addingEvidence);
  const canSubmitEvidence = showForm && !evSubmitting && !saving && !statusSaving && !!evSummary.trim() &&
    (manual || (evKind !== 'human_signoff' && !!evRef.trim()));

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
      onClose();
    } catch {
      // Keep the note for retry after the error toast.
    } finally {
      setEvSubmitting(false);
    }
  };

  if (!open) return null;
  return (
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
      {canAccept && (
        <button className="btn btn-secondary btn-sm" type="button" disabled={statusSaving || saving}
          onClick={onAccept}>按已有证据通过验收</button>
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
  );
}
