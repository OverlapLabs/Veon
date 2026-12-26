import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FileCode2,
  GitBranch,
  Layers,
  XCircle,
} from 'lucide-react';
import type {
  ContextPacket,
  DecisionRecord,
  ParticipantSummary,
  RoomMessage,
  RoomSnapshotPayload,
  StreamingTurnState,
} from '../types/protocol';
import {
  Avatar,
  adapterLabel,
  formatShortTime,
  ownerNameForParticipant,
  stableOwnerTone,
} from './Avatar';

interface MessageFeedProps {
  snapshot: RoomSnapshotPayload;
  streaming: StreamingTurnState | null;
  currentUserId: string;
  onInspectContext: () => void;
  onInspectDecisions: () => void;
  onOpenInviteTeammate: () => void;
  onOpenInviteAgent: () => void;
  onReplyToAgent: (agent: ParticipantSummary) => void;
}

function renderFormattedText(text: string, participantNames: string[]) {
  const escaped = participantNames
    .filter((n) => n.trim().length > 0)
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern =
    escaped.length > 0
      ? new RegExp(`(\`[^\`\\n]+\`|@(?:${escaped.join('|')}))`, 'gi')
      : /(`[^`\n]+`)/g;

  return text.split(pattern).map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return <code key={idx}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('@') && escaped.length > 0) {
      return (
        <span key={idx} className="msg-mention">
          {part}
        </span>
      );
    }
    return <span key={idx}>{part}</span>;
  });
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

export function MessageFeed({
  snapshot,
  streaming,
  currentUserId,
  onInspectContext,
  onInspectDecisions,
  onOpenInviteTeammate,
  onOpenInviteAgent,
  onReplyToAgent,
}: MessageFeedProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const { messages, participants, contexts, decisions } = snapshot;

  const participantById = new Map<string, ParticipantSummary>(
    participants.map((p) => [p.id, p]),
  );
  const participantNames = participants
    .filter((p) => p.status !== 'detached')
    .map((p) => p.display_name);
  const currentHumanParticipant = participants.find(
    (p) => p.kind === 'human' && p.owner_user_id === currentUserId,
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, streaming?.delta_text, streaming?.status_text]);

  const streamingParticipant = streaming
    ? participantById.get(streaming.participant_id)
    : undefined;

  const toggleCard = (id: string) => {
    setExpandedCards((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="message-feed" role="log" aria-label="群聊消息流">
      {messages.length === 0 && !streaming && (
        <div className="room-welcome-card">
          <h3>{snapshot.room.title}</h3>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 14 }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenInviteTeammate}>
              邀请队友
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={onOpenInviteAgent}>
              接入 Agent
            </button>
          </div>
        </div>
      )}

      {messages.map((msg, index) => {
        if (msg.kind === 'system') {
          return (
            <div key={msg.id} className="system-divider">
              <span>{msg.content}</span>
            </div>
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
        const ownerName = sender && isAgent ? ownerNameForParticipant(sender, participants) : null;

        const linkedContext =
          msg.kind === 'context_card' ? findContextForMessage(msg, contexts) : undefined;
        const linkedDecision =
          msg.kind === 'decision' ? findDecisionForMessage(msg, decisions) : undefined;

        const prevMsg = index > 0 ? messages[index - 1] : null;
        const isCompactFollowUp =
          msg.kind === 'chat' &&
          prevMsg?.kind === 'chat' &&
          prevMsg.sender_participant_id === msg.sender_participant_id &&
          new Date(msg.created_at).getTime() - new Date(prevMsg.created_at).getTime() < 120_000;

        if (msg.kind === 'context_card') {
          const isExpanded = Boolean(expandedCards[msg.id]);
          return (
            <article key={msg.id} className="msg-row context-notice-row">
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
                        {ownerName && <span className={`owner-badge ${tone}`}>{ownerName}的 Agent</span>}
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

                  {isExpanded && linkedContext?.findings && linkedContext.findings.length > 0 && (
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
          );
        }

        return (
          <article
            key={msg.id}
            className={`msg-row${isCompactFollowUp ? ' compact' : ''}${mentionsCurrentUser ? ' mentions-current-user' : ''}`}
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
                    {msg.content}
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
                  <div className="msg-text">{renderFormattedText(msg.content, participantNames)}</div>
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
                  {mentionsCurrentUser && isAgent && sender && (
                    <div className="mention-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => onReplyToAgent(sender)}
                      >
                        回复 Agent
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </article>
        );
      })}

      {streaming && (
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
                第 {streaming.round_index}/{streaming.round_limit} 轮
              </span>
            </div>
            <div className="streaming-card">
              <div className="streaming-status">
                <span className="pulse-dot" />
                <span>{streaming.status_text}</span>
                {streaming.active_file && (
                  <span className="file-pill" style={{ marginLeft: 'auto' }}>
                    <FileCode2 size={12} />
                    {streaming.active_file}
                  </span>
                )}
              </div>
              {streaming.delta_text && (
                <div className="msg-text">
                  {renderFormattedText(streaming.delta_text, participantNames)}
                </div>
              )}
            </div>
          </div>
        </article>
      )}

      <div ref={bottomRef} />
    </div>
  );
}
