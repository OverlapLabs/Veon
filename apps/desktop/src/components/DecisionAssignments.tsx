import { Plus, Trash2 } from 'lucide-react';
import type { AgentActionItem, ParticipantSummary } from '../types/protocol';
import { decisionAgentName } from '../utils/decisionAgent';
import { draftAssignee } from '../utils/draftEdits';

interface Props {
  projectLinked: boolean;
  currentUserId: string;
  actions: AgentActionItem[];
  participants: ParticipantSummary[];
  targets: ParticipantSummary[];
  invited: string[];
  reset: boolean;
  onChange: (actions: AgentActionItem[]) => void;
  onInvite: (ids: string[]) => void;
  inferred: boolean;
}

export function DecisionAssignments({ projectLinked, currentUserId, actions, participants, targets, invited, reset, onChange, onInvite, inferred }: Props) {
  const humans = participants.filter((p) => p.kind === 'human' && p.status !== 'detached');
  const self = humans.find((p) => p.owner_user_id === currentUserId);
  const agents = participants.filter((p) => p.kind === 'agent' && ['live', 'offline'].includes(p.status));
  const update = (index: number, patch: Partial<AgentActionItem>) =>
    onChange(actions.map((a, i) => i === index ? { ...a, ...patch } : a));

  return (
    <section className="draft-assignments">
      <div className="workflow-section-head">
        <span>分工{actions.length ? ` · ${actions.length}` : '（可选）'}
          {inferred && actions.length > 0 && <span className="inferred-dot">请核对</span>}
        </span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onChange([...actions, {
          id: crypto.randomUUID(),
          participant_id: null,
          owner_user_id: null,
          title: '',
          target_modules: [],
          expected_output: '',
          boundary: null,
          track_in_roadmap: projectLinked,
        }])}>
          <Plus size={13} />添加分工
        </button>
      </div>
      {actions.map((a, i) => {
        const assignee = draftAssignee(a, participants);
        const invalid = !assignee && Boolean(a.participant_id || a.owner_user_id);
        const terms = [a.boundary, a.expected_output, a.target_modules.filter((v) => v.trim()).join('、')]
          .map((value) => value?.trim()).filter(Boolean).join(' · ');
        return (
          <div className="workflow-action-card" key={a.id ?? i}>
            <div className="draft-assignee">
              <select className="select" aria-label={`分工 ${i + 1} 负责人`}
                value={assignee?.id ?? (invalid ? 'unavailable' : '')}
                onChange={(e) => {
                  const p = participants.find((p) => p.id === e.target.value);
                  update(i, { participant_id: p?.kind === 'agent' ? p.id : null, owner_user_id: p?.owner_user_id ?? null });
                }}>
                <option value="">待分配</option>
                {invalid && <option disabled value="unavailable">需重新指定</option>}
                {self && <option value={self.id}>我本人 · {self.display_name}</option>}
                {humans.some((p) => p !== self) && <optgroup label="分给成员">
                  {humans.filter((p) => p !== self).map((p) => <option key={p.id} value={p.id}>{p.display_name}</option>)}
                </optgroup>}
                {agents.length > 0 && <optgroup label="指定 Agent">
                  {agents.map((p) => <option key={p.id} value={p.id}>
                    {decisionAgentName(p, participants, true)}{p.status === 'offline' && '（离线）'}
                  </option>)}
                </optgroup>}
              </select>
              <input className="input" value={a.title} aria-label={`分工 ${i + 1} 任务`}
                placeholder="要做什么" onChange={(e) => update(i, { title: e.target.value })} />
              <button type="button" className="icon-btn" title="移除分工" aria-label={`移除分工 ${i + 1}`}
                onClick={() => onChange(actions.filter((_, idx) => idx !== i))}>
                <Trash2 size={14} />
              </button>
            </div>
            {invalid && <span className="field-hint">原负责人不可用，请重新指定或改为待分配。</span>}
            <details className="assignment-terms">
              <summary>
                交付与范围{projectLinked && a.track_in_roadmap === false && ' · 不建工单'}
                {terms && <span title={terms}> · {terms}</span>}
              </summary>
              <div className="assignment-fields">
                <div className="field-row">
                  <input className="input" value={a.target_modules.join('，')} aria-label={`分工 ${i + 1} 负责模块`}
                    placeholder="负责模块，用逗号分隔"
                    onChange={(e) => update(i, { target_modules: e.target.value.split(/[,，]/) })} />
                  <input className="input" value={a.expected_output} aria-label={`分工 ${i + 1} 预期产出`}
                    placeholder="预期产出" onChange={(e) => update(i, { expected_output: e.target.value })} />
                </div>
                <input className="input" value={a.boundary ?? ''} aria-label={`分工 ${i + 1} 改动边界`}
                  placeholder="改动边界，例如仅修改服务端接口"
                  onChange={(e) => update(i, { boundary: e.target.value || null })} />
                {projectLinked && <label>
                  <input type="checkbox" checked={a.track_in_roadmap !== false}
                    onChange={(e) => update(i, { track_in_roadmap: e.target.checked })} />
                  生成路线图时，为这项分工建议创建工单
                </label>}
              </div>
            </details>
          </div>
        );
      })}
      {targets.length > 0 && (
        <div className="draft-invites">
          <span>邀请接收分工</span>
          {reset && <span className="field-hint" role="status">分工已变更，已清空邀请。需要交接时请重新勾选。</span>}
          <span className="field-hint">不勾选也会通知负责人。勾选后，受信任的设备会尝试自动接收。</span>
          <div>
            {targets.map((p) => (
              <label key={p.id}>
                <input type="checkbox" checked={invited.includes(p.id)} onChange={(e) =>
                  onInvite(e.target.checked ? [...invited, p.id] : invited.filter((id) => id !== p.id))} />
                {decisionAgentName(p, participants, true)}{p.status === 'offline' && '（离线）'} · {actions.filter((a) =>
                  a.participant_id === p.id && (a.title.trim() || a.expected_output.trim())).length} 项
              </label>
            ))}
          </div>
          {invited.length > 0 && <span className="field-hint">仅确认时发送，保存草案不保留勾选。</span>}
        </div>
      )}
    </section>
  );
}
