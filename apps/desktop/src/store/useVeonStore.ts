import type { WorkspaceConnection } from './useWorkspaceConnection';
import { useRoomInvitations } from './useRoomInvitations';
import type { MentionDraft } from '../utils/draftMentions';
import { submitDiscussion, type CreationRetry, type RoomOpenState } from '../utils/roomEntry';
import { mergeRoomDecisions } from '../utils/draftReview';
import { applyRules, latestRules } from '../utils/governance';
import { later } from '../utils/timestamp';
import { readMessages, unreadArrivals, type UnreadByRoom } from '../utils/unread';
import { isQuestionTransfer, latestInbox, originalQuestion } from '../utils/replyInbox';
import { newestProject, refreshProjectRows, updateProjectRow } from '../utils/projectList';
import { refreshRoomRows, type RoomListState } from '../utils/roomList';
import {
  clearL0SharePolicy,
  loadL0SharePolicy,
  mergeBackgroundL0Draft,
  scopedStaleness,
  saveL0SharePolicy,
} from '../utils/l0Auth';
import {
  applyLiveTurnPreservation,
  buildTurnContextSummaryFromStart,
  recordLiveTurnEvent,
  recordStateVersion,
  shouldPreserveLiveTurnState,
  type RoomSyncTracker,
} from '../utils/turnSync';
import { mergeCheckpoints, queueAfterCheckpoint } from '../utils/round';
import {
  mergeLiveMembers,
  mergeRoomMessages,
  mergeSnapshotSeqBounds,
  ROOM_MESSAGE_PAGE_SIZE,
  snapshotLatestSeq,
} from '../utils/roomPagination';
import { sharedAttachmentCache } from '../utils/attachmentCache';
import {
  loadWorkspaceCache,
  sanitizeRoomSnapshotForCache,
  saveWorkspaceCache,
  type CachedProjectEntry,
  type CachedRoomEntry,
} from '../utils/workspaceCache';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type {
  ActiveTurnSnapshot,
  AdapterCliStatus,
  AdapterKind,
  BackgroundL0SummaryState,
  Checkpoint,
  ContextPacket,
  ContextStalenessReport,
  CreateRoomRequest,
  DecisionRecord,
  DiscoveredSession,
  MessageAttachment,
  MountBatchOptions,
  MountSessionArgs,
  ParticipantSummary,
  PreservedTurn,
  Project,
  ProjectSnapshot,
  RoomLinkReview,
  RoomMessage,
  RoomSnapshotPayload,
  RoomState,
  RoomSummary,
  RoomUnlinkReview,
  SessionAttachMode,
  StreamingTurnState,
  ThemeMode,
  TurnAbortReason,
  TurnActivityEntry,
  WsEnvelope,
} from '../types/protocol';

const THEME_STORAGE_KEY = 'veon_theme_mode';
const ATTACH_MODE_STORAGE_KEY = 'veon_default_attach_mode';
const MAX_ACTIVITY_LOG_ENTRIES = 24;

export interface ReplyTarget {
  messageId: string;
  seq: number;
  senderId: string;
  senderName: string;
  quoteOnly?: boolean;
  excerpt: string;
  question?: { seq: number; text: string };
  saved?: Omit<RoomDraft, 'replyTarget'>;
}

export interface RoomDraft extends MentionDraft {
  attachments: MessageAttachment[];
  answerCandidateId?: string;
  replyTarget?: ReplyTarget | null;
}

export const EMPTY_ROOM_DRAFT: RoomDraft = {
  text: '',
  explicitMentions: [],
  attachments: [],
  replyTarget: null,
};

function isRoomDraftEmpty(draft: RoomDraft): boolean {
  return (
    !draft.text &&
    draft.explicitMentions.length === 0 &&
    draft.attachments.length === 0 &&
    !draft.replyTarget
  );
}

type RoomStreamingMap = Record<string, StreamingTurnState>;

function appendActivityLog(
  log: TurnActivityEntry[],
  statusText: string,
  activeFile: string | null,
): TurnActivityEntry[] {
  if (!statusText.trim()) return log;
  const last = log[log.length - 1];
  if (last && last.status_text === statusText && last.active_file === activeFile) {
    return log;
  }
  const nextEntry: TurnActivityEntry = {
    status_text: statusText,
    active_file: activeFile,
    timestamp: new Date().toISOString(),
  };
  const next = [...log, nextEntry];
  return next.length > MAX_ACTIVITY_LOG_ENTRIES
    ? next.slice(next.length - MAX_ACTIVITY_LOG_ENTRIES)
    : next;
}

function mergeActivityLogs(
  existing: TurnActivityEntry[],
  incoming: TurnActivityEntry[],
): TurnActivityEntry[] {
  if (incoming.length === 0) return existing;
  if (existing.length === 0) return incoming;
  return incoming.length >= existing.length ? incoming : existing;
}

function upsertById<T extends { id: string }>(items: T[], next: T): T[] {
  const idx = items.findIndex((item) => item.id === next.id);
  if (idx === -1) return [...items, next];
  const copy = [...items];
  copy[idx] = next;
  return copy;
}

function upsertContext(items: ContextPacket[], next: ContextPacket): ContextPacket[] {
  const idx = items.findIndex((item) => item.participant_id === next.participant_id);
  if (idx === -1) return [...items, next];
  if (items[idx].version > next.version) return items;
  const copy = [...items];
  copy[idx] = next;
  return copy;
}

export function useVeonStore({ connection, connect, disconnect, activation, scope, subscriber }: WorkspaceConnection) {
  const invitations = useRoomInvitations(subscriber);
  const refreshInvitations = invitations.refresh;
  const listening = useRef(false);
  const transport = useRef(0);
  const [rooms, setRoomRows] = useState<RoomSummary[]>([]);
  const [roomListState, setRoomListState] = useState<RoomListState>('loading');
  const roomRows = useRef<RoomSummary[]>([]);
  const roomListRequest = useRef(0);
  const liveRoomsSynced = useRef(false);
  const roomsFromCache = useRef(false);
  const subscriptions = useRef(new Map<string, Promise<boolean>>());
  const setRooms = useCallback((update: (prev: RoomSummary[]) => RoomSummary[]) => {
    roomRows.current = update(roomRows.current);
    setRoomRows(roomRows.current);
  }, []);
  const [projects, setProjects] = useState<Project[]>([]);
  const projectRows = useRef<Project[]>([]);
  const listRequest = useRef(0);
  const liveProjectsSynced = useRef(false);
  const projectsFromCache = useRef(false);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectSnapshots, setProjectSnapshots] = useState<Record<string, ProjectSnapshot>>({});
  const projectSnapshotsRef = useRef<Record<string, ProjectSnapshot>>({});
  const projectCachedAtRef = useRef<Record<string, number>>({});
  const [snapshots, setSnapshots] = useState<Record<string, RoomSnapshotPayload>>({});
  const roomCachedAtRef = useRef<Record<string, number>>({});
  const cacheSaveTimerRef = useRef<number | null>(null);
  const cacheDirtyRef = useRef(false);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [roomOpenState, setRoomOpenState] = useState<RoomOpenState>('ready');
  const [loadingOlderByRoom, setLoadingOlderByRoom] = useState<Record<string, boolean>>({});
  const historyLoadedRooms = useRef(new Set<string>());
  const loadingOlderRef = useRef(new Set<string>());
  const openRequest = useRef(0);
  const [unreadByRoom, setUnreadByRoom] = useState<UnreadByRoom>({});
  const viewer = useRef<string | undefined>(undefined);
  viewer.current = subscriber;
  const markRead = useCallback((id: string, messages: RoomMessage[]) => {
    setUnreadByRoom((prev) => readMessages(prev, id, messages));
  }, []);
  const [draftsByRoom, setDraftsByRoom] = useState<Record<string, RoomDraft>>({});
  const [streamingByRoom, setStreamingByRoom] = useState<Record<string, RoomStreamingMap>>({});
  const [preservedTurnsByRoom, setPreservedTurnsByRoom] = useState<
    Record<string, PreservedTurn[]>
  >({});
  const [stalenessByRoom, setStalenessByRoom] = useState<
    Record<string, Record<string, ContextStalenessReport>>
  >({});
  const [l0SummariesByRoom, setL0SummariesByRoom] = useState<
    Record<string, Record<string, BackgroundL0SummaryState>>
  >({});
  const l0SummaryGenRef = useRef<Map<string, number>>(new Map());
  const l0SummaryNextGenRef = useRef(1);
  const [localSessions, setLocalSessions] = useState<DiscoveredSession[]>([]);
  const sessionScan = useRef(0);
  const [cliStatuses, setCliStatuses] = useState<AdapterCliStatus[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [toast, setToast] = useState<{ kind: 'error' | 'success' | 'info'; message: string } | null>(
    null,
  );
  const [theme, setThemeState] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return saved === 'dark' ? 'dark' : 'light';
  });
  const [defaultAttachMode, setDefaultAttachModeState] = useState<SessionAttachMode>(() => {
    const saved = localStorage.getItem(ATTACH_MODE_STORAGE_KEY);
    return saved === 'continue_in_place' ? 'continue_in_place' : 'fork_new_session';
  });

  const activeRoomRef = useRef<string | null>(null);

  const snapshotsRef = useRef<Record<string, RoomSnapshotPayload>>({});
  const rulesByRoom = useRef<Record<string, RoomSummary>>({});
  const syncTrackerByRoom = useRef<Record<string, RoomSyncTracker>>({});
  const streamingByRoomRef = useRef<Record<string, RoomStreamingMap>>({});
  const preservedTurnsRef = useRef<Record<string, PreservedTurn[]>>({});
  const pendingMessagesByRoomRef = useRef<Record<string, RoomMessage[]>>({});

  const scheduleCacheSave = useCallback(() => {
    if (!scope || scope === 'signed-out' || !viewer.current) return;
    cacheDirtyRef.current = true;
    if (cacheSaveTimerRef.current !== null) return;
    cacheSaveTimerRef.current = window.setTimeout(() => {
      cacheSaveTimerRef.current = null;
      if (!cacheDirtyRef.current || !scope || scope === 'signed-out' || !viewer.current) return;
      cacheDirtyRef.current = false;
      const now = Date.now();
      const roomEntries: Record<string, CachedRoomEntry> = {};
      for (const [id, snap] of Object.entries(snapshotsRef.current)) {
        roomEntries[id] = {
          snapshot: sanitizeRoomSnapshotForCache(snap),
          historyLoaded: historyLoadedRooms.current.has(id),
          cachedAt: roomCachedAtRef.current[id] ?? now,
        };
      }
      const projectEntries: Record<string, CachedProjectEntry> = {};
      for (const [id, snap] of Object.entries(projectSnapshotsRef.current)) {
        projectEntries[id] = {
          snapshot: snap,
          cachedAt: projectCachedAtRef.current[id] ?? now,
        };
      }
      void saveWorkspaceCache(scope, {
        version: 1,
        updatedAt: now,
        rooms: roomRows.current,
        projects: projectRows.current,
        roomSnapshots: roomEntries,
        projectSnapshots: projectEntries,
      });
    }, 400);
  }, [scope]);

  const updateSnapshots = useCallback(
    (
      updater: (
        prev: Record<string, RoomSnapshotPayload>,
      ) => Record<string, RoomSnapshotPayload>,
    ) => {
      const next = updater(snapshotsRef.current);
      if (next === snapshotsRef.current) return;
      snapshotsRef.current = next;
      setSnapshots(next);
    },
    [],
  );

  const updateProjectSnapshots = useCallback(
    (
      updater: (
        prev: Record<string, ProjectSnapshot>,
      ) => Record<string, ProjectSnapshot>,
    ) => {
      const next = updater(projectSnapshotsRef.current);
      if (next === projectSnapshotsRef.current) return;
      projectSnapshotsRef.current = next;
      setProjectSnapshots(next);
    },
    [],
  );

  const updateStreaming = useCallback(
    (
      updater: (
        prev: Record<string, RoomStreamingMap>,
      ) => Record<string, RoomStreamingMap>,
    ) => {
      const next = updater(streamingByRoomRef.current);
      if (next === streamingByRoomRef.current) return;
      streamingByRoomRef.current = next;
      setStreamingByRoom(next);
    },
    [],
  );

  const updatePreservedTurns = useCallback(
    (
      updater: (
        prev: Record<string, PreservedTurn[]>,
      ) => Record<string, PreservedTurn[]>,
    ) => {
      const next = updater(preservedTurnsRef.current);
      if (next === preservedTurnsRef.current) return;
      preservedTurnsRef.current = next;
      setPreservedTurnsByRoom(next);
    },
    [],
  );

  const preserveStreamingTurn = useCallback(
    (roomId: string, cur: StreamingTurnState, reason: TurnAbortReason): boolean => {
      if (!cur.delta_text.trim()) return false;
      const messages = snapshotsRef.current[roomId]?.messages ?? [];
      if (messages.some((m) => m.turn_run_id === cur.turn_run_id)) {
        return false;
      }
      const afterSeq =
        cur.trigger_seq ??
        messages.reduce((max, m) => (m.seq > max ? m.seq : max), 0);
      const entry: PreservedTurn = {
        turn_run_id: cur.turn_run_id,
        room_id: roomId,
        participant_id: cur.participant_id,
        round_index: cur.round_index,
        round_limit: cur.round_limit,
        content: cur.delta_text,
        reason,
        after_seq: afterSeq,
        created_at: new Date().toISOString(),
      };
      updatePreservedTurns((prev) => {
        const list = prev[roomId] ?? [];
        if (list.some((item) => item.turn_run_id === entry.turn_run_id)) {
          return prev;
        }
        return { ...prev, [roomId]: [...list, entry] };
      });
      return true;
    },
    [updatePreservedTurns],
  );

  const dismissPreservedTurn = useCallback(
    (roomId: string, turnRunId: string) => {
      updatePreservedTurns((prev) => {
        const list = prev[roomId];
        if (!list) return prev;
        const filtered = list.filter((item) => item.turn_run_id !== turnRunId);
        if (filtered.length === list.length) return prev;
        if (filtered.length === 0) {
          const copy = { ...prev };
          delete copy[roomId];
          return copy;
        }
        return { ...prev, [roomId]: filtered };
      });
    },
    [updatePreservedTurns],
  );

  const reconcileActiveTurns = useCallback(
    (
      roomId: string,
      activeTurns: ActiveTurnSnapshot[],
      completedTurnIds: Set<string>,
      roomState?: RoomState,
    ) => {
      const existingRoom = streamingByRoomRef.current[roomId] ?? {};
      const nextRoom: RoomStreamingMap = {};

      for (const snapTurn of activeTurns) {
        const { turn } = snapTurn;
        if (
          completedTurnIds.has(turn.id) ||
          (turn.status !== 'queued' && turn.status !== 'streaming')
        ) {
          continue;
        }
        const prevTurn = existingRoom[turn.id];
        const fallbackStatus =
          turn.status === 'queued' ? '等待 Agent 开始发言...' : 'Agent 正在工作中...';
        const statusText = snapTurn.status_text || prevTurn?.status_text || fallbackStatus;
        const activeFile = snapTurn.active_file ?? prevTurn?.active_file ?? null;
        const serverLog = snapTurn.activity_log ?? [];
        const baseLog = mergeActivityLogs(prevTurn?.activity_log ?? [], serverLog);
        const activityLog =
          baseLog.length > 0
            ? baseLog
            : snapTurn.status_text
              ? appendActivityLog([], snapTurn.status_text, activeFile)
              : [];
        const partial = snapTurn.partial_content ?? '';
        const deltaText =
          prevTurn && prevTurn.delta_text.length > partial.length
            ? prevTurn.delta_text
            : partial;
        nextRoom[turn.id] = {
          turn_run_id: turn.id,
          room_id: roomId,
          participant_id: turn.participant_id,
          round_index: turn.round_index,
          round_limit: turn.round_limit,
          trigger_seq: snapTurn.trigger_seq ?? prevTurn?.trigger_seq ?? null,
          status_text: statusText,
          active_file: activeFile,
          activity_log: activityLog,
          delta_text: deltaText,
          started_at: turn.started_at,
          turn_context: snapTurn.turn_context ?? prevTurn?.turn_context,
        };
      }

      if (roomState && roomState !== 'agent_speaking') {
        const persistedMessages = snapshotsRef.current[roomId]?.messages ?? [];
        for (const [turnId, prevTurn] of Object.entries(existingRoom)) {
          const alreadyPersisted = persistedMessages.some((m) => m.turn_run_id === turnId);
          if (!nextRoom[turnId] && !completedTurnIds.has(turnId) && !alreadyPersisted && prevTurn.delta_text.trim()) {
            preserveStreamingTurn(roomId, prevTurn, 'manual_stop');
          }
        }
      }

      updateStreaming((prev) => {
        const nextIds = Object.keys(nextRoom);
        if (nextIds.length === 0) {
          if (!prev[roomId]) return prev;
          const copy = { ...prev };
          delete copy[roomId];
          return copy;
        }
        return { ...prev, [roomId]: nextRoom };
      });
    },
    [preserveStreamingTurn, updateStreaming],
  );

  const storeRoomSnapshot = useCallback(
    (
      incoming: RoomSnapshotPayload,
      options?: { requestStartedAt?: number; isPagination?: boolean; base?: RoomSnapshotPayload },
    ) => {
      const roomId = incoming.room.id;
      const before = snapshotsRef.current[roomId];
      const user = viewer.current;
      const hasLiveStreaming =
        Object.keys(streamingByRoomRef.current[roomId] ?? {}).length > 0;
      const preserveLive = shouldPreserveLiveTurnState({
        current: before,
        incoming,
        hasLiveStreaming,
        tracker: syncTrackerByRoom.current[roomId],
        requestStartedAt: options?.requestStartedAt,
        isPagination: options?.isPagination,
      });
      if (!options?.isPagination && typeof incoming.state_version === 'number') {
        syncTrackerByRoom.current[roomId] = recordStateVersion(
          syncTrackerByRoom.current[roomId],
          incoming.state_version,
        );
      }
      const snap = applyLiveTurnPreservation(before, incoming, preserveLive);
      if (before) setUnreadByRoom((prev) => unreadArrivals(prev, before, snap.messages, user, 'snapshot'));
      const rules = latestRules(rulesByRoom.current[roomId], incoming.room);
      rulesByRoom.current[roomId] = rules;
      const buffered = pendingMessagesByRoomRef.current[roomId];
      if (buffered) {
        delete pendingMessagesByRoomRef.current[roomId];
      }

      let mergedMessages = snap.messages;
      updateSnapshots((prev) => {
        const existing = prev[roomId];
        mergedMessages = existing
          ? mergeRoomMessages(existing.messages, snap.messages)
          : snap.messages;
        if (buffered && buffered.length > 0) {
          mergedMessages = mergeRoomMessages(mergedMessages, buffered);
        }
        const seqBounds = mergeSnapshotSeqBounds(existing, snap, mergedMessages);
        const latestMessageAt = mergedMessages[mergedMessages.length - 1]?.created_at;
        const updatedAt =
          latestMessageAt && later(latestMessageAt, snap.room.updated_at)
            ? latestMessageAt
            : snap.room.updated_at;
        return {
          ...prev,
          [roomId]: {
            ...snap,
            ...seqBounds,
            room: applyRules({ ...snap.room, updated_at: updatedAt }, rules),
            messages: mergedMessages,
            reply_inbox: latestInbox(existing?.reply_inbox, snap.reply_inbox),
            ...mergeLiveMembers(snap, existing, options && 'base' in options ? options.base : existing),
            decisions: mergeRoomDecisions(roomId, existing?.decisions ?? [], snap.decisions),
            checkpoints: mergeCheckpoints(existing?.checkpoints ?? [], snap.checkpoints),
          },
        };
      });

      const completedTurnIds = new Set(
        mergedMessages
          .map((m) => m.turn_run_id)
          .filter((id): id is string => Boolean(id)),
      );
      if (completedTurnIds.size > 0 && preservedTurnsRef.current[roomId]?.length) {
        updatePreservedTurns((prev) => {
          const list = prev[roomId];
          if (!list) return prev;
          const filtered = list.filter((item) => !completedTurnIds.has(item.turn_run_id));
          if (filtered.length === list.length) return prev;
          if (filtered.length === 0) {
            const copy = { ...prev };
            delete copy[roomId];
            return copy;
          }
          return { ...prev, [roomId]: filtered };
        });
      }

      const incomingActiveTurns: ActiveTurnSnapshot[] =
        snap.active_turns && snap.active_turns.length > 0
          ? snap.active_turns
          : snap.active_turn
            ? [
                {
                  turn: snap.active_turn,
                  status_text: '',
                  active_file: null,
                  activity_log: [],
                  partial_content: '',
                  trigger_seq: null,
                },
              ]
            : [];
      if (!preserveLive) {
        reconcileActiveTurns(roomId, incomingActiveTurns, completedTurnIds, snap.room.state);
      }
      roomCachedAtRef.current[roomId] = Date.now();
      scheduleCacheSave();
      return snapshotsRef.current[roomId].room;
    },
    [reconcileActiveTurns, scheduleCacheSave, updatePreservedTurns, updateSnapshots],
  );

  const showToast = useCallback((kind: 'error' | 'success' | 'info', message: string) => {
    setToast({ kind, message });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const duration = toast.kind === 'error' || toast.message.length > 28 ? 5200 : 2400;
    const timer = window.setTimeout(() => setToast(null), duration);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  }, [theme]);

  const setTheme = useCallback((mode: ThemeMode) => {
    setThemeState(mode);
  }, []);

  const setDefaultAttachMode = useCallback((mode: SessionAttachMode) => {
    setDefaultAttachModeState(mode);
    localStorage.setItem(ATTACH_MODE_STORAGE_KEY, mode);
  }, []);

  const updateRoomDraft = useCallback(
    (
      roomId: string,
      updater: Partial<RoomDraft> | ((prev: RoomDraft) => RoomDraft),
    ) => {
      setDraftsByRoom((prev) => {
        const current = prev[roomId] ?? EMPTY_ROOM_DRAFT;
        const next =
          typeof updater === 'function' ? updater(current) : { ...current, ...updater };
        if (isRoomDraftEmpty(next)) {
          if (!(roomId in prev)) return prev;
          const copy = { ...prev };
          delete copy[roomId];
          return copy;
        }
        return { ...prev, [roomId]: next };
      });
    },
    [],
  );

  const clearRoomDraft = useCallback((roomId: string, sent: RoomDraft) => {
    setDraftsByRoom((prev) => {
      // The user may have started a new draft while the send was awaiting a response.
      if (prev[roomId] !== sent) return prev;
      if (sent.replyTarget?.saved) return { ...prev, [roomId]: sent.replyTarget.saved };
      const copy = { ...prev };
      delete copy[roomId];
      return copy;
    });
  }, []);

  const refreshCliStatuses = useCallback(async () => {
    try {
      const statuses = await veonClient.getAdapterCliStatuses();
      setCliStatuses(statuses);
    } catch {
      // Ignore in browser preview mode.
    }
  }, []);

  const configureAdapterCliPath = useCallback(
    async (adapterKind: AdapterKind, binaryPath: string | null) => {
      const updated = await veonClient.setAdapterCliPath(adapterKind, binaryPath);
      setCliStatuses((prev) => {
        const exists = prev.some((item) => item.adapter_kind === updated.adapter_kind);
        return exists
          ? prev.map((item) => (item.adapter_kind === updated.adapter_kind ? updated : item))
          : [...prev, updated];
      });
      showToast(
        'success',
        binaryPath
          ? `已保存 ${updated.cli_name} CLI 路径`
          : `已恢复 ${updated.cli_name} CLI 自动检测`,
      );
      return updated;
    },
    [showToast],
  );

  const refreshLocalSessions = useCallback(async () => {
    const request = ++sessionScan.current;
    setDiscovering(true);
    try {
      const [found, statuses] = await Promise.all([
        veonClient.discoverLocalSessions(),
        veonClient.getAdapterCliStatuses().catch(() => [] as AdapterCliStatus[]),
      ]);
      if (request !== sessionScan.current) return;
      setLocalSessions(found);
      setCliStatuses(statuses);
    } catch (err) {
      if (request !== sessionScan.current) return;
      showToast('error', `扫描本地会话失败：${String(err)}`);
    } finally {
      if (request === sessionScan.current) setDiscovering(false);
    }
  }, [showToast]);

  const refreshProjects = useCallback(async () => {
    const request = ++listRequest.current;
    const before = projectRows.current;
    setProjectsLoading(true);
    try {
      const res = await veonClient.listProjects();
      if (request === listRequest.current) {
        const base = projectsFromCache.current ? projectRows.current : before;
        projectsFromCache.current = false;
        liveProjectsSynced.current = true;
        projectRows.current = refreshProjectRows(base, projectRows.current, res.projects);
        setProjects(projectRows.current);
        scheduleCacheSave();
      }
      return projectRows.current;
    } finally {
      if (request === listRequest.current) {
        setProjectsLoaded(true);
        setProjectsLoading(false);
      }
    }
  }, [scheduleCacheSave]);

  const upsertProject = useCallback(
    (project: Project) => {
      projectsFromCache.current = false;
      projectRows.current = updateProjectRow(projectRows.current, project);
      setProjects(projectRows.current);
      setProjectsLoaded(true);
      scheduleCacheSave();
    },
    [scheduleCacheSave],
  );

  const upsertProjectSnapshot = useCallback(
    (incoming: ProjectSnapshot) => {
      const projectId = incoming.project.id;
      let accepted = incoming;
      updateProjectSnapshots((prev) => {
        const current = prev[projectId];
        if (current && newestProject(current.project, incoming.project) !== incoming.project) {
          accepted = current;
          return prev;
        }
        return { ...prev, [projectId]: incoming };
      });
      projectCachedAtRef.current[projectId] = Date.now();
      upsertProject(accepted.project);
      return accepted;
    },
    [updateProjectSnapshots, upsertProject],
  );

  const evictProjectSnapshot = useCallback(
    (projectId: string) => {
      updateProjectSnapshots((prev) => {
        if (!(projectId in prev)) return prev;
        const copy = { ...prev };
        delete copy[projectId];
        return copy;
      });
      delete projectCachedAtRef.current[projectId];
      scheduleCacheSave();
    },
    [scheduleCacheSave, updateProjectSnapshots],
  );

  const applyRoomSnapshot = useCallback(
    (
      snap: RoomSnapshotPayload,
      options?: { requestStartedAt?: number; isPagination?: boolean; base?: RoomSnapshotPayload },
    ) => {
      const room = storeRoomSnapshot(snap, options);
      setRooms((prev) =>
        upsertById(prev, room).sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
      );
    },
    [setRooms, storeRoomSnapshot],
  );

  const changeRoomProject = useCallback(
    async (roomId: string, destination: string | null, change: Promise<RoomSnapshotPayload>) => {
      try {
        const saved = await change;
        applyRoomSnapshot(saved);
        return saved;
      } catch (error) {
        const afterSeq = historyLoadedRooms.current.has(roomId)
          ? snapshotLatestSeq(snapshotsRef.current[roomId]) ?? undefined
          : undefined;
        const latest = await veonClient
          .getRoomSnapshot(
            roomId,
            afterSeq !== undefined
              ? { afterSeq, omitAttachmentData: true }
              : { limit: ROOM_MESSAGE_PAGE_SIZE, omitAttachmentData: true },
          )
          .catch(() => null);
        if (latest) {
          historyLoadedRooms.current.add(roomId);
          applyRoomSnapshot(latest);
          if (latest.room.project_id === destination && !latest.room.work_item_id) return latest;
        }
        throw error;
      }
    },
    [applyRoomSnapshot],
  );

  const linkRoomToProject = useCallback(
    (projectId: string, roomId: string, expected: RoomLinkReview) =>
      changeRoomProject(roomId, projectId, veonClient.linkProjectRoom(projectId, {
        room_id: roomId, expected_link: expected,
      })),
    [changeRoomProject],
  );

  const unlinkRoomFromProject = useCallback(
    (projectId: string, roomId: string, review: RoomUnlinkReview) =>
      changeRoomProject(roomId, null, veonClient.unlinkProjectRoom(projectId, roomId, review)),
    [changeRoomProject],
  );

  const refreshRoomStaleness = useCallback(async (roomId: string, contexts?: ContextPacket[]) => {
    const snap = snapshotsRef.current[roomId];
    const participantsById = new Map((snap?.participants ?? []).map((p) => [p.id, p]));
    const rawContexts = contexts ?? snap?.contexts ?? [];
    if (rawContexts.length === 0) return;
    const targetContexts = rawContexts.map((ctx) =>
      ctx.local_session_ref
        ? ctx
        : {
            ...ctx,
            local_session_ref:
              participantsById.get(ctx.participant_id)?.local_session_ref ?? null,
          },
    );
    try {
      const report = await veonClient.checkRoomContextStaleness(roomId, targetContexts);
      for (const ctx of targetContexts) {
        const id = ctx.participant_id;
        if (report[id]) report[id] = scopedStaleness(ctx, report[id], loadL0SharePolicy(roomId, id));
      }
      setStalenessByRoom((prev) => ({ ...prev, [roomId]: report }));
    } catch {
      // Ignore in browser preview mode.
    }
  }, []);

  const upsertDecisionInRoom = useCallback(
    (decision: DecisionRecord) => {
      updateSnapshots((prev) => {
        const existing = prev[decision.room_id];
        if (!existing) return prev;
        return {
          ...prev,
          [decision.room_id]: {
            ...existing,
            decisions: mergeRoomDecisions(decision.room_id, existing.decisions, [decision]),
          },
        };
      });
    },
    [updateSnapshots],
  );

  const upsertCheckpointInRoom = useCallback(
    (checkpoint: Checkpoint) => {
      updateSnapshots((prev) => {
        const existing = prev[checkpoint.room_id];
        if (!existing) return prev;
        return {
          ...prev,
          [checkpoint.room_id]: {
            ...existing,
            queued_turns: queueAfterCheckpoint(existing, checkpoint),
            checkpoints: mergeCheckpoints(existing.checkpoints, [checkpoint]),
          },
        };
      });
    },
    [updateSnapshots],
  );

  const applyRoomSummaryUpdate = useCallback(
    (room: RoomSummary) => {
      if (!snapshotsRef.current[room.id]) return;
      const rules = latestRules(rulesByRoom.current[room.id], room);
      rulesByRoom.current[room.id] = rules;
      setRooms((prev) => prev.map((r) => applyRules(r, rules)));
      updateSnapshots((prev) => {
        const existing = prev[room.id];
        if (!existing) return prev;
        return {
          ...prev,
          [room.id]: { ...existing, room: applyRules(existing.room, rules) },
        };
      });
      return rules;
    },
    [setRooms, updateSnapshots],
  );

  const subscribe = useCallback((roomId: string) => {
    const active = subscriptions.current;
    const existing = active.get(roomId);
    if (existing) return existing;
    const lastSeq = snapshotLatestSeq(snapshotsRef.current[roomId]);
    // Avoid dumping full room history on WebSocket subscribe: send incremental cursor when
    // known, or request metadata-only (limit=0) until the user opens the room.
    const result = veonClient.subscribeRoom(roomId, lastSeq, lastSeq === null ? 0 : null).then(
      () => true,
      () => { active.delete(roomId); return false; },
    );
    active.set(roomId, result);
    return result;
  }, []);

  const loadOlderMessages = useCallback(
    async (roomId: string) => {
      if (!listening.current || loadingOlderRef.current.has(roomId)) return;
      const current = snapshotsRef.current[roomId];
      if (!current?.has_more_messages) return;
      const beforeSeq = current.messages[0]?.seq;
      loadingOlderRef.current.add(roomId);
      setLoadingOlderByRoom((prev) => ({ ...prev, [roomId]: true }));
      try {
        const older = await veonClient.getRoomSnapshot(roomId, {
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          limit: ROOM_MESSAGE_PAGE_SIZE,
          omitAttachmentData: true,
        });
        historyLoadedRooms.current.add(roomId);
        storeRoomSnapshot(older, { isPagination: true, base: current });
      } catch (err) {
        showToast('error', `加载更早消息失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        loadingOlderRef.current.delete(roomId);
        setLoadingOlderByRoom((prev) => {
          if (!prev[roomId]) return prev;
          const copy = { ...prev };
          delete copy[roomId];
          return copy;
        });
      }
    },
    [showToast, storeRoomSnapshot],
  );

  const openRoom = useCallback(
    async (roomId: string, initial?: RoomSnapshotPayload) => {
      if (!listening.current) return;
      const request = ++openRequest.current;
      activeRoomRef.current = roomId;
      setActiveRoomId(roomId);
      setRoomOpenState('loading');
      let snapshot = initial;
      if (snapshot) {
        historyLoadedRooms.current.add(roomId);
        applyRoomSnapshot(snapshot);
      }
      // Keep receiving messages even if the user switches rooms before this snapshot resolves.
      const subscription = subscribe(roomId);
      if (!snapshot) {
        const cached = snapshotsRef.current[roomId];
        const hasLoadedHistory = historyLoadedRooms.current.has(roomId) && Boolean(cached);
        const afterSeq = hasLoadedHistory ? snapshotLatestSeq(cached) ?? undefined : undefined;
        const requestStartedAt = Date.now();
        try {
          snapshot = await veonClient.getRoomSnapshot(
            roomId,
            afterSeq !== undefined
              ? { afterSeq, omitAttachmentData: true }
              : { limit: ROOM_MESSAGE_PAGE_SIZE, omitAttachmentData: true },
          );
        } catch {
          if (request === openRequest.current) setRoomOpenState('unavailable');
          return;
        }
        if (request !== openRequest.current) return;
        historyLoadedRooms.current.add(roomId);
        applyRoomSnapshot(snapshot, { requestStartedAt, base: cached });
      }
      if (request !== openRequest.current) return;
      void refreshRoomStaleness(roomId, snapshotsRef.current[roomId]?.contexts ?? snapshot.contexts);
      const subscribed = await subscription;
      if (request === openRequest.current) setRoomOpenState(subscribed ? 'ready' : 'subscription_failed');
    },
    [applyRoomSnapshot, refreshRoomStaleness, subscribe],
  );

  const refreshRooms = useCallback(async () => {
    if (!listening.current) return [];
    const request = ++roomListRequest.current;
    const before = roomRows.current;
    setRoomListState('loading');
    try {
      const res = await veonClient.listRooms(true);
      if (request !== roomListRequest.current) return roomRows.current;
      const base = roomsFromCache.current ? roomRows.current : before;
      roomsFromCache.current = false;
      liveRoomsSynced.current = true;
      const rows = refreshRoomRows(base, roomRows.current, res.rooms);
      setRooms(() => rows);
      setRoomListState('ready');
      scheduleCacheSave();
      // Opening, creating or joining a room while this GET was in flight takes precedence.
      const active = activeRoomRef.current;
      if (!active && rows.length) {
        void openRoom((rows.find((room) => room.state !== 'archived') ?? rows[0]).id);
      } else if (active && !subscriptions.current.has(active) && rows.some((room) => room.id === active)) {
        void openRoom(active);
      }
      for (const room of rows) {
        if (activeRoomRef.current !== room.id && room.state !== 'archived') {
          void subscribe(room.id);
        }
      }
      return rows;
    } catch (err) {
      if (request === roomListRequest.current) setRoomListState('error');
      throw err;
    }
  }, [openRoom, scheduleCacheSave, setRooms, subscribe]);

  const loadWorkspace = useCallback(() => {
    void refreshInvitations();
    void refreshRooms().catch(() => {});
    void refreshProjects().catch(() => {});
    void refreshLocalSessions();
  }, [refreshInvitations, refreshLocalSessions, refreshProjects, refreshRooms]);

  const handleWsEnvelope = useCallback(
    (env: WsEnvelope) => {
      switch (env.type) {
        case 'room_invitations_changed':
          void refreshInvitations();
          // Another device may have accepted or redeemed the invitation.
          void refreshRooms().catch(() => {});
          break;
        case 'call_state_changed':
          void refreshInvitations();
          void refreshRooms().catch(() => {});
          if (env.payload.state === 'joined' && env.payload.note) {
            showToast('info', env.payload.note);
          } else if (env.payload.state === 'declined') {
            showToast('info', env.payload.note ? `未参与 · ${env.payload.note}` : '邀请已被拒绝');
          }
          break;
        case 'room_snapshot': {
          const room = storeRoomSnapshot(env.payload);
          setRooms((prev) => upsertById(prev, room));
          break;
        }
        case 'room_queue_updated': {
          const q = env.payload;
          syncTrackerByRoom.current[q.room_id] = recordLiveTurnEvent(
            syncTrackerByRoom.current[q.room_id],
            Date.now(),
            q.state_version,
          );
          updateSnapshots((prev) => {
            const existing = prev[q.room_id];
            if (!existing) return prev;
            return {
              ...prev,
              [q.room_id]: {
                ...existing,
                active_turn: q.active_turns[0]?.turn ?? null,
                active_turns: q.active_turns,
                queued_turns: q.queued_turns,
                state_version: q.state_version ?? existing.state_version,
              },
            };
          });
          const completedTurnIds = new Set(
            (snapshotsRef.current[q.room_id]?.messages ?? [])
              .map((m) => m.turn_run_id)
              .filter((id): id is string => Boolean(id)),
          );
          reconcileActiveTurns(q.room_id, q.active_turns, completedTurnIds);
          break;
        }
        case 'room_state_changed': {
          const { room_id, state, state_version } = env.payload;
          syncTrackerByRoom.current[room_id] = recordLiveTurnEvent(
            syncTrackerByRoom.current[room_id],
            Date.now(),
            state_version,
          );
          setRooms((prev) =>
            prev.map((r) => (r.id === room_id ? { ...r, state } : r)),
          );
          updateSnapshots((prev) => {
            const existing = prev[room_id];
            if (!existing) return prev;
            return {
              ...prev,
              [room_id]: {
                ...existing,
                room: { ...existing.room, state },
                active_turn: state === 'agent_speaking' ? existing.active_turn : null,
                active_turns: state === 'agent_speaking' ? existing.active_turns : [],
                queued_turns: state === 'archived' ? [] : existing.queued_turns,
                state_version: state_version ?? existing.state_version,
              },
            };
          });
          if (state !== 'agent_speaking') {
            const roomTurns = streamingByRoomRef.current[room_id];
            if (roomTurns) {
              const persisted = snapshotsRef.current[room_id]?.messages ?? [];
              for (const cur of Object.values(roomTurns)) {
                if (
                  cur.delta_text.trim() &&
                  !persisted.some((m) => m.turn_run_id === cur.turn_run_id)
                ) {
                  preserveStreamingTurn(room_id, cur, 'manual_stop');
                }
              }
              updateStreaming((prev) => {
                if (!prev[room_id]) return prev;
                const copy = { ...prev };
                delete copy[room_id];
                return copy;
              });
            }
          }
          break;
        }
        case 'participant_updated': {
          const participant: ParticipantSummary = env.payload;
          updateSnapshots((prev) => {
            const existing = prev[participant.room_id];
            if (!existing) return prev;
            return {
              ...prev,
              [participant.room_id]: {
                ...existing,
                participants: upsertById(existing.participants, participant),
                contexts:
                  participant.status === 'detached'
                    ? existing.contexts.filter((c) => c.participant_id !== participant.id)
                    : existing.contexts,
              },
            };
          });
          break;
        }
        case 'context_published': {
          const packet = env.payload;
          updateSnapshots((prev) => {
            const existing = prev[packet.room_id];
            if (!existing) return prev;
            const nextContexts = upsertContext(existing.contexts, packet);
            void refreshRoomStaleness(packet.room_id, nextContexts);
            return {
              ...prev,
              [packet.room_id]: {
                ...existing,
                contexts: nextContexts,
              },
            };
          });
          setL0SummariesByRoom((prev) => {
            const roomTasks = prev[packet.room_id];
            const task = roomTasks?.[packet.participant_id];
            if (!task || packet.version <= task.base_version) return prev;
            l0SummaryGenRef.current.set(
              `${packet.room_id}:${packet.participant_id}`,
              l0SummaryNextGenRef.current++,
            );
            const nextRoom = { ...roomTasks };
            delete nextRoom[packet.participant_id];
            return { ...prev, [packet.room_id]: nextRoom };
          });
          break;
        }
        case 'room_governance_updated': {
          applyRoomSummaryUpdate(env.payload);
          break;
        }
        case 'checkpoint_created': {
          upsertCheckpointInRoom(env.payload.checkpoint);
          break;
        }
        case 'checkpoint_updated': {
          upsertCheckpointInRoom(env.payload);
          break;
        }
        case 'message_created': {
          const msg = env.payload;
          const existingSnap = snapshotsRef.current[msg.room_id];
          // A newly delegated question can predate the recipient's history page.
          // Refresh the private projection only, never insert a gap in pagination.
          if (existingSnap && isQuestionTransfer(msg)
            && originalQuestion(existingSnap, msg) === msg
            && existingSnap.participants.some((p) => p.owner_user_id === viewer.current
              && p.kind === 'human' && msg.mentions.includes(p.id))) {
            void veonClient.getRoomSnapshot(msg.room_id, { limit: 0, omitAttachmentData: true })
              .then((snap) => updateSnapshots((prev) => {
                const room = prev[msg.room_id];
                if (!room || !snap.reply_inbox || !room.participants.some((p) =>
                  p.id === snap.reply_inbox?.participant_id && p.owner_user_id === viewer.current)) return prev;
                return { ...prev, [msg.room_id]: {
                  ...room, reply_inbox: latestInbox(room.reply_inbox, snap.reply_inbox),
                } };
              })).catch(() => {}); // The next subscription also recovers the projection.
          }
          if (!existingSnap) {
            pendingMessagesByRoomRef.current[msg.room_id] = mergeRoomMessages(
              pendingMessagesByRoomRef.current[msg.room_id] ?? [],
              [msg],
            );
          } else {
            updateSnapshots((prev) => {
              const existing = prev[msg.room_id];
              if (!existing) return prev;
              const merged = mergeRoomMessages(existing.messages, [msg]);
              const seqBounds = mergeSnapshotSeqBounds(
                existing,
                { earliest_seq: existing.earliest_seq ?? msg.seq, latest_seq: msg.seq, has_more_messages: existing.has_more_messages },
                merged,
              );
              return {
                ...prev,
                [msg.room_id]: {
                  ...existing,
                  ...seqBounds,
                  room: { ...existing.room, updated_at: msg.created_at },
                  messages: merged,
                },
              };
            });
            roomCachedAtRef.current[msg.room_id] = Date.now();
            scheduleCacheSave();
          }

          setRooms((prev) => {
            const updated = prev.map((r) =>
              r.id === msg.room_id ? { ...r, updated_at: msg.created_at } : r,
            );
            return updated.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
          });

          if (msg.turn_run_id) {
            const completedTurnRunId = msg.turn_run_id;
            updateStreaming((prev) => {
              const roomMap = prev[msg.room_id];
              if (!roomMap || !roomMap[completedTurnRunId]) return prev;
              const nextRoom = { ...roomMap };
              delete nextRoom[completedTurnRunId];
              if (Object.keys(nextRoom).length === 0) {
                const copy = { ...prev };
                delete copy[msg.room_id];
                return copy;
              }
              return { ...prev, [msg.room_id]: nextRoom };
            });
            dismissPreservedTurn(msg.room_id, completedTurnRunId);
          }

          const user = viewer.current;
          setUnreadByRoom((prev) => unreadArrivals(prev, existingSnap, [msg], user, 'live'));
          break;
        }
        case 'turn_start': {
          const t = env.payload;
          syncTrackerByRoom.current[t.room_id] = recordLiveTurnEvent(
            syncTrackerByRoom.current[t.room_id],
            Date.now(),
            t.state_version,
          );
          const turnContext = buildTurnContextSummaryFromStart(t);
          updateStreaming((prev) => {
            const existingRoom = prev[t.room_id] ?? {};
            const existingTurn = existingRoom[t.turn_run_id];
            const nextTurn: StreamingTurnState = {
              turn_run_id: t.turn_run_id,
              room_id: t.room_id,
              participant_id: t.participant_id,
              round_index: t.round_index,
              round_limit: t.round_limit,
              trigger_seq: t.trigger_seq ?? existingTurn?.trigger_seq ?? null,
              status_text: existingTurn?.status_text || '正在思考并准备只读检查...',
              active_file: existingTurn?.active_file ?? null,
              activity_log: existingTurn?.activity_log ?? [],
              delta_text: existingTurn?.delta_text ?? '',
              started_at: existingTurn?.started_at ?? new Date().toISOString(),
              turn_context: turnContext ?? existingTurn?.turn_context,
            };
            return {
              ...prev,
              [t.room_id]: {
                ...existingRoom,
                [t.turn_run_id]: nextTurn,
              },
            };
          });
          break;
        }
        case 'turn_status': {
          const s = env.payload;
          syncTrackerByRoom.current[s.room_id] = recordLiveTurnEvent(
            syncTrackerByRoom.current[s.room_id],
            Date.now(),
          );
          updateStreaming((prev) => {
            const roomMap = prev[s.room_id];
            const cur = roomMap?.[s.turn_run_id];
            if (!roomMap || !cur) return prev;
            return {
              ...prev,
              [s.room_id]: {
                ...roomMap,
                [s.turn_run_id]: {
                  ...cur,
                  status_text: s.status_text,
                  active_file: s.active_file,
                  activity_log: appendActivityLog(
                    cur.activity_log,
                    s.status_text,
                    s.active_file,
                  ),
                },
              },
            };
          });
          break;
        }
        case 'turn_delta': {
          const d = env.payload;
          syncTrackerByRoom.current[d.room_id] = recordLiveTurnEvent(
            syncTrackerByRoom.current[d.room_id],
            Date.now(),
          );
          updateStreaming((prev) => {
            const roomMap = prev[d.room_id];
            const cur = roomMap?.[d.turn_run_id];
            if (!roomMap || !cur) return prev;
            return {
              ...prev,
              [d.room_id]: {
                ...roomMap,
                [d.turn_run_id]: {
                  ...cur,
                  delta_text: cur.delta_text + d.delta,
                },
              },
            };
          });
          break;
        }
        case 'turn_abort': {
          const a = env.payload;
          syncTrackerByRoom.current[a.room_id] = recordLiveTurnEvent(
            syncTrackerByRoom.current[a.room_id],
            Date.now(),
            a.state_version,
          );
          const cur = streamingByRoomRef.current[a.room_id]?.[a.turn_run_id];
          let preserved = false;
          if (cur) {
            if (cur.delta_text.trim()) {
              preserved = preserveStreamingTurn(a.room_id, cur, a.reason);
            }
            updateStreaming((prev) => {
              const roomMap = prev[a.room_id];
              if (!roomMap || !roomMap[a.turn_run_id]) return prev;
              const nextRoom = { ...roomMap };
              delete nextRoom[a.turn_run_id];
              if (Object.keys(nextRoom).length === 0) {
                const copy = { ...prev };
                delete copy[a.room_id];
                return copy;
              }
              return { ...prev, [a.room_id]: nextRoom };
            });
          } else {
            const existingPreserved = preservedTurnsRef.current[a.room_id]?.find(
              (item) => item.turn_run_id === a.turn_run_id,
            );
            if (existingPreserved) {
              preserved = true;
              if (existingPreserved.reason !== a.reason) {
                updatePreservedTurns((prev) => {
                  const list = prev[a.room_id];
                  if (!list) return prev;
                  return {
                    ...prev,
                    [a.room_id]: list.map((item) =>
                      item.turn_run_id === a.turn_run_id
                        ? { ...item, reason: a.reason }
                        : item,
                    ),
                  };
                });
              }
            }
          }

          const hasPersistedDraft = Boolean(
            snapshotsRef.current[a.room_id]?.messages.some(
              (m) => m.turn_run_id === a.turn_run_id && m.is_interrupted,
            ),
          );
          const hasSavedDraft = preserved || hasPersistedDraft;

          if (a.reason === 'manual_stop') {
            showToast(
              'info',
              hasSavedDraft ? '已停止 Agent 发言，已保留已生成内容' : '已停止 Agent 发言',
            );
          } else if (a.reason === 'human_interrupt') {
            showToast(
              'info',
              hasSavedDraft
                ? '已因新消息打断 Agent，已保留已生成内容'
                : '已因新消息打断当前 Agent 发言',
            );
          } else if (a.reason === 'bridge_error') {
            showToast(
              'error',
              a.detail
                ? `本地 Agent 执行失败：${a.detail}`
                : hasSavedDraft
                  ? '本地 Agent 执行失败，已保留已生成内容'
                  : '本地 Agent 执行失败，请检查日志或重新挂载该会话',
            );
          } else if (a.reason === 'policy_blocked') {
            showToast(
              'error',
              a.detail
                ? `回复触发本地安全策略拦截：${a.detail}`
                : '回复触发本地安全策略拦截，已阻止发送',
            );
          } else if (a.reason === 'lease_expired') {
            showToast(
              'error',
              hasSavedDraft
                ? '本地 Agent 响应超时，已保留已生成内容并释放发言权'
                : '本地 Agent 响应超时，已释放发言权',
            );
          } else if (a.reason === 'device_disconnected') {
            showToast(
              'info',
              hasSavedDraft
                ? '本地 Agent 所在设备已离线，已保留已生成内容'
                : '本地 Agent 所在设备已离线，回合已中断',
            );
          }
          break;
        }
        case 'decision_updated':
        case 'decision_draft_updated': {
          upsertDecisionInRoom(env.payload);
          break;
        }
        case 'decision_confirmed':
        case 'decision_verified':
          // Wait for the matching full record. A compact status can't identify
          // the reviewed terms or distinguish verification from a stale replay.
          break;
        case 'decision_superseded': {
          const { decision_id } = env.payload;
          updateSnapshots((prev) => {
            let changed = false;
            const next: Record<string, RoomSnapshotPayload> = { ...prev };
            for (const [rid, snap] of Object.entries(prev)) {
              if (snap.decisions.some((d) => d.id === decision_id)) {
                changed = true;
                next[rid] = {
                  ...snap,
                  decisions: snap.decisions.map((d) =>
                    d.id === decision_id ? { ...d, status: 'superseded' } : d,
                  ),
                };
              }
            }
            return changed ? next : prev;
          });
          break;
        }
        case 'handoff_status_updated':
          // The accompanying decision_updated carries both receipts and their server timestamps.
          // The compact event is for Bridge invitation tracking only.
          break;
        case 'error': {
          showToast('error', `${env.payload.code}: ${env.payload.message}`);
          break;
        }
        default:
          break;
      }
    },
    [
      applyRoomSummaryUpdate,
      dismissPreservedTurn,
      preserveStreamingTurn,
      reconcileActiveTurns,
      refreshInvitations,
      refreshRooms,
      refreshRoomStaleness,
      scheduleCacheSave,
      setRooms,
      showToast,
      storeRoomSnapshot,
      updatePreservedTurns,
      updateSnapshots,
      updateStreaming,
      upsertCheckpointInRoom,
      upsertDecisionInRoom,
    ],
  );

  useEffect(() => {
    if (!subscriber) return;
    let disposed = false;
    let unlistenWs: (() => void) | undefined;
    listening.current = true;
    if (transport.current !== activation) {
      // A new client has no subscriptions. The same native Bridge restores its own on reconnect.
      subscriptions.current = new Map();
      syncTrackerByRoom.current = {};
      transport.current = activation;
    }
    void veonClient.listenWsEvents((event) => {
      if (!disposed) handleWsEnvelope(event);
    }).then((stop) => {
      if (disposed) {
        stop();
        return;
      }
      unlistenWs = stop;
      loadWorkspace();
    }, () => {
      if (disposed) return;
      loadWorkspace();
      showToast('error', '无法接收实时消息，请重新连接工作区。');
    });
    return () => {
      disposed = true;
      listening.current = false;
      unlistenWs?.();
      roomListRequest.current++;
      listRequest.current++;
      openRequest.current++;
    };
  }, [subscriber, activation, handleWsEnvelope, loadWorkspace, showToast]);

  useEffect(() => {
    if (!subscriber || !scope || scope === 'signed-out') return;
    let cancelled = false;
    void loadWorkspaceCache(scope).then((cached) => {
      if (cancelled || !cached) return;
      if (!liveRoomsSynced.current && roomRows.current.length === 0 && cached.rooms.length > 0) {
        roomsFromCache.current = true;
        setRooms(() => cached.rooms);
      }
      if (!liveProjectsSynced.current && projectRows.current.length === 0 && cached.projects.length > 0) {
        projectsFromCache.current = true;
        projectRows.current = cached.projects;
        setProjects(cached.projects);
      }
      const cachedRoomEntries = Object.entries(cached.roomSnapshots ?? {});
      if (cachedRoomEntries.length > 0) {
        updateSnapshots((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [roomId, entry] of cachedRoomEntries) {
            if (!(roomId in next) && entry?.snapshot) {
              next[roomId] = entry.snapshot;
              roomCachedAtRef.current[roomId] = entry.cachedAt ?? cached.updatedAt;
              if (entry.historyLoaded) historyLoadedRooms.current.add(roomId);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      const cachedProjectEntries = Object.entries(cached.projectSnapshots ?? {});
      if (cachedProjectEntries.length > 0) {
        updateProjectSnapshots((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [projectId, entry] of cachedProjectEntries) {
            if (!(projectId in next) && entry?.snapshot) {
              next[projectId] = entry.snapshot;
              projectCachedAtRef.current[projectId] = entry.cachedAt ?? cached.updatedAt;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [scope, subscriber, setRooms, updateProjectSnapshots, updateSnapshots]);

  useEffect(() => {
    return () => {
      if (cacheSaveTimerRef.current !== null) {
        window.clearTimeout(cacheSaveTimerRef.current);
        cacheSaveTimerRef.current = null;
      }
      sharedAttachmentCache.clear();
    };
  }, []);

  const createRoom = useCallback(
    async (request: CreateRoomRequest, retry?: CreationRetry) => {
      const result = await submitDiscussion(request, retry, veonClient);
      if (!('snapshot' in result)) return result;
      const snap = result.snapshot;
      void openRoom(snap.room.id, snap);
      const action = result.status === 'created' ? '已创建' : '已找回';
      showToast('success', `${action}群聊「${snap.room.title}」`);
      return result;
    },
    [openRoom, showToast],
  );

  const joinRoomByInvite = useCallback(
    async (inviteToken: string, displayName?: string) => {
      const snap = await veonClient.joinRoom({
        invite_token: inviteToken.trim(),
        display_name: displayName?.trim() || undefined,
      });
      void openRoom(snap.room.id, snap);
      showToast('success', `已加入群聊「${snap.room.title}」`);
      return snap;
    },
    [openRoom, showToast],
  );

  const archiveRoom = useCallback(
    async (roomId: string) => {
      try {
        const archived = await veonClient.archiveRoom(roomId);
        setRooms((prev) => prev.map((r) => (r.id === roomId ? archived : r)));
        updateSnapshots((prev) => {
          const cur = prev[roomId];
          if (!cur) return prev;
          return {
            ...prev,
            [roomId]: {
              ...cur,
              room: archived,
              active_turn: null,
              active_turns: [],
              queued_turns: [],
            },
          };
        });
        showToast('info', `群聊「${archived.title}」已归档`);
      } catch (err) {
        showToast(
          'error',
          `归档群聊失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [setRooms, showToast, updateSnapshots],
  );

  const unarchiveRoom = useCallback(
    async (roomId: string) => {
      try {
        const restored = await veonClient.unarchiveRoom(roomId);
        setRooms((prev) =>
          upsertById(prev, restored).sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
        );
        updateSnapshots((prev) => {
          const cur = prev[roomId];
          if (!cur) return prev;
          return {
            ...prev,
            [roomId]: {
              ...cur,
              room: restored,
            },
          };
        });
        showToast('success', '已取消归档，群聊已恢复');
        const cached = snapshotsRef.current[roomId];
        const afterSeq = historyLoadedRooms.current.has(roomId)
          ? snapshotLatestSeq(cached) ?? undefined
          : undefined;
        void Promise.all([
          refreshRooms().catch(() => {}),
          cached || activeRoomRef.current === roomId
            ? veonClient
                .getRoomSnapshot(
                  roomId,
                  afterSeq !== undefined
                    ? { afterSeq, omitAttachmentData: true }
                    : { limit: ROOM_MESSAGE_PAGE_SIZE, omitAttachmentData: true },
                )
                .then((snap) => {
                  historyLoadedRooms.current.add(roomId);
                  storeRoomSnapshot(snap, { base: cached });
                })
                .catch(() => {})
            : Promise.resolve(),
        ]);
      } catch (err) {
        showToast(
          'error',
          `取消归档失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [refreshRooms, setRooms, showToast, storeRoomSnapshot, updateSnapshots],
  );

  const clearBackgroundL0Summary = useCallback((roomId: string, participantId: string) => {
    const taskKey = `${roomId}:${participantId}`;
    l0SummaryGenRef.current.set(taskKey, l0SummaryNextGenRef.current++);
    setL0SummariesByRoom((prev) => {
      const roomTasks = prev[roomId];
      if (!roomTasks || !(participantId in roomTasks)) return prev;
      const nextRoom = { ...roomTasks };
      delete nextRoom[participantId];
      return { ...prev, [roomId]: nextRoom };
    });
  }, []);

  const startBackgroundL0Summary = useCallback(
    (
      roomId: string,
      participant: ParticipantSummary,
      baseContext: ContextPacket,
      forceRefresh = false,
    ) => {
      if (!isTauriRuntime()) return;
      const adapterKind = participant.adapter_kind;
      const sessionId =
        (baseContext.local_session_ref || participant.local_session_ref || '').trim();
      if (!adapterKind || !sessionId) return;

      const taskKey = `${roomId}:${participant.id}`;
      const gen = l0SummaryNextGenRef.current++;
      l0SummaryGenRef.current.set(taskKey, gen);

      const entry: BackgroundL0SummaryState = {
        room_id: roomId,
        participant_id: participant.id,
        display_name: participant.display_name,
        adapter_kind: adapterKind,
        session_id: sessionId,
        base_version: baseContext.version,
        status: 'running',
      };
      setL0SummariesByRoom((prev) => ({
        ...prev,
        [roomId]: { ...(prev[roomId] ?? {}), [participant.id]: entry },
      }));

      void (async () => {
        try {
          const draft = await veonClient.extractL0Draft(adapterKind, sessionId, {
            mode: 'agent_summary',
            forceRefresh,
          });
          if (l0SummaryGenRef.current.get(taskKey) !== gen) return;

          const currentSnap = snapshotsRef.current[roomId];
          const currentParticipant = currentSnap?.participants.find(
            (p) => p.id === participant.id,
          );
          if (currentSnap && (!currentParticipant || currentParticipant.status === 'detached')) {
            clearBackgroundL0Summary(roomId, participant.id);
            return;
          }
          const latestContext = currentSnap?.contexts.find(
            (c) => c.participant_id === participant.id,
          );
          if (latestContext && latestContext.version > baseContext.version) {
            clearBackgroundL0Summary(roomId, participant.id);
            showToast('info', `「${participant.display_name}」的 L0 已被手动更新，保留你的版本`);
            return;
          }

          const policy = loadL0SharePolicy(roomId, participant.id);
          const merged = mergeBackgroundL0Draft(baseContext, draft, policy, sessionId);
          if (!merged.hasAuthorizedUpdates) {
            clearBackgroundL0Summary(roomId, participant.id);
            showToast(
              'info',
              `「${participant.display_name}」后台 L0 总结完成，已优先保留你的手动编辑`,
            );
            return;
          }
          const saved = await veonClient.publishContext(roomId, merged.request);
          if (l0SummaryGenRef.current.get(taskKey) !== gen) return;

          updateSnapshots((prev) => {
            const cur = prev[roomId];
            if (!cur) return prev;
            return {
              ...prev,
              [roomId]: {
                ...cur,
                contexts: upsertContext(cur.contexts, saved),
              },
            };
          });
          clearBackgroundL0Summary(roomId, participant.id);
          void refreshRoomStaleness(roomId);
          const notes: string[] = [];
          if ((draft.redactions?.length ?? 0) > 0) {
            notes.push(`已脱敏 ${draft.redactions.length} 处`);
          }
          if (merged.preservedEditedFields.length > 0) {
            notes.push('已保留人工编辑');
          }
          if (merged.skippedNewFiles.length > 0) {
            notes.push(`${merged.skippedNewFiles.length} 个新文件待手动勾选`);
          }
          const suffix = notes.length > 0 ? `（${notes.join(' · ')}）` : '';
          showToast(
            'success',
            `「${participant.display_name}」后台 L0 总结已更新至 v${saved.version}${suffix}`,
          );
        } catch (err) {
          if (l0SummaryGenRef.current.get(taskKey) !== gen) return;
          const message = err instanceof Error ? err.message : String(err);
          setL0SummariesByRoom((prev) => ({
            ...prev,
            [roomId]: {
              ...(prev[roomId] ?? {}),
              [participant.id]: {
                ...entry,
                status: 'failed',
                error: message || '智能总结失败',
              },
            },
          }));
          showToast(
            'error',
            `「${participant.display_name}」后台 L0 总结失败，可在右侧上下文栏重试`,
          );
        }
      })();
    },
    [clearBackgroundL0Summary, refreshRoomStaleness, showToast, updateSnapshots],
  );

  const retryBackgroundL0Summary = useCallback(
    (roomId: string, participant: ParticipantSummary) => {
      const snap = snapshotsRef.current[roomId];
      const existing = snap?.contexts.find((c) => c.participant_id === participant.id);
      if (!existing) return;
      startBackgroundL0Summary(roomId, participant, existing, true);
    },
    [startBackgroundL0Summary],
  );

  const mountSessionsBatch = useCallback(
    async (items: MountSessionArgs[], options?: MountBatchOptions) => {
      const mounted: ParticipantSummary[] = [];
      const pendingSummaries: Array<{
        roomId: string;
        participant: ParticipantSummary;
        context: ContextPacket;
      }> = [];
      for (let i = 0; i < items.length; i += 1) {
        const args = items[i];
        const result = await veonClient.mountLocalSession(args);
        saveL0SharePolicy(args.room_id, result.participant.id, {
          excludedFiles: args.excluded_files ?? [],
          editedFields: args.edited_fields ?? [],
          autoAddFiles: args.auto_add_files ?? true,
        });
        mounted.push(result.participant);
        updateSnapshots((prev) => {
          const cur = prev[args.room_id];
          if (!cur) return prev;
          return {
            ...prev,
            [args.room_id]: {
              ...cur,
              participants: upsertById(cur.participants, result.participant),
              contexts: upsertContext(cur.contexts, result.context),
            },
          };
        });
        if (
          options?.backgroundSummaryIndices.has(i) &&
          isTauriRuntime() &&
          args.local_session_ref
        ) {
          pendingSummaries.push({
            roomId: args.room_id,
            participant: result.participant,
            context: result.context,
          });
        }
      }
      for (const task of pendingSummaries) {
        startBackgroundL0Summary(task.roomId, task.participant, task.context);
      }
      if (mounted.length === 1) {
        showToast(
          'success',
          pendingSummaries.length > 0
            ? `已邀请 ${mounted[0].display_name} 加入群聊，正在后台总结原会话 L0…`
            : `已邀请 ${mounted[0].display_name} 加入群聊`,
        );
      } else if (mounted.length > 1) {
        showToast(
          'success',
          pendingSummaries.length > 0
            ? `已接入 ${mounted.length} 个 Agent 加入群聊，正在后台总结 L0…`
            : `已接入 ${mounted.length} 个 Agent 会话加入群聊`,
        );
      }
      return mounted;
    },
    [showToast, startBackgroundL0Summary, updateSnapshots],
  );

  const unmountSession = useCallback(
    async (roomId: string, participantId: string) => {
      clearBackgroundL0Summary(roomId, participantId);
      clearL0SharePolicy(roomId, participantId);
      const detached = await veonClient.unmountLocalSession(roomId, participantId);
      updateSnapshots((prev) => {
        const cur = prev[roomId];
        if (!cur) return prev;
        return {
          ...prev,
          [roomId]: {
            ...cur,
            participants: upsertById(cur.participants, detached),
            contexts: cur.contexts.filter((c) => c.participant_id !== participantId),
          },
        };
      });
      showToast('info', `已将 ${detached.display_name} 移出当前群聊`);
    },
    [clearBackgroundL0Summary, showToast, updateSnapshots],
  );

  const currentUser =
    connection?.status.state === 'connected' ? connection.status.ack : null;
  const activeSnapshot = activeRoomId ? (snapshots[activeRoomId] ?? null) : null;
  const activeLoadingOlder = Boolean(
    activeRoomId &&
      (loadingOlderByRoom[activeRoomId] ||
        (roomOpenState === 'loading' && !historyLoadedRooms.current.has(activeRoomId))),
  );
  const activeStreamingTurns = useMemo(() => {
    if (!activeRoomId) return [] as StreamingTurnState[];
    const roomMap = streamingByRoom[activeRoomId];
    if (!roomMap) return [] as StreamingTurnState[];
    return Object.values(roomMap).sort((a, b) => {
      const timeCmp = (a.started_at ?? '').localeCompare(b.started_at ?? '');
      if (timeCmp !== 0) return timeCmp;
      return a.turn_run_id.localeCompare(b.turn_run_id);
    });
  }, [activeRoomId, streamingByRoom]);
  const activeStreaming = activeStreamingTurns[0] ?? null;
  const activePreservedTurns = activeRoomId
    ? (preservedTurnsByRoom[activeRoomId] ?? [])
    : [];
  const activeDraft = activeRoomId
    ? (draftsByRoom[activeRoomId] ?? EMPTY_ROOM_DRAFT)
    : EMPTY_ROOM_DRAFT;
  const activeStaleness = activeRoomId ? (stalenessByRoom[activeRoomId] ?? {}) : {};
  const activeL0Summaries = activeRoomId ? (l0SummariesByRoom[activeRoomId] ?? {}) : {};

  return {
    connection,
    currentUser,
    rooms,
    roomListState,
    projects,
    projectsLoading,
    projectsLoaded,
    projectSnapshots,
    snapshots,
    activeRoomId,
    roomOpenState,
    activeSnapshot,
    activeLoadingOlder,
    loadOlderMessages,
    activeDraft,
    activeStreaming,
    activeStreamingTurns,
    activePreservedTurns,
    activeStaleness,
    activeL0Summaries,
    unreadByRoom,
    markRead,
    draftsByRoom,
    streamingByRoom,
    preservedTurnsByRoom,
    stalenessByRoom,
    l0SummariesByRoom,
    localSessions,
    cliStatuses,
    discovering,
    toast,
    theme,
    defaultAttachMode,
    setTheme,
    setDefaultAttachMode,
    updateRoomDraft,
    clearRoomDraft,
    showToast,
    dismissPreservedTurn,
    connect,
    disconnect,
    refreshRooms,
    refreshProjects,
    refreshRoomStaleness,
    upsertProject,
    upsertProjectSnapshot,
    evictProjectSnapshot,
    upsertDecisionInRoom,
    upsertCheckpointInRoom,
    applyRoomSummaryUpdate,
    applyRoomSnapshot,
    linkRoomToProject,
    unlinkRoomFromProject,
    refreshLocalSessions,
    refreshCliStatuses,
    configureAdapterCliPath,
    openRoom,
    invitations,
    createRoom,
    joinRoomByInvite,
    archiveRoom,
    unarchiveRoom,
    mountSessionsBatch,
    unmountSession,
    retryBackgroundL0Summary,
    cancelBackgroundL0Summary: clearBackgroundL0Summary,
  };
}
