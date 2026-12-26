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

export interface WorkingTurnCardProps {
  turn: StreamingTurnState;
  participant?: ParticipantSummary;
  participants: ParticipantSummary[];
  currentUserId: string;
  participantNames: string[];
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
  stopping,
  onStop,
}: WorkingTurnCardProps) {
  const [userToggledTrace, setUserToggledTrace] = useState<boolean | null>(null);

  useEffect(() => {
    setUserToggledTrace(null);
  }, [turn.turn_run_id]);

  const steps = useMemo<TurnActivityEntry[]>(() => {
    const logged = (turn.activity_log ?? []).filter((entry) => entry.status_text.trim().length > 0);
    if (logged.length > 0) return logged;
    if (turn.status_text.trim().length > 0) {
      return [
        {
          status_text: turn.status_text,
          active_file: turn.active_file,
          timestamp: turn.started_at ?? '',
        },
      ];
    }
    return [];
  }, [turn.activity_log, turn.status_text, turn.active_file, turn.started_at]);

  const hasDeltaText = turn.delta_text.trim().length > 0;
  const traceExpanded = userToggledTrace !== null ? userToggledTrace : !hasDeltaText;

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
          {participant?.adapter_kind && (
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
                  {turn.active_file}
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

          {steps.length > 0 && (
            <div className={`thinking-trace${traceExpanded ? ' expanded' : ''}`}>
              <button
                type="button"
                className="thinking-trace-head"
                onClick={() => setUserToggledTrace(!traceExpanded)}
                aria-expanded={traceExpanded}
              >
                {traceExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>思考与检查轨迹 ({steps.length} 步)</span>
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
  const statusLabel = isDeferred
    ? '已暂缓，等待继续触发'
    : '已预占输出位，排队等待上一位 Agent 完成…';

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
          {participant?.adapter_kind && (
            <span className="role-tag">{adapterLabel(participant.adapter_kind)}</span>
          )}
          <span className="state-tag awaiting">{isDeferred ? '待继续' : '排队中'}</span>
        </div>

        <div className="queued-turn-card">
          <div className="queued-turn-head">
            <span className="queued-dot" />
            <span className="queued-turn-note">{statusLabel}</span>
            <button
              type="button"
              className="btn btn-danger-soft btn-sm streaming-stop-btn"
              onClick={onStop}
              disabled={stopping}
              title={isDeferred ? '取消该待继续回合' : '取消排队中的回合'}
            >
              <X size={12} />
              <span>{stopping ? '取消中…' : '取消'}</span>
            </button>
          </div>
        </div>
      </div>
    </article>
  );
}
