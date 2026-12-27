import { useId } from 'react';
import { ArrowUpRight, ChevronUp, Clock, LoaderCircle, Square, X } from 'lucide-react';
import type { ParticipantSummary, QueuedAgentTurn, StreamingTurnState } from '../types/protocol';
import { useDisclosure } from '../utils/useDisclosure';
import { Avatar, ownerNameForParticipant } from './Avatar';

type Turn = StreamingTurnState | QueuedAgentTurn;

interface TurnActivityProps {
  streaming: StreamingTurnState[];
  queued: QueuedAgentTurn[];
  participants: ParticipantSummary[];
  selectedAgentId: string | null;
  stoppingKeys: Record<string, boolean>;
  onStop: (turn: Turn) => void;
  onSelectAgent: (id: string | null) => void;
}

export function turnKey(turn: Turn) {
  return 'turn_run_id' in turn ? `turn:${turn.turn_run_id}` : `queued:${turn.participant_id}`;
}

export function TurnActivity({
  streaming,
  queued,
  participants,
  selectedAgentId,
  stoppingKeys,
  onStop,
  onSelectAgent,
}: TurnActivityProps) {
  const { open, toggle, close, rootRef, triggerRef } = useDisclosure();
  const panelId = useId();
  const turns: Turn[] = [...streaming, ...queued];
  const deferred = queued.filter((turn) => turn.state === 'deferred').length;
  const waiting = queued.length - deferred;
  const summary = [
    streaming.length && `${streaming.length} 进行中`,
    waiting && `${waiting} 排队中`,
    deferred && `${deferred} 待继续`,
  ].filter(Boolean).join(' · ');
  const solo = turns.length === 1 ? turns[0] : null;
  const soloName = solo && participants.find((p) => p.id === solo.participant_id)?.display_name;

  return (
    <div className="turn-activity" ref={rootRef}>
      <button
        type="button"
        className="turn-activity-pill"
        ref={triggerRef}
        onClick={toggle}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={open ? '收起 Agent 进度' : '展开 Agent 进度'}
      >
        {streaming.length ? <LoaderCircle className="spin" size={15} /> : <Clock size={14} />}
        <span role="status" aria-atomic="true">
          {solo && soloName ? (
            <>
              <strong>{soloName}</strong>
              {'turn_run_id' in solo
                ? `进行中 · ${solo.round_index}/${solo.round_limit} 轮`
                : solo.state === 'deferred' ? '待继续' : '排队中'}
            </>
          ) : summary}
        </span>
        <ChevronUp size={14} />
      </button>

      {open && (
        <section id={panelId} className="turn-activity-panel" aria-label="Agent 进度">
          <header>
            <strong>Agent 进度</strong>
            <span>只读讨论</span>
          </header>
          <ul>
            {turns.map((turn) => {
              const participant = participants.find((p) => p.id === turn.participant_id);
              const name = participant?.display_name ?? 'Agent';
              const selected = participant?.id === selectedAgentId;
              const running = 'turn_run_id' in turn;
              const stopping = Boolean(stoppingKeys[turnKey(turn)]);
              const action = running ? '停止' : '取消';
              const inspect = selected ? '返回全部群聊' : `查看 ${name} 的会话`;
              const status = running
                ? turn.status_text || '正在处理…'
                : turn.state === 'deferred' ? '待继续' : '排队中';
              return (
                <li key={turnKey(turn)}>
                  <Avatar name={name} kind="agent" adapterKind={participant?.adapter_kind} size={28} round />
                  <div className="turn-activity-info">
                    <div>
                      <strong title={name}>{name}</strong>
                      {participant && <span>{ownerNameForParticipant(participant, participants)}的 Agent</span>}
                      {running && <small>第 {turn.round_index}/{turn.round_limit} 轮</small>}
                    </div>
                    <div className={running ? 'running' : 'waiting'}>
                      <span title={status}>{status}</span>
                      {running && turn.active_file && (
                        <span title={turn.active_file}>{turn.active_file.split(/[\\/]/).pop()}</span>
                      )}
                    </div>
                  </div>
                  {participant?.kind === 'agent' && participant.status !== 'detached' && (
                    <button
                      type="button"
                      className="icon-btn"
                      title={inspect}
                      aria-label={inspect}
                      onClick={() => {
                        close();
                        onSelectAgent(selected ? null : participant.id);
                      }}
                    >
                      <ArrowUpRight size={16} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn turn-activity-stop"
                    title={running ? '停止回合并保留已生成的文本' : '取消此回合'}
                    aria-label={`${action} ${name} 的回合`}
                    disabled={stopping}
                    onClick={() => onStop(turn)}
                  >
                    {stopping ? <LoaderCircle className="spin" size={14} />
                      : running ? <Square size={11} fill="currentColor" /> : <X size={15} />}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
