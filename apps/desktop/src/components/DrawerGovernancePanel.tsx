import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Shield, Trash2 } from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type {
  CodeownerRule,
  ParticipantSummary,
  RoomSummary,
} from '../types/protocol';

interface DrawerGovernancePanelProps {
  room: RoomSummary;
  humans: ParticipantSummary[];
  currentUserId: string;
  isArchived: boolean;
  onRoomUpdated: (room: RoomSummary) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function DrawerGovernancePanel({
  room,
  humans,
  currentUserId,
  isArchived,
  onRoomUpdated,
  onToast,
}: DrawerGovernancePanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [driUserId, setDriUserId] = useState(room.dri_user_id ?? room.created_by);
  const [delegateUserId, setDelegateUserId] = useState(
    room.governance_policy.delegate_user_id ?? '',
  );
  const [requiredReviewers, setRequiredReviewers] = useState<string[]>(
    room.governance_policy.required_reviewer_user_ids,
  );
  const [emergencyUsers, setEmergencyUsers] = useState<string[]>(
    room.governance_policy.emergency_override_user_ids,
  );
  const [timeoutMinutes, setTimeoutMinutes] = useState(
    room.governance_policy.escalation_timeout_minutes
      ? String(room.governance_policy.escalation_timeout_minutes)
      : '',
  );
  const [codeownerRules, setCodeownerRules] = useState<CodeownerRule[]>(
    room.governance_policy.codeowner_rules,
  );
  const [newPrefix, setNewPrefix] = useState('');
  const [newOwnerUid, setNewOwnerUid] = useState(humans[0]?.owner_user_id ?? '');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDriUserId(room.dri_user_id ?? room.created_by);
    setDelegateUserId(room.governance_policy.delegate_user_id ?? '');
    setRequiredReviewers(room.governance_policy.required_reviewer_user_ids);
    setEmergencyUsers(room.governance_policy.emergency_override_user_ids);
    setTimeoutMinutes(
      room.governance_policy.escalation_timeout_minutes
        ? String(room.governance_policy.escalation_timeout_minutes)
        : '',
    );
    setCodeownerRules(room.governance_policy.codeowner_rules);
  }, [room]);

  const activeDri = room.dri_user_id ?? room.created_by;
  const canEdit =
    !isArchived && (currentUserId === activeDri || currentUserId === room.created_by);
  const userName = (uid: string) =>
    humans.find((h) => h.owner_user_id === uid)?.display_name ?? uid.slice(0, 8);

  const handleSave = async () => {
    setSaving(true);
    try {
      const parsedTimeout = Number.parseInt(timeoutMinutes.trim(), 10);
      const updated = await veonClient.updateRoomGovernance(room.id, {
        dri_user_id: driUserId || undefined,
        governance_policy: {
          ...room.governance_policy,
          delegate_user_id: delegateUserId || null,
          required_reviewer_user_ids: requiredReviewers,
          codeowner_rules: codeownerRules,
          escalation_timeout_minutes:
            Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : null,
          emergency_override_user_ids: emergencyUsers,
        },
      });
      onRoomUpdated(updated);
      setExpanded(false);
      onToast('success', '已更新群治理与 DRI 规则');
    } catch (err) {
      onToast('error', `更新治理规则失败：${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const addCodeowner = () => {
    const prefix = newPrefix.trim();
    if (!prefix || !newOwnerUid) return;
    setCodeownerRules((prev) => [
      ...prev,
      { path_prefix: prefix, required_reviewer_user_ids: [newOwnerUid] },
    ]);
    setNewPrefix('');
  };

  return (
    <div className="drawer-card governance-card">
      <div className="workflow-section-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <Shield size={13} style={{ color: 'var(--accent-primary)', flex: 'none' }} />
          <strong style={{ fontSize: 12.5 }}>决策治理 · DRI {userName(activeDri)}</strong>
        </div>
        {canEdit && (
          <button
            type="button"
            className="drawer-inline-toggle"
            style={{ margin: 0 }}
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>{expanded ? '收起' : '配置'}</span>
          </button>
        )}
      </div>

      <div className="governance-summary-pills">
        {humans.length <= 1 ? (
          <span className="workflow-pill green">单人快捷模式（免会签）</span>
        ) : (
          <span className="workflow-pill neutral">
            多人协作 · {requiredReviewers.length} 名默认会签人
          </span>
        )}
        {room.governance_policy.codeowner_rules.length > 0 && (
          <span className="workflow-pill neutral">
            {room.governance_policy.codeowner_rules.length} 条 Codeowners
          </span>
        )}
        {room.governance_policy.escalation_timeout_minutes && (
          <span className="workflow-pill amber">
            超时升级 {room.governance_policy.escalation_timeout_minutes}m
          </span>
        )}
      </div>

      {expanded && canEdit && (
        <div className="governance-editor">
          <label className="agent-runtime-field">
            <span>拍板人 (DRI)</span>
            <select
              className="select"
              value={driUserId}
              onChange={(e) => setDriUserId(e.target.value)}
            >
              {humans.map((h) => (
                <option key={h.owner_user_id} value={h.owner_user_id}>
                  {h.display_name}
                </option>
              ))}
            </select>
          </label>

          <label className="agent-runtime-field">
            <span>代理 DRI</span>
            <select
              className="select"
              value={delegateUserId}
              onChange={(e) => setDelegateUserId(e.target.value)}
            >
              <option value="">无代理</option>
              {humans.map((h) => (
                <option key={h.owner_user_id} value={h.owner_user_id}>
                  {h.display_name}
                </option>
              ))}
            </select>
          </label>

          <label className="agent-runtime-field">
            <span>会签超时升级阈值（分钟，留空不启用）</span>
            <input
              type="number"
              min={5}
              className="input"
              value={timeoutMinutes}
              onChange={(e) => setTimeoutMinutes(e.target.value)}
              placeholder="例如 240"
            />
          </label>

          {humans.length > 1 && (
            <>
              <div className="agent-runtime-field">
                <span>默认必审会签人</span>
                <div className="file-toggle-grid">
                  {humans.map((h) => {
                    const on = requiredReviewers.includes(h.owner_user_id);
                    return (
                      <button
                        key={h.owner_user_id}
                        type="button"
                        className={`file-toggle${on ? ' selected' : ''}`}
                        onClick={() =>
                          setRequiredReviewers((prev) =>
                            on
                              ? prev.filter((id) => id !== h.owner_user_id)
                              : [...prev, h.owner_user_id],
                          )
                        }
                      >
                        {h.display_name}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="agent-runtime-field">
                <span>紧急变更覆盖授权成员</span>
                <div className="file-toggle-grid">
                  {humans.map((h) => {
                    const on = emergencyUsers.includes(h.owner_user_id);
                    return (
                      <button
                        key={h.owner_user_id}
                        type="button"
                        className={`file-toggle${on ? ' selected' : ''}`}
                        onClick={() =>
                          setEmergencyUsers((prev) =>
                            on
                              ? prev.filter((id) => id !== h.owner_user_id)
                              : [...prev, h.owner_user_id],
                          )
                        }
                      >
                        {h.display_name}
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          <div className="agent-runtime-field">
            <span>Codeowners 路径规则</span>
            {codeownerRules.map((rule, idx) => (
              <div key={idx} className="codeowner-rule-row">
                <code>{rule.path_prefix}</code>
                <span>→ {rule.required_reviewer_user_ids.map(userName).join('、')}</span>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setCodeownerRules((prev) => prev.filter((_, i) => i !== idx))}
                  aria-label="删除规则"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
            <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
              <input
                className="input"
                value={newPrefix}
                onChange={(e) => setNewPrefix(e.target.value)}
                placeholder="路径前缀如 crates/veon-server"
              />
              <select
                className="select"
                style={{ width: 96, flex: 'none' }}
                value={newOwnerUid}
                onChange={(e) => setNewOwnerUid(e.target.value)}
              >
                {humans.map((h) => (
                  <option key={h.owner_user_id} value={h.owner_user_id}>
                    {h.display_name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={addCodeowner}
                disabled={!newPrefix.trim()}
              >
                <Plus size={12} />
              </button>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? '保存中…' : '保存治理规则'}
          </button>
        </div>
      )}
    </div>
  );
}
