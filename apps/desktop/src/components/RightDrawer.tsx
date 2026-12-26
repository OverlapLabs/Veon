import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AtSign,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  EyeOff,
  FileCode2,
  GitBranch,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Trash2,
  UserPlus,
  XCircle,
} from 'lucide-react';
import type {
  DecisionRecord,
  DrawerTab,
  ParticipantSummary,
  RoomSnapshotPayload,
} from '../types/protocol';
import {
  Avatar,
  adapterLabel,
  formatShortTime,
  ownerNameForParticipant,
  stableOwnerTone,
} from './Avatar';

interface RightDrawerProps {
  snapshot: RoomSnapshotPayload;
  currentUserId: string;
  tab: DrawerTab;
  selectedAgentId: string | null;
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
  onDetachAgent: (agent: ParticipantSummary) => void;
  onCopyHandoff: (decision: DecisionRecord) => void;
}

export function RightDrawer({
  snapshot,
  currentUserId,
  tab,
  selectedAgentId,
  onSelectTab,
  onSelectAgent,
  onInviteTeammate,
  onOpenInviteAgent,
  onMentionAgent,
  onUpdateAgentContext,
  onUpdateAgentSettings,
  onDetachAgent,
  onCopyHandoff,
}: RightDrawerProps) {
  const { room, participants, contexts, decisions } = snapshot;
  const humans = participants.filter((p) => p.kind === 'human');
  const agents = participants.filter((p) => p.kind === 'agent' && p.status !== 'detached');
  const participantById = new Map(participants.map((p) => [p.id, p]));
  const isArchived = room.state === 'archived';
  const contentRef = useRef<HTMLDivElement | null>(null);
  const tabScrollCacheRef = useRef<Map<string, number>>(new Map());
  const activeDrawerKeyRef = useRef(`${room.id}::${tab}`);
  const restoringScrollRef = useRef(false);
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);
  const [draftModel, setDraftModel] = useState('');
  const [draftEffort, setDraftEffort] = useState('');
  const [savingAgentId, setSavingAgentId] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [expandedProposals, setExpandedProposals] = useState<Record<string, boolean>>({});
  const [expandedAckDetails, setExpandedAckDetails] = useState<Record<string, boolean>>({});

  // Reset inline runtime editor when switching rooms.
  useEffect(() => {
    setExpandedAgentId(null);
    setSettingsError(null);
  }, [room.id]);

  // Restore independent per-(roomId, tab) scroll offset when room or tab changes.
  useLayoutEffect(() => {
    const nextKey = `${room.id}::${tab}`;
    activeDrawerKeyRef.current = nextKey;
    const targetTop = tabScrollCacheRef.current.get(nextKey) ?? 0;
    const el = contentRef.current;
    if (!el) return;

    restoringScrollRef.current = true;
    el.scrollTop = targetTop;

    const rafId = window.requestAnimationFrame(() => {
      const currentEl = contentRef.current;
      if (currentEl) {
        currentEl.scrollTop = targetTop;
      }
      restoringScrollRef.current = false;
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      restoringScrollRef.current = false;
    };
  }, [room.id, tab]);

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

  return (
    <aside className="right-drawer" aria-label="群信息抽屉">
      <div className="drawer-tabs" data-tauri-drag-region>
        <button
          type="button"
          className={`drawer-tab${tab === 'members' ? ' active' : ''}`}
          onClick={() => onSelectTab('members')}
        >
          成员与会话
        </button>
        <button
          type="button"
          className={`drawer-tab${tab === 'context' ? ' active' : ''}`}
          onClick={() => onSelectTab('context')}
        >
          共享上下文 ({contexts.length})
        </button>
        <button
          type="button"
          className={`drawer-tab${tab === 'decisions' ? ' active' : ''}`}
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

            <div>
              <div className="drawer-section-title">群成员 ({humans.length})</div>
              {humans.map((h) => (
                <div key={h.id} className="member-card">
                  <Avatar name={h.display_name} kind="human" size={32} round />
                  <div className="member-info">
                    <div className="member-name-row">
                      <strong title={h.display_name}>{h.display_name}</strong>
                      {h.owner_user_id === currentUserId && <span className="role-tag">你</span>}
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
                  const canConfigure = isMine && !isArchived;
                  const isFiltered = selectedAgentId === a.id;
                  const ownerName = ownerNameForParticipant(a, participants);
                  const tone = stableOwnerTone(a.owner_user_id, currentUserId);
                  const isExpanded = expandedAgentId === a.id;
                  const runtimeSummaryText = `${a.model ?? '默认模型'} · ${a.reasoning_effort ?? '官方默认思考'}`;
                  const memberSubText = `${adapterLabel(a.adapter_kind)}${a.role_tag ? ` · ${a.role_tag}` : ''} · ${a.attach_mode === 'fork_new_session' ? 'Fork' : 'Continue'}`;
                  const isDirty =
                    draftModel.trim() !== (a.model ?? '').trim() ||
                    draftEffort !== (a.reasoning_effort ?? '');
                  return (
                    <div
                      key={a.id}
                      className={`member-card${canConfigure ? ' agent-member-card' : ''}${isFiltered ? ' selected-agent-filter' : ''}`}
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
                                title={isExpanded ? '收起模型与思考强度配置' : '配置模型与思考强度'}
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
                            title={
                              isFiltered
                                ? `取消只看 ${a.display_name}，恢复全部群聊`
                                : `只看与 ${a.display_name} 相关的消息`
                            }
                          >
                            {isFiltered ? <EyeOff size={12} /> : <Eye size={12} />}
                            <span>{isFiltered ? '取消只看' : '只看 TA'}</span>
                          </button>
                          {!isArchived && (
                            <>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => onMentionAgent(a)}
                                title={`在输入框中 @${a.display_name}`}
                              >
                                <AtSign size={12} />
                                <span>提及</span>
                              </button>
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
          <>
            {contexts.length === 0 ? (
              <div className="drawer-card" style={{ textAlign: 'center', color: 'var(--text-muted)' }}>
                <p style={{ margin: 0 }}>暂无共享上下文</p>
              </div>
            ) : (
              contexts.map((ctx) => {
                const agent = participantById.get(ctx.participant_id);
                const contextTitle = agent?.display_name ?? ctx.tool_name;
                return (
                  <div key={ctx.id} className="drawer-card">
                    <h4>
                      <span
                        title={contextTitle}
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          minWidth: 0,
                        }}
                      >
                        {contextTitle}
                      </span>
                      <span className="role-tag">v{ctx.version}</span>
                    </h4>
                    <p style={{ fontWeight: 550, color: 'var(--text-primary)' }}>{ctx.goal}</p>
                    <p>{ctx.summary}</p>
                    {ctx.findings.length > 0 && (
                      <ul>
                        {ctx.findings.map((f, i) => (
                          <li key={i}>{f}</li>
                        ))}
                      </ul>
                    )}
                    {ctx.branch_name && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 5,
                          fontSize: 11.5,
                          color: 'var(--text-muted)',
                          marginBottom: 6,
                          minWidth: 0,
                        }}
                      >
                        <GitBranch size={12} style={{ flex: 'none' }} />
                        <code
                          title={ctx.branch_name}
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            minWidth: 0,
                          }}
                        >
                          {ctx.branch_name}
                        </code>
                      </div>
                    )}
                    {ctx.files.length > 0 && (
                      <div className="msg-files" style={{ marginTop: 4 }}>
                        {ctx.files.map((file) => (
                          <span key={file} className="file-pill" title={file}>
                            <FileCode2 size={11} />
                            {file}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </>
        )}

        {tab === 'decisions' && (
          <>
            {decisions.length === 0 ? (
              <div className="drawer-card" style={{ textAlign: 'center', color: 'var(--text-muted)' }}>
                <p style={{ margin: 0 }}>暂无决策</p>
              </div>
            ) : (
              [...decisions].reverse().map((d) => {
                const distinctProposals: string[] = [];
                const seenProposals = new Set<string>([d.content.trim()]);
                for (const rawProposal of d.selected_proposals) {
                  const trimmed = rawProposal.trim();
                  if (!trimmed || seenProposals.has(trimmed)) continue;
                  seenProposals.add(trimmed);
                  distinctProposals.push(trimmed);
                }
                const proposalsExpanded = Boolean(expandedProposals[d.id]);

                return (
                  <div key={d.id} className="drawer-card">
                    <h4>
                      <span style={{ color: 'var(--status-green-text)' }}>决策</span>
                      <span className="msg-time">{formatShortTime(d.created_at)}</span>
                    </h4>
                    <p style={{ color: 'var(--text-primary)', whiteSpace: 'pre-wrap' }}>
                      {d.content}
                    </p>
                    {distinctProposals.length > 0 && (
                      <div style={{ margin: '6px 0 8px' }}>
                        <button
                          type="button"
                          className="drawer-inline-toggle"
                          aria-expanded={proposalsExpanded}
                          onClick={() =>
                            setExpandedProposals((prev) => ({
                              ...prev,
                              [d.id]: !prev[d.id],
                            }))
                          }
                        >
                          {proposalsExpanded ? (
                            <ChevronDown size={12} />
                          ) : (
                            <ChevronRight size={12} />
                          )}
                          <span>
                            {proposalsExpanded
                              ? '收起方案来源'
                              : distinctProposals.length > 1
                                ? `查看方案来源 (${distinctProposals.length})`
                                : '查看方案来源'}
                          </span>
                        </button>
                        {proposalsExpanded && (
                          <div className="decision-proposal-preview">
                            <div className="drawer-section-title">方案来源</div>
                            {distinctProposals.map((proposal, index) => (
                              <p
                                key={`${d.id}-proposal-${index}`}
                                style={{ whiteSpace: 'pre-wrap' }}
                              >
                                {proposal}
                              </p>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onCopyHandoff(d)}
                      title="复制给原 GUI 会话的交接指令"
                    >
                      <Copy size={12} />
                      <span>复制交接指令</span>
                    </button>
                    <div
                      style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}
                    >
                      {d.acks.map((ack) => {
                        const target = participantById.get(ack.participant_id);
                        const ackAgentName = target?.display_name ?? 'Agent';
                        const ackKey = `${d.id}::${ack.participant_id}`;
                        const detailExpanded = Boolean(expandedAckDetails[ackKey]);
                        return (
                          <div key={ack.participant_id} style={{ fontSize: 12 }}>
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6,
                                flexWrap: 'wrap',
                              }}
                            >
                              <span
                                className={`ack-chip ${ack.status}`}
                                title={
                                  ack.detail ? `${ackAgentName} · ${ack.detail}` : ackAgentName
                                }
                              >
                                {ack.status === 'delivered' ? (
                                  <CheckCircle2 size={12} />
                                ) : ack.status === 'failed' ? (
                                  <XCircle size={12} />
                                ) : (
                                  <Clock size={12} />
                                )}
                                <span>
                                  {ackAgentName} ·{' '}
                                  {ack.status === 'delivered'
                                    ? '已回写'
                                    : ack.status === 'failed'
                                      ? '失败'
                                      : '同步中'}
                                </span>
                              </span>
                              {ack.detail && (
                                <button
                                  type="button"
                                  className="drawer-inline-toggle"
                                  style={{ margin: 0 }}
                                  aria-expanded={detailExpanded}
                                  onClick={() =>
                                    setExpandedAckDetails((prev) => ({
                                      ...prev,
                                      [ackKey]: !prev[ackKey],
                                    }))
                                  }
                                  title={detailExpanded ? '收起路径详情' : ack.detail}
                                >
                                  {detailExpanded ? (
                                    <ChevronDown size={11} />
                                  ) : (
                                    <ChevronRight size={11} />
                                  )}
                                  <span>{detailExpanded ? '收起' : '路径详情'}</span>
                                </button>
                              )}
                            </div>
                            {ack.detail && detailExpanded && (
                              <div className="drawer-ack-detail" title={ack.detail}>
                                {ack.detail}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}
          </>
        )}
      </div>
    </aside>
  );
}
