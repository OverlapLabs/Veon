import { useEffect, useRef } from 'react';
import { CheckCircle2, Clock, FileCode2, Layers, XCircle } from 'lucide-react';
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
}

function renderFormattedText(text: string, agentNames: string[]) {
  const escaped = agentNames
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
}: MessageFeedProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const { messages, participants, contexts, decisions } = snapshot;

  const participantById = new Map<string, ParticipantSummary>(
    participants.map((p) => [p.id, p]),
  );
  const agentNames = participants
    .filter((p) => p.kind === 'agent')
    .map((p) => p.display_name);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, streaming?.delta_text, streaming?.status_text]);

  const streamingParticipant = streaming
    ? participantById.get(streaming.participant_id)
    : undefined;

  return (
    <div className="message-feed" role="log" aria-label="群聊消息流">
      {messages.length === 0 && !streaming && (
        <div className="empty-state">
          <h3>群聊已就绪</h3>
          <p style={{ margin: 0, maxWidth: 420, fontSize: 13 }}>
            点击右上角「挂载会话」把你和队友的本地 AI 会话带进群里，或直接发送消息、输入{' '}
            <code>@Agent</code> 发起协作。
          </p>
        </div>
      )}

      {messages.map((msg) => {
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
        const tone = sender ? stableOwnerTone(sender.owner_user_id, currentUserId) : 'cool';
        const ownerName = sender && isAgent ? ownerNameForParticipant(sender, participants) : null;

        const linkedContext =
          msg.kind === 'context_card' ? findContextForMessage(msg, contexts) : undefined;
        const linkedDecision =
          msg.kind === 'decision' ? findDecisionForMessage(msg, decisions) : undefined;

        return (
          <article key={msg.id} className="msg-row">
            <Avatar
              name={senderName}
              kind={sender?.kind ?? 'human'}
              adapterKind={sender?.adapter_kind}
              size={36}
            />
            <div className="msg-body">
              <div className="msg-byline">
                <span className="msg-author">{senderName}</span>
                {isAgent && ownerName && (
                  <span className={`owner-badge ${tone}`}>{ownerName}的 Agent</span>
                )}
                {sender?.role_tag && <span className="role-tag">{sender.role_tag}</span>}
                <time className="msg-time">{formatShortTime(msg.created_at)}</time>
              </div>

              {msg.kind === 'context_card' ? (
                <div className="card-block context">
                  <div className="card-header">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <Layers size={14} />
                      已分享 L0 会话摘要
                      {linkedContext ? ` · v${linkedContext.version}` : ''}
                    </span>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={onInspectContext}>
                      查看完整 L0
                    </button>
                  </div>
                  <div className="msg-text">{msg.content}</div>
                  {linkedContext?.branch_name && (
                    <div style={{ marginTop: 6, fontSize: 12, color: 'var(--text-muted)' }}>
                      分支：<code>{linkedContext.branch_name}</code>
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
                </div>
              ) : msg.kind === 'decision' ? (
                <div className="card-block decision">
                  <div className="card-header">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <CheckCircle2 size={14} />
                      团队决策 · 已发起本地同步
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={onInspectDecisions}
                    >
                      同步详情
                    </button>
                  </div>
                  <div className="msg-text">{msg.content}</div>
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
                  <div className="msg-text">{renderFormattedText(msg.content, agentNames)}</div>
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
                  {renderFormattedText(streaming.delta_text, agentNames)}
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
