import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronUp, Clock, Inbox, LoaderCircle, Square, X } from 'lucide-react';
import type { ParticipantSummary, QueuedAgentTurn, StreamingTurnState } from '../types/protocol';
import type { PendingHandoff } from '../utils/pendingHandoffs';
import { useDisclosure } from '../utils/useDisclosure';
import { Avatar, ownerNameForParticipant } from './Avatar';

type Turn = StreamingTurnState | QueuedAgentTurn;

interface TurnActivityProps {
  streaming: StreamingTurnState[];
  queued: QueuedAgentTurn[];
  participants: ParticipantSummary[];
  handoffs: PendingHandoff[];
  onInspectDecision: (decisionId: string) => void;
  selectedAgentId: string | null;
  stoppingKeys: Record<string, boolean>;
  onStop: (turn: Turn) => void;
  onSelectAgent: (id: string | null) => void;
}

export function turnKey(turn: Turn) {
  return 'turn_run_id' in turn ? `turn:${turn.turn_run_id}` : `queued:${turn.participant_id}`;
}

interface ActivityPillProps {
  title: string;
  icon: ReactNode;
  summary: ReactNode;
  children: (close: () => void) => ReactNode;
}

function ActivityPill({ title, icon, summary, children }: ActivityPillProps) {
  const { open, toggle, close, rootRef, triggerRef } = useDisclosure();
  const panelId = useId();
  return (
    <div className="turn-activity" ref={rootRef}>
      <button
        type="button"
        className="turn-activity-pill"
        ref={triggerRef}
        onClick={toggle}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={open ? `收起${title}` : `展开${title}`}
      >
        {icon}
        <span role="status" aria-atomic="true">{summary}</span>
        <ChevronUp size={14} />
      </button>

      {open && (
        <section id={panelId} className="turn-activity-panel" aria-label={title}>
          {children(close)}
        </section>
      )}
    </div>
  );
}

function HandoffList({ items, onSelect }: {
  items: PendingHandoff[];
  onSelect: (id: string) => void;
}) {
  return (
    <>
      <header>
        <strong>待接收的分工</strong>
        <span>查看决策详情</span>
      </header>
      <ul className="activity-handoffs">
        {items.map((item) => (
          <li key={item.decisionId}>
            <button type="button" onClick={() => onSelect(item.decisionId)}>
              <span>
                <strong title={item.title}>{item.title}</strong>
                <span title={item.agents.join('、')}>v{item.version} · {item.agents.join('、')}</span>
              </span>
              <small>{item.count} 项</small>
              <ArrowUpRight size={15} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

export function TurnActivity({
  streaming,
  queued,
  participants,
  selectedAgentId,
  stoppingKeys,
  onStop,
  onSelectAgent,
  handoffs,
  onInspectDecision,
}: TurnActivityProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const turns: Turn[] = [...streaming, ...queued];
  const count = handoffs.reduce((total, h) => total + h.count, 0);
  const both = turns.length > 0 && count > 0;
  // The room list, open drawer and return-to-bottom button all affect the usable width.
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || !both) return;
    const measure = () => setCompact(row.clientWidth < 440);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [both]);

  const merged = both && compact;
  const deferred = queued.filter((turn) => turn.state === 'deferred').length;
  const waiting = queued.length - deferred;
  const summary = [
    streaming.length && `${streaming.length} 进行中`,
    waiting && `${waiting} 排队中`,
    deferred && `${deferred} 待继续`,
  ].filter(Boolean).join(' · ');
  const solo = turns.length === 1 ? turns[0] : null;
  const soloName = solo && participants.find((p) => p.id === solo.participant_id)?.display_name;
  const progress = solo && soloName ? (
    <>
      <strong>{soloName}</strong>
      {'turn_run_id' in solo
        ? `进行中 · ${solo.round_index}/${solo.round_limit} 轮`
        : solo.state === 'deferred' ? '待继续' : '排队中'}
    </>
  ) : summary;
  const handoffList = (close: () => void) => (
    <HandoffList items={handoffs} onSelect={(id) => {
      close();
      onInspectDecision(id);
    }} />
  );

  return (
    <div ref={rowRef} className="activity-row">
      {turns.length > 0 && (
        <ActivityPill
          title={merged ? '讨论进度与待接收分工' : 'Agent 进度'}
          icon={streaming.length ? <LoaderCircle className="spin" size={15} /> : <Clock size={14} />}
          summary={merged ? `${turns.length} 个回合 · ${count} 项待接收` : progress}
        >
          {(close) => <>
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
            {merged && handoffList(close)}
          </>}
        </ActivityPill>
      )}
      {count > 0 && !merged && (
        <ActivityPill
          title="待接收的分工"
          icon={<Inbox className="activity-inbox" size={15} />}
          summary={`${count} 项分工待你接收`}
        >
          {handoffList}
        </ActivityPill>
      )}
    </div>
  );
}
