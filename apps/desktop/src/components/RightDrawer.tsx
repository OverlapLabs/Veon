import { useState } from 'react';
import {
  AtSign,
  Bot,
  CheckCircle2,
  Clock,
  Copy,
  FileCode2,
  GitBranch,
  RefreshCw,
  Save,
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
  onSelectTab: (tab: DrawerTab) => void;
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
  onSelectTab,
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
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);
  const [draftModel, setDraftModel] = useState('');
  const [draftEffort, setDraftEffort] = useState('');
  const [savingAgentId, setSavingAgentId] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);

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

      <div className="drawer-content">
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
                      <strong>{h.display_name}</strong>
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
              <div className="drawer-section-title">Agent 会话 ({agents.length})</div>
              {agents.length === 0 ? (
                <div className="drawer-card" style={{ textAlign: 'center', color: 'var(--text-muted)' }}>
                  <p style={{ margin: 0 }}>暂无 Agent 会话</p>
                </div>
              ) : (
                agents.map((a) => {
                  const isMine = a.owner_user_id === currentUserId;
                  const ownerName = ownerNameForParticipant(a, participants);
                  const tone = stableOwnerTone(a.owner_user_id, currentUserId);
                  return (
                    <div
                      key={a.id}
                      className={`member-card${isMine ? ' agent-member-card' : ''}`}
                      onClick={() => toggleAgentSettings(a)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          toggleAgentSettings(a);
                        }
                      }}
                      role={isMine ? 'button' : undefined}
                      tabIndex={isMine ? 0 : undefined}
                      title={isMine ? '点击配置模型和思考强度' : undefined}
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
                          <span className={`owner-badge ${tone}`}>{ownerName}</span>
                          <i
                            className={`status-dot${a.status === 'live' ? '' : ' offline'}`}
                            style={{ marginLeft: 'auto' }}
                            title={a.status}
                          />
                        </div>
                        <div className="member-sub">
                          {adapterLabel(a.adapter_kind)}
                          {a.role_tag ? ` · ${a.role_tag}` : ''} ·{' '}
                          {a.attach_mode === 'fork_new_session' ? 'Fork' : 'Continue'}
                        </div>
                        {isMine && (
                          <div className="member-runtime-summary">
                            {a.model ?? '默认模型'} · {a.reasoning_effort ?? '官方默认思考'}
                          </div>
                        )}
                        {!isArchived && (
                          <div
                            className="member-actions"
                            onClick={(event) => event.stopPropagation()}
                          >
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
                                >
                                  <RefreshCw size={12} />
                                  <span>更新 L0</span>
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-danger-soft btn-sm"
                                  onClick={() => onDetachAgent(a)}
                                >
                                  <Trash2 size={12} />
                                  <span>移出</span>
                                </button>
                              </>
                            )}
                          </div>
                        )}
                        {isMine && expandedAgentId === a.id && !isArchived && (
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
                              disabled={savingAgentId === a.id}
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
                return (
                  <div key={ctx.id} className="drawer-card">
                    <h4>
                      <span>{agent?.display_name ?? ctx.tool_name}</span>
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
                        }}
                      >
                        <GitBranch size={12} />
                        <code>{ctx.branch_name}</code>
                      </div>
                    )}
                    {ctx.files.length > 0 && (
                      <div className="msg-files" style={{ marginTop: 4 }}>
                        {ctx.files.map((file) => (
                          <span key={file} className="file-pill">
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
              [...decisions].reverse().map((d) => (
                <div key={d.id} className="drawer-card">
                  <h4>
                    <span style={{ color: 'var(--status-green-text)' }}>决策</span>
                    <span className="msg-time">{formatShortTime(d.created_at)}</span>
                  </h4>
                  <p style={{ color: 'var(--text-primary)', whiteSpace: 'pre-wrap' }}>{d.content}</p>
                  {d.selected_proposals.length > 0 && (
                    <div className="decision-proposal-preview">
                      <div className="drawer-section-title">方案来源</div>
                      {d.selected_proposals.map((proposal, index) => (
                        <p key={d.id + '-proposal-' + index} style={{ whiteSpace: 'pre-wrap' }}>
                          {proposal}
                        </p>
                      ))}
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
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                    {d.acks.map((ack) => {
                      const target = participantById.get(ack.participant_id);
                      return (
                        <div key={ack.participant_id} style={{ fontSize: 12 }}>
                          <span className={`ack-chip ${ack.status}`}>
                            {ack.status === 'delivered' ? (
                              <CheckCircle2 size={12} />
                            ) : ack.status === 'failed' ? (
                              <XCircle size={12} />
                            ) : (
                              <Clock size={12} />
                            )}
                            <span>
                              {target?.display_name ?? 'Agent'} ·{' '}
                              {ack.status === 'delivered'
                                ? '已回写'
                                : ack.status === 'failed'
                                  ? '失败'
                                  : '同步中'}
                            </span>
                          </span>
                          {ack.detail && (
                            <div
                              style={{
                                marginTop: 3,
                                fontSize: 11,
                                color: 'var(--text-muted)',
                                fontFamily: 'var(--font-mono)',
                                wordBreak: 'break-all',
                              }}
                            >
                              {ack.detail}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </>
        )}
      </div>
    </aside>
  );
}
