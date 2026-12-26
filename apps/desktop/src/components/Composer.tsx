import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  AtSign,
  CheckCircle2,
  FastForward,
  FolderPlus,
  Play,
  Plus,
  Send,
  Square,
  Zap,
} from 'lucide-react';
import type {
  DiscoveredSession,
  ParticipantSummary,
  RoomSnapshotPayload,
  StreamingTurnState,
} from '../types/protocol';
import {
  extractProjectName,
  isInternalVeonSession,
  sessionDisplayTitle,
} from '../utils/sessionTree';
import { Avatar, adapterLabel, ownerNameForParticipant } from './Avatar';

interface PendingMention {
  seq: number;
  participants: ParticipantSummary[];
}

interface ComposerProps {
  snapshot: RoomSnapshotPayload;
  streaming: StreamingTurnState | null;
  localSessions: DiscoveredSession[];
  pendingMention: PendingMention | null;
  onSendMessage: (content: string, mentions: string[]) => Promise<void>;
  onCreateDecision: (content: string) => Promise<void>;
  onStartAlignment: () => Promise<void>;
  onContinueAlignment: (extraTurns: number) => Promise<void>;
  onStopTurn: () => Promise<void>;
  onOpenInviteModal: (options?: {
    fromMention?: boolean;
    preselected?: DiscoveredSession;
  }) => void;
}

type MentionOption =
  | { kind: 'in_room'; agent: ParticipantSummary }
  | { kind: 'invite_local'; session: DiscoveredSession }
  | { kind: 'browse_all' };

function parseActiveMentionTrigger(value: string): { start: number; query: string } | null {
  const atIdx = value.lastIndexOf('@');
  if (atIdx === -1) return null;
  if (atIdx > 0 && /[A-Za-z0-9_]/.test(value[atIdx - 1])) return null;
  const tail = value.slice(atIdx + 1);
  if (/[\n]/.test(tail)) return null;
  // Close popover if user already typed a space after a long word
  if (tail.includes('  ')) return null;
  return { start: atIdx, query: tail };
}

export function Composer({
  snapshot,
  streaming,
  localSessions,
  pendingMention,
  onSendMessage,
  onCreateDecision,
  onStartAlignment,
  onContinueAlignment,
  onStopTurn,
  onOpenInviteModal,
}: ComposerProps) {
  const [text, setText] = useState('');
  const [decisionMode, setDecisionMode] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [explicitMentions, setExplicitMentions] = useState<Map<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastSeqRef = useRef(0);

  const { room, participants } = snapshot;
  const isArchived = room.state === 'archived';
  const isSpeaking = room.state === 'agent_speaking' || Boolean(streaming);

  const roomAgents = useMemo(
    () => participants.filter((p) => p.kind === 'agent' && p.status !== 'detached'),
    [participants],
  );
  const hasActiveLiveAgent = roomAgents.some(
    (a) => a.status === 'live' && a.capability_mode === 'active',
  );

  const mountedSessionRefs = useMemo(
    () =>
      new Set(
        roomAgents
          .map((a) => a.local_session_ref)
          .filter((ref): ref is string => Boolean(ref)),
      ),
    [roomAgents],
  );

  const activeTrigger = useMemo(
    () => (decisionMode ? null : parseActiveMentionTrigger(text)),
    [text, decisionMode],
  );
  const filterQuery = (activeTrigger?.query ?? '').trim().toLowerCase();

  const matchingRoomAgents = useMemo(() => {
    if (!filterQuery) return roomAgents;
    return roomAgents.filter(
      (a) =>
        a.display_name.toLowerCase().includes(filterQuery) ||
        adapterLabel(a.adapter_kind).toLowerCase().includes(filterQuery) ||
        (a.role_tag ?? '').toLowerCase().includes(filterQuery),
    );
  }, [roomAgents, filterQuery]);

  const matchingLocalToInvite = useMemo(() => {
    const clean = localSessions.filter(
      (s) => !isInternalVeonSession(s) && !mountedSessionRefs.has(s.session_id),
    );
    const filtered = filterQuery
      ? clean.filter((s) => {
          const project = extractProjectName(s.workspace_path).toLowerCase();
          return (
            s.title.toLowerCase().includes(filterQuery) ||
            project.includes(filterQuery) ||
            adapterLabel(s.adapter_kind).toLowerCase().includes(filterQuery)
          );
        })
      : clean;
    return filtered.slice(0, 4);
  }, [localSessions, mountedSessionRefs, filterQuery]);

  const options = useMemo<MentionOption[]>(() => {
    const list: MentionOption[] = [
      ...matchingRoomAgents.map((agent): MentionOption => ({ kind: 'in_room', agent })),
      ...matchingLocalToInvite.map((session): MentionOption => ({ kind: 'invite_local', session })),
      { kind: 'browse_all' },
    ];
    return list;
  }, [matchingRoomAgents, matchingLocalToInvite]);

  useEffect(() => {
    setHighlightIdx(0);
  }, [filterQuery, popoverOpen]);

  // Insert newly invited or drawer-triggered @mentions cleanly into the composer
  useEffect(() => {
    if (!pendingMention || pendingMention.seq === lastSeqRef.current) return;
    lastSeqRef.current = pendingMention.seq;
    if (pendingMention.participants.length === 0) return;

    const tags = pendingMention.participants.map((p) => `@${p.display_name}`).join(' ');
    setText((prev) => {
      const trigger = parseActiveMentionTrigger(prev);
      if (trigger) {
        return `${prev.slice(0, trigger.start)}${tags} `;
      }
      const needsSpace = prev.length > 0 && !prev.endsWith(' ') && !prev.endsWith('\n');
      return `${prev}${needsSpace ? ' ' : ''}${tags} `;
    });
    setExplicitMentions((prev) => {
      const next = new Map(prev);
      for (const p of pendingMention.participants) {
        next.set(p.display_name, p.id);
      }
      return next;
    });
    setPopoverOpen(false);
    textareaRef.current?.focus();
  }, [pendingMention]);

  const selectInRoomAgent = (agent: ParticipantSummary) => {
    const tag = `@${agent.display_name} `;
    setText((prev) => {
      const trigger = parseActiveMentionTrigger(prev);
      if (trigger) {
        return `${prev.slice(0, trigger.start)}${tag}`;
      }
      const needsSpace = prev.length > 0 && !prev.endsWith(' ') && !prev.endsWith('\n');
      return `${prev}${needsSpace ? ' ' : ''}${tag}`;
    });
    setExplicitMentions((prev) => {
      const next = new Map(prev);
      next.set(agent.display_name, agent.id);
      return next;
    });
    setPopoverOpen(false);
    textareaRef.current?.focus();
  };

  const handleSelectOption = (option: MentionOption) => {
    if (option.kind === 'in_room') {
      selectInRoomAgent(option.agent);
    } else if (option.kind === 'invite_local') {
      setPopoverOpen(false);
      onOpenInviteModal({ fromMention: true, preselected: option.session });
    } else {
      setPopoverOpen(false);
      onOpenInviteModal({ fromMention: true });
    }
  };

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed || busy || isArchived) return;
    setBusy(true);
    try {
      if (decisionMode) {
        await onCreateDecision(trimmed);
        setDecisionMode(false);
      } else {
        // Resolve explicit participant IDs in order of textual appearance
        const resolvedIds: string[] = [];
        const candidates = Array.from(explicitMentions.entries())
          .map(([name, id]) => ({
            id,
            idx: trimmed.toLowerCase().indexOf(`@${name.toLowerCase()}`),
          }))
          .filter((entry) => entry.idx !== -1)
          .sort((a, b) => a.idx - b.idx);
        for (const c of candidates) {
          if (!resolvedIds.includes(c.id)) resolvedIds.push(c.id);
        }
        await onSendMessage(trimmed, resolvedIds);
      }
      setText('');
      setExplicitMentions(new Map());
      setPopoverOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (popoverOpen && options.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightIdx((i) => (i + 1) % options.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightIdx((i) => (i - 1 + options.length) % options.length);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        handleSelectOption(options[highlightIdx] ?? options[0]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setPopoverOpen(false);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const handleChange = (val: string) => {
    setText(val);
    if (decisionMode) return;
    const trigger = parseActiveMentionTrigger(val);
    if (trigger && !trigger.query.includes(' ')) {
      setPopoverOpen(true);
    } else if (!trigger) {
      setPopoverOpen(false);
    }
  };

  if (isArchived) {
    return (
      <div className="composer-wrap">
        <div className="composer-archived">已归档</div>
      </div>
    );
  }

  let runningIndex = 0;

  return (
    <div className="composer-wrap">
      <div className={`composer-box${decisionMode ? ' decision-mode' : ''}`}>
        {popoverOpen && !decisionMode && (
          <div className="mention-popover" role="listbox" aria-label="提及或接入 Agent 会话">
            {matchingRoomAgents.length > 0 && (
              <>
                <div className="mention-group-label">群内 Agent</div>
                {matchingRoomAgents.map((agent) => {
                  const idx = runningIndex;
                  runningIndex += 1;
                  const owner = ownerNameForParticipant(agent, participants);
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      className={`mention-option${highlightIdx === idx ? ' highlighted' : ''}`}
                      onMouseEnter={() => setHighlightIdx(idx)}
                      onClick={() => selectInRoomAgent(agent)}
                    >
                      <Avatar
                        name={agent.display_name}
                        kind="agent"
                        adapterKind={agent.adapter_kind}
                        size={22}
                        round
                      />
                      <span className="mention-opt-main">
                        <span className="mention-opt-name">{agent.display_name}</span>
                        <span className="mention-opt-sub">
                          {owner}的 {adapterLabel(agent.adapter_kind)}
                          {agent.role_tag ? ` · ${agent.role_tag}` : ''}
                        </span>
                      </span>
                      <i
                        className={`status-dot${agent.status === 'live' ? '' : ' offline'}`}
                        style={{ marginLeft: 'auto' }}
                      />
                    </button>
                  );
                })}
              </>
            )}

            {matchingLocalToInvite.length > 0 && (
              <>
                <div className="mention-group-label">本地 Agent 会话</div>
                {matchingLocalToInvite.map((session) => {
                  const idx = runningIndex;
                  runningIndex += 1;
                  return (
                    <button
                      key={`${session.adapter_kind}:${session.session_id}`}
                      type="button"
                      className={`mention-option${highlightIdx === idx ? ' highlighted' : ''}`}
                      onMouseEnter={() => setHighlightIdx(idx)}
                      onClick={() =>
                        handleSelectOption({ kind: 'invite_local', session })
                      }
                    >
                      <Avatar
                        name={adapterLabel(session.adapter_kind)}
                        kind="agent"
                        adapterKind={session.adapter_kind}
                        size={22}
                        round
                      />
                      <span className="mention-opt-main">
                        <span className="mention-opt-name">{sessionDisplayTitle(session)}</span>
                        <span className="mention-opt-sub">
                          {adapterLabel(session.adapter_kind)} ›{' '}
                          {extractProjectName(session.workspace_path)}
                        </span>
                      </span>
                      <span className="invite-pill-mini">+ 邀请</span>
                    </button>
                  );
                })}
              </>
            )}

            {(() => {
              const idx = runningIndex;
              return (
                <button
                  type="button"
                  className={`mention-option mention-browse-btn${highlightIdx === idx ? ' highlighted' : ''}`}
                  onMouseEnter={() => setHighlightIdx(idx)}
                  onClick={() => handleSelectOption({ kind: 'browse_all' })}
                >
                  <FolderPlus size={15} style={{ color: 'var(--accent-primary)', flex: 'none' }} />
                  <span>更多 Agent 会话...</span>
                </button>
              );
            })()}
          </div>
        )}

        <div className="composer-toolbar">
          <div className="toolbar-group">
            <button
              type="button"
              className={`tool-btn${popoverOpen ? ' active-blue' : ''}`}
              onClick={() => {
                setDecisionMode(false);
                setPopoverOpen((v) => !v);
                textareaRef.current?.focus();
              }}
              title="@ Agent"
            >
              <AtSign size={14} />
              <span>@</span>
            </button>
            <button
              type="button"
              className="tool-btn"
              onClick={() => onOpenInviteModal({ fromMention: false })}
              title="接入 Agent"
            >
              <Plus size={14} />
              <span>Agent</span>
            </button>
            <button
              type="button"
              className={`tool-btn${decisionMode ? ' active' : ''}`}
              onClick={() => {
                setDecisionMode((v) => !v);
                setPopoverOpen(false);
                textareaRef.current?.focus();
              }}
              title="群决策"
            >
              <CheckCircle2 size={14} />
              <span>决策</span>
            </button>
          </div>

          <div className="toolbar-group">
            {isSpeaking ? (
              <>
                <span className="interrupt-banner" style={{ fontSize: 12, marginRight: 4 }}>
                  <Zap size={12} />
                  发言中
                </span>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => void onStopTurn()}
                >
                  <Square size={11} fill="currentColor" />
                  <span>停止</span>
                </button>
              </>
            ) : (
              <>
                {room.state === 'awaiting_human' && hasActiveLiveAgent && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void onContinueAlignment(room.default_turn_limit)}
                    title={`让 Agent 继续交替发言 ${room.default_turn_limit} 次`}
                  >
                    <FastForward size={13} />
                    <span>继续讨论 {room.default_turn_limit} 次</span>
                  </button>
                )}
                {hasActiveLiveAgent && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void onStartAlignment()}
                  >
                    <Play size={12} />
                    <span>对齐</span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        <div className="composer-input-row">
          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={2}
            value={text}
            onChange={(e) => handleChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              decisionMode
                ? '输入群决策...'
                : isSpeaking
                  ? '输入消息以打断当前发言...'
                  : '发送消息，输入 @ 提及或接入 Agent'
            }
          />
          <button
            type="button"
            className="btn btn-primary"
            style={
              decisionMode
                ? { background: 'var(--status-green)', borderColor: 'transparent' }
                : undefined
            }
            onClick={() => void submit()}
            disabled={busy || !text.trim()}
          >
            {decisionMode ? <CheckCircle2 size={14} /> : <Send size={14} />}
            <span>{decisionMode ? '同步' : '发送'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
