import { useEffect, useLayoutEffect, useMemo, useRef, useState, type WheelEvent } from 'react';
import type { InspectDecision } from '../utils/assignmentState';
import { flushSync } from 'react-dom';
import {
  AlertTriangle,
  ArrowDown,
  ArrowDownToLine,
  ArrowUpRight,
  ArrowLeft,
  AtSign,
  BookmarkCheck,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  FileCode2,
  GitBranch,
  History,
  Layers,
  LoaderCircle,
  PauseCircle,
  Reply,
  Sparkles,
  UserPlus,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  BackgroundL0SummaryState,
  Checkpoint,
  ContextPacket,
  ContextStalenessReport,
  DecisionRecord,
  MessageAttachment,
  ParticipantSummary,
  PreservedTurn,
  QueuedAgentTurn,
  RoomMessage,
  RoomSnapshotPayload,
  StreamingTurnState,
  TurnAbortReason,
} from '../types/protocol';
import { collapseDuplicateContextCards } from '../utils/contextCard';
import { formatBytes } from '../utils/imageAttachment';
import { AttachmentImage, useAttachmentUrl } from './AttachmentImage';
import { findDecisionForMessage, latestRevision, messageMatchesAgent } from '../utils/decisionMessage';
import { decisionAgentName } from '../utils/decisionAgent';
import type { RoomAttention } from './AttentionList';
import { handoffSignoffs } from '../utils/handoffSignoffs';
import { PinnedSignals } from './PinnedSignals';
import { activePin, currentQueue, draftHistory, latestBoundary, roomHistory } from '../utils/round';
import { DecisionProgress } from './DecisionProgress';
import { useContextTarget } from './ContextMenu';
import { MessageReference, useReferenceJump, type RevealSource } from './MessageReference';
import { MessageActions, SelectionBar } from './MessageActions';
import { AgentReplyCard } from './AgentReplyCard';
import {
  Avatar,
  AgentAttribution,
  formatShortTime,
  ownerNameForParticipant,
  stableOwnerTone,
} from './Avatar';
import { MarkdownMessage } from './MarkdownMessage';
import { OpeningCardMessage } from './OpeningCardMessage';
import { TurnContextBadge } from './TurnContextBadge';
import { TurnActivity, turnKey } from './TurnActivity';
import { QueuedTurnCard, WorkingTurnCard } from './WorkingTurnCard';
import { AssignmentSummary } from './AssignmentSummary';
import type { ExecutionFeedbackSeed } from './ExecutionFeedbackDialog';
import { feedPosition, followBehavior } from '../utils/feedScroll';
import { useFeedRead } from './useFeedRead';

export interface StopTurnTarget {
  participantId?: string;
  turnRunId?: string;
}

interface MessageFeedProps {
  snapshot: RoomSnapshotPayload;
  onRevealSource: RevealSource;
  historyTarget: { roomId: string; messageId: string } | null;
  unread?: ReadonlySet<string>;
  onRead: (roomId: string, messages: RoomMessage[]) => void;
  loadingOlderMessages?: boolean;
  onLoadOlderMessages?: () => Promise<void> | void;
  streamingTurns: StreamingTurnState[];
  preservedTurns: PreservedTurn[];
  stalenessByParticipant?: Record<string, ContextStalenessReport>;
  l0SummariesByParticipant?: Record<string, BackgroundL0SummaryState>;
  currentUserId: string;
  selectedAgentId: string | null;
  onSelectAgent: (agentId: string | null) => void;
  onInspectContext: () => void;
  onRetryL0Summary?: (agent: ParticipantSummary) => void;
  onInspectDecisions: InspectDecision;
  onTakeDecision: (decision: DecisionRecord) => void;
  onOpenInviteTeammate: () => void;
  onPair?: (message: RoomMessage) => void;
  onInvite: (message: RoomMessage) => void;
  onCheck: (message: RoomMessage) => void;
  onReplyToAgent: (agent?: ParticipantSummary, message?: RoomMessage, quoteOnly?: boolean) => void;
  onSummary: (messages: RoomMessage[], onDone?: () => void) => void;
  onTake: (messages: RoomMessage[], onDone?: () => void) => void;
  onSelectDecisionSource: (messages: RoomMessage[]) => void;
  attention: RoomAttention;
  onOpenFeedback: (seed: ExecutionFeedbackSeed) => void;
  onResolveCheckpoint?: (checkpointId: string) => Promise<void>;
  onStopTurn: (target?: StopTurnTarget) => Promise<void>;
  onDismissPreservedTurn: (turnRunId: string) => void;
}

const DECISION_BOUNDARY_LABEL = '本轮讨论结束';
const LIGHTBOX_MIN_ZOOM = 0.5;
const LIGHTBOX_MAX_ZOOM = 3;
const LIGHTBOX_ZOOM_STEP = 0.25;

interface LightboxState {
  roomId: string;
  messageId: string;
  attachments: MessageAttachment[];
  index: number;
}

interface SavedFeedScroll {
  scrollTop: number;
  isNearBottom: boolean;
}

interface ScrollAnchor {
  key: string;
  offset: number;
}

function clampZoom(value: number): number {
  return Math.min(LIGHTBOX_MAX_ZOOM, Math.max(LIGHTBOX_MIN_ZOOM, Math.round(value * 100) / 100));
}

function findTimelineNode(feed: HTMLElement, key: string): HTMLElement | null {
  const nodes = feed.querySelectorAll<HTMLElement>('[data-timeline-key]');
  for (let i = 0; i < nodes.length; i += 1) {
    if (nodes[i].dataset.timelineKey === key) return nodes[i];
  }
  return null;
}

type TimelineItem =
  | {
      kind: 'message';
      key: string;
      msg: RoomMessage;
      isAnchored: boolean;
      isCompact: boolean;
    }
  | {
      kind: 'decision-boundary';
      key: string;
    }
  | {
      kind: 'checkpoint';
      key: string;
      checkpoint: Checkpoint;
    }
  | {
      kind: 'preserved';
      key: string;
      turn: PreservedTurn;
      isAnchored: boolean;
    }
  | {
      kind: 'streaming';
      key: string;
      turn: StreamingTurnState;
    }
  | {
      kind: 'queued';
      key: string;
      queued: QueuedAgentTurn;
    };

function hasDecisionProposalHint(content: string): boolean {
  if (!content) return false;
  return (
    content.includes('<!-- veon:propose_decision') ||
    /##\s*建议定案|建议定案[：:]/.test(content)
  );
}

function findContextForMessage(
  msg: RoomMessage,
  contexts: ContextPacket[],
): ContextPacket | undefined {
  if (!msg.sender_participant_id) return undefined;
  return contexts.find((c) => c.participant_id === msg.sender_participant_id);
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
  historyTarget,
  onRevealSource,
  unread,
  onRead,
  loadingOlderMessages = false,
  onLoadOlderMessages,
  streamingTurns,
  preservedTurns,
  stalenessByParticipant,
  l0SummariesByParticipant,
  currentUserId,
  selectedAgentId,
  onSelectAgent,
  onInspectContext,
  onRetryL0Summary,
  onInspectDecisions,
  onTakeDecision,
  onOpenInviteTeammate,
  onReplyToAgent,
  onPair,
  onInvite,
  onCheck,
  onTake,
  onSummary,
  onSelectDecisionSource,
  attention,
  onOpenFeedback,
  onResolveCheckpoint,
  onStopTurn,
  onDismissPreservedTurn,
}: MessageFeedProps) {
  const feedRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const autoScrollingUntilRef = useRef(0);
  const isRestoringScrollRef = useRef(false);
  const restoreRafRef = useRef<number | null>(null);
  const lastFeedSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const pendingPrependRef = useRef<{ roomId: string; prevScrollHeight: number; prevScrollTop: number } | null>(null);
  const scrollAnchorRef = useRef<ScrollAnchor | null>(null);
  const scrollMemoryRef = useRef<Map<string, SavedFeedScroll>>(new Map());
  const activeContextKeyRef = useRef(`${snapshot.room.id}::${selectedAgentId ?? '__all__'}`);
  const scrollTrackRef = useRef<{
    roomId: string;
    viewKey: string;
    lastMessageId: string | null;
  }>({
    roomId: snapshot.room.id,
    viewKey: selectedAgentId ?? '__all__',
    lastMessageId: null,
  });
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [expandedHistory, setExpandedHistory] = useState<string | null>(null);
  const [stoppingKeys, setStoppingKeys] = useState<Record<string, boolean>>({});
  const [position, setPosition] = useState<ReturnType<typeof feedPosition>>('bottom');
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const [lightboxZoom, setLightboxZoom] = useState(1);
  const [lightboxDownloaded, setLightboxDownloaded] = useState(false);
  const downloadFeedbackTimerRef = useRef<number | null>(null);

  const { room, messages, participants, contexts, decisions, checkpoints } = snapshot;
  const firstLoadedSeq = messages[0]?.seq ?? null;
  const hasOlderOnServer = Boolean(snapshot.has_more_messages);
  const isArchived = room.state === 'archived';
  const latestSealingCheckpoint = useMemo(() => latestBoundary(checkpoints), [checkpoints]);
  const activePinnedCheckpoints = useMemo(
    () => checkpoints.filter((cp) => activePin(cp, latestSealingCheckpoint?.round_id ?? 0)),
    [checkpoints, latestSealingCheckpoint],
  );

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

  // Reset lightbox and in-flight stop markers when switching rooms.
  useEffect(() => {
    setLightbox(null);
    setStoppingKeys({});
  }, [room.id]);

  // Reset lightbox zoom & download state whenever lightbox opens/closes or image changes.
  useEffect(() => {
    setLightboxZoom(1);
    setLightboxDownloaded(false);
    if (downloadFeedbackTimerRef.current !== null) {
      window.clearTimeout(downloadFeedbackTimerRef.current);
      downloadFeedbackTimerRef.current = null;
    }
  }, [lightbox]);

  // Clean up any pending timers / animation frames on unmount.
  useEffect(() => {
    return () => {
      if (restoreRafRef.current !== null) {
        window.cancelAnimationFrame(restoreRafRef.current);
        restoreRafRef.current = null;
      }
      if (downloadFeedbackTimerRef.current !== null) {
        window.clearTimeout(downloadFeedbackTimerRef.current);
        downloadFeedbackTimerRef.current = null;
      }
    };
  }, []);

  // Lightbox keyboard navigation (Escape, ArrowLeft, ArrowRight, +, -, 0).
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
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        setLightboxZoom((z) => clampZoom(z + LIGHTBOX_ZOOM_STEP));
      } else if (e.key === '-') {
        e.preventDefault();
        setLightboxZoom((z) => clampZoom(z - LIGHTBOX_ZOOM_STEP));
      } else if (e.key === '0') {
        e.preventDefault();
        setLightboxZoom(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightbox]);

  const selectedAgent = useMemo(
    () => (selectedAgentId ? mountedAgents.find((a) => a.id === selectedAgentId) ?? null : null),
    [mountedAgents, selectedAgentId],
  );
  const filterLabel = selectedAgent ? decisionAgentName(selectedAgent, participants) : '';

  const historyKey = [room.id, selectedAgentId, latestSealingCheckpoint?.id].join('/');
  const references = useReferenceJump(historyKey, historyTarget, onRevealSource);
  const messagesBySeq = useMemo(() => new Map(messages.map(m => [m.seq, m])), [messages]);
  const showHistoricalRounds = expandedHistory === historyKey;
  useEffect(() => setExpandedHistory(null), [historyKey]);

  const scopedMessages = useMemo(() => {
    const deduped = collapseDuplicateContextCards(messages, checkpoints);
    return selectedAgent
      ? deduped.filter((msg) => messageMatchesAgent(msg, selectedAgent, decisions, checkpoints))
      : deduped;
  }, [selectedAgent, messages, decisions, checkpoints]);
  const history = useMemo(() => roomHistory(scopedMessages, latestSealingCheckpoint),
    [scopedMessages, latestSealingCheckpoint]);
  const visibleMessages = showHistoricalRounds ? scopedMessages : history.current;

  const messageMenu = useContextTarget();
  const [selectedIds, setSelectedIds] = useState<Set<string> | null>(null);
  useEffect(() => setSelectedIds(null), [historyKey]);
  const selectedMessages = selectedIds ? visibleMessages.filter((m) => selectedIds.has(m.id)) : [];
  const toggleMessage = (id: string) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const activeStreamingParticipantIds = useMemo(
    () => new Set(streamingTurns.map((t) => t.participant_id)),
    [streamingTurns],
  );

  const allQueuedTurns = useMemo(
    () =>
      currentQueue(snapshot.queued_turns, latestSealingCheckpoint).filter(
        (q) => !activeStreamingParticipantIds.has(q.participant_id),
      ),
    [snapshot.queued_turns, latestSealingCheckpoint, activeStreamingParticipantIds],
  );

  const visibleStreamingTurns = useMemo(
    () =>
      selectedAgent
        ? streamingTurns.filter((t) => t.participant_id === selectedAgent.id)
        : streamingTurns,
    [streamingTurns, selectedAgent],
  );

  const visibleQueuedTurns = useMemo(
    () =>
      selectedAgent
        ? allQueuedTurns.filter((q) => q.participant_id === selectedAgent.id)
        // Keep placeholders beside their trigger. The pill owns the unanchored queue.
        : allQueuedTurns.filter((q) => q.trigger_seq != null &&
            visibleMessages.some((m) => m.seq === q.trigger_seq)),
    [allQueuedTurns, selectedAgent, visibleMessages],
  );

  const scopedDrafts = useMemo(() => {
    const filtered = selectedAgent
      ? preservedTurns.filter((t) => t.participant_id === selectedAgent.id)
      : preservedTurns;
    return [...filtered].sort((a, b) => {
      if (a.after_seq !== b.after_seq) return a.after_seq - b.after_seq;
      return a.created_at.localeCompare(b.created_at);
    });
  }, [preservedTurns, selectedAgent]);
  const foldedDrafts = useMemo(() => draftHistory(scopedDrafts, latestSealingCheckpoint),
    [scopedDrafts, latestSealingCheckpoint]);
  const visiblePreservedTurns = showHistoricalRounds ? scopedDrafts : foldedDrafts.current;
  const historyCount = history.count + foldedDrafts.count;
  const canCollapseHistory = showHistoricalRounds && historyCount > 0;
  const returnLabel = canCollapseHistory ? '收起历史消息并回到底部' : '回到底部';

  // A quote is a link, not a thread. Keep ordinary replies in server sequence order.
  // Only live Agent turns keep their original slot when the final answer replaces the working card.
  const timelineItems = useMemo<TimelineItem[]>(() => {
    const visibleSeqSet = new Set(visibleMessages.map((m) => m.seq));
    const rootMessages: RoomMessage[] = [];
    const repliesBySeq = new Map<number, RoomMessage[]>();

    for (const msg of visibleMessages) {
      const anchorSeq = msg.turn_run_id ? msg.reply_to_seq : null;
      if (
        anchorSeq !== null &&
        anchorSeq !== undefined &&
        anchorSeq !== msg.seq &&
        visibleSeqSet.has(anchorSeq)
      ) {
        const list = repliesBySeq.get(anchorSeq);
        if (list) {
          list.push(msg);
        } else {
          repliesBySeq.set(anchorSeq, [msg]);
        }
      } else {
        rootMessages.push(msg);
      }
    }

    const preservedBySeq = new Map<number, PreservedTurn[]>();
    const trailingPreserved: PreservedTurn[] = [];
    for (const turn of visiblePreservedTurns) {
      if (visibleSeqSet.has(turn.after_seq)) {
        const list = preservedBySeq.get(turn.after_seq);
        if (list) {
          list.push(turn);
        } else {
          preservedBySeq.set(turn.after_seq, [turn]);
        }
      } else {
        trailingPreserved.push(turn);
      }
    }

    const streamingBySeq = new Map<number, StreamingTurnState[]>();
    const trailingStreaming: StreamingTurnState[] = [];
    for (const turn of visibleStreamingTurns) {
      const anchorSeq = turn.trigger_seq;
      if (anchorSeq !== null && anchorSeq !== undefined && visibleSeqSet.has(anchorSeq)) {
        const list = streamingBySeq.get(anchorSeq);
        if (list) {
          list.push(turn);
        } else {
          streamingBySeq.set(anchorSeq, [turn]);
        }
      } else {
        trailingStreaming.push(turn);
      }
    }

    const queuedBySeq = new Map<number, QueuedAgentTurn[]>();
    const trailingQueued: QueuedAgentTurn[] = [];
    for (const queued of visibleQueuedTurns) {
      const anchorSeq = queued.trigger_seq;
      if (anchorSeq !== null && anchorSeq !== undefined && visibleSeqSet.has(anchorSeq)) {
        const list = queuedBySeq.get(anchorSeq);
        if (list) {
          list.push(queued);
        } else {
          queuedBySeq.set(anchorSeq, [queued]);
        }
      } else {
        trailingQueued.push(queued);
      }
    }

    const checkpointsByBoundarySeq = new Map<number, Checkpoint[]>();
    if (!selectedAgent) {
      for (const cp of checkpoints) {
        if (cp.boundary_seq > 0 && visibleSeqSet.has(cp.boundary_seq)) {
          const list = checkpointsByBoundarySeq.get(cp.boundary_seq);
          if (list) list.push(cp);
          else checkpointsByBoundarySeq.set(cp.boundary_seq, [cp]);
        }
      }
    }

    const items: TimelineItem[] = [];
    const visitedMessageIds = new Set<string>();
    let prevNonAnchoredMsg: RoomMessage | null = null;
    let prevItemWasMessage = false;

    const appendSubtree = (msg: RoomMessage, isAnchored: boolean) => {
      if (visitedMessageIds.has(msg.id)) return;
      visitedMessageIds.add(msg.id);

      const isCompact =
        !isAnchored &&
        !msg.reply_to_seq &&
        prevItemWasMessage &&
        prevNonAnchoredMsg !== null &&
        msg.kind === 'chat' &&
        !msg.is_interrupted &&
        !prevNonAnchoredMsg.is_interrupted &&
        prevNonAnchoredMsg.kind === 'chat' &&
        prevNonAnchoredMsg.sender_participant_id === msg.sender_participant_id &&
        new Date(msg.created_at).getTime() - new Date(prevNonAnchoredMsg.created_at).getTime() <
          120_000;

      items.push({
        kind: 'message',
        key: msg.id,
        msg,
        isAnchored,
        isCompact,
      });
      if (msg.kind === 'decision') {
        items.push({ kind: 'decision-boundary', key: `boundary-${msg.id}` });
      }

      if (!isAnchored) {
        prevNonAnchoredMsg = msg;
        prevItemWasMessage = true;
      } else {
        prevItemWasMessage = false;
      }

      const boundaryCps = checkpointsByBoundarySeq.get(msg.seq);
      if (boundaryCps) {
        for (const cp of boundaryCps) {
          items.push({
            kind: 'checkpoint',
            key: `cp-${cp.id}`,
            checkpoint: cp,
          });
          prevItemWasMessage = false;
        }
      }

      const childReplies = repliesBySeq.get(msg.seq);
      if (childReplies) {
        for (const child of childReplies) {
          appendSubtree(child, true);
        }
      }

      const anchoredPreserved = preservedBySeq.get(msg.seq);
      if (anchoredPreserved) {
        for (const turn of anchoredPreserved) {
          items.push({
            kind: 'preserved',
            key: `preserved-${turn.turn_run_id}`,
            turn,
            isAnchored: true,
          });
          prevItemWasMessage = false;
        }
      }

      const anchoredStreaming = streamingBySeq.get(msg.seq);
      if (anchoredStreaming) {
        for (const turn of anchoredStreaming) {
          items.push({
            kind: 'streaming',
            key: `streaming-${turn.turn_run_id}`,
            turn,
          });
          prevItemWasMessage = false;
        }
      }

      const anchoredQueued = queuedBySeq.get(msg.seq);
      if (anchoredQueued) {
        anchoredQueued.forEach((queued, idx) => {
          items.push({
            kind: 'queued',
            key: `queued-${queued.participant_id}-${queued.trigger_seq ?? 'anchor'}-${idx}`,
            queued,
          });
          prevItemWasMessage = false;
        });
      }
    };

    for (const root of rootMessages) {
      appendSubtree(root, false);
    }

    // Cycle safety guard: ensure every visible message renders even if reply_to_seq had a cycle.
    for (const msg of visibleMessages) {
      if (!visitedMessageIds.has(msg.id)) {
        appendSubtree(msg, false);
      }
    }

    for (const turn of trailingPreserved) {
      items.push({
        kind: 'preserved',
        key: `preserved-${turn.turn_run_id}`,
        turn,
        isAnchored: false,
      });
    }

    for (const turn of trailingStreaming) {
      items.push({
        kind: 'streaming',
        key: `streaming-${turn.turn_run_id}`,
        turn,
      });
    }

    trailingQueued.forEach((queued, idx) => {
      items.push({
        kind: 'queued',
        key: `queued-${queued.participant_id}-tail-${idx}`,
        queued,
      });
    });

    return items;
  }, [
    checkpoints,
    selectedAgent,
    visibleMessages,
    visiblePreservedTurns,
    visibleStreamingTurns,
    visibleQueuedTurns,
  ]);

  const captureScrollAnchor = () => {
    const feed = feedRef.current;
    if (!feed) {
      scrollAnchorRef.current = null;
      return;
    }
    const feedRect = feed.getBoundingClientRect();
    const nodes = feed.querySelectorAll<HTMLElement>('[data-timeline-key]');
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const rect = node.getBoundingClientRect();
      if (rect.bottom > feedRect.top + 4) {
        const key = node.dataset.timelineKey;
        if (key) {
          scrollAnchorRef.current = {
            key,
            offset: rect.top - feedRect.top,
          };
          return;
        }
      }
    }
    scrollAnchorRef.current = null;
  };

  const scrollFeedToBottom = (requested: ScrollBehavior) => {
    const behavior = followBehavior(requested, performance.now() < autoScrollingUntilRef.current,
      requested === 'smooth' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const feed = feedRef.current;
    if (feed) {
      if (behavior === 'auto') {
        autoScrollingUntilRef.current = 0;
        feed.scrollTop = feed.scrollHeight;
      } else {
        autoScrollingUntilRef.current = performance.now() + 900;
        feed.scrollTo({ top: feed.scrollHeight, behavior });
      }
      return;
    }
    bottomRef.current?.scrollIntoView({ behavior, block: 'end' });
  };

  const jumpToBottom = (behavior: ScrollBehavior) => {
    isNearBottomRef.current = true;
    scrollAnchorRef.current = null;
    setPosition('bottom');
    scrollFeedToBottom(behavior);
    const feed = feedRef.current;
    if (feed) {
      scrollMemoryRef.current.set(activeContextKeyRef.current, {
        scrollTop: behavior === 'auto' ? feed.scrollTop : feed.scrollHeight,
        isNearBottom: true,
      });
    }
  };

  const handleFeedScroll = () => {
    const feed = feedRef.current;
    if (!feed || isRestoringScrollRef.current) return;

    const prevSize = lastFeedSizeRef.current;
    if (
      (prevSize.width > 0 || prevSize.height > 0) &&
      (feed.clientWidth !== prevSize.width || feed.clientHeight !== prevSize.height)
    ) {
      // Ignore transient clamp scroll events triggered mid-resize before ResizeObserver adjusts.
      return;
    }

    const distanceToBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
    const nextPosition = feedPosition(distanceToBottom);
    if (nextPosition === 'bottom') {
      if (distanceToBottom <= 1) autoScrollingUntilRef.current = 0;
      isNearBottomRef.current = true;
      scrollAnchorRef.current = null;
      setPosition('bottom');
      scrollMemoryRef.current.set(activeContextKeyRef.current, {
        scrollTop: feed.scrollTop,
        isNearBottom: true,
      });
      return;
    }
    if (performance.now() < autoScrollingUntilRef.current) {
      return;
    }
    isNearBottomRef.current = false;
    setPosition(nextPosition);
    captureScrollAnchor();
    scrollMemoryRef.current.set(activeContextKeyRef.current, {
      scrollTop: feed.scrollTop,
      isNearBottom: false,
    });
  };

  const cancelAutoScrollOnUserInput = () => {
    autoScrollingUntilRef.current = 0;
  };

  const toggleHistory = () => {
    cancelAutoScrollOnUserInput();
    // Measure the updated feed even when adding or removing rows fires no scroll event.
    flushSync(() => {
      if (showHistoricalRounds) setSelectedIds(null);
      setExpandedHistory(showHistoricalRounds ? null : historyKey);
    });
    if (showHistoricalRounds) {
      jumpToBottom('auto');
    } else {
      if (feedRef.current) feedRef.current.scrollTop = 0;
      handleFeedScroll();
    }
  };

  // Preserve viewport position when older messages are prepended to the top of the feed.
  useLayoutEffect(() => {
    const pending = pendingPrependRef.current;
    if (!pending) return;
    if (pending.roomId !== room.id) {
      pendingPrependRef.current = null;
      return;
    }
    const feed = feedRef.current;
    if (feed && feed.scrollHeight > pending.prevScrollHeight) {
      feed.scrollTop = pending.prevScrollTop + (feed.scrollHeight - pending.prevScrollHeight);
      pendingPrependRef.current = null;
      handleFeedScroll();
    }
  }, [room.id, firstLoadedSeq, messages.length]);

  const handleLoadOlder = () => {
    if (!onLoadOlderMessages || loadingOlderMessages) return;
    cancelAutoScrollOnUserInput();
    const feed = feedRef.current;
    if (feed) {
      pendingPrependRef.current = {
        roomId: room.id,
        prevScrollHeight: feed.scrollHeight,
        prevScrollTop: feed.scrollTop,
      };
    }
    void Promise.resolve(onLoadOlderMessages()).finally(() => {
      // Clear pending guard if the fetch returned no additional messages.
      if (pendingPrependRef.current?.roomId === room.id) {
        window.requestAnimationFrame(() => {
          if (pendingPrependRef.current?.roomId === room.id) {
            pendingPrependRef.current = null;
          }
        });
      }
    });
  };

  // Preserve reading position (or stay glued to bottom) when RightDrawer opens/closes or window resizes.
  useEffect(() => {
    const feed = feedRef.current;
    if (!feed || typeof ResizeObserver === 'undefined') return;

    lastFeedSizeRef.current = {
      width: feed.clientWidth,
      height: feed.clientHeight,
    };

    const observer = new ResizeObserver(() => {
      const currentFeed = feedRef.current;
      if (!currentFeed) return;

      const nextWidth = currentFeed.clientWidth;
      const nextHeight = currentFeed.clientHeight;
      const prevSize = lastFeedSizeRef.current;
      if (prevSize.width === nextWidth && prevSize.height === nextHeight) {
        return;
      }
      lastFeedSizeRef.current = { width: nextWidth, height: nextHeight };

      if (prevSize.width === 0 && prevSize.height === 0) {
        return;
      }
      if (isRestoringScrollRef.current) {
        return;
      }

      if (isNearBottomRef.current) {
        autoScrollingUntilRef.current = 0;
        currentFeed.scrollTop = currentFeed.scrollHeight;
        setPosition('bottom');
        scrollMemoryRef.current.set(activeContextKeyRef.current, {
          scrollTop: currentFeed.scrollTop,
          isNearBottom: true,
        });
        return;
      }

      const anchor = scrollAnchorRef.current;
      if (anchor) {
        const anchorNode = findTimelineNode(currentFeed, anchor.key);
        if (anchorNode) {
          const nextOffset =
            anchorNode.getBoundingClientRect().top - currentFeed.getBoundingClientRect().top;
          const delta = nextOffset - anchor.offset;
          if (Math.abs(delta) > 0.5) {
            currentFeed.scrollTop += delta;
          }
        } else {
          captureScrollAnchor();
        }
      }

      const distanceToBottom =
        currentFeed.scrollHeight - currentFeed.scrollTop - currentFeed.clientHeight;
      setPosition(feedPosition(distanceToBottom));
      scrollMemoryRef.current.set(activeContextKeyRef.current, {
        scrollTop: currentFeed.scrollTop,
        isNearBottom: isNearBottomRef.current,
      });
    });

    observer.observe(feed);
    return () => observer.disconnect();
  }, []);

  const pendingReplies = useMemo(() => new Set(attention.items.flatMap((item) =>
    item.message ? [item.message.id] : [])), [attention.items]);
  const inbox = attention.editingReplyId
    ? { ...attention, items: attention.items.filter((item) => item.message?.id !== attention.editingReplyId) }
    : attention;
  const hasWorkingFloat = !selectedIds && (
    streamingTurns.length > 0 || allQueuedTurns.length > 0 || inbox.items.length > 0
  );
  // Revealing a sealed round is a reading action, not a new incoming message.
  const lastVisibleMessage = history.current.at(-1);
  const lastVisibleMessageId = lastVisibleMessage?.id ?? null;
  const lastVisibleMessageIsMine = Boolean(
    lastVisibleMessage &&
      currentHumanParticipant &&
      lastVisibleMessage.sender_participant_id === currentHumanParticipant.id,
  );

  const streamingFollowSignature = useMemo(
    () =>
      visibleStreamingTurns
        .map(
          (t) =>
            `${t.turn_run_id}:${t.delta_text.length}:${t.activity_log.length}:${t.status_text}:${t.active_file ?? ''}`,
        )
        .join('|'),
    [visibleStreamingTurns],
  );

  // Decide before the previous animation's scroll event sees the newly appended rows.
  useLayoutEffect(() => {
    const viewKey = selectedAgentId ?? '__all__';
    const nextContextKey = `${room.id}::${viewKey}`;
    const prev = scrollTrackRef.current;
    const switchedContext = prev.roomId !== room.id || prev.viewKey !== viewKey;
    const hasNewLastMessage =
      lastVisibleMessageId !== null && lastVisibleMessageId !== prev.lastMessageId;

    scrollTrackRef.current = {
      roomId: room.id,
      viewKey,
      lastMessageId: lastVisibleMessageId,
    };

    if (switchedContext) {
      autoScrollingUntilRef.current = 0;
      if (restoreRafRef.current !== null) {
        window.cancelAnimationFrame(restoreRafRef.current);
        restoreRafRef.current = null;
      }
      activeContextKeyRef.current = nextContextKey;

      const saved = scrollMemoryRef.current.get(nextContextKey);
      if (saved && !saved.isNearBottom) {
        isRestoringScrollRef.current = true;
        isNearBottomRef.current = saved.isNearBottom;
        restoreRafRef.current = window.requestAnimationFrame(() => {
          restoreRafRef.current = null;
          const feed = feedRef.current;
          if (feed) {
            const maxScrollTop = Math.max(0, feed.scrollHeight - feed.clientHeight);
            feed.scrollTop = Math.min(saved.scrollTop, maxScrollTop);
            isNearBottomRef.current = saved.isNearBottom;
            const distanceToBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
            setPosition(feedPosition(distanceToBottom));
            captureScrollAnchor();
            scrollMemoryRef.current.set(nextContextKey, {
              scrollTop: feed.scrollTop,
              isNearBottom: isNearBottomRef.current,
            });
          }
          isRestoringScrollRef.current = false;
        });
      } else {
        isRestoringScrollRef.current = false;
        jumpToBottom('auto');
      }
      return;
    }

    if (!hasNewLastMessage) return;

    const behavior: ScrollBehavior = prev.lastMessageId === null ? 'auto' : 'smooth';
    if (lastVisibleMessageIsMine) {
      jumpToBottom(behavior);
    } else if (isNearBottomRef.current) {
      scrollFeedToBottom(behavior);
    } else {
      const feed = feedRef.current;
      if (feed) {
        const distanceToBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
        setPosition(feedPosition(distanceToBottom));
      }
    }
  }, [room.id, selectedAgentId, lastVisibleMessageId, lastVisibleMessageIsMine]);

  // A selected hit may be in a folded round. Reveal it once, after restoring the room scroll.
  const lastSearchTarget = useRef<typeof historyTarget>(null);
  useEffect(() => {
    if (!historyTarget || historyTarget.roomId !== room.id || historyTarget === lastSearchTarget.current) return;
    if (!showHistoricalRounds && !history.current.some((m) => m.id === historyTarget.messageId)) {
      setExpandedHistory(historyKey);
      return;
    }
    const frame = requestAnimationFrame(() => {
      const feed = feedRef.current;
      if (!feed) return;
      const row = findTimelineNode(feed, historyTarget.messageId);
      if (!row) return;
      lastSearchTarget.current = historyTarget;
      cancelAutoScrollOnUserInput();
      // Switching to an archived room changes the composer height in this same frame.
      // Record the new size before the resize observer can re-pin to the bottom.
      lastFeedSizeRef.current = { width: feed.clientWidth, height: feed.clientHeight };
      row.scrollIntoView({ block: 'center' });
      handleFeedScroll();
      row.getAnimations().filter((a) => a.id === 'search-hit').forEach((a) => a.cancel());
      row.animate([{ backgroundColor: 'var(--accent-primary-soft-hover)' }, { backgroundColor: 'transparent' }],
        { id: 'search-hit', duration: 2600, easing: 'ease-in' });
    });
    return () => cancelAnimationFrame(frame);
  }, [historyTarget, room.id, historyKey, showHistoricalRounds, history.current]);

  // Follow live multi-turn streaming, queued slots, and preserved turns only while pinned near bottom.
  useEffect(() => {
    if (isRestoringScrollRef.current) return;
    if (!isNearBottomRef.current) {
      const feed = feedRef.current;
      if (feed) {
        const distanceToBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
        setPosition(feedPosition(distanceToBottom));
      }
      return;
    }
    scrollFeedToBottom('auto');
  }, [
    hasWorkingFloat,
    streamingFollowSignature,
    allQueuedTurns.length,
    scopedDrafts.length,
  ]);

  const { inFeed, hidden } = useFeedRead(feedRef, room.id, scopedMessages, unread, onRead);
  const showReturnButton = canCollapseHistory || position === 'away' || (inFeed > 0 && position === 'near');
  const returnTitle = inFeed ? `${inFeed} 条新消息，${returnLabel}` : returnLabel;

  const toggleCard = (id: string) => {
    setExpandedCards((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleStopTurn = async (key: string, target?: StopTurnTarget) => {
    if (stoppingKeys[key]) return;
    setStoppingKeys((prev) => ({ ...prev, [key]: true }));
    try {
      await onStopTurn(target);
    } catch {
      // Errors are surfaced via store/client; keep UI responsive on retry.
    } finally {
      setStoppingKeys((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const stopTurn = (turn: StreamingTurnState | QueuedAgentTurn) =>
    void handleStopTurn(turnKey(turn), {
      participantId: turn.participant_id,
      ...('turn_run_id' in turn ? { turnRunId: turn.turn_run_id } : {}),
    });

  const renderAttachments = (msg: RoomMessage, attachments: MessageAttachment[]) => (
    <div className={`msg-attachments${attachments.length === 1 ? ' single' : ''}`}>
      {attachments.map((att, attIdx) => {
        const dims = att.width && att.height ? `${att.width} × ${att.height}` : null;
        return (
          <button
            key={`${msg.id}-att-${attIdx}`}
            type="button"
            className="msg-attachment-btn"
            onClick={() =>
              setLightbox({ roomId: room.id, messageId: msg.id, attachments, index: attIdx })
            }
            title={`预览 ${att.file_name}${dims ? ` (${dims})` : ''} · ${formatBytes(att.size_bytes)}`}
          >
            <AttachmentImage
              roomId={room.id}
              messageId={msg.id}
              index={attIdx}
              attachment={att}
            />
            <span className="msg-attachment-overlay" aria-hidden="true">
              <ZoomIn size={15} />
            </span>
            <span className="msg-attachment-caption">
              <span className="msg-attachment-name">{att.file_name}</span>
              <span className="msg-attachment-size">{formatBytes(att.size_bytes)}</span>
            </span>
          </button>
        );
      })}
    </div>
  );

  const renderPreservedTurn = (turn: PreservedTurn, isAnchored: boolean, timelineKey: string) => {
    const agent = participantById.get(turn.participant_id);
    const agentName = agent?.display_name ?? 'Agent';

    return (
      <article
        key={timelineKey}
        data-timeline-key={timelineKey}
        className={`msg-row preserved-turn-row${isAnchored ? ' anchored-reply-row' : ''}`}
      >
        <Avatar
          name={agentName}
          kind="agent"
          adapterKind={agent?.adapter_kind}
          size={36}
        />
        <div className="msg-body">
          <div className="msg-byline">
            <span className="msg-author">{agentName}</span>
            {agent && <AgentAttribution agent={agent} participants={participants} />}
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

  const renderMessage = (
    msg: RoomMessage,
    isAnchored: boolean,
    isCompactFollowUp: boolean,
    timelineKey: string,
  ) => {
    if (msg.kind === 'system') {
      return (
        <div key={timelineKey} data-timeline-key={timelineKey} className="system-divider">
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
    const linkedContext =
      msg.kind === 'context_card' ? findContextForMessage(msg, contexts) : undefined;
    const linkedDecision =
      msg.kind === 'decision' ? findDecisionForMessage(msg, decisions, checkpoints) : undefined;

    const successor = linkedDecision && latestRevision(linkedDecision, decisions);

    if (msg.kind === 'context_card') {
      const tone = sender ? stableOwnerTone(sender.owner_user_id, currentUserId) : 'cool';
      const ownerName = sender && isAgent ? ownerNameForParticipant(sender, participants) : null;
      const isExpanded = Boolean(expandedCards[msg.id]);
      const bgSummary = msg.sender_participant_id
        ? l0SummariesByParticipant?.[msg.sender_participant_id]
        : undefined;
      const liveSummary = linkedContext?.summary?.trim() ?? (sender?.status === 'detached' ? '此会话已移出群聊' : msg.content);
      const liveGoal = linkedContext?.goal?.trim();
      const liveFiles = linkedContext?.files ?? (sender?.status === 'detached' ? [] : msg.referenced_files);
      return (
        <article
          key={timelineKey}
          data-timeline-key={timelineKey}
          className={`msg-row context-notice-row${isAnchored ? ' anchored-reply-row' : ''}`}
        >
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
                  aria-expanded={isExpanded}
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
                    {bgSummary?.status === 'running' && (
                      <span className="workflow-pill blue">
                        <LoaderCircle size={10} className="spin" />
                        后台总结中…
                      </span>
                    )}
                    {bgSummary?.status === 'failed' && (
                      <span className="workflow-pill amber">
                        <AlertTriangle size={10} />
                        总结失败
                      </span>
                    )}
                  </span>
                </button>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  {bgSummary?.status === 'failed' && sender && onRetryL0Summary && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onRetryL0Summary(sender)}
                    >
                      重试
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={onInspectContext}
                  >
                    详情
                  </button>
                </div>
              </div>

              {isExpanded && liveGoal && liveGoal !== liveSummary && (
                <div
                  className="l0-compact-summary"
                  style={{ fontWeight: 550, color: 'var(--text-primary)' }}
                >
                  {liveGoal}
                </div>
              )}
              {isExpanded && <div className="l0-compact-summary">{liveSummary}</div>}
              {isExpanded &&
                linkedContext?.findings &&
                linkedContext.findings.length > 0 && (
                  <ul className="l0-compact-findings">
                    {linkedContext.findings.map((f, i) => (
                      <li key={i}>{f}</li>
                    ))}
                  </ul>
                )}
              {isExpanded &&
                linkedContext?.contracts &&
                linkedContext.contracts.length > 0 && (
                  <div className="l0-compact-summary">
                    <strong>契约：</strong>
                    {linkedContext.contracts.join(' · ')}
                  </div>
                )}
              {isExpanded &&
                linkedContext?.rejected_options &&
                linkedContext.rejected_options.length > 0 && (
                  <div className="l0-compact-summary">
                    <strong>已排除：</strong>
                    {linkedContext.rejected_options.join(' · ')}
                  </div>
                )}
              {isExpanded &&
                linkedContext?.open_questions &&
                linkedContext.open_questions.length > 0 && (
                  <div className="l0-compact-summary">
                    <strong>待讨论：</strong>
                    {linkedContext.open_questions.join(' · ')}
                  </div>
                )}

              {isExpanded && (linkedContext?.branch_name || liveFiles.length > 0) && (
                <div className="msg-files" style={{ marginTop: 7 }}>
                  {linkedContext?.branch_name && (
                    <span className="file-pill" title={linkedContext.branch_name}>
                      <GitBranch size={11} />
                      {linkedContext.branch_name}
                    </span>
                  )}
                  {liveFiles.map((file) => (
                    <span key={file} className="file-pill" title={file}>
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

    const hasText = msg.content.trim().length > 0;
    const attachments = msg.attachments ?? [];
    const hasAttachments = attachments.length > 0;
    const pendingReply = mentionsCurrentUser && pendingReplies.has(msg.id);
    const selectable = (msg.kind === 'chat' || msg.kind === 'opening_card') && hasText && !msg.is_interrupted;
    const choosing = selectable && selectedIds !== null;
    const reply = selectable && !choosing && !isArchived && mentionsCurrentUser && sender
      ? () => onReplyToAgent(sender, msg) : undefined;
    const quote = selectable && !choosing && !isArchived ? () => onReplyToAgent(sender, msg, true) : undefined;
    const useAgentReplyCard = isAgent && selectable;
    const refSeq = msg.kind === 'chat' && !isAnchored && msg.reply_to_seq && msg.reply_to_seq < msg.seq
      ? msg.reply_to_seq : null;
    const source = refSeq ? messagesBySeq.get(refSeq) : undefined;
    const sourceSender = source?.sender_participant_id ? participantById.get(source.sender_participant_id) : undefined;

    return (
      <article
        key={timelineKey}
        data-timeline-key={timelineKey}
        {...(selectable && !choosing ? messageMenu.bind(msg.id) : {})}
        onClick={choosing ? (event) => {
          if (!(event.target as Element).closest('button, a, input, summary, label') && !window.getSelection()?.toString()) {
            toggleMessage(msg.id);
          }
        } : undefined}
        className={`msg-row${choosing ? ' choosing' : ''}${selectedIds?.has(msg.id) ? ' chosen' : ''}${isAnchored ? ' anchored-reply-row' : ''}${msg.is_interrupted ? ' preserved-turn-row' : ''}${isCompactFollowUp ? ' compact' : ''}${pendingReply ? ' mentions-current-user' : ''}`}
      >
        {choosing ? (
          <label className="message-check">
            <input type="checkbox" checked={selectedIds.has(msg.id)} aria-label={`选择消息 #${msg.seq}`}
              onChange={() => toggleMessage(msg.id)} />
          </label>
        ) : isCompactFollowUp ? (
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
              {isAgent && <AgentAttribution agent={sender} participants={participants} />}
              {sender?.role_tag && <span className="role-tag">{sender.role_tag}</span>}
              <time className="msg-time">{formatShortTime(msg.created_at)}</time>
              {pendingReply && <span className="msg-mention-status">提到你</span>}
            </div>
          )}

          {refSeq !== null && (
            <MessageReference reply={msg} source={source} author={sourceSender?.display_name} navigation={references} />
          )}
          {msg.kind === 'opening_card' ? (
            <OpeningCardMessage content={msg.content} participantNames={participantNames} />
          ) : msg.kind === 'decision' ? (
            <div className={`feishu-decision-card ${linkedDecision?.status ?? ''}`}>
              <div className="feishu-decision-head">
                {linkedDecision ? (
                  <DecisionProgress decision={linkedDecision} signoffs={handoffSignoffs(linkedDecision, participants, isArchived)} />
                ) : (
                  <span className="decision-badge"><CheckCircle2 size={14} />群结论</span>
                )}
                {successor && (
                  <button type="button" className="btn btn-ghost btn-sm"
                    onClick={() => onInspectDecisions(successor.id)}>
                    查看 v{successor.version}
                  </button>
                )}
                <button type="button" className="btn btn-ghost btn-sm"
                  disabled={!linkedDecision && Boolean(msg.decision_id)}
                  onClick={() => onInspectDecisions(linkedDecision?.id)}>
                  {linkedDecision ? '详情' : msg.decision_id ? '同步中' : '结论列表'}
                </button>
              </div>
              {linkedDecision?.status === 'superseded' ? (
                <details>
                  <summary>{linkedDecision.title || '查看旧版结论'}</summary>
                  <div className="msg-text"><MarkdownMessage text={msg.content} participantNames={participantNames} /></div>
                </details>
              ) : (
                <div className="msg-text">
                  {linkedDecision?.title && !msg.content.startsWith(linkedDecision.title)
                    && <strong className="conclusion-title">{linkedDecision.title}</strong>}
                  <MarkdownMessage text={msg.content} participantNames={participantNames} />
                </div>
              )}
              {linkedDecision?.status === 'confirmed' && !successor && !selectedIds && (
                <button type="button" className="btn btn-ghost btn-sm take-conclusion"
                  onClick={() => onTakeDecision(linkedDecision)} title="核对结论和私人补充，选择自己的会话">
                  <ArrowUpRight size={14} />带回我的 Agent
                </button>
              )}
              {linkedDecision?.status === 'confirmed' && !successor && !isArchived && (
                <AssignmentSummary snapshot={snapshot} decision={linkedDecision} currentUserId={currentUserId}
                  onInspect={onInspectDecisions} onFeedback={onOpenFeedback} />
              )}
            </div>
          ) : useAgentReplyCard ? (
            <>
              <AgentReplyCard
                message={msg}
                participantNames={participantNames}
                expanded={Boolean(expandedCards[msg.id])}
                forceExpanded={Boolean(selectedAgent)}
                onToggleExpand={() => toggleCard(msg.id)}
              />
              {!isArchived && !selectedIds && hasDecisionProposalHint(msg.content) && (
                <button type="button" className="btn btn-ghost btn-sm take-conclusion"
                  onClick={() => onSelectDecisionSource([msg])}>
                  <Sparkles size={13} />提炼为结论
                </button>
              )}
              {hasAttachments && renderAttachments(msg, attachments)}
            </>
          ) : (
            <>
              {msg.is_interrupted ? (
                <div className="preserved-turn-card">
                  <div className="preserved-turn-head">
                    <span className="preserved-turn-badge">
                      <PauseCircle size={13} />
                      <span>{preservedReasonLabel(msg.abort_reason ?? 'manual_stop')}</span>
                    </span>
                  </div>
                  {hasText && (
                    <div className="msg-text">
                      <MarkdownMessage text={msg.content} participantNames={participantNames} />
                    </div>
                  )}
                </div>
              ) : (
                hasText && (
                  <div className="msg-text">
                    <MarkdownMessage text={msg.content} participantNames={participantNames} />
                  </div>
                )
              )}

              {hasAttachments && renderAttachments(msg, attachments)}

              {msg.referenced_files.length > 0 && (
                <div className="msg-files">
                  {msg.referenced_files.map((file) => (
                    <span key={file} className="file-pill" title={file}>
                      <FileCode2 size={12} />
                      {file}
                    </span>
                  ))}
                </div>
              )}

            </>
          )}
          {selectable && (
            <div className="msg-footer">
              {pendingReply && isCompactFollowUp && <span className="msg-mention-status">提到你</span>}
              {pendingReply && reply && (
                <button type="button" className="msg-reply" onClick={reply}>
                  <Reply size={14} aria-hidden />回复
                </button>
              )}
              {useAgentReplyCard && msg.turn_context && (
                <TurnContextBadge summary={msg.turn_context} currentContexts={contexts} currentDecisions={decisions}
                  stalenessByParticipant={stalenessByParticipant} onInspectContext={onInspectContext} />
              )}
              {!choosing && (
                <MessageActions message={msg} onTake={onTake} onSelect={() => toggleMessage(msg.id)}
                  onInvite={isArchived || !quote ? undefined : () => onInvite(msg)}
                  onPair={isArchived || !onPair ? undefined : () => onPair(msg)}
                  onCheck={isArchived ? undefined : () => onCheck(msg)}
                  menu={messageMenu} pendingReply={pendingReply} onReply={reply} onQuote={quote} quoteInMenu={!!reply}
                  onSummary={isArchived ? undefined : onSummary} onDraft={isArchived ? undefined : onSelectDecisionSource} />
              )}
            </div>
          )}
        </div>
      </article>
    );
  };

  const activeLightboxAttachment = lightbox ? lightbox.attachments[lightbox.index] : null;
  const { url: activeLightboxSrc, loading: activeLightboxLoading } = useAttachmentUrl(
    lightbox?.roomId ?? null,
    lightbox?.messageId ?? null,
    lightbox?.index ?? 0,
    activeLightboxAttachment,
    Boolean(lightbox),
  );

  const handleLightboxWheel = (e: WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (e.deltaY === 0) return;
    const step = Math.abs(e.deltaY) < 20 ? 0.1 : LIGHTBOX_ZOOM_STEP;
    const direction = e.deltaY < 0 ? 1 : -1;
    setLightboxZoom((prev) => clampZoom(prev + direction * step));
  };

  const handleDownloadLightboxImage = () => {
    if (!activeLightboxAttachment || !activeLightboxSrc) return;
    const link = document.createElement('a');
    link.href = activeLightboxSrc;
    link.download = activeLightboxAttachment.file_name || 'image';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setLightboxDownloaded(true);
    if (downloadFeedbackTimerRef.current !== null) {
      window.clearTimeout(downloadFeedbackTimerRef.current);
    }
    downloadFeedbackTimerRef.current = window.setTimeout(() => {
      setLightboxDownloaded(false);
      downloadFeedbackTimerRef.current = null;
    }, 1600);
  };

  return (
    <div className="message-feed-shell">
      {selectedAgent && (
        <div
          className="agent-filter-strip"
          role="region"
          aria-label={`正在只看 ${filterLabel}`}
        >
          <div className="agent-filter-strip-main">
            <span className="agent-filter-strip-label">正在只看</span>
            <Avatar
              name={selectedAgent.display_name}
              kind="agent"
              adapterKind={selectedAgent.adapter_kind}
              size={22}
              round
            />
            <strong title={filterLabel}>{filterLabel}</strong>
            <span className="agent-filter-strip-status">
              <i className={`status-dot${selectedAgent.status === 'live' ? '' : ' offline'}`} />
              <span>{selectedAgent.status === 'live' ? '在线' : '离线'}</span>
            </span>
          </div>
          <div className="agent-filter-strip-actions">
            {!isArchived && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => onReplyToAgent(selectedAgent)}
              >
                <AtSign size={12} />
                <span>提及</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onSelectAgent(null)}
            >
              <ArrowLeft size={12} />
              <span>返回全部群聊</span>
              {hidden > 0 && <span className="unread-pill" title={`${hidden} 条其他消息`}>{hidden > 99 ? '99+' : hidden}</span>}
            </button>
          </div>
        </div>
      )}

      {!selectedAgent && activePinnedCheckpoints.length > 0 && (
        <PinnedSignals key={room.id} pins={activePinnedCheckpoints}
          onResolve={isArchived ? undefined : onResolveCheckpoint} />
      )}

      <div
        ref={feedRef}
        className={`message-feed${hasWorkingFloat ? ' has-working-float' : ''}`}
        role="log"
        aria-label={selectedAgent ? `${filterLabel} 独立消息流` : '群聊消息流'}
        onScroll={handleFeedScroll}
        onWheel={(e) => {
          if (e.deltaY < 0) cancelAutoScrollOnUserInput();
        }}
        onKeyDown={(e) => {
          if (['PageUp', 'Home', 'ArrowUp'].includes(e.key) || (e.shiftKey && e.key === ' ')) {
            cancelAutoScrollOnUserInput();
          }
        }}
        onTouchStart={cancelAutoScrollOnUserInput}
        onPointerDown={cancelAutoScrollOnUserInput}
      >
        {hasOlderOnServer &&
          onLoadOlderMessages &&
          (!latestSealingCheckpoint || showHistoricalRounds || historyCount === 0) && (
            <div className="round-history">
              <button
                type="button"
                className="round-history-pill"
                disabled={loadingOlderMessages}
                onClick={handleLoadOlder}
              >
                <History size={14} />
                {loadingOlderMessages ? '正在加载更早消息...' : '加载更早消息'}
              </button>
            </div>
          )}

        {historyCount > 0 && (
          <div className="round-history">
            <button
              type="button"
              className="round-history-pill"
              aria-expanded={showHistoricalRounds}
              aria-label={showHistoricalRounds ? '收起历史消息' : '展开 ' + historyCount + ' 条历史消息'}
              onClick={toggleHistory}
            >
              <History size={14} />
              {showHistoricalRounds ? '收起历史消息' : '历史消息'}
              <span>{historyCount}</span>
              <ChevronDown size={13} />
            </button>
          </div>
        )}

        {timelineItems.length === 0 && historyCount === 0 && !hasOlderOnServer && (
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
              <h3>{filterLabel} 暂无相关消息</h3>
              <p>
                在输入框中 @{selectedAgent.display_name} 即可发起对话，与该 Agent 相关的回复、上下文与决策将汇聚在此视图中。
              </p>
              <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 14 }}>
                {!isArchived && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => onReplyToAgent(selectedAgent)}
                  >
                    去 @{selectedAgent.display_name} 对话
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => onSelectAgent(null)}
                >
                  返回全部群聊
                </button>
              </div>
            </div>
          ) : (
            <div className="room-welcome-card room-start">
              <div className="room-start-avatars" aria-hidden="true">
                {participants.filter((p) => p.status !== 'detached').slice(0, 4).map((p) => (
                  <Avatar key={p.id} name={p.display_name} kind={p.kind} adapterKind={p.adapter_kind} size={38} />
                ))}
              </div>
              <p>{isArchived ? '已归档，暂无消息' : participantNames.length === 1
                ? '可以先写下问题，或邀请队友一起讨论。'
                : '从一个问题、复现步骤或相关链接聊起。'}</p>
              {!isArchived && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenInviteTeammate}>
                  <UserPlus size={15} />邀请队友
                </button>
              )}
            </div>
          )
        )}

        {timelineItems.map((item) => {
          switch (item.kind) {
            case 'message':
              return renderMessage(item.msg, item.isAnchored, item.isCompact, item.key);
            case 'decision-boundary':
              return (
                <div
                  key={item.key}
                  data-timeline-key={item.key}
                  className="system-divider decision-boundary"
                  role="separator"
                  aria-label={DECISION_BOUNDARY_LABEL}
                >
                  {DECISION_BOUNDARY_LABEL}
                </div>
              );
            case 'checkpoint':
              return (
                <div
                  key={item.key}
                  data-timeline-key={item.key}
                  className={`checkpoint-divider${item.checkpoint.resets_context ? ' sealing' : ''}`}
                >
                  <div className="checkpoint-divider-head">
                    <BookmarkCheck size={13} />
                    <strong>{item.checkpoint.title}</strong>
                    <span className="workflow-pill neutral">
                      R{item.checkpoint.round_id}
                      {item.checkpoint.resets_context ? ' · 封口' : item.checkpoint.resolved_at ? ' · 已解除'
                        : activePin(item.checkpoint, latestSealingCheckpoint?.round_id ?? 0) ? ' · 置顶' : ' · 已结束'}
                    </span>
                    <span className="msg-time">{formatShortTime(item.checkpoint.created_at)}</span>
                  </div>
                  <div className="checkpoint-divider-summary">{item.checkpoint.summary}</div>
                </div>
              );
            case 'preserved':
              return renderPreservedTurn(item.turn, item.isAnchored, item.key);
            case 'streaming': {
              return (
                <div key={item.key} data-timeline-key={item.key}>
                  <WorkingTurnCard
                    turn={item.turn}
                    participant={participantById.get(item.turn.participant_id)}
                    participants={participants}
                    participantNames={participantNames}
                    contexts={contexts}
                    decisions={decisions}
                    stalenessByParticipant={stalenessByParticipant}
                    onInspectContext={onInspectContext}
                    stopping={Boolean(stoppingKeys[turnKey(item.turn)])}
                    onStop={() => stopTurn(item.turn)}
                  />
                </div>
              );
            }
            case 'queued': {
              return (
                <div key={item.key} data-timeline-key={item.key}>
                  <QueuedTurnCard
                    queued={item.queued}
                    participant={participantById.get(item.queued.participant_id)}
                    participants={participants}
                    currentUserId={currentUserId}
                    stopping={Boolean(stoppingKeys[turnKey(item.queued)])}
                    onStop={() => stopTurn(item.queued)}
                  />
                </div>
              );
            }
          }
        })}

        <div ref={bottomRef} className="feed-bottom-anchor" />
      </div>

      {(hasWorkingFloat || showReturnButton) && (
        <div className="feed-floating-controls">
          {hasWorkingFloat && (
            <TurnActivity
              key={room.id}
              streaming={streamingTurns}
              queued={allQueuedTurns}
              attention={inbox}
              participants={participants}
              selectedAgentId={selectedAgentId}
              stoppingKeys={stoppingKeys}
              onSelectAgent={onSelectAgent}
              onStop={stopTurn}
            />
          )}
          {showReturnButton && (
            <button
              type="button"
              className="feed-scroll-bottom-btn"
              onClick={canCollapseHistory ? toggleHistory : () => jumpToBottom('smooth')}
              title={returnTitle}
              aria-label={returnTitle}
            >
              {canCollapseHistory ? <ArrowDownToLine size={16} /> : <ArrowDown size={16} />}
              {inFeed > 0 && <span className="unread-pill" aria-hidden="true">{inFeed > 99 ? '99+' : inFeed}</span>}
            </button>
          )}
        </div>
      )}

      {selectedIds && (
        <SelectionBar messages={selectedMessages} onTake={onTake} onCancel={() => setSelectedIds(null)}
          onSummary={isArchived ? undefined : onSummary} onDraft={isArchived ? undefined : onSelectDecisionSource} />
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

            <div
              className={`image-lightbox-stage zoomable${lightboxZoom > 1 ? ' zoomed' : ''}`}
              onWheel={handleLightboxWheel}
              onContextMenu={(e) => e.preventDefault()}
              onDoubleClick={(e) => {
                if ((e.target as HTMLElement).closest('button')) return;
                setLightboxZoom((prev) => (prev === 1 ? 2 : 1));
              }}
            >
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
                  draggable={false}
                  onContextMenu={(e) => e.preventDefault()}
                  style={{
                    transform: `scale(${lightboxZoom})`,
                    cursor: lightboxZoom > 1 ? 'zoom-out' : 'zoom-in',
                  }}
                />
              ) : (
                <div className="msg-attachment-fallback">
                  {activeLightboxLoading ? '正在加载原图...' : '无法预览此图片格式'}
                </div>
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
              <span
                className="image-lightbox-filename"
                style={{ flex: 1, minWidth: 0 }}
                title={activeLightboxAttachment.file_name}
              >
                {activeLightboxAttachment.file_name}
              </span>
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
              <div className="image-lightbox-toolbar">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setLightboxZoom((z) => clampZoom(z - LIGHTBOX_ZOOM_STEP))}
                  disabled={lightboxZoom <= LIGHTBOX_MIN_ZOOM}
                  title="缩小 (-)"
                  aria-label="缩小图片"
                >
                  <ZoomOut size={13} />
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm image-lightbox-zoom-label"
                  onClick={() => setLightboxZoom(1)}
                  title="重置缩放至 100% (0)"
                  aria-label={`当前缩放 ${Math.round(lightboxZoom * 100)}%，点击重置`}
                >
                  {Math.round(lightboxZoom * 100)}%
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setLightboxZoom((z) => clampZoom(z + LIGHTBOX_ZOOM_STEP))}
                  disabled={lightboxZoom >= LIGHTBOX_MAX_ZOOM}
                  title="放大 (+)"
                  aria-label="放大图片"
                >
                  <ZoomIn size={13} />
                </button>
                {activeLightboxSrc && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={handleDownloadLightboxImage}
                    title={`下载 ${activeLightboxAttachment.file_name}`}
                  >
                    {lightboxDownloaded ? <Check size={13} /> : <Download size={13} />}
                    <span>{lightboxDownloaded ? '已下载' : '下载'}</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
