import { useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Shield, Trash2 } from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type { ParticipantSummary, RoomGovernancePolicy, RoomSummary } from '../types/protocol';
import { addPathOwner, normalizedPrefix, reconcileRules, ruleDraft, ruleReview, type RuleDraft } from '../utils/governance';
import { useRoomRuleEdit } from './RoomRuleEdits';

interface DrawerGovernancePanelProps {
  room: RoomSummary;
  humans: ParticipantSummary[];
  currentUserId: string;
  isArchived: boolean;
  onRoomUpdated: (room: RoomSummary) => RoomSummary | void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

interface ReviewersProps {
  label: string;
  humans: ParticipantSummary[];
  selected: string[];
  onChange: (members: string[]) => void;
}

function Reviewers({ label, humans, selected, onChange }: ReviewersProps) {
  return (
    <div role="group" aria-label={label}>
      <span>{label}</span>
      <div className="file-toggle-grid">
        {humans.map(({ owner_user_id: id, display_name }) => {
          const on = selected.includes(id);
          return (
            <button key={id} type="button" aria-pressed={on} className={`file-toggle${on ? ' selected' : ''}`}
              onClick={() => onChange(on ? selected.filter((item) => item !== id) : [...selected, id])}>
              {display_name}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function DrawerGovernancePanel({
  room, humans, currentUserId, isArchived, onRoomUpdated, onToast,
}: DrawerGovernancePanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [edit, setEdit] = useRoomRuleEdit(room.id);
  const saved = room.governance_policy;
  const activeDri = room.dri_user_id ?? room.created_by;
  const canEdit = !isArchived && (currentUserId === activeDri || currentUserId === room.created_by);
  const userName = (uid: string) => humans.find((h) => h.owner_user_id === uid)?.display_name ?? '原成员';
  const draft = edit && ruleReview(room, edit.draft).changed
    ? edit.draft : { ...ruleDraft(room), owner: edit?.draft.owner ?? '' };
  const { policy, prefix } = draft;
  const { stale, applied, changed, issue, request } = ruleReview(room, draft);
  const merge = stale && !edit?.busy ? reconcileRules(room, draft) : undefined;
  const busy = edit?.busy;
  const owner = draft.owner || humans[0]?.owner_user_id || '';
  const nextRules = addPathOwner(policy.codeowner_rules, prefix, owner);
  const duplicate = normalizedPrefix(prefix) && nextRules === policy.codeowner_rules;
  const options = humans.map((h) =>
    <option key={h.owner_user_id} value={h.owner_user_id}>{h.display_name}</option>);

  function update(patch: Partial<RuleDraft>) {
    const next = { ...draft, ...patch };
    setEdit(ruleReview(room, next).changed || next.owner ? { draft: next, error: edit?.error } : undefined);
  }

  function updatePolicy(patch: Partial<RoomGovernancePolicy>) {
    update({ policy: { ...policy, ...patch } });
  }

  function addRule() {
    if (nextRules === policy.codeowner_rules) return;
    update({ policy: { ...policy, codeowner_rules: nextRules }, prefix: '' });
  }

  function finish() {
    setEdit();
    setExpanded(false);
    onToast('success', '已保存决策规则');
  }

  async function refresh() {
    if (busy) return;
    setEdit({ draft, busy: 'refreshing' });
    try {
      const latest = await veonClient.getRoomSnapshot(room.id);
      const current = onRoomUpdated(latest.room) ?? latest.room;
      if (ruleReview(current, draft).applied) finish();
      else setEdit({ draft });
    } catch {
      setEdit({ draft, error: '刷新失败，已保留编辑。' });
    }
  }

  async function save() {
    if (!canEdit || busy || !request || edit?.error) return;
    setEdit({ draft, busy: 'saving' });
    try {
      const updated = await veonClient.updateRoomGovernance(room.id, request);
      const current = onRoomUpdated(updated) ?? updated;
      if (!ruleReview(current, draft).applied) {
        setEdit({ draft, error: '服务端未应用这次修改。' });
        return;
      }
      finish();
    } catch {
      setEdit({ draft, error: '未确认保存结果，已保留编辑。' });
    }
  }

  return (
    <section className="drawer-card governance-card" aria-label="决策规则">
      <div className="workflow-section-head">
        <strong><Shield size={13} />决策规则 · {userName(activeDri)} 拍板</strong>
        {canEdit && (
          <button type="button" className="drawer-inline-toggle" aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}>
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            {expanded ? '收起' : changed ? '继续编辑' : '配置'}
          </button>
        )}
      </div>
      <div className="governance-summary-pills">
        {humans.length <= 1 ? <span className="workflow-pill green">单人免会签</span> : (
          <span className="workflow-pill neutral">
            {saved.required_reviewer_user_ids.length ? `默认 ${saved.required_reviewer_user_ids.length} 人会签` : '按需会签'}
          </span>
        )}
        {saved.delegate_user_id && <span className="workflow-pill neutral">{userName(saved.delegate_user_id)} 代理</span>}
        {saved.codeowner_rules.length > 0 && <span className="workflow-pill neutral">路径 {saved.codeowner_rules.length}</span>}
        {saved.escalation_timeout_minutes && (
          <span className="workflow-pill neutral">{saved.escalation_timeout_minutes} 分钟提醒</span>
        )}
        {changed && canEdit && !expanded && <span className="workflow-pill amber">
          {busy ? '处理中' : stale ? '需核对' : applied ? '已生效' : '未保存'}
        </span>}
      </div>

      {expanded && canEdit && (
        <div className="governance-editor">
          <fieldset disabled={!!busy || stale}>
            <label className="agent-runtime-field">
              <span>拍板人</span>
              <select className="select" value={draft.dri} onChange={(e) => update({ dri: e.target.value })}>
                {options}
              </select>
            </label>
            {humans.length > 1 && (
              <>
                <label className="agent-runtime-field">
                  <span>代理人</span>
                  <select className="select" value={policy.delegate_user_id ?? ''}
                    onChange={(e) => updatePolicy({ delegate_user_id: e.target.value || null })}>
                    <option value="">无代理</option>
                    {options}
                  </select>
                </label>
                <Reviewers label="默认会签人" humans={humans} selected={policy.required_reviewer_user_ids}
                  onChange={(ids) => updatePolicy({ required_reviewer_user_ids: ids })} />
              </>
            )}
            <details>
              <summary>会签提醒、路径与紧急授权</summary>
              <label className="agent-runtime-field">
                <span>提醒时间</span>
                <input className="input" inputMode="numeric" value={draft.timeout} aria-label="会签提醒分钟数"
                  onChange={(e) => update({ timeout: e.target.value })} placeholder="分钟，留空关闭" />
              </label>
              <div className="governance-paths">
                <span>按文件路径会签</span>
                {policy.codeowner_rules.map((rule, idx) => (
                  <div key={idx} className="codeowner-rule-row">
                    <code>{rule.path_prefix}</code>
                    <span>→ {rule.required_reviewer_user_ids.map(userName).join('、')}</span>
                    <button type="button" className="icon-btn" title="移除路径规则"
                      aria-label={`移除路径规则 ${rule.path_prefix}`}
                      onClick={() => updatePolicy({ codeowner_rules: policy.codeowner_rules.filter((_, i) => i !== idx) })}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
                <div className="governance-path-input">
                  <input className="input" value={prefix} aria-label="路径前缀" placeholder="如 apps/desktop/"
                    onChange={(e) => update({ prefix: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        addRule();
                      }
                    }} />
                  <select className="select" aria-label="路径会签人" value={owner}
                    onChange={(e) => update({ owner: e.target.value })}>
                    {options}
                  </select>
                  <button type="button" className="btn btn-secondary btn-sm" title="添加路径规则"
                    aria-label="添加路径规则" onClick={addRule} disabled={nextRules === policy.codeowner_rules}>
                    <Plus size={14} />
                  </button>
                </div>
              </div>
              {humans.length > 1 && (
                <Reviewers label="可紧急跳过会签的成员" humans={humans} selected={policy.emergency_override_user_ids}
                  onChange={(ids) => updatePolicy({ emergency_override_user_ids: ids })} />
              )}
            </details>
          </fieldset>

          {busy ? <span role="status">{busy === 'saving' ? '正在保存…' : '正在刷新…'}</span>
            : merge ? <span role="alert">他人已更新群规则。{merge.conflicts.length
              ? `双方都修改了${merge.conflicts.join('、')}，继续编辑会保留你的选择。`
              : '可将你的改动带入新版。'}核对后再保存。</span>
            : changed && applied ? <span role="status">相同设置已生效，无需重复保存。</span>
            : edit?.error ? <span role="alert">{edit.error}</span>
            : issue && <span role="alert">{duplicate ? '该路径已指定此人，请清空输入或更换成员。' : issue}</span>}
          <div className="governance-actions">
            {merge ? (
              <>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEdit()}>放弃修改</button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEdit({ draft: merge.next })}>
                  在新版上继续编辑
                </button>
              </>
            ) : changed && applied ? (
              <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={() => setEdit()}>
                使用已保存设置
              </button>
            ) : (
              <>
                <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy}
                  onClick={() => { setEdit(); setExpanded(false); }}>{changed ? '放弃修改' : '取消'}</button>
                {edit?.error || busy === 'refreshing' ? (
                  <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy}
                    onClick={() => void refresh()}>刷新规则</button>
                ) : (
                  <button type="button" className="btn btn-primary btn-sm" disabled={!!busy || !request}
                    onClick={() => void save()}>保存规则</button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
