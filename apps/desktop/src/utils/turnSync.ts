import type {
  ContextPacket,
  ContextStalenessReport,
  DecisionRecord,
  RoomSnapshotPayload,
  TurnContextSummary,
  TurnStartPayload,
} from '../types/protocol';
import { latestBoundary } from './round.ts';

export interface RoomSyncTracker {
  maxStateVersion: number;
  lastLiveTurnEventAt: number;
}

export function recordStateVersion(
  tracker: RoomSyncTracker | undefined,
  version: number | null | undefined,
): RoomSyncTracker {
  const prev = tracker ?? { maxStateVersion: 0, lastLiveTurnEventAt: 0 };
  if (typeof version !== 'number' || !Number.isFinite(version) || version <= prev.maxStateVersion) {
    return prev;
  }
  return { ...prev, maxStateVersion: version };
}

export function recordLiveTurnEvent(
  tracker: RoomSyncTracker | undefined,
  nowMs: number,
  version?: number | null,
): RoomSyncTracker {
  const updated = recordStateVersion(tracker, version);
  return {
    ...updated,
    lastLiveTurnEventAt: Math.max(updated.lastLiveTurnEventAt, nowMs),
  };
}

export interface SnapshotFreshnessInput {
  current: RoomSnapshotPayload | undefined;
  incoming: RoomSnapshotPayload;
  hasLiveStreaming: boolean;
  tracker?: RoomSyncTracker;
  requestStartedAt?: number;
  isPagination?: boolean;
}

/**
 * Returns true when an incoming room snapshot must NOT overwrite live turn/room state
 * (such as an older HTTP snapshot returning after a live WS turn_start / turn_delta,
 * or a pagination fetch loading older messages).
 */
export function shouldPreserveLiveTurnState({
  current,
  incoming,
  hasLiveStreaming,
  tracker,
  requestStartedAt,
  isPagination = false,
}: SnapshotFreshnessInput): boolean {
  if (!current || current.room.id !== incoming.room.id) return false;
  if (isPagination) return true;

  const prevRound = latestBoundary(current.checkpoints)?.round_id ?? 0;
  const nextRound = latestBoundary(incoming.checkpoints)?.round_id ?? 0;
  if (prevRound > nextRound) return true;

  if (
    typeof incoming.state_version === 'number' &&
    tracker &&
    tracker.maxStateVersion > 0 &&
    incoming.state_version < tracker.maxStateVersion
  ) {
    return true;
  }

  if (
    typeof requestStartedAt === 'number' &&
    tracker &&
    tracker.lastLiveTurnEventAt > requestStartedAt
  ) {
    return true;
  }

  const currentSeq = Math.max(
    current.latest_seq ?? 0,
    current.messages[current.messages.length - 1]?.seq ?? 0,
  );
  const incomingSeq = Math.max(
    incoming.latest_seq ?? 0,
    incoming.messages[incoming.messages.length - 1]?.seq ?? 0,
  );
  if (hasLiveStreaming && incomingSeq < currentSeq) {
    return true;
  }

  return false;
}

export function applyLiveTurnPreservation(
  current: RoomSnapshotPayload | undefined,
  incoming: RoomSnapshotPayload,
  preserveLive: boolean,
): RoomSnapshotPayload {
  if (!preserveLive || !current) return incoming;
  return {
    ...incoming,
    room: { ...incoming.room, state: current.room.state },
    queued_turns: current.queued_turns,
    active_turn: current.active_turn,
    active_turns: current.active_turns,
    state_version: Math.max(current.state_version ?? 0, incoming.state_version ?? 0) || undefined,
  };
}

export function buildTurnContextSummaryFromStart(
  payload: TurnStartPayload,
): TurnContextSummary | undefined {
  const nameById = new Map(
    (payload.participant_names ?? []).map((p) => [p.participant_id, p.display_name]),
  );
  const contexts = (payload.code_contexts ?? []).map((ctx) => ({
    participant_id: ctx.participant_id,
    display_name: nameById.get(ctx.participant_id) ?? ctx.tool_name,
    version: ctx.version,
  }));
  const decisions = (payload.baseline_decisions ?? []).map((dec) => ({
    decision_id: dec.id,
    title: dec.title.trim() || dec.content.slice(0, 40),
    version: Math.max(1, dec.version),
  }));
  const checkpoint_round =
    payload.context_cursor && payload.context_cursor.round_id > 0
      ? payload.context_cursor.round_id
      : undefined;
  if (contexts.length === 0 && decisions.length === 0 && checkpoint_round === undefined) {
    return undefined;
  }
  return { contexts, decisions, checkpoint_round };
}

export interface TurnContextInspection {
  staleContextNames: string[];
  staleDecisionTitles: string[];
  hasStaleInfo: boolean;
}

/**
 * Checks whether the L0 contexts or decisions used during a turn have since been superseded
 * or flagged as stale locally.
 */
export function inspectTurnContextFreshness(
  summary: TurnContextSummary | null | undefined,
  currentContexts: readonly ContextPacket[],
  currentDecisions: readonly DecisionRecord[],
  stalenessByParticipant?: Record<string, ContextStalenessReport>,
): TurnContextInspection {
  if (!summary) {
    return { staleContextNames: [], staleDecisionTitles: [], hasStaleInfo: false };
  }
  const latestCtxByParticipant = new Map(
    currentContexts.map((ctx) => [ctx.participant_id, ctx]),
  );
  const decisionById = new Map(currentDecisions.map((d) => [d.id, d]));

  const staleContextNames: string[] = [];
  for (const ref of summary.contexts) {
    const latest = latestCtxByParticipant.get(ref.participant_id);
    const localStale = stalenessByParticipant?.[ref.participant_id]?.is_stale;
    if (!latest || latest.version > ref.version || localStale) {
      staleContextNames.push(`${ref.display_name} v${ref.version}`);
    }
  }

  const staleDecisionTitles: string[] = [];
  for (const ref of summary.decisions) {
    const current = decisionById.get(ref.decision_id);
    if (current && (current.status === 'superseded' || current.version > ref.version)) {
      staleDecisionTitles.push(`${ref.title} v${ref.version}`);
    }
  }

  return {
    staleContextNames,
    staleDecisionTitles,
    hasStaleInfo: staleContextNames.length > 0 || staleDecisionTitles.length > 0,
  };
}
