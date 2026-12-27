import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  AdapterCliStatus,
  AdapterKind,
  BridgeConnectionStatus,
  ConnectionInfo,
  ContextPacket,
  ContextPacketDraft,
  CreateRoomRequest,
  DiscoveredSession,
  HealthResponse,
  JoinRoomRequest,
  MessageAttachment,
  MountSessionArgs,
  MountSessionResult,
  ParticipantSummary,
  ApplyRoadmapPatchRequest,
  CreateMilestoneRequest,
  CreateProjectRequest,
  CreateWorkItemRequest,
  LinkProjectRoomRequest,
  LinkWorkItemRoomRequest,
  ProjectListResponse,
  ProjectResponse,
  PublishContextRequest,
  RoomInvite,
  RoomListResponse,
  RoomSnapshotPayload,
  RoomSummary,
  UpdateWorkItemRequest,
  UpsertParticipantRequest,
  WsEnvelope,
  WsEvent,
} from '../types/protocol';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__ !== 'undefined';
}

// Browser-only fallback state so the UI can also be previewed and verified directly in Vite.
interface BrowserFallbackState {
  serverUrl: string;
  token: string;
  deviceId: string;
  ws: WebSocket | null;
  status: BridgeConnectionStatus;
  wsListeners: Set<(env: WsEnvelope) => void>;
  statusListeners: Set<(status: BridgeConnectionStatus) => void>;
}

const browserState: BrowserFallbackState = {
  serverUrl: '',
  token: '',
  deviceId:
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : '00000000-0000-4000-8000-000000000001',
  ws: null,
  status: { state: 'disconnected' },
  wsListeners: new Set(),
  statusListeners: new Set(),
};

function emitBrowserStatus(status: BridgeConnectionStatus) {
  browserState.status = status;
  browserState.statusListeners.forEach((cb) => cb(status));
}

function sendBrowserEvent(event: WsEvent) {
  if (!browserState.ws || browserState.ws.readyState !== WebSocket.OPEN) {
    throw new Error('WebSocket 尚未连接');
  }
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}`;
  browserState.ws.send(JSON.stringify({ v: 1, id, ...event }));
}

async function browserFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${browserState.serverUrl}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(browserState.token ? { Authorization: `Bearer ${browserState.token}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    try {
      const parsed = JSON.parse(text) as { message?: string };
      throw new Error(parsed.message ?? `HTTP ${res.status}`);
    } catch {
      throw new Error(text || `HTTP ${res.status}`);
    }
  }
  return JSON.parse(text) as T;
}

export const veonClient = {
  async checkHealth(serverUrl: string): Promise<HealthResponse> {
    if (isTauriRuntime()) {
      return invoke<HealthResponse>('check_health', { serverUrl });
    }
    const base = serverUrl.trim().replace(/\/+$/, '');
    const res = await fetch(`${base}/healthz`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as HealthResponse;
  },

  async connectWorkspace(serverUrl: string, token: string): Promise<ConnectionInfo> {
    if (isTauriRuntime()) {
      return invoke<ConnectionInfo>('connect_workspace', { serverUrl, token });
    }
    const base = serverUrl.trim().replace(/\/+$/, '');
    browserState.serverUrl = base;
    browserState.token = token.trim();
    if (browserState.ws) {
      browserState.ws.close();
      browserState.ws = null;
    }

    const wsUrl = base.replace(/^http/, 'ws') + '/ws';
    emitBrowserStatus({ state: 'connecting' });

    return new Promise<ConnectionInfo>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      browserState.ws = ws;
      let settled = false;

      ws.onopen = () => {
        sendBrowserEvent({
          type: 'hello',
          payload: {
            token: browserState.token,
            device_id: browserState.deviceId,
            hostname: 'veon-web-preview',
            os: 'macos',
            capabilities: ['client'],
          },
        });
      };

      ws.onmessage = (ev) => {
        try {
          const envelope = JSON.parse(String(ev.data)) as WsEnvelope;
          if (envelope.type === 'hello_ack') {
            const status: BridgeConnectionStatus = { state: 'connected', ack: envelope.payload };
            emitBrowserStatus(status);
            if (!settled) {
              settled = true;
              resolve({
                connected: true,
                server_url: base,
                device_id: browserState.deviceId,
                status,
              });
            }
          } else if (envelope.type === 'error' && !settled) {
            settled = true;
            emitBrowserStatus({ state: 'disconnected' });
            reject(new Error(envelope.payload.message));
          }
          browserState.wsListeners.forEach((cb) => cb(envelope));
        } catch {
          // Ignore malformed debug frames.
        }
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          emitBrowserStatus({ state: 'disconnected' });
          reject(new Error('无法连接到 Veon Server WebSocket'));
        }
      };

      ws.onclose = () => {
        if (browserState.ws === ws) {
          emitBrowserStatus({ state: 'disconnected' });
        }
      };
    });
  },

  async disconnectWorkspace(): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('disconnect_workspace');
    }
    if (browserState.ws) {
      browserState.ws.close();
      browserState.ws = null;
    }
    emitBrowserStatus({ state: 'disconnected' });
  },

  async getConnectionInfo(): Promise<ConnectionInfo> {
    if (isTauriRuntime()) {
      return invoke<ConnectionInfo>('get_connection_info');
    }
    return {
      connected: browserState.status.state === 'connected',
      server_url: browserState.serverUrl || null,
      device_id: browserState.deviceId,
      status: browserState.status,
    };
  },

  async listenWsEvents(handler: (env: WsEnvelope) => void): Promise<UnlistenFn> {
    if (isTauriRuntime()) {
      return listen<WsEnvelope>('veon://ws', (event) => handler(event.payload));
    }
    const listener = (env: WsEnvelope) => handler(env);
    browserState.wsListeners.add(listener);
    return () => {
      browserState.wsListeners.delete(listener);
    };
  },

  async listenStatus(handler: (status: BridgeConnectionStatus) => void): Promise<UnlistenFn> {
    if (isTauriRuntime()) {
      return listen<BridgeConnectionStatus>('veon://status', (event) => handler(event.payload));
    }
    const listener = (status: BridgeConnectionStatus) => handler(status);
    browserState.statusListeners.add(listener);
    return () => {
      browserState.statusListeners.delete(listener);
    };
  },

  async listRooms(includeArchived = true): Promise<RoomListResponse> {
    if (isTauriRuntime()) {
      return invoke<RoomListResponse>('list_rooms', { includeArchived });
    }
    return browserFetch<RoomListResponse>(`/api/v1/rooms?include_archived=${includeArchived}`);
  },

  async createRoom(request: CreateRoomRequest): Promise<RoomSnapshotPayload> {
    if (isTauriRuntime()) {
      return invoke<RoomSnapshotPayload>('create_room', { request });
    }
    return browserFetch<RoomSnapshotPayload>('/api/v1/rooms', {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async getRoomSnapshot(roomId: string): Promise<RoomSnapshotPayload> {
    if (isTauriRuntime()) {
      return invoke<RoomSnapshotPayload>('get_room_snapshot', { roomId });
    }
    return browserFetch<RoomSnapshotPayload>(`/api/v1/rooms/${roomId}`);
  },

  async archiveRoom(roomId: string): Promise<RoomSummary> {
    if (isTauriRuntime()) {
      return invoke<RoomSummary>('archive_room', { roomId });
    }
    return browserFetch<RoomSummary>(`/api/v1/rooms/${roomId}/archive`, { method: 'POST' });
  },

  async unarchiveRoom(roomId: string): Promise<RoomSummary> {
    if (isTauriRuntime()) {
      return invoke<RoomSummary>('unarchive_room', { roomId });
    }
    return browserFetch<RoomSummary>(`/api/v1/rooms/${roomId}/unarchive`, { method: 'POST' });
  },

  async createInvite(roomId: string, ttlSeconds?: number): Promise<RoomInvite> {
    if (isTauriRuntime()) {
      return invoke<RoomInvite>('create_invite', { roomId, ttlSeconds: ttlSeconds ?? null });
    }
    return browserFetch<RoomInvite>(`/api/v1/rooms/${roomId}/invites`, {
      method: 'POST',
      body: JSON.stringify({ ttl_seconds: ttlSeconds ?? null }),
    });
  },

  async joinRoom(request: JoinRoomRequest): Promise<RoomSnapshotPayload> {
    if (isTauriRuntime()) {
      return invoke<RoomSnapshotPayload>('join_room', { request });
    }
    return browserFetch<RoomSnapshotPayload>('/api/v1/rooms/join', {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async upsertParticipant(
    roomId: string,
    request: UpsertParticipantRequest,
  ): Promise<ParticipantSummary> {
    if (isTauriRuntime()) {
      return invoke<ParticipantSummary>('upsert_participant', { roomId, request });
    }
    return browserFetch<ParticipantSummary>(`/api/v1/rooms/${roomId}/participants`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async publishContext(roomId: string, request: PublishContextRequest): Promise<ContextPacket> {
    if (isTauriRuntime()) {
      return invoke<ContextPacket>('publish_context', { roomId, request });
    }
    return browserFetch<ContextPacket>(`/api/v1/rooms/${roomId}/context`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async listProjects(): Promise<ProjectListResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectListResponse>('list_projects');
    }
    return browserFetch<ProjectListResponse>('/api/v1/projects');
  },

  async createProject(request: CreateProjectRequest): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('create_project', { request });
    }
    return browserFetch<ProjectResponse>('/api/v1/projects', {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async getProject(projectId: string): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('get_project', { projectId });
    }
    return browserFetch<ProjectResponse>(`/api/v1/projects/${projectId}`);
  },

  async createMilestone(projectId: string, request: CreateMilestoneRequest): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('create_milestone', { projectId, request });
    }
    return browserFetch<ProjectResponse>(`/api/v1/projects/${projectId}/milestones`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async createWorkItem(projectId: string, request: CreateWorkItemRequest): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('create_work_item', { projectId, request });
    }
    return browserFetch<ProjectResponse>(`/api/v1/projects/${projectId}/work-items`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async updateWorkItem(
    projectId: string,
    workItemId: string,
    request: UpdateWorkItemRequest,
  ): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('update_work_item', { projectId, workItemId, request });
    }
    return browserFetch<ProjectResponse>(
      `/api/v1/projects/${projectId}/work-items/${workItemId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(request),
      },
    );
  },

  async createWorkItemRoom(projectId: string, workItemId: string): Promise<RoomSnapshotPayload> {
    if (isTauriRuntime()) {
      return invoke<RoomSnapshotPayload>('create_work_item_room', { projectId, workItemId });
    }
    return browserFetch<RoomSnapshotPayload>(
      `/api/v1/projects/${projectId}/work-items/${workItemId}/room`,
      { method: 'POST' },
    );
  },

  async linkProjectRoom(
    projectId: string,
    request: LinkProjectRoomRequest,
  ): Promise<RoomSnapshotPayload> {
    if (isTauriRuntime()) {
      return invoke<RoomSnapshotPayload>('link_project_room', { projectId, request });
    }
    return browserFetch<RoomSnapshotPayload>(`/api/v1/projects/${projectId}/rooms`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async unlinkProjectRoom(projectId: string, roomId: string): Promise<RoomSnapshotPayload> {
    if (isTauriRuntime()) {
      return invoke<RoomSnapshotPayload>('unlink_project_room', { projectId, roomId });
    }
    return browserFetch<RoomSnapshotPayload>(`/api/v1/projects/${projectId}/rooms/${roomId}`, {
      method: 'DELETE',
    });
  },

  async linkWorkItemRoom(
    projectId: string,
    workItemId: string,
    request: LinkWorkItemRoomRequest,
  ): Promise<RoomSnapshotPayload> {
    if (isTauriRuntime()) {
      return invoke<RoomSnapshotPayload>('link_work_item_room', {
        projectId,
        workItemId,
        request,
      });
    }
    return browserFetch<RoomSnapshotPayload>(
      `/api/v1/projects/${projectId}/work-items/${workItemId}/room/link`,
      {
        method: 'POST',
        body: JSON.stringify(request),
      },
    );
  },

  async unlinkWorkItemRoom(projectId: string, workItemId: string): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('unlink_work_item_room', { projectId, workItemId });
    }
    return browserFetch<ProjectResponse>(
      `/api/v1/projects/${projectId}/work-items/${workItemId}/room`,
      { method: 'DELETE' },
    );
  },

  async applyRoadmapPatch(projectId: string, request: ApplyRoadmapPatchRequest): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('apply_roadmap_patch', { projectId, request });
    }
    return browserFetch<ProjectResponse>(`/api/v1/projects/${projectId}/patches`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async subscribeRoom(roomId: string, lastSeq: number | null = null): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('subscribe_room', { roomId, lastSeq });
    }
    sendBrowserEvent({ type: 'room_subscribe', payload: { room_id: roomId, last_seq: lastSeq } });
  },

  async unsubscribeRoom(roomId: string): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('unsubscribe_room', { roomId });
    }
    sendBrowserEvent({ type: 'room_unsubscribe', payload: { room_id: roomId } });
  },

  async sendMessage(
    roomId: string,
    content: string,
    mentions: string[] = [],
    attachments: MessageAttachment[] = [],
  ): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('send_message', { roomId, content, mentions, attachments });
    }
    sendBrowserEvent({
      type: 'message_send',
      payload: { room_id: roomId, content, mentions, attachments },
    });
  },

  async startAlignment(roomId: string): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('start_alignment', { roomId });
    }
    sendBrowserEvent({ type: 'align_start', payload: { room_id: roomId } });
  },

  async continueAlignment(roomId: string, extraTurns?: number): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('continue_alignment', { roomId, extraTurns: extraTurns ?? null });
    }
    sendBrowserEvent({
      type: 'align_continue',
      payload: { room_id: roomId, extra_turns: extraTurns ?? null },
    });
  },

  async stopTurn(
    roomId: string,
    target?: { participantId?: string | null; turnRunId?: string | null },
  ): Promise<void> {
    const participantId = target?.participantId ?? null;
    const turnRunId = target?.turnRunId ?? null;
    if (isTauriRuntime()) {
      return invoke('stop_turn', { roomId, participantId, turnRunId });
    }
    sendBrowserEvent({
      type: 'turn_stop',
      payload: {
        room_id: roomId,
        participant_id: participantId,
        turn_run_id: turnRunId,
      },
    });
  },

  async createDecision(
    roomId: string,
    content: string,
    sourceMessageIds: string[] = [],
  ): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('create_decision', { roomId, content, sourceMessageIds });
    }
    sendBrowserEvent({
      type: 'decision_create',
      payload: { room_id: roomId, content, source_message_ids: sourceMessageIds },
    });
  },

  async discoverLocalSessions(limit = 30): Promise<DiscoveredSession[]> {
    if (isTauriRuntime()) {
      return invoke<DiscoveredSession[]>('discover_local_sessions', { limit });
    }
    return [];
  },

  async getAdapterCliStatuses(): Promise<AdapterCliStatus[]> {
    if (isTauriRuntime()) {
      return invoke<AdapterCliStatus[]>('get_adapter_cli_statuses');
    }
    return [];
  },

  async setAdapterCliPath(
    adapterKind: AdapterKind,
    binaryPath: string | null,
  ): Promise<AdapterCliStatus> {
    if (isTauriRuntime()) {
      return invoke<AdapterCliStatus>('set_adapter_cli_path', {
        adapterKind,
        binaryPath,
      });
    }
    throw new Error('本地 CLI 路径配置仅在 Tauri 桌面端可用');
  },

  async extractL0Draft(adapterKind: AdapterKind, sessionId: string): Promise<ContextPacketDraft> {
    if (isTauriRuntime()) {
      return invoke<ContextPacketDraft>('extract_l0_draft', { adapterKind, sessionId });
    }
    throw new Error('本地会话提取仅在 Tauri 桌面端可用');
  },

  async mountLocalSession(args: MountSessionArgs): Promise<MountSessionResult> {
    if (isTauriRuntime()) {
      return invoke<MountSessionResult>('mount_local_session', { args });
    }
    const participant = await browserFetch<ParticipantSummary>(
      `/api/v1/rooms/${args.room_id}/participants`,
      {
        method: 'POST',
        body: JSON.stringify({
          display_name: args.display_name,
          device_id: browserState.deviceId,
          adapter_kind: args.adapter_kind,
          capability_mode: args.capability_mode ?? 'active',
          attach_mode: args.attach_mode ?? 'fork_new_session',
          local_session_ref: args.local_session_ref ?? null,
          role_tag: args.role_tag ?? null,
          status: 'live',
        }),
      },
    );
    const context = await browserFetch<ContextPacket>(`/api/v1/rooms/${args.room_id}/context`, {
      method: 'POST',
      body: JSON.stringify({
        participant_id: participant.id,
        summary: args.summary,
        goal: args.goal,
        findings: args.findings,
        contracts: args.contracts,
        assumptions: args.assumptions,
        files: args.files,
        branch_name: args.branch_name ?? null,
      }),
    });
    return { participant, context };
  },

  async unmountLocalSession(roomId: string, participantId: string): Promise<ParticipantSummary> {
    if (isTauriRuntime()) {
      return invoke<ParticipantSummary>('unmount_local_session', { roomId, participantId });
    }
    return browserFetch<ParticipantSummary>(
      `/api/v1/rooms/${roomId}/participants/${participantId}`,
      { method: 'DELETE' },
    );
  },
};
