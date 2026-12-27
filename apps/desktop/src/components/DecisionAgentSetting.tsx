import { useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { RoomSnapshotPayload, RoomSummary } from '../types/protocol';
import { decisionAgentName, type DecisionAgent } from '../utils/decisionAgent';
import { ownerNameForParticipant } from './Avatar';

interface DecisionAgentSettingProps {
  snapshot: RoomSnapshotPayload;
  choice: DecisionAgent;
  currentUserId: string;
  onRoomUpdated: (room: RoomSummary) => RoomSummary | void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function DecisionAgentSetting({
  snapshot: { room, participants }, choice, currentUserId, onRoomUpdated, onToast,
}: DecisionAgentSettingProps) {
  const [pending, setPending] = useState<string | null>(null);
  const { agents, selected, pinnedId, reason } = choice;
  const canEdit = room.state !== 'archived' &&
    (room.created_by === currentUserId || room.dri_user_id === currentUserId);
  const save = async (id: string) => {
    if (!canEdit || pending !== null || id === pinnedId) return;
    setPending(id);
    const before = room.governance_policy.decision_agent_id;
    try {
      const saved = await veonClient.updateRoomGovernance(room.id, {
        expected_decision_agent: before ? { participant: before } : 'auto',
        decision_agent: id ? { participant: id } : 'auto',
      });
      const current = onRoomUpdated(saved) ?? saved;
      if (current.governance_policy.decision_agent_id !== (id || null)) {
        onToast('info', '决策 Agent 已变化，请核对当前选择。');
        return;
      }
      onToast('success', id ? '已更新本群决策 Agent' : '已恢复按入群顺序自动选择');
    } catch {
      try {
        const latest = await veonClient.getRoomSnapshot(room.id);
        const current = onRoomUpdated(latest.room) ?? latest.room;
        const selected = current.governance_policy.decision_agent_id;
        if (selected === (id || null)) onToast('success', '已核对，决策 Agent 设置已生效');
        else if (selected !== before) onToast('info', '他人已更换决策 Agent，已显示最新选择。');
        else onToast('error', '未能更换决策 Agent，已保留原设置。');
      } catch {
        onToast('error', '未确认决策 Agent 的保存结果，请重新打开群聊核对。');
      }
    } finally {
      setPending(null);
    }
  };

  const help = room.state === 'archived' ? '群聊已归档'
    : canEdit ? '自动选择首位入群且仍在群内的 Agent，仅用于提炼草案。'
    : '仅群主或 DRI 可修改决策 Agent';
  const title = selected ? `${decisionAgentName(selected, participants)} · ${help}` : help;
  return (
    <div className="decision-agent-setting" title={title}>
      <label className="agent-runtime-field">
        <span>决策 Agent</span>
        <select className="select" value={pending ?? pinnedId}
          aria-describedby={reason && agents.length ? 'decision-agent-hint' : undefined}
          disabled={!canEdit || pending !== null || !agents.length}
          onChange={(e) => void save(e.target.value)}>
          <option value="" title="自动选择首位入群的 Agent">{agents.length
            ? `自动 · ${decisionAgentName(agents[0], participants)}`
            : '暂无 Agent · 本地规则'}</option>
          {agents.map((agent) => {
            const name = decisionAgentName(agent, participants);
            const owner = agent.owner_user_id === currentUserId ? '你' : ownerNameForParticipant(agent, participants);
            const status = agent.status === 'dormant' ? '休眠' : agent.status === 'offline' ? '离线' : '';
            return (
              <option key={agent.id} value={agent.id}>
                {[name, name === agent.display_name && owner, status].filter(Boolean).join(' · ')}
              </option>
            );
          })}
        </select>
      </label>
      <div role="status" id="decision-agent-hint">
        {pending !== null ? '正在保存…' : selected && reason ? `${reason}，将使用本地规则。` : null}
      </div>
    </div>
  );
}
