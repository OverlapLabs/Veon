import { useWorkEvidenceDraft } from './WorkItemEdits';
import { WorkItemChanges } from './WorkItemChanges';
import { changedWorkFields, workItemReview } from '../utils/workItemReview';
import { beginWorkEvidence, workEvidenceRequest, type WorkEvidenceDraft } from '../utils/workItemVerification';
import { Check, Plus } from 'lucide-react';
import { EvidenceList } from './EvidenceList';
import type { WorkItemCardProps } from './WorkItemCard';

interface Props extends Pick<WorkItemCardProps,
  'item' | 'members' | 'milestones' | 'allWorkItems' | 'access' | 'saving' | 'onWorkEvidence'> {
  onClose: () => void;
  canAdvance: boolean;
  canAdd: boolean;
  accepted: boolean;
  canAccept: boolean;
  onAccept: () => void;
  statusSaving: boolean;
  addingEvidence: boolean;
  setAddingEvidence: (adding: boolean) => void;
}

export function WorkItemEvidence(props: Props) {
  const {
    item, members, access, saving, onWorkEvidence, onClose, canAdvance, canAdd, accepted,
    canAccept, onAccept, statusSaving, addingEvidence, setAddingEvidence,
  } = props;
  const [saved, setDraft] = useWorkEvidenceDraft(item);
  const draft = saved ?? beginWorkEvidence(item, access.review);
  const { kind, reference, summary, busy, uncertain } = draft;
  const latest = workItemReview(item);
  const changes = changedWorkFields(draft.base, latest);
  const manual = kind === 'human_signoff';
  const filled = !!(summary.trim() || reference.trim());
  const showForm = canAdd && (!accepted || addingEvidence);
  const locked = !!busy || saving || statusSaving;
  const readOnly = locked || !!changes.length || !!uncertain;
  const request = showForm && !locked && workEvidenceRequest(item, draft, access.review);

  function update(patch: Partial<WorkEvidenceDraft>) {
    setDraft({ ...draft, ...patch });
  }

  async function submit(checkOnly: boolean) {
    if (locked || (checkOnly ? !uncertain : !request)) return;
    update({ busy: checkOnly ? 'checking' : 'saving' });
    const result = await onWorkEvidence(draft, !checkOnly && request ? request : undefined);
    if (result === 'recorded') {
      setDraft();
      onClose();
    } else {
      update({ busy: undefined, uncertain: result === 'unknown' });
    }
  }

  return (
    <div className="work-item-evidence-panel">
      <div className="workflow-section-head">
        <strong>验收证据 ({item.verification_evidences.length})</strong>
        {accepted && canAdd ? (
          <button type="button" className="btn btn-ghost btn-sm" aria-expanded={addingEvidence}
            disabled={locked} onClick={() => setAddingEvidence(!addingEvidence)}>
            {addingEvidence ? '收起表单' : filled ? '继续填写' : '补充证据'}
          </button>
        ) : <span className="muted">
          {item.status === 'cancelled' ? '已取消，不计入进度'
            : !access.evidence ? '只读'
            : !canAdvance ? '请先完成前置验收'
            : !access.review && manual ? '当前角色不能人工验收，请选择证据类型'
            : !access.review ? '提交证据后由验收人确认'
            : !manual ? '添加有效证据后可将工单标记为已验收'
            : '人工验收会记录验收人和时间'}
        </span>}
      </div>
      {item.verification_evidences.length > 0 && (
        <EvidenceList records={item.verification_evidences} people={members} workItem />
      )}
      {!showForm && !item.verification_evidences.length && <span className="muted">暂无验收证据</span>}
      {canAccept && !filled && !uncertain && (
        <button className="btn btn-secondary btn-sm" type="button" disabled={statusSaving || saving}
          onClick={onAccept}>按已有证据通过验收</button>
      )}
      {uncertain ? (
        <div className="work-evidence-check" role="alert">
          <span>提交结果未确认，请先核对记录。</span>
          <button className="btn btn-secondary btn-sm" type="button" disabled={locked}
            onClick={() => void submit(true)}>{busy === 'checking' ? '刷新中…' : '刷新记录'}</button>
        </div>
      ) : showForm && !!changes.length && !locked && (
        <WorkItemChanges {...props} key={JSON.stringify(latest)} changes={changes}
          action={accepted && manual ? '已核对，继续复验' : '已核对，继续填写'}
          onContinue={() => update({ base: latest })} />
      )}
      {showForm && (
        <div className={`evidence-inline-form${manual ? ' manual' : ''}`}>
          <select
            className="select"
            value={kind}
            aria-label="验收方式"
            disabled={readOnly}
            onChange={(e) => update({ kind: e.target.value })}
          >
            {(access.review || manual) && <option disabled={!access.review} value="human_signoff">{accepted ? '人工复验' : '人工验收'}</option>}
            <option value="test_pass">测试通过</option>
            <option value="build_pass">构建通过</option>
            <option value="pr_merged">PR 已合并</option>
            <option value="artifact">关键工件</option>
            <option value="prod_verified">线上验证</option>
          </select>
          {!manual && (
            <input
              className="input"
              value={reference}
              readOnly={readOnly}
              onChange={(e) => update({ reference: e.target.value })}
              aria-label="证据引用"
              placeholder="测试命令、PR 或提交"
            />
          )}
          <input
            className="input"
            value={summary}
            readOnly={readOnly}
            onChange={(e) => update({ summary: e.target.value })}
            aria-label="验收说明"
            placeholder={manual ? '简述你核对的标准和结果' : '验收结果说明'}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!request}
            onClick={() => void submit(false)}
          >
            {manual ? <Check size={12} /> : <Plus size={12} />}
            <span>{busy === 'saving' ? '提交中…' : !manual ? '添加证据' : accepted ? '记录复验' : '确认验收'}</span>
          </button>
        </div>
      )}
      {filled && (showForm || !canAdd || uncertain) && (
        <div className="work-evidence-check">
          {!canAdd && <span className="muted">填写内容已保留</span>}
          <button type="button" className="btn btn-ghost btn-sm" disabled={locked}
            onClick={() => { setDraft(); setAddingEvidence(false); }}>放弃填写</button>
        </div>
      )}
    </div>
  );
}
