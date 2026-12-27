import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  AtSign,
  Bot,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  GitFork,
  Moon,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Sun,
  Trash2,
  UserPlus,
} from 'lucide-react';
import type {
  Checkpoint,
  ContextStalenessReport,
  DecisionRecord,
  DrawerTab,
  ParticipantSummary,
  RoomSnapshotPayload,
  RoomSummary,
} from '../types/protocol';
import {
  Avatar,
  adapterLabel,
  ownerNameForParticipant,
  stableOwnerTone,
} from './Avatar';
import { DrawerContextTab } from './DrawerContextTab';
import { DrawerDecisionsTab } from './DrawerDecisionsTab';
import { DrawerGovernancePanel } from './DrawerGovernancePanel';

interface RightDrawerProps {
  snapshot: RoomSnapshotPayload;
  currentUserId: string;
  tab: DrawerTab;
  decisionFocus: { id: string } | null;
  selectedAgentId: string | null;
  stalenessByParticipant: Record<string, ContextStalenessReport>;
  onSelectTab: (tab: DrawerTab) => void;
  onSelectAgent: (agentId: string | null) => void;
  onInviteTeammate: () => void;
  onOpenInviteAgent: () => void;
  onMentionAgent: (agent: ParticipantSummary) => void;
  onUpdateAgentContext: (agent: ParticipantSummary) => void;
  onUpdateAgentSettings: (
    agent: ParticipantSummary,
    model: string,
    reasoningEffort: string,
  ) => Promise<void>;
  onToggleAgentDormant: (agent: ParticipantSummary) => Promise<void>;
  onResetAgentSession: (agent: ParticipantSummary) => Promise<void>;
  onDetachAgent: (agent: ParticipantSummary) => void;
  onCopyHandoff: (decision: DecisionRecord) => void;
  onOpenDraftModal: (decision?: DecisionRecord) => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onCheckpointSaved: (checkpoint: Checkpoint) => void;
  onRoomGovernanceUpdated: (room: RoomSummary) => void;
  onRefreshStaleness: () => void;
  onGenerateRoadmapPatch?: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function RightDrawer({
  snapshot,
  currentUserId,
  tab,
  decisionFocus,
  selectedAgentId,
  stalenessByParticipant,
  onSelectTab,
  onSelectAgent,
  onInviteTeammate,
  onOpenInviteAgent,
  onMentionAgent,
  onUpdateAgentContext,
  onUpdateAgentSettings,
  onToggleAgentDormant,
  onResetAgentSession,
  onDetachAgent,
  onCopyHandoff,
  onOpenDraftModal,
  onDecisionSaved,
  onCheckpointSaved,
  onRoomGovernanceUpdated,
  onRefreshStaleness,
  onGenerateRoadmapPatch,
  onToast,
}: RightDrawerProps) {
  const { room, participants, contexts, decisions, checkpoints } = snapshot;
  const humans = participants.filter((p) => p.kind === 'human');
  const agents = participants.filter((p) => p.kind === 'agent' && p.status !== 'detached');
  const isArchived = room.state === 'archived';
  const driUserId = room.dri_user_id ?? room.created_by;
  const contentRef = useRef<HTMLDivElement | null>(null);
  const tabScrollCacheRef = useRef<Map<string, number>>(new Map());
  const activeDrawerKeyRef = useRef(`${room.id}::${tab}`);
  const restoringScrollRef = useRef(false);
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);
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
        if (card) card.scrollIntoView({ block: 'start' });
        else currentEl.scrollTop = targetTop;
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
    setDraftModel(agent.model ?? '');
    setDraftEffort(agent.reasoning_effort ?? '');
    setSettingsError(null);
  };

  const saveAgentSettings = async (agent: ParticipantSummary) => {
    setSavingAgentId(agent.id);
    setSettingsError(null);
    try {
      await onUpdateAgentSettings(agent, draftModel.trim(), draftEffort);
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
          上下文 ({contexts.length + checkpoints.length})
          {staleCount > 0 && <span className="tab-stale-dot" title="检测到 L0 代码状态变更" />}
        </button>
        <button
          type="button"
          className={`drawer-tab${tab === 'decisions' ? ' active' : ''}`}
          aria-pressed={tab === 'decisions'}
          title="决策与证据"
          onClick={() => onSelectTab('decisions')}
        >
          决策 ({decisions.length})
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

            <DrawerGovernancePanel
              room={room}
              humans={humans}
              currentUserId={currentUserId}
              isArchived={isArchived}
              onRoomUpdated={onRoomGovernanceUpdated}
              onToast={onToast}
            />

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
              {agents.length === 0 ? (
                <div className="drawer-card" style={{ textAlign: 'center', color: 'var(--text-muted)' }}>
                  <p style={{ margin: 0 }}>暂无 Agent 会话</p>
                </div>
              ) : (
                agents.map((a) => {
                  const isMine = a.owner_user_id === currentUserId;
                  const isDormant = a.status === 'dormant';
                  const canConfigure = isMine && !isArchived;
                  const isFiltered = selectedAgentId === a.id;
                  const ownerName = ownerNameForParticipant(a, participants);
                  const tone = stableOwnerTone(a.owner_user_id, currentUserId);
                  const isExpanded = expandedAgentId === a.id;
                  const stale = stalenessByParticipant[a.id]?.is_stale;
                  const runtimeSummaryText = `${a.model ?? '默认模型'} · ${a.reasoning_effort ?? '官方默认思考'}`;
                  const memberSubText = `${adapterLabel(a.adapter_kind)}${a.role_tag ? ` · ${a.role_tag}` : ''} · ${a.attach_mode === 'fork_new_session' ? 'Fork' : 'Continue'}`;
                  const isDirty =
                    draftModel.trim() !== (a.model ?? '').trim() ||
                    draftEffort !== (a.reasoning_effort ?? '');
                  return (
                    <div
                      key={a.id}
                      className={`member-card${canConfigure ? ' agent-member-card' : ''}${isFiltered ? ' selected-agent-filter' : ''}${isDormant ? ' dormant-member' : ''}`}
                      onClick={canConfigure ? () => toggleAgentSettings(a) : undefined}
                      onKeyDown={
                        canConfigure
                          ? (event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                toggleAgentSettings(a);
                              }
                            }
                          : undefined
                      }
                      role={canConfigure ? 'button' : undefined}
                      tabIndex={canConfigure ? 0 : undefined}
                      aria-expanded={canConfigure ? isExpanded : undefined}
                      title={canConfigure ? '点击配置模型和思考强度' : undefined}
                    >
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
                          {stale && (
                            <span className="workflow-pill amber" title="代码已变更，建议刷新 L0">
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
                        {isMine && (
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 6,
                              marginTop: 4,
                            }}
                          >
                            <div
                              className="member-runtime-summary"
                              style={{ marginTop: 0, flex: 1, minWidth: 0 }}
                              title={runtimeSummaryText}
                            >
                              {runtimeSummaryText}
                            </div>
                            {canConfigure && (
                              <button
                                type="button"
                                className={`btn btn-sm member-config-btn ${isExpanded ? 'btn-filter-active' : 'btn-secondary'}`}
                                style={{ height: 23, padding: '0 7px', fontSize: 11, flex: 'none' }}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  toggleAgentSettings(a);
                                }}
                                onKeyDown={(event) => event.stopPropagation()}
                                aria-expanded={isExpanded}
                              >
                                <SlidersHorizontal size={11} />
                                <span>配置</span>
                                {isExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                              </button>
                            )}
                          </div>
                        )}
                        <div
                          className="member-actions"
                          onClick={(event) => event.stopPropagation()}
                          onKeyDown={(event) => event.stopPropagation()}
                        >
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
                              {isMine && (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => onUpdateAgentContext(a)}
                                    title="更新共享摘要 L0"
                                  >
                                    <RefreshCw size={12} />
                                    <span>L0</span>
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
                                    title="清空本地运行时会话句柄，下一轮使用干净 Fork 换棒"
                                  >
                                    <GitFork size={12} />
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-danger-soft btn-sm member-detach-btn"
                                    onClick={() => onDetachAgent(a)}
                                    aria-label={`移出 ${a.display_name}`}
                                    title="移出群聊"
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                </>
                              )}
                            </>
                          )}
                        </div>
                        {isMine && isExpanded && !isArchived && (
                          <div
                            className="agent-runtime-settings"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <div className="agent-runtime-settings-title">运行配置</div>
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
                              disabled={!isDirty || savingAgentId === a.id}
                              onClick={() => void saveAgentSettings(a)}
                            >
                              <Save size={12} />
                              <span>{savingAgentId === a.id ? '保存中...' : '保存配置'}</span>
                            </button>
                            <div className="agent-runtime-settings-hint">
                              留空表示使用原会话和官方默认值，下一回合生效。
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}

        {tab === 'context' && (
          <DrawerContextTab
            snapshot={snapshot}
            currentUserId={currentUserId}
            stalenessByParticipant={stalenessByParticipant}
            onUpdateAgentContext={onUpdateAgentContext}
            onCheckpointSaved={onCheckpointSaved}
            onRefreshStaleness={onRefreshStaleness}
            onToast={onToast}
          />
        )}

        {tab === 'decisions' && (
          <DrawerDecisionsTab
            focus={decisionFocus}
            snapshot={snapshot}
            currentUserId={currentUserId}
            onOpenDraftModal={onOpenDraftModal}
            onDecisionSaved={onDecisionSaved}
            onCopyHandoff={onCopyHandoff}
            onGenerateRoadmapPatch={onGenerateRoadmapPatch}
            onToast={onToast}
          />
        )}
      </div>
    </aside>
  );
}
