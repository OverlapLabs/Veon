import { useCallback, useEffect, useRef, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type {
  AdapterCliStatus,
  AdapterKind,
  BridgeConnectionStatus,
  ConnectionInfo,
  ContextPacket,
  DecisionRecord,
  DiscoveredSession,
  MountSessionArgs,
  ParticipantSummary,
  RoomMessage,
  RoomMode,
  RoomSnapshotPayload,
  RoomSummary,
  SessionAttachMode,
  StreamingTurnState,
  ThemeMode,
  WsEnvelope,
} from '../types/protocol';

const THEME_STORAGE_KEY = 'veon_theme_mode';
const ATTACH_MODE_STORAGE_KEY = 'veon_default_attach_mode';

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
  const copy = [...items];
  copy[idx] = next;
  return copy;
}

function mergeMessages(existing: RoomMessage[], incoming: RoomMessage[]): RoomMessage[] {
  const byId = new Map<string, RoomMessage>();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) byId.set(m.id, m);
  return Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
}

export function useVeonStore() {
  const [connection, setConnection] = useState<ConnectionInfo | null>(null);
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [snapshots, setSnapshots] = useState<Record<string, RoomSnapshotPayload>>({});
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [unreadByRoom, setUnreadByRoom] = useState<Record<string, number>>({});
  const [streamingByRoom, setStreamingByRoom] = useState<Record<string, StreamingTurnState>>({});
  const [localSessions, setLocalSessions] = useState<DiscoveredSession[]>([]);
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
  const pendingMessagesRef = useRef<Record<string, RoomMessage[]>>({});
  activeRoomRef.current = activeRoomId;

  const showToast = useCallback((kind: 'error' | 'success' | 'info', message: string) => {
    setToast({ kind, message });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4200);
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
    setDiscovering(true);
    try {
      const [found, statuses] = await Promise.all([
        veonClient.discoverLocalSessions(80),
        veonClient.getAdapterCliStatuses().catch(() => [] as AdapterCliStatus[]),
      ]);
      setLocalSessions(found);
      setCliStatuses(statuses);
    } catch (err) {
      showToast('error', `扫描本地会话失败：${String(err)}`);
    } finally {
      setDiscovering(false);
    }
  }, [showToast]);

  const refreshRooms = useCallback(async () => {
    const res = await veonClient.listRooms(true);
    setRooms(res.rooms);
    return res.rooms;
  }, []);

  const openRoom = useCallback(
    async (roomId: string) => {
      setActiveRoomId(roomId);
      setUnreadByRoom((prev) => ({ ...prev, [roomId]: 0 }));
      try {
        const snapshot = await veonClient.getRoomSnapshot(roomId);
        setSnapshots((prev) => ({ ...prev, [roomId]: snapshot }));
        await veonClient.subscribeRoom(roomId, null);
      } catch (err) {
        showToast('error', `加载群聊失败：${String(err)}`);
      }
    },
    [showToast],
  );

  const handleWsEnvelope = useCallback(
    (env: WsEnvelope) => {
      switch (env.type) {
        case 'room_snapshot': {
          const snap = env.payload;
          const pending = pendingMessagesRef.current[snap.room.id] ?? [];
          if (pending.length > 0) {
            delete pendingMessagesRef.current[snap.room.id];
          }
          setSnapshots((prev) => {
            const existing = prev[snap.room.id];
            const messages = existing
              ? mergeMessages(existing.messages, [...snap.messages, ...pending])
              : mergeMessages(snap.messages, pending);
            return { ...prev, [snap.room.id]: { ...snap, messages } };
          });
          if (snap.active_turns && snap.active_turns.length > 0) {
            const active = snap.active_turns[0];
            setStreamingByRoom((prev) => ({
              ...prev,
              [snap.room.id]: {
                turn_run_id: active.turn.id,
                room_id: snap.room.id,
                participant_id: active.turn.participant_id,
                round_index: active.turn.round_index,
                round_limit: active.turn.round_limit,
                trigger_seq: active.trigger_seq,
                status_text: active.status_text || '正在思考并准备只读检查...',
                active_file: active.active_file,
                delta_text: active.partial_content,
              },
            }));
          }
          setRooms((prev) => upsertById(prev, snap.room));
          break;
        }
        case 'room_queue_updated': {
          const q = env.payload;
          setSnapshots((prev) => {
            const existing = prev[q.room_id];
            if (!existing) return prev;
            return {
              ...prev,
              [q.room_id]: {
                ...existing,
                active_turn: q.active_turns[0]?.turn ?? null,
                active_turns: q.active_turns,
                queued_turns: q.queued_turns,
              },
            };
          });
          break;
        }
        case 'room_state_changed': {
          const { room_id, state } = env.payload;
          setRooms((prev) =>
            prev.map((r) => (r.id === room_id ? { ...r, state } : r)),
          );
          setSnapshots((prev) => {
            const existing = prev[room_id];
            if (!existing) return prev;
            return {
              ...prev,
              [room_id]: {
                ...existing,
                room: { ...existing.room, state },
                active_turn: state === 'agent_speaking' ? existing.active_turn : null,
              },
            };
          });
          if (state !== 'agent_speaking') {
            setStreamingByRoom((prev) => {
              if (!prev[room_id]) return prev;
              const copy = { ...prev };
              delete copy[room_id];
              return copy;
            });
          }
          break;
        }
        case 'participant_updated': {
          const participant: ParticipantSummary = env.payload;
          setSnapshots((prev) => {
            const existing = prev[participant.room_id];
            if (!existing) return prev;
            return {
              ...prev,
              [participant.room_id]: {
                ...existing,
                participants: upsertById(existing.participants, participant),
              },
            };
          });
          break;
        }
        case 'context_published': {
          const packet = env.payload;
          setSnapshots((prev) => {
            const existing = prev[packet.room_id];
            if (!existing) return prev;
            return {
              ...prev,
              [packet.room_id]: {
                ...existing,
                contexts: upsertContext(existing.contexts, packet),
              },
            };
          });
          break;
        }
        case 'message_created': {
          const msg = env.payload;
          setSnapshots((prev) => {
            const existing = prev[msg.room_id];
            if (!existing) {
              pendingMessagesRef.current[msg.room_id] = mergeMessages(
                pendingMessagesRef.current[msg.room_id] ?? [],
                [msg],
              );
              return prev;
            }
            return {
              ...prev,
              [msg.room_id]: {
                ...existing,
                room: { ...existing.room, updated_at: msg.created_at },
                messages: mergeMessages(existing.messages, [msg]),
              },
            };
          });
          setRooms((prev) => {
            const updated = prev.map((r) =>
              r.id === msg.room_id ? { ...r, updated_at: msg.created_at } : r,
            );
            return updated.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
          });
          if (msg.turn_run_id) {
            setStreamingByRoom((prev) => {
              const current = prev[msg.room_id];
              if (!current || current.turn_run_id !== msg.turn_run_id) return prev;
              const copy = { ...prev };
              delete copy[msg.room_id];
              return copy;
            });
          }
          if (activeRoomRef.current !== msg.room_id) {
            setUnreadByRoom((prev) => ({
              ...prev,
              [msg.room_id]: (prev[msg.room_id] ?? 0) + 1,
            }));
          }
          break;
        }
        case 'turn_start': {
          const t = env.payload;
          setStreamingByRoom((prev) => ({
            ...prev,
            [t.room_id]: {
              turn_run_id: t.turn_run_id,
              room_id: t.room_id,
              participant_id: t.participant_id,
              round_index: t.round_index,
              round_limit: t.round_limit,
              trigger_seq: t.trigger_seq,
              status_text: '正在思考并准备只读检查...',
              active_file: null,
              delta_text: '',
            },
          }));
          break;
        }
        case 'turn_status': {
          const s = env.payload;
          setStreamingByRoom((prev) => {
            const cur = prev[s.room_id];
            if (!cur || cur.turn_run_id !== s.turn_run_id) return prev;
            return {
              ...prev,
              [s.room_id]: {
                ...cur,
                status_text: s.status_text,
                active_file: s.active_file,
              },
            };
          });
          break;
        }
        case 'turn_delta': {
          const d = env.payload;
          setStreamingByRoom((prev) => {
            const cur = prev[d.room_id];
            if (!cur || cur.turn_run_id !== d.turn_run_id) return prev;
            return {
              ...prev,
              [d.room_id]: {
                ...cur,
                delta_text: cur.delta_text + d.delta,
              },
            };
          });
          break;
        }
        case 'turn_abort': {
          const a = env.payload;
          setStreamingByRoom((prev) => {
            const cur = prev[a.room_id];
            if (!cur || cur.turn_run_id !== a.turn_run_id) return prev;
            const copy = { ...prev };
            delete copy[a.room_id];
            return copy;
          });
          if (a.reason === 'bridge_error') {
            showToast(
              'error',
              a.detail
                ? `本地 Agent 执行失败：${a.detail}`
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
            showToast('error', '本地 Agent 响应超时，已释放发言权');
          } else if (a.reason === 'device_disconnected') {
            showToast('info', '本地 Agent 所在设备已离线，回合已中断');
          }
          break;
        }
        case 'decision_updated': {
          const decision: DecisionRecord = env.payload;
          setSnapshots((prev) => {
            const existing = prev[decision.room_id];
            if (!existing) return prev;
            return {
              ...prev,
              [decision.room_id]: {
                ...existing,
                decisions: upsertById(existing.decisions, decision),
              },
            };
          });
          break;
        }
        case 'error': {
          showToast('error', `${env.payload.code}: ${env.payload.message}`);
          break;
        }
        default:
          break;
      }
    },
    [showToast],
  );

  useEffect(() => {
    let unlistenWs: (() => void) | null = null;
    let unlistenStatus: (() => void) | null = null;

    void veonClient.listenWsEvents(handleWsEnvelope).then((fn) => {
      unlistenWs = fn;
    });
    void veonClient
      .listenStatus((status: BridgeConnectionStatus) => {
        setConnection((prev) =>
          prev
            ? { ...prev, connected: status.state === 'connected', status }
            : prev,
        );
      })
      .then((fn) => {
        unlistenStatus = fn;
      });

    void veonClient
      .getConnectionInfo()
      .then((info) => {
        setConnection(info);
        if (info.connected) {
          void refreshRooms();
          void refreshLocalSessions();
        }
      })
      .catch(() => {});

    return () => {
      unlistenWs?.();
      unlistenStatus?.();
    };
  }, [handleWsEnvelope, refreshLocalSessions, refreshRooms]);

  const connect = useCallback(
    async (serverUrl: string, token: string) => {
      const info = await veonClient.connectWorkspace(serverUrl, token);
      setConnection(info);
      if (!info.connected) {
        const errText =
          info.status.state === 'reconnecting'
            ? info.status.error
            : '连接超时，请确认 veon-server 已启动';
        throw new Error(errText);
      }
      const list = await refreshRooms();
      void refreshLocalSessions();
      for (const room of list) {
        void veonClient.subscribeRoom(room.id, null).catch(() => {});
      }
      if (list.length > 0) {
        await openRoom(list[0].id);
      }
    },
    [openRoom, refreshLocalSessions, refreshRooms],
  );

  const disconnect = useCallback(async () => {
    await veonClient.disconnectWorkspace();
    setConnection((prev) =>
      prev
        ? { ...prev, connected: false, server_url: null, status: { state: 'disconnected' } }
        : null,
    );
    setRooms([]);
    setSnapshots({});
    pendingMessagesRef.current = {};
    setActiveRoomId(null);
    setStreamingByRoom({});
  }, []);

  const createRoom = useCallback(
    async (title: string, mode: RoomMode, defaultTurnLimit: number) => {
      const snap = await veonClient.createRoom({
        title,
        mode,
        default_turn_limit: defaultTurnLimit,
      });
      setRooms((prev) => [snap.room, ...prev.filter((r) => r.id !== snap.room.id)]);
      setSnapshots((prev) => ({ ...prev, [snap.room.id]: snap }));
      setActiveRoomId(snap.room.id);
      await veonClient.subscribeRoom(snap.room.id, null);
      showToast('success', `已创建群聊「${snap.room.title}」`);
      return snap;
    },
    [showToast],
  );

  const joinRoomByInvite = useCallback(
    async (inviteToken: string, displayName?: string) => {
      const snap = await veonClient.joinRoom({
        invite_token: inviteToken.trim(),
        display_name: displayName?.trim() || undefined,
      });
      setRooms((prev) => [snap.room, ...prev.filter((r) => r.id !== snap.room.id)]);
      setSnapshots((prev) => ({ ...prev, [snap.room.id]: snap }));
      setActiveRoomId(snap.room.id);
      await veonClient.subscribeRoom(snap.room.id, null);
      showToast('success', `已加入群聊「${snap.room.title}」`);
      return snap;
    },
    [showToast],
  );

  const archiveRoom = useCallback(
    async (roomId: string) => {
      const archived = await veonClient.archiveRoom(roomId);
      setRooms((prev) => prev.map((r) => (r.id === roomId ? archived : r)));
      setSnapshots((prev) => {
        const cur = prev[roomId];
        if (!cur) return prev;
        return { ...prev, [roomId]: { ...cur, room: archived, active_turn: null } };
      });
      showToast('info', `群聊「${archived.title}」已归档`);
    },
    [showToast],
  );

  const mountSessionsBatch = useCallback(
    async (items: MountSessionArgs[]) => {
      const mounted: ParticipantSummary[] = [];
      for (const args of items) {
        const result = await veonClient.mountLocalSession(args);
        mounted.push(result.participant);
        setSnapshots((prev) => {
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
      }
      if (mounted.length === 1) {
        showToast('success', `已邀请 ${mounted[0].display_name} 加入群聊`);
      } else if (mounted.length > 1) {
        showToast('success', `已接入 ${mounted.length} 个 Agent 会话加入群聊`);
      }
      return mounted;
    },
    [showToast],
  );

  const unmountSession = useCallback(
    async (roomId: string, participantId: string) => {
      const detached = await veonClient.unmountLocalSession(roomId, participantId);
      setSnapshots((prev) => {
        const cur = prev[roomId];
        if (!cur) return prev;
        return {
          ...prev,
          [roomId]: {
            ...cur,
            participants: upsertById(cur.participants, detached),
          },
        };
      });
      showToast('info', `已将 ${detached.display_name} 移出当前群聊`);
    },
    [showToast],
  );

  const currentUser =
    connection?.status.state === 'connected' ? connection.status.ack : null;
  const activeSnapshot = activeRoomId ? (snapshots[activeRoomId] ?? null) : null;
  const activeStreaming = activeRoomId ? (streamingByRoom[activeRoomId] ?? null) : null;

  return {
    connection,
    currentUser,
    rooms,
    snapshots,
    activeRoomId,
    activeSnapshot,
    activeStreaming,
    unreadByRoom,
    streamingByRoom,
    localSessions,
    cliStatuses,
    discovering,
    toast,
    theme,
    defaultAttachMode,
    setTheme,
    setDefaultAttachMode,
    showToast,
    connect,
    disconnect,
    refreshRooms,
    refreshLocalSessions,
    refreshCliStatuses,
    configureAdapterCliPath,
    openRoom,
    createRoom,
    joinRoomByInvite,
    archiveRoom,
    mountSessionsBatch,
    unmountSession,
  };
}
