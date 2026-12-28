import { useEffect, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { DecisionRecord, RoomSnapshotPayload } from '../types/protocol';
import { decisionAgentName } from '../utils/decisionAgent';
import { decisionVerification } from '../utils/decisionVerification';
import { canReview, reviewChoices, type DecisionFocus } from '../utils/assignmentState';
import { EvidenceList } from './EvidenceList';

interface DecisionVerificationProps {
  snapshot: RoomSnapshotPayload;
  decision: DecisionRecord;
  focus: DecisionFocus | null;
  currentUserId: string;
  busyKey: string | null;
  setBusyKey: (key: string | null) => void;
  onClose: () => void;
  onRefresh: (snapshot: RoomSnapshotPayload) => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function DecisionVerification({
  snapshot, decision, currentUserId, focus, busyKey, setBusyKey, onClose, onRefresh, onDecisionSaved, onToast,
}: DecisionVerificationProps) {
  const { room, participants } = snapshot;
  const reviewer = canReview(room, decision, currentUserId);
  const choices = reviewChoices(decision, snapshot.checkpoints);
  const [assignmentId, setAssignmentId] = useState(focus?.assignmentId ?? choices[0]?.task.id ?? '');
  useEffect(() => {
    if (focus?.assignmentId) setAssignmentId(focus.assignmentId);
  }, [focus]);
  const empty = {kind:'human_signoff', passed:reviewer, reference:'', summary:''};
  const [drafts, setDrafts] = useState<Record<string, typeof empty>>({});
  const {kind, passed, reference, summary} = drafts[assignmentId] ?? empty;
  const update = (change: Partial<typeof empty>) => setDrafts((old) => ({
    ...old, [assignmentId]: {...(old[assignmentId] ?? empty), ...change},
  }));
  const selection = choices.find((choice) => choice.task.id === assignmentId);
  const blocked = passed && reviewer && selection?.blocker;
  function assignee({ task }: typeof choices[number]) {
    const agent = task.participant_id && participants.find((p) => p.id === task.participant_id);
    if (agent) return decisionAgentName(agent, participants, true);
    const owner = participants.find((p) => p.kind === 'human' && p.owner_user_id === task.owner_user_id);
    return owner?.display_name ?? (task.owner_user_id ? '原成员' : '待分配');
  }
  const [reviewedCount, setReviewedCount] = useState(decision.evidences.length);
  const [error, setError] = useState('');
  const { readOnly, updates, incomplete, request } = decisionVerification(
    decision,
    room.state === 'archived',
    currentUserId,
    { reviewedCount, kind, passed: passed && reviewer, reference, summary, assignmentId: assignmentId || undefined },
  );
  const saving = busyKey === `verify:${decision.id}`;
  const refreshing = busyKey === `refresh:${decision.id}`;
  const locked = !!busyKey || !!readOnly;

  async function refresh() {
    if (locked) return;
    setBusyKey(`refresh:${decision.id}`);
    try {
      const latest = await veonClient.getRoomSnapshot(room.id);
      onRefresh(latest);
      setError('');
    } catch {
      setError('刷新失败，已保留填写内容。请检查连接后重试。');
    } finally {
      setBusyKey(null);
    }
  }

  async function verify() {
    if (locked || error || blocked || !request) return;
    setBusyKey(`verify:${decision.id}`);
    try {
      const updated = await veonClient.verifyDecision(room.id, decision.id, request);
      onDecisionSaved(updated);
      onClose();
      onToast(passed && reviewer ? 'success' : 'info', passed && reviewer
        ? updated.verification_status === 'verified' ? '已通过全部验收' : '已验收此分工'
        : '已记录问题');
    } catch {
      setError('未确认提交结果，请先刷新核对，避免重复记录。');
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <section className="inline-verify-box" aria-label="决策验收">
      <strong>{reviewer ? '验收' : '报告问题'}{selection ? ' · ' + assignee(selection) : ' · 决策'}</strong>
      {choices.length > 1 && (
        <select className="select" aria-label="验收分工范围" value={assignmentId} disabled={locked}
          title={selection?.task.title || selection?.task.expected_output}
          onChange={(e) => setAssignmentId(e.target.value)}>
          {choices.map((item) => (
            <option key={item.task.id} value={item.task.id}>
              {item.label} · {item.task.title || item.task.expected_output}
              {choices.some((other) => other !== item && (other.task.title || other.task.expected_output) ===
                (item.task.title || item.task.expected_output)) && ' · ' + assignee(item)}
            </option>
          ))}
        </select>
      )}
      {choices.length === 1 && selection && <span>{selection.task.title || selection.task.expected_output}</span>}
      {selection?.task.title && selection.task.expected_output && <span>交付 · {selection.task.expected_output}</span>}
      {selection?.task.boundary && <span>边界 · {selection.task.boundary}</span>}
      {selection?.evidence && <EvidenceList records={[selection.evidence]} people={participants} />}
      {blocked && <span role="alert">请先解除阻塞 · {blocked.title}</span>}
      <div className="verify-controls">
        <select className="select" aria-label="验收方式" value={kind} disabled={locked}
          onChange={(e) => update({kind:e.target.value})}>
          <option value="human_signoff">人工验收</option>
          <option value="test">测试记录</option>
          <option value="build">构建记录</option>
          <option value="pr">合并请求</option>
          <option value="artifact">交付物</option>
        </select>
        <select className="select" aria-label="验收结果" value={passed && reviewer ? 'verified' : 'failed'} disabled={locked || !reviewer}
          onChange={(e) => update({passed:e.target.value === 'verified'})}>
          {reviewer && <option value="verified">验收通过</option>}
          <option value="failed">{reviewer ? '验收失败' : '报告问题'}</option>
        </select>
      </div>
      {kind !== 'human_signoff' && (
        <input className="input" value={reference} readOnly={locked} onChange={(e) => update({reference:e.target.value})}
          placeholder="链接、命令或提交号" aria-label="证据引用" />
      )}
      <textarea className="textarea" rows={2} readOnly={locked} value={summary} onChange={(e) => update({summary:e.target.value})}
        aria-label="验收说明" placeholder={passed && reviewer ? '说明通过了哪些验收标准' : '记录未通过的原因'} />
      {readOnly ? <span role="status">{readOnly}</span> : error || incomplete ? (
        <div role="alert">
          {error || '验收记录不完整，请刷新核对。'}
          <button type="button" className="btn btn-ghost btn-sm" disabled={locked} onClick={() => void refresh()}>
            {refreshing ? '刷新中…' : '刷新记录'}
          </button>
        </div>
      ) : !saving && updates.length > 0 ? (
        <details className="draft-updates" key={updates.length}>
          <summary><span aria-live="polite">新增 {updates.length} 条验收记录 · 请核对</span></summary>
          <div className="draft-update-list" tabIndex={0} role="region" aria-label="新增验收记录">
            <EvidenceList records={updates} people={participants} assignments={decision.agent_actions} />
          </div>
          <button type="button" className="btn btn-secondary btn-sm" disabled={locked}
            onClick={() => setReviewedCount(decision.evidences.length)}>
            已核对，继续复验
          </button>
        </details>
      ) : room.work_item_id && <span>这里只记录决策结果，工单需单独验收。</span>}
      <div className="decision-action-row">
        <button type="button" className="btn btn-ghost btn-sm" disabled={!!busyKey} onClick={onClose}>
          {readOnly ? '关闭' : Object.values(drafts).some((d) => d.summary.trim() || d.reference.trim()) ? '放弃填写' : '取消'}
        </button>
        {!readOnly && (
          <button type="button" className="btn btn-primary btn-sm" disabled={locked || !!error || !!blocked || !request}
            onClick={() => void verify()}>
            {saving ? '提交中…' : !reviewer ? '报告问题' : selection ? selection.verified ? '记录复验结果' : '记录验收结果' : reviewedCount ? '记录复验结果' : '记录验收结果'}
          </button>
        )}
      </div>
    </section>
  );
}
