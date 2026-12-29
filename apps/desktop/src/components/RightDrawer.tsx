import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DecisionFocus } from '../utils/assignmentState';
import {
  AlertTriangle,
  AtSign,
  Bot,
  Eye,
  EyeOff,
  GitFork,
  LoaderCircle,
  Moon,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Sun,
  Trash2,
  UserPlus,
} from 'lucide-react';
import type {
  BackgroundL0SummaryState,
  Checkpoint,
  ContextStalenessReport,
  DecisionRecord,
  DiscoveredSession,
  DrawerTab,
  ParticipantSummary,
  RoomSnapshotPayload,
  RoomSummary,
  WorkItem,
} from '../types/protocol';
import type { ExecutionFeedbackSeed } from './ExecutionFeedbackDialog';
import {
  Avatar,
  adapterLabel,
  ownerNameForParticipant,
  stableOwnerTone,
} from './Avatar';
import type { DecisionAgent } from '../utils/decisionAgent';
import { suggestAgentMentionName } from '../utils/sessionTree';
import { DecisionAgentSetting } from './DecisionAgentSetting';
import { DrawerContextTab } from './DrawerContextTab';
import { DrawerDecisionsTab } from './DrawerDecisionsTab';
import { DrawerGovernancePanel } from './DrawerGovernancePanel';

interface RightDrawerProps {
  snapshot: RoomSnapshotPayload;
  localBindings: ReadonlyMap<string, DiscoveredSession>;
  currentUserId: string;
  decisionAgent: DecisionAgent;
  tab: DrawerTab;
  decisionFocus: DecisionFocus | null;
  onFocusDecision: (id: string) => void;
  selectedAgentId: string | null;
  stalenessByParticipant: Record<string, ContextStalenessReport>;
  l0SummariesByParticipant: Record<string, BackgroundL0SummaryState>;
  onSelectTab: (tab: DrawerTab) => void;
  onSelectAgent: (agentId: string | null) => void;
  onInviteTeammate: () => void;
  onOpenInviteAgent: () => void;
  onMentionAgent: (agent: ParticipantSummary) => void;
  onUpdateAgentContext: (agent: ParticipantSummary) => void;
  onRetryL0Summary: (agent: ParticipantSummary) => void;
  onCancelL0Summary: (participantId: string) => void;
  onUpdateAgentSettings: (
    agent: ParticipantSummary,
    displayName: string,
    model: string,
    reasoningEffort: string,
  ) => Promise<void>;
  onToggleAgentDormant: (agent: ParticipantSummary) => Promise<void>;
  onResetAgentSession: (agent: ParticipantSummary) => Promise<void>;
  onDetachAgent: (agent: ParticipantSummary) => void;
  onTakeDecision: (decision: DecisionRecord, assignedId?: string) => void;
  onOpenFeedback?: (seed: ExecutionFeedbackSeed) => void;
  deviceId: string;
  projectWorkItems?: WorkItem[];
  onOpenDraftModal: (decision?: DecisionRecord) => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onRefresh: (snapshot: RoomSnapshotPayload) => void;
  onCheckpointSaved: (checkpoint: Checkpoint) => void;
  onRoomGovernanceUpdated: (room: RoomSummary) => RoomSummary | void;
  onRefreshStaleness: () => void;
  onGenerateRoadmapPatch?: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function RightDrawer({
  snapshot,
  localBindings,
  currentUserId,
  decisionAgent,
  tab,
  decisionFocus,
  onFocusDecision,
  selectedAgentId,
  stalenessByParticipant,
  l0SummariesByParticipant,
  onSelectTab,
  onSelectAgent,
  onInviteTeammate,
  onOpenInviteAgent,
  onMentionAgent,
  onUpdateAgentContext,
  onRetryL0Summary,
  onCancelL0Summary,
  onUpdateAgentSettings,
  onToggleAgentDormant,
  onResetAgentSession,
  onDetachAgent,
  onTakeDecision,
  onOpenFeedback,
  deviceId,
  projectWorkItems,
  onOpenDraftModal,
  onDecisionSaved,
  onRefresh,
  onCheckpointSaved,
  onRoomGovernanceUpdated,
  onRefreshStaleness,
  onGenerateRoadmapPatch,
  onToast,
}: RightDrawerProps) {
  const { room, participants, contexts, decisions, checkpoints } = snapshot;
  const humans = participants.filter((p) => p.kind === 'human');
  const { agents } = decisionAgent;
  const isArchived = room.state === 'archived';
  const driUserId = room.dri_user_id ?? room.created_by;
  const contentRef = useRef<HTMLDivElement | null>(null);
  const tabScrollCacheRef = useRef<Map<string, number>>(new Map());
  const activeDrawerKeyRef = useRef(`${room.id}::${tab}`);
  const restoringScrollRef = useRef(false);
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState<string | null>(null);
  const [draftModel, setDraftModel] = useState('');
  const [draftEffort, setDraftEffort] = useState('');
  const [savingAgentId, setSavingAgentId] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);

  useEffect(() => {
    setExpandedAgentId(null);
    setSettingsError(null);
  }, [room.id]);

  useLayoutEffect(() => {
    const nextKey = `${room.id}::${tab}`;
    activeDrawerKeyRef.current = nextKey;
    const targetTop = tabScrollCacheRef.current.get(nextKey) ?? 0;
    const targetId = tab === 'decisions' && decisionFocus ? decisionFocus.id : null;
    const el = contentRef.current;
    if (!el) return;

    restoringScrollRef.current = true;
    el.scrollTop = targetTop;

    const rafId = window.requestAnimationFrame(() => {
      const currentEl = contentRef.current;
      if (currentEl) {
        const card = targetId && document.getElementById(`decision-${targetId}`);
        if (card) {
          const review = decisionFocus?.review && card.querySelector<HTMLElement>('.inline-verify-box');
          const target = review || card;
          target.querySelector<HTMLElement>(review ? 'select' : '.decision-disclosure')?.focus({ preventScroll: true });
          target.scrollIntoView({ block: 'start' });
        } else currentEl.scrollTop = targetTop;
      }
      restoringScrollRef.current = false;
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      restoringScrollRef.current = false;
    };
  }, [room.id, tab, decisionFocus]);

  const handleContentScroll = () => {
    if (restoringScrollRef.current) return;
    const el = contentRef.current;
    if (!el) return;
    tabScrollCacheRef.current.set(activeDrawerKeyRef.current, el.scrollTop);
  };

  const toggleAgentSettings = (agent: ParticipantSummary) => {
    if (agent.owner_user_id !== currentUserId || isArchived) return;
    if (expandedAgentId === agent.id) {
      setExpandedAgentId(null);
      setSettingsError(null);
      return;
    }
    setExpandedAgentId(agent.id);
    setDraftName(null);
    setDraftModel(agent.model ?? '');
    setDraftEffort(agent.reasoning_effort ?? '');
    setSettingsError(null);
  };

  const saveAgentSettings = async (agent: ParticipantSummary) => {
    setSavingAgentId(agent.id);
    setSettingsError(null);
    try {
      await onUpdateAgentSettings(agent, draftName?.trim() ?? agent.display_name, draftModel.trim(), draftEffort);
      setExpandedAgentId(null);
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingAgentId(null);
    }
  };

  const staleCount = Object.values(stalenessByParticipant).filter((r) => r.is_stale).length;

  return (
    <aside className="right-drawer" aria-label="群信息抽屉">
      <div className="drawer-tabs" data-tauri-drag-region>
        <button
          type="button"
          className={`drawer-tab${tab === 'members' ? ' active' : ''}`}
          aria-pressed={tab === 'members'}
          title="成员与会话"
          onClick={() => onSelectTab('members')}
        >
          成员
        </button>
        <button
          type="button"
          className={`drawer-tab${tab === 'context' ? ' active' : ''}`}
          aria-pressed={tab === 'context'}
          title="上下文与检查点"
          onClick={() => onSelectTab('context')}
        >
          上下文 ({contexts.length + checkpoints.length + snapshot.inherited_decisions.length + snapshot.upstream_evidences.length})
          {staleCount > 0 && <span className="tab-stale-dot" title="检测到 L0 代码状态变更" />}
        </button>
        <button
          type="button"
          className={`drawer-tab${tab === 'decisions' ? ' active' : ''}`}
          aria-pressed={tab === 'decisions'}
          title="结论与草案"
          onClick={() => onSelectTab('decisions')}
        >
          结论 ({decisions.length})
        </button>
      </div>

      <div ref={contentRef} className="drawer-content" onScroll={handleContentScroll}>
        {tab === 'members' && (
          <>
            {!isArchived && (
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ flex: 1 }}
                  onClick={onInviteTeammate}
                >
                  <UserPlus size={14} />
                  <span>邀队友</span>
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  style={{ flex: 1 }}
                  onClick={onOpenInviteAgent}
                >
                  <Bot size={14} />
                  <span>接入 Agent</span>
                </button>
              </div>
            )}

            <div>
              <div className="drawer-section-title">群成员 ({humans.length})</div>
              {humans.map((h) => (
                <div key={h.id} className="member-card">
                  <Avatar name={h.display_name} kind="human" size={32} round />
                  <div className="member-info">
                    <div className="member-name-row">
                      <strong title={h.display_name}>{h.display_name}</strong>
                      {h.owner_user_id === currentUserId && <span className="role-tag">你</span>}
                      {h.owner_user_id === driUserId && (
                        <span className="workflow-pill blue">DRI</span>
                      )}
                      <i
                        className={`status-dot${h.status === 'live' ? '' : ' offline'}`}
                        style={{ marginLeft: 'auto' }}
                      />
                    </div>
                    <div className="member-sub">
                      {h.owner_user_id === room.created_by ? '群主' : '成员'}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <div>
              <div className="drawer-section-head">
                <div className="drawer-section-title">Agent 会话 ({agents.length})</div>
                {selectedAgentId !== null && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onSelectAgent(null)}
                  >
                    恢复全部群聊
                  </button>
                )}
              </div>
              {(agents.length > 0 || Boolean(room.project_id)) && (
                <DecisionAgentSetting
                  snapshot={snapshot}
                  choice={decisionAgent}
                  currentUserId={currentUserId}
                  onRoomUpdated={onRoomGovernanceUpdated}
                  onToast={onToast}
                />
              )}
              {agents.map(
                (a) => {
                  const isMine = a.owner_user_id === currentUserId;
                  const isDormant = a.status === 'dormant';
                  const canConfigure = isMine && !isArchived;
                  const isFiltered = selectedAgentId === a.id;
                  const ownerName = ownerNameForParticipant(a, participants);
                  const tone = stableOwnerTone(a.owner_user_id, currentUserId);
                  const isExpanded = expandedAgentId === a.id;
                  const local = isExpanded ? localBindings.get(a.id) : undefined;
                  const originalName = local?.name ? suggestAgentMentionName(local, new Set(
                    participants.filter((p) => p.id !== a.id && p.status !== 'detached')
                      .map((p) => p.display_name.trim().toLowerCase()),
                  )) : null;
                  const displayName = draftName ?? a.display_name;
                  const stale = stalenessByParticipant[a.id]?.is_stale;
                  const bgSummary = l0SummariesByParticipant[a.id];
                  const memberSubText = [adapterLabel(a.adapter_kind) !== a.display_name && adapterLabel(a.adapter_kind), a.role_tag,
                    a.attach_mode === 'fork_new_session' ? '分叉会话' : '沿用会话'].filter(Boolean).join(' · ');
                  const isDirty =
                    displayName.trim() !== a.display_name ||
                    draftModel.trim() !== (a.model ?? '').trim() ||
                    draftEffort !== (a.reasoning_effort ?? '');
                  return (
                    <div
                      key={a.id}
                      className={`member-card${isFiltered ? ' selected-agent-filter' : ''}${isDormant ? ' dormant-member' : ''}`}>
                      <Avatar
                        name={a.display_name}
                        kind="agent"
                        adapterKind={a.adapter_kind}
                        size={32}
                      />
                      <div className="member-info">
                        <div className="member-name-row">
                          <strong title={a.display_name}>{a.display_name}</strong>
                          <span className={`owner-badge ${tone}`} title={`${ownerName}的 Agent`}>
                            {ownerName}
                          </span>
                          {isDormant && <span className="workflow-pill neutral">休眠</span>}
                          {bgSummary?.status === 'running' && (
                            <span
                              className="workflow-pill blue"
                              title="正在后台整理原会话完整 L0，完成后将自动更新"
                            >
                              <LoaderCircle size={10} className="spin" />
                              总结 L0…
                            </span>
                          )}
                          {bgSummary?.status === 'failed' && (
                            <button
                              type="button"
                              className="workflow-pill amber"
                              style={{ border: 'none', cursor: 'pointer' }}
                              title={`后台 L0 总结失败：${bgSummary.error ?? ''}（点击前往上下文栏查看）`}
                              onClick={() => onSelectTab('context')}
                            >
                              <AlertTriangle size={10} />
                              总结失败
                            </button>
                          )}
                          {stale && (
                            <span className="workflow-pill amber" title="代码或原会话已变更，建议刷新 L0">
                              <AlertTriangle size={10} />
                            </span>
                          )}
                          <i
                            className={`status-dot${a.status === 'live' ? '' : ' offline'}`}
                            style={{ marginLeft: 'auto' }}
                            title={a.status}
                          />
                        </div>
                        <div className="member-sub" title={memberSubText}>
                          {memberSubText}
                        </div>
                        <div className="member-actions">
                          <button
                            type="button"
                            className={`btn btn-sm ${isFiltered ? 'btn-filter-active' : 'btn-secondary'}`}
                            onClick={() => onSelectAgent(isFiltered ? null : a.id)}
                          >
                            {isFiltered ? <EyeOff size={12} /> : <Eye size={12} />}
                            <span>{isFiltered ? '取消只看' : '只看 TA'}</span>
                          </button>
                          {!isArchived && (
                            <>
                              {!isDormant && (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => onMentionAgent(a)}
                                >
                                  <AtSign size={12} />
                                  <span>提及</span>
                                </button>
                              )}
                              {canConfigure && (
                                <button type="button" className="btn btn-ghost btn-sm member-config-btn"
                                  aria-label={`${isExpanded ? '收起' : '配置'} ${a.display_name} 会话`}
                                  onClick={() => toggleAgentSettings(a)} aria-expanded={isExpanded}>
                                  <SlidersHorizontal size={12} />
                                  <span>{isExpanded ? '收起' : '配置'}</span>
                                </button>
                              )}
                            </>
                          )}
                        </div>
                        {isMine && isExpanded && !isArchived && (
                          <div className="agent-runtime-settings">
                            <div className="member-actions agent-maintenance">
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => onUpdateAgentContext(a)}
                                title="更新共享摘要 L0"
                              >
                                <RefreshCw size={12} />
                                <span>更新 L0</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => void onToggleAgentDormant(a)}
                                title={
                                  isDormant
                                    ? '唤醒 Agent（恢复参与自动对齐）'
                                    : '设为休眠（移出自动对齐轮询但保留历史归属）'
                                }
                              >
                                {isDormant ? <Sun size={12} /> : <Moon size={12} />}
                                <span>{isDormant ? '唤醒' : '休眠'}</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => void onResetAgentSession(a)}
                                aria-label={`重置 ${a.display_name} 的运行会话`}
                                title="重置运行会话。分叉可能继承原会话历史"
                              >
                                <GitFork size={12} /> 重置
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger-soft btn-sm member-detach-btn"
                                onClick={() => onDetachAgent(a)}
                                aria-label={`移出 ${a.display_name}`}
                                title="移出群聊"
                              >
                                <Trash2 size={13} /> 移出
                              </button>
                            </div>
                            <div className="agent-runtime-settings-title">
                              会话配置
                              {originalName && originalName !== displayName.trim() && (
                                <button type="button" className="btn btn-ghost btn-sm"
                                  title={`使用原会话名称「${originalName}」`}
                                  onClick={() => setDraftName(originalName)}>
                                  使用原名
                                </button>
                              )}
                            </div>
                            <label className="agent-runtime-field">
                              <span>群内名称</span>
                              <input className="input" value={displayName}
                                aria-label={`${a.display_name} 群内名称`}
                                onChange={(event) => setDraftName(event.target.value)} />
                            </label>
                            <label className="agent-runtime-field">
                              <span>模型</span>
                              <input
                                className="input"
                                value={draftModel}
                                onChange={(event) => setDraftModel(event.target.value)}
                                placeholder="跟随原会话"
                                aria-label={`${a.display_name} 模型`}
                              />
                            </label>
                            <label className="agent-runtime-field">
                              <span>思考强度</span>
                              <select
                                className="select"
                                value={draftEffort}
                                onChange={(event) => setDraftEffort(event.target.value)}
                                aria-label={`${a.display_name} 思考强度`}
                              >
                                <option value="">官方默认</option>
                                <option value="low">low</option>
                                <option value="medium">medium</option>
                                <option value="high">high</option>
                              </select>
                            </label>
                            {settingsError && (
                              <div className="agent-runtime-settings-error">{settingsError}</div>
                            )}
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={!isDirty || !displayName.trim() || savingAgentId === a.id}
                              onClick={() => void saveAgentSettings(a)}
                            >
                              <Save size={12} />
                              <span>{savingAgentId === a.id ? '保存中...' : '保存配置'}</span>
                            </button>
                            <div className="agent-runtime-settings-hint">
                              改名仅对本群生效。模型和思考强度留空则沿用默认值。
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                },
              )}
            </div>
            {room.project_id && (
              <DrawerGovernancePanel key={room.id}
                room={room}
                humans={humans}
                currentUserId={currentUserId}
                isArchived={isArchived}
                onRoomUpdated={onRoomGovernanceUpdated}
                onToast={onToast}
              />
            )}
          </>
        )}

        {tab === 'context' && (
          <DrawerContextTab key={room.id}
            snapshot={snapshot}
            currentUserId={currentUserId}
            stalenessByParticipant={stalenessByParticipant}
            l0SummariesByParticipant={l0SummariesByParticipant}
            onUpdateAgentContext={onUpdateAgentContext}
            onRetryL0Summary={onRetryL0Summary}
            onCancelL0Summary={onCancelL0Summary}
            onRefresh={onRefresh}
            onCheckpointSaved={onCheckpointSaved}
            onRefreshStaleness={onRefreshStaleness}
            onToast={onToast}
          />
        )}

        {tab === 'decisions' && (
          <DrawerDecisionsTab key={room.id}
            focus={decisionFocus}
            onFocusDecision={onFocusDecision}
            snapshot={snapshot}
            currentUserId={currentUserId}
            deviceId={deviceId}
            projectWorkItems={projectWorkItems}
            onTakeDecision={onTakeDecision}
            onOpenFeedback={onOpenFeedback}
            onOpenDraftModal={onOpenDraftModal}
            onDecisionSaved={onDecisionSaved}
            onRefresh={onRefresh}
            onGenerateRoadmapPatch={onGenerateRoadmapPatch}
            onToast={onToast}
          />
        )}
      </div>
    </aside>
  );
}
