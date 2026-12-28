import { useEffect, useMemo, useState } from 'react';
import {
  Brain,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import type {
  ContextPacket,
  ContextStalenessReport,
  DecisionRecord,
  ParticipantSummary,
  QueuedAgentTurn,
  StreamingTurnState,
  TurnActivityEntry,
} from '../types/protocol';
import {
  Avatar,
  adapterLabel,
  ownerNameForParticipant,
  stableOwnerTone,
} from './Avatar';
import { MarkdownMessage } from './MarkdownMessage';
import { TurnContextBadge } from './TurnContextBadge';

export interface WorkingTurnCardProps {
  turn: StreamingTurnState;
  participant?: ParticipantSummary;
  participants: ParticipantSummary[];
  currentUserId: string;
  participantNames: string[];
  contexts?: ContextPacket[];
  decisions?: DecisionRecord[];
  stalenessByParticipant?: Record<string, ContextStalenessReport>;
  onInspectContext?: () => void;
  stopping: boolean;
  onStop: () => void;
}

export interface QueuedTurnCardProps {
  queued: QueuedAgentTurn;
  participant?: ParticipantSummary;
  participants: ParticipantSummary[];
  currentUserId: string;
  stopping: boolean;
  onStop: () => void;
}

function fileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || filePath;
}

function isThinkingStep(statusText: string): boolean {
  const trimmed = statusText.trim();
  return trimmed.startsWith('思考：') || trimmed.startsWith('思考:');
}

export function WorkingTurnCard({
  turn,
  participant,
  participants,
  currentUserId,
  participantNames,
  contexts = [],
  decisions = [],
  stalenessByParticipant,
  onInspectContext,
  stopping,
  onStop,
}: WorkingTurnCardProps) {
  const [userToggledTrace, setUserToggledTrace] = useState<boolean | null>(null);

  useEffect(() => {
    setUserToggledTrace(null);
  }, [turn.turn_run_id]);

  const steps = useMemo<TurnActivityEntry[]>(
    () => (turn.activity_log ?? []).filter((entry) => entry.status_text.trim()),
    [turn.activity_log],
  );
  const hasDeltaText = turn.delta_text.trim().length > 0;
  const traceExpanded = userToggledTrace ?? false;

  const agentName = participant?.display_name ?? 'Agent';
  const ownerName = participant ? ownerNameForParticipant(participant, participants) : null;
  const tone = participant ? stableOwnerTone(participant.owner_user_id, currentUserId) : 'cool';

  return (
    <article className="msg-row anchored-reply-row">
      <Avatar
        name={agentName}
        kind="agent"
        adapterKind={participant?.adapter_kind}
        size={36}
      />
      <div className="msg-body">
        <div className="msg-byline">
          <span className="msg-author">{agentName}</span>
          {ownerName && <span className={`owner-badge ${tone}`}>{ownerName}的 Agent</span>}
          {participant?.adapter_kind && adapterLabel(participant.adapter_kind) !== agentName && (
            <span className="role-tag">{adapterLabel(participant.adapter_kind)}</span>
          )}
          <span className="state-tag speaking">
            第 {turn.round_index}/{turn.round_limit} 轮
          </span>
        </div>

        <div className="streaming-card working-turn-card">
          <div className="streaming-status">
            <span className="pulse-dot" />
            <span className="streaming-status-text">{turn.status_text || '正在处理回合…'}</span>
            <div className="streaming-status-right">
              {turn.active_file && (
                <span className="file-pill" title={turn.active_file}>
                  <FileCode2 size={12} />
                  {fileBasename(turn.active_file)}
                </span>
              )}
              <button
                type="button"
                className="btn btn-danger-soft btn-sm streaming-stop-btn"
                onClick={onStop}
                disabled={stopping}
                title="停止当前回合（已生成文本会保留在聊天流中）"
              >
                <Square size={10} fill="currentColor" />
                <span>{stopping ? '停止中…' : '停止'}</span>
              </button>
            </div>
          </div>

          {turn.turn_context && (
            <TurnContextBadge
              summary={turn.turn_context}
              currentContexts={contexts}
              currentDecisions={decisions}
              stalenessByParticipant={stalenessByParticipant}
              onInspectContext={onInspectContext}
            />
          )}

          {steps.length > 1 && (
            <div className={`thinking-trace${traceExpanded ? ' expanded' : ''}`}>
              <button
                type="button"
                className="thinking-trace-head"
                onClick={() => setUserToggledTrace(!traceExpanded)}
                aria-expanded={traceExpanded}
              >
                {traceExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>查看进度 · {steps.length} 步</span>
              </button>

              {traceExpanded && (
                <div className="thinking-trace-list" role="list">
                  {steps.map((step, index) => {
                    const isCurrent = !hasDeltaText && index === steps.length - 1;
                    const thinking = isThinkingStep(step.status_text);
                    const basename = step.active_file ? fileBasename(step.active_file) : null;
                    return (
                      <div
                        key={`${index}-${step.timestamp}-${step.status_text}`}
                        className={`thinking-trace-step${isCurrent ? ' current' : ''}`}
                        role="listitem"
                      >
                        {thinking ? (
                          <Brain size={12} />
                        ) : step.active_file ? (
                          <FileCode2 size={12} />
                        ) : (
                          <Wrench size={12} />
                        )}
                        <span className="thinking-trace-text">{step.status_text}</span>
                        {basename && (
                          <span className="file-pill" title={step.active_file ?? undefined}>
                            {basename}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {turn.delta_text && (
            <div className="msg-text">
              <MarkdownMessage text={turn.delta_text} participantNames={participantNames} />
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

export function QueuedTurnCard({
  queued,
  participant,
  participants,
  currentUserId,
  stopping,
  onStop,
}: QueuedTurnCardProps) {
  const agentName = participant?.display_name ?? 'Agent';
  const ownerName = participant ? ownerNameForParticipant(participant, participants) : null;
  const tone = participant ? stableOwnerTone(participant.owner_user_id, currentUserId) : 'cool';
  const isDeferred = queued.state === 'deferred';
  const statusLabel = isDeferred ? '待继续' : '排队中';

  return (
    <article className="msg-row anchored-reply-row queued-turn-card">
      <Avatar name={agentName} kind="agent" adapterKind={participant?.adapter_kind} size={24} round />
      <strong title={agentName}>{agentName}</strong>
      {ownerName && <span className={`owner-badge ${tone}`}>{ownerName}的 Agent</span>}
      <span className="state-tag awaiting">{statusLabel}</span>
      <button
        type="button"
        className="icon-btn"
        onClick={onStop}
        disabled={stopping}
        title={isDeferred ? '取消待继续的回合' : '取消排队'}
        aria-label={`取消 ${agentName} 的${statusLabel}回合`}
      >
        <X size={14} />
      </button>
    </article>
  );
}
