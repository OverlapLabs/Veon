import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  AtSign,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileCode2,
  GitBranch,
  Layers,
  MessagesSquare,
  PauseCircle,
  Square,
  X,
  XCircle,
  ZoomIn,
} from 'lucide-react';
import type {
  ContextPacket,
  DecisionRecord,
  MessageAttachment,
  ParticipantSummary,
  PreservedTurn,
  RoomMessage,
  RoomSnapshotPayload,
  StreamingTurnState,
  TurnAbortReason,
} from '../types/protocol';
import { attachmentDataUrl, formatBytes } from '../utils/imageAttachment';
import {
  Avatar,
  adapterLabel,
  formatShortTime,
  ownerNameForParticipant,
  stableOwnerTone,
} from './Avatar';
import { MarkdownMessage } from './MarkdownMessage';

interface MessageFeedProps {
  snapshot: RoomSnapshotPayload;
  streaming: StreamingTurnState | null;
  preservedTurns: PreservedTurn[];
  currentUserId: string;
  onInspectContext: () => void;
  onInspectDecisions: () => void;
  onOpenInviteTeammate: () => void;
  onOpenInviteAgent: () => void;
  onReplyToAgent: (agent: ParticipantSummary) => void;
  onSelectDecisionSource: (message: RoomMessage) => void;
  onStopTurn: () => Promise<void>;
  onDismissPreservedTurn: (turnRunId: string) => void;
}

interface LightboxState {
  attachments: MessageAttachment[];
  index: number;
}

function findDecisionForMessage(
  msg: RoomMessage,
  decisions: DecisionRecord[],
): DecisionRecord | undefined {
  return decisions.find((d) => d.content === msg.content);
}

function findContextForMessage(
  msg: RoomMessage,
  contexts: ContextPacket[],
): ContextPacket | undefined {
  if (!msg.sender_participant_id) return undefined;
  return contexts.find((c) => c.participant_id === msg.sender_participant_id);
}

function textMentionsName(content: string, displayName: string): boolean {
  const name = displayName.trim();
  if (!name || !content) return false;
  const lowerContent = content.toLowerCase();
  const lowerNeedle = `@${name.toLowerCase()}`;
  const boundaryRe = /[\s,，。!！?？:：;；()（）「」『』【】[\]]/;
  let start = 0;
  while (start < lowerContent.length) {
    const idx = lowerContent.indexOf(lowerNeedle, start);
    if (idx === -1) return false;
    const prevOk = idx === 0 || boundaryRe.test(lowerContent[idx - 1]);
    const endIdx = idx + lowerNeedle.length;
    const nextOk = endIdx === lowerContent.length || boundaryRe.test(lowerContent[endIdx]);
    if (prevOk && nextOk) return true;
    start = idx + 1;
  }
  return false;
}

function messageMatchesAgent(
  msg: RoomMessage,
  agent: ParticipantSummary,
  decisions: DecisionRecord[],
): boolean {
  if (msg.kind === 'system') return false;
  if (msg.sender_participant_id === agent.id) return true;
  if (msg.mentions.includes(agent.id)) return true;
  if (textMentionsName(msg.content, agent.display_name)) return true;
  if (msg.kind === 'decision') {
    const linked = findDecisionForMessage(msg, decisions);
    if (linked?.acks.some((ack) => ack.participant_id === agent.id)) {
      return true;
    }
  }
  return false;
}

function preservedReasonLabel(reason: TurnAbortReason): string {
  switch (reason) {
    case 'manual_stop':
      return '已停止 · 已保留已生成文本';
    case 'human_interrupt':
      return '已打断 · 已保留已生成文本';
    case 'lease_expired':
      return '回合超时 · 已保留已生成文本';
    case 'device_disconnected':
      return '连接中断 · 已保留已生成文本';
    case 'policy_blocked':
      return '策略拦截 · 已保留已生成文本';
    case 'bridge_error':
      return '执行异常 · 已保留已生成文本';
  }
}

export function MessageFeed({
  snapshot,
  streaming,
  preservedTurns,
  currentUserId,
  onInspectContext,
  onInspectDecisions,
  onOpenInviteTeammate,
  onOpenInviteAgent,
  onReplyToAgent,
  onSelectDecisionSource,
  onStopTurn,
  onDismissPreservedTurn,
}: MessageFeedProps) {
  const feedRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [stoppingTurn, setStoppingTurn] = useState(false);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);

  const { room, messages, participants, contexts, decisions } = snapshot;

  const participantById = useMemo(
    () => new Map<string, ParticipantSummary>(participants.map((p) => [p.id, p])),
    [participants],
  );
  const mountedAgents = useMemo(
    () => participants.filter((p) => p.kind === 'agent' && p.status !== 'detached'),
    [participants],
  );
  const participantNames = useMemo(
    () => participants.filter((p) => p.status !== 'detached').map((p) => p.display_name),
    [participants],
  );
  const currentHumanParticipant = useMemo(
    () => participants.find((p) => p.kind === 'human' && p.owner_user_id === currentUserId),
    [participants, currentUserId],
  );

  // Reset per-agent view, lightbox, and stop state when switching rooms.
  useEffect(() => {
    setSelectedAgentId(null);
    setLightbox(null);
    setStoppingTurn(false);
  }, [room.id]);

  // Reset per-agent view if the currently selected agent gets detached.
  useEffect(() => {
    if (selectedAgentId && !mountedAgents.some((a) => a.id === selectedAgentId)) {
      setSelectedAgentId(null);
    }
  }, [mountedAgents, selectedAgentId]);

  // Clear stop-in-flight state whenever the active streaming turn changes or ends.
  useEffect(() => {
    setStoppingTurn(false);
  }, [streaming?.turn_run_id]);

  // Lightbox keyboard navigation (Escape, ArrowLeft, ArrowRight).
  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setLightbox(null);
      } else if (e.key === 'ArrowLeft' && lightbox.attachments.length > 1) {
        e.preventDefault();
        setLightbox((prev) =>
          prev
            ? {
                ...prev,
                index: (prev.index - 1 + prev.attachments.length) % prev.attachments.length,
              }
            : null,
        );
      } else if (e.key === 'ArrowRight' && lightbox.attachments.length > 1) {
        e.preventDefault();
        setLightbox((prev) =>
          prev
            ? {
                ...prev,
                index: (prev.index + 1) % prev.attachments.length,
              }
            : null,
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightbox]);

  const selectedAgent = useMemo(
    () => (selectedAgentId ? mountedAgents.find((a) => a.id === selectedAgentId) ?? null : null),
    [mountedAgents, selectedAgentId],
  );

  const selectedAgentContext = useMemo(
    () =>
      selectedAgent
        ? contexts.find((c) => c.participant_id === selectedAgent.id)
        : undefined,
    [contexts, selectedAgent],
  );

  const visibleMessages = useMemo(
    () =>
      selectedAgent
        ? messages.filter((msg) => messageMatchesAgent(msg, selectedAgent, decisions))
        : messages,
    [messages, selectedAgent, decisions],
  );

  const visibleStreaming =
    streaming && (!selectedAgent || streaming.participant_id === selectedAgent.id)
      ? streaming
      : null;

  const visiblePreservedTurns = useMemo(() => {
    const filtered = selectedAgent
      ? preservedTurns.filter((t) => t.participant_id === selectedAgent.id)
      : preservedTurns;
    return [...filtered].sort((a, b) => {
      if (a.after_seq !== b.after_seq) return a.after_seq - b.after_seq;
      return a.created_at.localeCompare(b.created_at);
    });
  }, [preservedTurns, selectedAgent]);

  // Interleave preserved turns directly after their corresponding `after_seq` message.
  const { leadingPreserved, preservedAfterMessageId, trailingPreserved } = useMemo(() => {
    const leading: PreservedTurn[] = [];
    const afterMap = new Map<string, PreservedTurn[]>();
    const trailing: PreservedTurn[] = [];

    if (visiblePreservedTurns.length === 0) {
      return {
        leadingPreserved: leading,
        preservedAfterMessageId: afterMap,
        trailingPreserved: trailing,
      };
    }

    if (visibleMessages.length === 0) {
      return {
        leadingPreserved: leading,
        preservedAfterMessageId: afterMap,
        trailingPreserved: visiblePreservedTurns,
      };
    }

    const lastIdx = visibleMessages.length - 1;
    for (const turn of visiblePreservedTurns) {
      let anchorIdx = -1;
      for (let i = 0; i < visibleMessages.length; i += 1) {
        if (visibleMessages[i].seq <= turn.after_seq) {
          anchorIdx = i;
        } else {
          break;
        }
      }

      if (anchorIdx === -1) {
        leading.push(turn);
      } else if (anchorIdx === lastIdx) {
        trailing.push(turn);
      } else {
        const anchorId = visibleMessages[anchorIdx].id;
        const list = afterMap.get(anchorId);
        if (list) {
          list.push(turn);
        } else {
          afterMap.set(anchorId, [turn]);
        }
      }
    }

    return {
      leadingPreserved: leading,
      preservedAfterMessageId: afterMap,
      trailingPreserved: trailing,
    };
  }, [visibleMessages, visiblePreservedTurns]);

  const scrollFeedToBottom = (behavior: ScrollBehavior) => {
    const feed = feedRef.current;
    if (feed) {
      feed.scrollTo({ top: feed.scrollHeight, behavior });
      return;
    }
    bottomRef.current?.scrollIntoView({ behavior, block: 'end' });
  };

  const hasWorkingFloat = Boolean(streaming);

  useEffect(() => {
    scrollFeedToBottom(visibleStreaming ? 'auto' : 'smooth');
  }, [
    visibleMessages.length,
    hasWorkingFloat,
    visibleStreaming?.delta_text,
    visibleStreaming?.status_text,
    visiblePreservedTurns.length,
    selectedAgentId,
  ]);

  const streamingParticipant = streaming
    ? participantById.get(streaming.participant_id)
    : undefined;
  const streamingParticipantMounted = streamingParticipant
    ? mountedAgents.some((a) => a.id === streamingParticipant.id)
    : false;

  const toggleCard = (id: string) => {
    setExpandedCards((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleStopTurn = async () => {
    if (stoppingTurn) return;
    setStoppingTurn(true);
    try {
      await onStopTurn();
    } catch {
      // Errors are surfaced via store/client; keep UI responsive on retry.
    } finally {
      setStoppingTurn(false);
    }
  };

  const renderPreservedTurn = (turn: PreservedTurn) => {
    const agent = participantById.get(turn.participant_id);
    const agentName = agent?.display_name ?? 'Agent';
    const ownerName = agent ? ownerNameForParticipant(agent, participants) : null;
    const tone = agent ? stableOwnerTone(agent.owner_user_id, currentUserId) : 'cool';

    return (
      <article key={`preserved-${turn.turn_run_id}`} className="msg-row preserved-turn-row">
        <Avatar
          name={agentName}
          kind="agent"
          adapterKind={agent?.adapter_kind}
          size={36}
        />
        <div className="msg-body">
          <div className="msg-byline">
            <span className="msg-author">{agentName}</span>
            {ownerName && <span className={`owner-badge ${tone}`}>{ownerName}的 Agent</span>}
            {agent?.adapter_kind && (
              <span className="role-tag">{adapterLabel(agent.adapter_kind)}</span>
            )}
            <span className="role-tag">
              第 {turn.round_index}/{turn.round_limit} 轮
            </span>
            <time className="msg-time">{formatShortTime(turn.created_at)}</time>
          </div>

          <div className="preserved-turn-card">
            <div className="preserved-turn-head">
              <span className="preserved-turn-badge">
                <PauseCircle size={13} />
                <span>{preservedReasonLabel(turn.reason)}</span>
              </span>
              <button
                type="button"
                className="icon-btn preserved-turn-dismiss"
                onClick={() => onDismissPreservedTurn(turn.turn_run_id)}
                title="移除这条已保留的停止文本"
                aria-label="移除保留文本"
              >
                <X size={14} />
              </button>
            </div>
            <div className="msg-text">
              <MarkdownMessage text={turn.content} participantNames={participantNames} />
            </div>
          </div>
        </div>
      </article>
    );
  };

  const selectedOwnerName = selectedAgent
    ? ownerNameForParticipant(selectedAgent, participants)
    : null;
  const selectedTone = selectedAgent
    ? stableOwnerTone(selectedAgent.owner_user_id, currentUserId)
    : 'cool';

  const activeLightboxAttachment = lightbox ? lightbox.attachments[lightbox.index] : null;
  const activeLightboxSrc = activeLightboxAttachment
    ? attachmentDataUrl(activeLightboxAttachment)
    : '';

  return (
    <div className="message-feed-shell">
      {mountedAgents.length > 0 && (
        <div className="feed-view-bar" role="tablist" aria-label="群聊与 Agent 独立视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={selectedAgent === null}
            className={`feed-view-tab${selectedAgent === null ? ' active' : ''}`}
            onClick={() => setSelectedAgentId(null)}
          >
            <MessagesSquare size={13} />
            <span>全部群聊</span>
            <span className="feed-view-count">{messages.length}</span>
          </button>

          {mountedAgents.map((agent) => {
            const isSelected = selectedAgent?.id === agent.id;
            const isSpeaking = streaming?.participant_id === agent.id;
            const tone = stableOwnerTone(agent.owner_user_id, currentUserId);
            const ownerLabel =
              agent.owner_user_id === currentUserId
                ? '我的'
                : ownerNameForParticipant(agent, participants);

            return (
              <button
                key={agent.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`feed-view-tab${isSelected ? ' active' : ''}${isSpeaking ? ' streaming' : ''}`}
                onClick={() => setSelectedAgentId(agent.id)}
                title={`切换到 ${agent.display_name} 的独立会话视图`}
              >
                <Avatar
                  name={agent.display_name}
                  kind="agent"
                  adapterKind={agent.adapter_kind}
                  size={18}
                  round
                />
                <span className="feed-view-name">{agent.display_name}</span>
                <span className={`owner-badge feed-view-owner ${tone}`}>{ownerLabel}</span>
                {isSpeaking ? (
                  <span className="pulse-dot feed-view-pulse" title="正在发言" />
                ) : (
                  <i
                    className={`status-dot${agent.status === 'live' ? '' : ' offline'}`}
                    title={agent.status === 'live' ? '在线' : '离线'}
                  />
                )}
              </button>
            );
          })}
        </div>
      )}

      {selectedAgent && (
        <section className="agent-session-banner" aria-label={`${selectedAgent.display_name} 独立会话信息`}>
          <div className="agent-session-head">
            <div className="agent-session-identity">
              <Avatar
                name={selectedAgent.display_name}
                kind="agent"
                adapterKind={selectedAgent.adapter_kind}
                size={36}
              />
              <div className="agent-session-info">
                <div className="agent-session-title-row">
                  <span className="agent-session-name">{selectedAgent.display_name}</span>
                  {selectedOwnerName && (
                    <span className={`owner-badge ${selectedTone}`}>{selectedOwnerName}的 Agent</span>
                  )}
                  <span
                    className={`agent-status-pill ${selectedAgent.status === 'live' ? 'live' : 'offline'}`}
                  >
                    <i
                      className={`status-dot${selectedAgent.status === 'live' ? '' : ' offline'}`}
                    />
                    <span>{selectedAgent.status === 'live' ? '在线' : '离线'}</span>
                  </span>
                </div>
                <div className="agent-session-meta">
                  {selectedAgent.adapter_kind && (
                    <span className="role-tag">{adapterLabel(selectedAgent.adapter_kind)}</span>
                  )}
                  {selectedAgent.role_tag && (
                    <span className="role-tag">{selectedAgent.role_tag}</span>
                  )}
                  {selectedAgent.model && (
                    <span className="role-tag agent-meta-mono">{selectedAgent.model}</span>
                  )}
                  {selectedAgent.reasoning_effort && (
                    <span className="role-tag">思考强度: {selectedAgent.reasoning_effort}</span>
                  )}
                </div>
              </div>
            </div>

            <div className="agent-session-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => onReplyToAgent(selectedAgent)}
              >
                <AtSign size={13} />
                <span>@ 提及</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setSelectedAgentId(null)}
              >
                <ArrowLeft size={13} />
                <span>返回群聊</span>
              </button>
            </div>
          </div>

          {selectedAgentContext && (
            <div className="agent-session-l0">
              <span className="agent-session-l0-tag">
                <Layers size={11} />
                <span>L0 v{selectedAgentContext.version}</span>
              </span>
              <span className="agent-session-l0-text">{selectedAgentContext.summary}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ height: 22, padding: '0 6px', fontSize: 11.5, flex: 'none' }}
                onClick={onInspectContext}
              >
                完整上下文
              </button>
            </div>
          )}
        </section>
      )}

      <div
        ref={feedRef}
        className={`message-feed${hasWorkingFloat ? ' has-working-float' : ''}`}
        role="log"
        aria-label={selectedAgent ? `${selectedAgent.display_name} 独立消息流` : '群聊消息流'}
      >
        {visibleMessages.length === 0 && !visibleStreaming && visiblePreservedTurns.length === 0 && (
          selectedAgent ? (
            <div className="room-welcome-card">
              <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 10 }}>
                <Avatar
                  name={selectedAgent.display_name}
                  kind="agent"
                  adapterKind={selectedAgent.adapter_kind}
                  size={44}
                />
              </div>
              <h3>{selectedAgent.display_name} 尚未发言</h3>
              <p>
                在输入框中 @{selectedAgent.display_name} 即可发起对话，与该 Agent 相关的回复、上下文与决策将汇聚在此视图中。
              </p>
              <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 14 }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onReplyToAgent(selectedAgent)}
                >
                  去 @{selectedAgent.display_name} 对话
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setSelectedAgentId(null)}
                >
                  返回群聊
                </button>
              </div>
            </div>
          ) : (
            <div className="room-welcome-card">
              <h3>{room.title}</h3>
              <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 14 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onOpenInviteTeammate}
                >
                  邀请队友
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={onOpenInviteAgent}
                >
                  接入 Agent
                </button>
              </div>
            </div>
          )
        )}

        {leadingPreserved.map(renderPreservedTurn)}

        {visibleMessages.map((msg, index) => {
          const afterTurns = preservedAfterMessageId.get(msg.id);

          if (msg.kind === 'system') {
            return (
              <Fragment key={msg.id}>
                <div className="system-divider">
                  <span>{msg.content}</span>
                </div>
                {afterTurns?.map(renderPreservedTurn)}
              </Fragment>
            );
          }

          const sender = msg.sender_participant_id
            ? participantById.get(msg.sender_participant_id)
            : undefined;
          const senderName = sender?.display_name ?? '系统';
          const isAgent = sender?.kind === 'agent';
          const mentionsCurrentUser = currentHumanParticipant
            ? msg.mentions.includes(currentHumanParticipant.id)
            : false;
          const tone = sender ? stableOwnerTone(sender.owner_user_id, currentUserId) : 'cool';
          const ownerName =
            sender && isAgent ? ownerNameForParticipant(sender, participants) : null;

          const linkedContext =
            msg.kind === 'context_card' ? findContextForMessage(msg, contexts) : undefined;
          const linkedDecision =
            msg.kind === 'decision' ? findDecisionForMessage(msg, decisions) : undefined;

          const prevMsg = index > 0 ? visibleMessages[index - 1] : null;
          const prevHasPreservedAfter = prevMsg
            ? preservedAfterMessageId.has(prevMsg.id)
            : false;
          const isCompactFollowUp =
            msg.kind === 'chat' &&
            !msg.is_interrupted &&
            !prevMsg?.is_interrupted &&
            !prevHasPreservedAfter &&
            prevMsg?.kind === 'chat' &&
            prevMsg.sender_participant_id === msg.sender_participant_id &&
            new Date(msg.created_at).getTime() - new Date(prevMsg.created_at).getTime() < 120_000;

          if (msg.kind === 'context_card') {
            const isExpanded = Boolean(expandedCards[msg.id]);
            return (
              <Fragment key={msg.id}>
                <article className="msg-row context-notice-row">
                  <Avatar
                    name={senderName}
                    kind={sender?.kind ?? 'agent'}
                    adapterKind={sender?.adapter_kind}
                    size={32}
                  />
                  <div className="msg-body">
                    <div className="l0-compact-card">
                      <div className="l0-compact-top">
                        <button
                          type="button"
                          className="l0-compact-toggle"
                          onClick={() => toggleCard(msg.id)}
                        >
                          {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          <Layers size={13} style={{ color: 'var(--accent-primary)' }} />
                          <span className="l0-compact-title">
                            <strong>{senderName}</strong>
                            {ownerName && (
                              <span className={`owner-badge ${tone}`}>{ownerName}的 Agent</span>
                            )}
                            <span className="l0-compact-verb">
                              L0{linkedContext ? ` v${linkedContext.version}` : ''}
                            </span>
                          </span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ height: 24, fontSize: 11.5 }}
                          onClick={onInspectContext}
                        >
                          详情
                        </button>
                      </div>

                      <div className={`l0-compact-summary${isExpanded ? ' expanded' : ''}`}>
                        {msg.content}
                      </div>

                      {isExpanded &&
                        linkedContext?.findings &&
                        linkedContext.findings.length > 0 && (
                          <ul className="l0-compact-findings">
                            {linkedContext.findings.map((f, i) => (
                              <li key={i}>{f}</li>
                            ))}
                          </ul>
                        )}

                      {(linkedContext?.branch_name || msg.referenced_files.length > 0) && (
                        <div className="msg-files" style={{ marginTop: 7 }}>
                          {linkedContext?.branch_name && (
                            <span className="file-pill">
                              <GitBranch size={11} />
                              {linkedContext.branch_name}
                            </span>
                          )}
                          {msg.referenced_files.map((file) => (
                            <span key={file} className="file-pill">
                              <FileCode2 size={11} />
                              {file}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </article>
                {afterTurns?.map(renderPreservedTurn)}
              </Fragment>
            );
          }

          const hasText = msg.content.trim().length > 0;
          const attachments = msg.attachments ?? [];
          const hasAttachments = attachments.length > 0;
          const showReplyAgentBtn = Boolean(mentionsCurrentUser && isAgent && sender);

          return (
            <Fragment key={msg.id}>
              <article
                className={`msg-row${msg.is_interrupted ? ' preserved-turn-row' : ''}${isCompactFollowUp ? ' compact' : ''}${mentionsCurrentUser ? ' mentions-current-user' : ''}`}
              >
                {isCompactFollowUp ? (
                  <span className="msg-avatar-spacer" />
                ) : (
                  <Avatar
                    name={senderName}
                    kind={sender?.kind ?? 'human'}
                    adapterKind={sender?.adapter_kind}
                    size={36}
                  />
                )}
                <div className="msg-body">
                  {!isCompactFollowUp && (
                    <div className="msg-byline">
                      <span className="msg-author">{senderName}</span>
                      {isAgent && ownerName && (
                        <span className={`owner-badge ${tone}`}>{ownerName}的 Agent</span>
                      )}
                      {isAgent && sender?.adapter_kind && (
                        <span className="role-tag">{adapterLabel(sender.adapter_kind)}</span>
                      )}
                      {sender?.role_tag && <span className="role-tag">{sender.role_tag}</span>}
                      {mentionsCurrentUser && <span className="mention-you-badge">提到你</span>}
                      <time className="msg-time">{formatShortTime(msg.created_at)}</time>
                    </div>
                  )}

                  {msg.kind === 'decision' ? (
                    <div className="feishu-decision-card">
                      <div className="feishu-decision-head">
                        <span className="decision-badge">
                          <CheckCircle2 size={14} />
                          群决策
                        </span>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ height: 24, fontSize: 12 }}
                          onClick={onInspectDecisions}
                        >
                          详情
                        </button>
                      </div>
                      <div className="msg-text" style={{ fontWeight: 500 }}>
                        <MarkdownMessage text={msg.content} participantNames={participantNames} />
                      </div>
                      {linkedDecision && linkedDecision.acks.length > 0 && (
                        <div className="ack-list">
                          {linkedDecision.acks.map((ack) => {
                            const target = participantById.get(ack.participant_id);
                            const label = target?.display_name ?? adapterLabel(target?.adapter_kind);
                            return (
                              <span
                                key={ack.participant_id}
                                className={`ack-chip ${ack.status}`}
                                title={ack.detail ?? undefined}
                              >
                                {ack.status === 'delivered' ? (
                                  <CheckCircle2 size={12} />
                                ) : ack.status === 'failed' ? (
                                  <XCircle size={12} />
                                ) : (
                                  <Clock size={12} />
                                )}
                                <span>
                                  {label} ·{' '}
                                  {ack.status === 'delivered'
                                    ? '已回写'
                                    : ack.status === 'failed'
                                      ? '失败'
                                      : '同步中'}
                                </span>
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ) : (
                    <>
                      {msg.is_interrupted ? (
                        <div className="preserved-turn-card">
                          <div className="preserved-turn-head">
                            <span className="preserved-turn-badge">
                              <PauseCircle size={13} />
                              <span>
                                {preservedReasonLabel(msg.abort_reason ?? 'manual_stop')}
                              </span>
                            </span>
                          </div>
                          {hasText && (
                            <div className="msg-text">
                              <MarkdownMessage
                                text={msg.content}
                                participantNames={participantNames}
                              />
                            </div>
                          )}
                        </div>
                      ) : (
                        hasText && (
                          <div className="msg-text">
                            <MarkdownMessage
                              text={msg.content}
                              participantNames={participantNames}
                            />
                          </div>
                        )
                      )}

                      {hasAttachments && (
                        <div
                          className={`msg-attachments${attachments.length === 1 ? ' single' : ''}`}
                        >
                          {attachments.map((att, attIdx) => {
                            const src = attachmentDataUrl(att);
                            const dims =
                              att.width && att.height ? `${att.width} × ${att.height}` : null;
                            return (
                              <button
                                key={`${msg.id}-att-${attIdx}`}
                                type="button"
                                className="msg-attachment-btn"
                                onClick={() => setLightbox({ attachments, index: attIdx })}
                                title={`预览 ${att.file_name}${dims ? ` (${dims})` : ''} · ${formatBytes(att.size_bytes)}`}
                              >
                                {src ? (
                                  <img src={src} alt={att.file_name} loading="lazy" />
                                ) : (
                                  <span className="msg-attachment-fallback">{att.file_name}</span>
                                )}
                                <span className="msg-attachment-overlay" aria-hidden="true">
                                  <ZoomIn size={15} />
                                </span>
                                <span className="msg-attachment-caption">
                                  <span className="msg-attachment-name">{att.file_name}</span>
                                  <span className="msg-attachment-size">
                                    {formatBytes(att.size_bytes)}
                                  </span>
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {msg.referenced_files.length > 0 && (
                        <div className="msg-files">
                          {msg.referenced_files.map((file) => (
                            <span key={file} className="file-pill">
                              <FileCode2 size={12} />
                              {file}
                            </span>
                          ))}
                        </div>
                      )}

                      {(hasText || showReplyAgentBtn) && (
                        <div className="mention-actions">
                          {hasText && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => onSelectDecisionSource(msg)}
                              title="把这条人类或 Agent 消息带入决策预览"
                            >
                              <CheckCircle2 size={12} />
                              <span>设为方案</span>
                            </button>
                          )}
                          {showReplyAgentBtn && sender && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => onReplyToAgent(sender)}
                            >
                              回复 Agent
                            </button>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </article>
              {afterTurns?.map(renderPreservedTurn)}
            </Fragment>
          );
        })}

        {trailingPreserved.map(renderPreservedTurn)}

        {visibleStreaming && (
          <article className="msg-row">
            <Avatar
              name={streamingParticipant?.display_name ?? 'Agent'}
              kind="agent"
              adapterKind={streamingParticipant?.adapter_kind}
              size={36}
            />
            <div className="msg-body">
              <div className="msg-byline">
                <span className="msg-author">{streamingParticipant?.display_name ?? 'Agent'}</span>
                {streamingParticipant && (
                  <span
                    className={`owner-badge ${stableOwnerTone(streamingParticipant.owner_user_id, currentUserId)}`}
                  >
                    {ownerNameForParticipant(streamingParticipant, participants)}的 Agent
                  </span>
                )}
                <span className="state-tag speaking">
                  第 {visibleStreaming.round_index}/{visibleStreaming.round_limit} 轮
                </span>
              </div>
              <div className="streaming-card">
                <div className="streaming-status">
                  <span className="pulse-dot" />
                  <span className="streaming-status-text">{visibleStreaming.status_text}</span>
                  <div className="streaming-status-right">
                    {visibleStreaming.active_file && (
                      <span className="file-pill">
                        <FileCode2 size={12} />
                        {visibleStreaming.active_file}
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn btn-danger-soft btn-sm streaming-stop-btn"
                      onClick={() => void handleStopTurn()}
                      disabled={stoppingTurn}
                      title="停止当前回合（已生成文本会保留在聊天流中）"
                    >
                      <Square size={10} fill="currentColor" />
                      <span>{stoppingTurn ? '停止中…' : '停止'}</span>
                    </button>
                  </div>
                </div>
                {visibleStreaming.delta_text && (
                  <div className="msg-text">
                    <MarkdownMessage
                      text={visibleStreaming.delta_text}
                      participantNames={participantNames}
                    />
                  </div>
                )}
              </div>
            </div>
          </article>
        )}

        <div ref={bottomRef} className="feed-bottom-anchor" />
      </div>

      {streaming && (
        <div className="working-status-float-wrap" role="status" aria-live="polite">
          <div className="working-status-float">
            <div className="working-status-main">
              <span className="pulse-dot" />
              <Avatar
                name={streamingParticipant?.display_name ?? 'Agent'}
                kind="agent"
                adapterKind={streamingParticipant?.adapter_kind}
                size={26}
                round
              />
              <div className="working-status-copy">
                <div className="working-status-top">
                  <span className="working-status-name">
                    {streamingParticipant?.display_name ?? 'Agent'}
                  </span>
                  {streamingParticipant && (
                    <span
                      className={`owner-badge ${stableOwnerTone(streamingParticipant.owner_user_id, currentUserId)}`}
                    >
                      {ownerNameForParticipant(streamingParticipant, participants)}的 Agent
                    </span>
                  )}
                  <span className="state-tag speaking">
                    第 {streaming.round_index}/{streaming.round_limit} 轮
                  </span>
                </div>
                <div className="working-status-sub">
                  <span className="working-status-text">{streaming.status_text}</span>
                  {streaming.active_file && (
                    <span className="file-pill">
                      <FileCode2 size={11} />
                      {streaming.active_file}
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="working-status-actions">
              {streamingParticipant &&
              streamingParticipantMounted &&
              selectedAgent?.id !== streamingParticipant.id ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setSelectedAgentId(streamingParticipant.id)}
                >
                  查看会话
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => scrollFeedToBottom('smooth')}
                >
                  回到底部
                </button>
              )}
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => void handleStopTurn()}
                disabled={stoppingTurn}
                title="立即停止当前 Agent 回合，并保留已生成文本"
              >
                <Square size={11} fill="currentColor" />
                <span>{stoppingTurn ? '停止中…' : '停止'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {lightbox && activeLightboxAttachment && (
        <div
          className="image-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`预览图片 ${activeLightboxAttachment.file_name}`}
          onClick={() => setLightbox(null)}
        >
          <div className="image-lightbox-dialog" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="image-lightbox-close"
              onClick={() => setLightbox(null)}
              title="关闭预览 (Esc)"
              aria-label="关闭图片预览"
            >
              <X size={18} />
            </button>

            <div className="image-lightbox-stage">
              {lightbox.attachments.length > 1 && (
                <button
                  type="button"
                  className="image-lightbox-nav prev"
                  onClick={() =>
                    setLightbox((prev) =>
                      prev
                        ? {
                            ...prev,
                            index:
                              (prev.index - 1 + prev.attachments.length) %
                              prev.attachments.length,
                          }
                        : null,
                    )
                  }
                  title="上一张 (←)"
                  aria-label="上一张图片"
                >
                  <ChevronLeft size={20} />
                </button>
              )}

              {activeLightboxSrc ? (
                <img
                  className="image-lightbox-img"
                  src={activeLightboxSrc}
                  alt={activeLightboxAttachment.file_name}
                />
              ) : (
                <div className="msg-attachment-fallback">无法预览此图片格式</div>
              )}

              {lightbox.attachments.length > 1 && (
                <button
                  type="button"
                  className="image-lightbox-nav next"
                  onClick={() =>
                    setLightbox((prev) =>
                      prev
                        ? {
                            ...prev,
                            index: (prev.index + 1) % prev.attachments.length,
                          }
                        : null,
                    )
                  }
                  title="下一张 (→)"
                  aria-label="下一张图片"
                >
                  <ChevronRight size={20} />
                </button>
              )}
            </div>

            <div className="image-lightbox-bar">
              <span className="image-lightbox-filename">{activeLightboxAttachment.file_name}</span>
              <span className="image-lightbox-meta">
                {activeLightboxAttachment.width && activeLightboxAttachment.height && (
                  <span>
                    {activeLightboxAttachment.width} × {activeLightboxAttachment.height}
                  </span>
                )}
                <span>{formatBytes(activeLightboxAttachment.size_bytes)}</span>
                {lightbox.attachments.length > 1 && (
                  <span>
                    {lightbox.index + 1} / {lightbox.attachments.length}
                  </span>
                )}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
