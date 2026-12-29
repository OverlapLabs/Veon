import { browserDecisionDraft } from '../utils/browserDecisionDraft';
import { httpErrorMessage } from './httpErrorMessage';
import { uncertainWrite } from '../utils/writeRecovery';
import { discussionSummary } from '../utils/discussionSummary';
import { browserRoadmapPatch } from '../utils/roadmapPatch';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  AdapterCliStatus,
  AdapterKind,
  AddWorkItemEvidenceRequest,
  AmendDecisionRequest,
  AnswerCallRequest,
  ApproveDecisionDraftRequest,
  ApplyRoadmapPatchRequest,
  BridgeConnectionStatus,
  CallAudience,
  ReviewedReplyRequest,
  CallOpeningBrief,
  CallOutcomeResponse,
  Checkpoint,
  CheckpointSynthesisInput,
  ConfirmDecisionRequest,
  ConnectionInfo,
  ContextPacket,
  ContextPacketDraft,
  ContextStalenessReport,
  CreateCallRequest,
  CreateCallResponse,
  DesktopDispatch,
  CreateCheckpointRequest,
  CreateInviteRequest,
  CreateMilestoneRequest,
  CreateProjectRequest,
  CreateRoomRequest,
  CreateWorkItemRequest,
  DecisionRecord,
  DecisionSynthesisInput,
  DeclineCallRequest,
  DirectoryPeopleResponse,
  DiscoveredSession,
  GitCodeState,
  HealthResponse,
  IpcStageCallResponse,
  JoinRoomRequest,
  L0ExtractionMode,
  LinkProjectRoomRequest,
  LinkWorkItemRoomRequest,
  LocalWritebackArgs,
  LocalWritebackResult,
  McpClientRegistrationStatus,
  MessageAttachment,
  MountSessionArgs,
  MountSessionResult,
  OpenLocalSessionResult,
  ParticipantSummary,
  ProjectListResponse,
  ProjectResponse,
  PublishContextRequest,
  PublishSummaryRequest,
  RoomMessage,
  ReportHandoffAckRequest,
  RoadmapSynthesisInput,
  RoomCreationId,
  RoomInvite,
  RoomInvitation,
  InviteTeammateRequest,
  RoomListResponse,
  RoomSearchPage,
  RoomSearchRequest,
  RoomSnapshotPayload,
  RoomSummary,
  RoomUnlinkReview,
  ScrubPreviewResult,
  SessionMatchResult,
  StagedCallEventPayload,
  SynthesizedCheckpoint,
  SynthesizedDecisionDraft,
  SynthesizedRoadmapPatch,
  SetProjectMemberRequest,
  UpdateProjectRequest,
  UpdateRoomGovernanceRequest,
  UpdateWorkItemRequest,
  UpsertDecisionDraftRequest,
  UpsertParticipantRequest,
  VerifyDecisionRequest,
  WsEnvelope,
  WsEvent,
} from '../types/protocol';

export interface RoomSnapshotQueryOptions {
  afterSeq?: number;
  beforeSeq?: number;
  limit?: number;
  omitAttachmentData?: boolean;
}

function snapshotQuery(options?: RoomSnapshotQueryOptions): string {
  if (!options) return '';
  const query = new URLSearchParams();
  if (options.afterSeq !== undefined) query.set('after_seq', String(options.afterSeq));
  if (options.beforeSeq !== undefined) query.set('before_seq', String(options.beforeSeq));
  if (options.limit !== undefined) query.set('limit', String(options.limit));
  if (options.omitAttachmentData) query.set('omit_attachment_data', 'true');
  const encoded = query.toString();
  return encoded ? `?${encoded}` : '';
}

function unlinkQuery(review?: RoomUnlinkReview) {
  if (!review?.expected_room_id) return '';
  const query = new URLSearchParams({ expected_room_id: review.expected_room_id });
  if (review.expected_work_item_id) query.set('expected_work_item_id', review.expected_work_item_id);
  return '?' + query;
}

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
  if (!res.ok) throw Object.assign(new Error(httpErrorMessage(res.status, text)), { status: res.status });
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
        if (browserState.ws !== ws) return;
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
        if (browserState.ws !== ws) return;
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
          if (browserState.ws === ws) emitBrowserStatus({ state: 'disconnected' });
          reject(new Error('无法连接到 Veon Server WebSocket'));
        }
      };

      ws.onclose = () => {
        if (!settled) {
          settled = true;
          reject(new Error('连接已中断，请重新连接'));
        }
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
    browserState.token = '';
    browserState.serverUrl = '';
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

  async searchRoomHistory(request: RoomSearchRequest): Promise<RoomSearchPage> {
    if (isTauriRuntime()) return invoke('search_room_history', { request });
    return browserFetch('/api/v1/rooms/search', { method: 'POST', body: JSON.stringify(request) });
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

  async getCreatedRoom(creationId: RoomCreationId): Promise<RoomSnapshotPayload | null> {
    if (isTauriRuntime()) {
      return invoke<RoomSnapshotPayload | null>('get_created_room', { creationId });
    }
    return browserFetch<RoomSnapshotPayload | null>(`/api/v1/rooms/creations/${creationId}`, { cache: 'no-store' });
  },

  async getRoomSnapshot(
    roomId: string,
    options?: RoomSnapshotQueryOptions,
  ): Promise<RoomSnapshotPayload> {
    if (isTauriRuntime()) {
      return invoke<RoomSnapshotPayload>('get_room_snapshot', {
        roomId,
        afterSeq: options?.afterSeq ?? null,
        beforeSeq: options?.beforeSeq ?? null,
        limit: options?.limit ?? null,
        omitAttachmentData: options?.omitAttachmentData ?? null,
      });
    }
    return browserFetch<RoomSnapshotPayload>(`/api/v1/rooms/${roomId}${snapshotQuery(options)}`);
  },

  async getMessageAttachment(
    roomId: string,
    messageId: string,
    index: number,
    mimeType: string,
  ): Promise<Blob> {
    if (isTauriRuntime()) {
      const buffer = await invoke<ArrayBuffer>('get_message_attachment', {
        roomId,
        messageId,
        index,
      });
      return new Blob([buffer], { type: mimeType });
    }
    const res = await fetch(
      `${browserState.serverUrl}/api/v1/rooms/${roomId}/messages/${messageId}/attachments/${index}`,
      {
        headers: browserState.token ? { Authorization: `Bearer ${browserState.token}` } : {},
      },
    );
    if (!res.ok) {
      const text = await res.text();
      throw Object.assign(new Error(httpErrorMessage(res.status, text)), { status: res.status });
    }
    return res.blob();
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

  async listInvitations(): Promise<RoomInvitation[]> {
    return isTauriRuntime() ? invoke('list_invitations')
      : browserFetch('/api/v1/invitations', { cache: 'no-store' });
  },

  async inviteTeammate(roomId: string, request: InviteTeammateRequest, stageId?: string): Promise<RoomInvitation> {
    return isTauriRuntime() ? invoke('invite_teammate', { roomId, request, stageId })
      : browserFetch(`/api/v1/rooms/${roomId}/invitations`, { method: 'POST', body: JSON.stringify(request) });
  },

  async invitationAudience(id: string): Promise<CallAudience> {
    return isTauriRuntime() ? invoke('invitation_audience', { id })
      : browserFetch(`/api/v1/invitations/${id}/audience`, { cache: 'no-store' });
  },

  async roomAudience(roomId: string): Promise<CallAudience> {
    return isTauriRuntime() ? invoke('room_audience', { roomId })
      : browserFetch(`/api/v1/rooms/${roomId}/audience`, { cache: 'no-store' });
  },

  async replyToInvitation(id: string, request: ReviewedReplyRequest, stageId?: string): Promise<RoomSnapshotPayload> {
    return isTauriRuntime() ? invoke('reply_to_invitation', { id, request, stageId })
      : browserFetch(`/api/v1/invitations/${id}/reply`, { method: 'POST', body: JSON.stringify(request) });
  },

  async postReviewedReply(roomId: string, id: string, request: ReviewedReplyRequest, stageId?: string): Promise<RoomSnapshotPayload> {
    return isTauriRuntime() ? invoke('post_reviewed_reply', { roomId, id, request, stageId })
      : browserFetch(`/api/v1/rooms/${roomId}/reviewed-replies/${id}`, {
        method: 'POST', body: JSON.stringify(request),
      });
  },

  async draftPrivateReply(id: string, adapterKind: AdapterKind, sessionId: string, question: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error('请在桌面端选择本地 Agent 核对');
    return invoke('draft_private_reply', { id, adapterKind, sessionId, question });
  },

  async cancelPrivateReply(id: string): Promise<void> {
    if (isTauriRuntime()) await invoke('cancel_private_reply', { id });
  },

  async snoozeInvitation(id: string): Promise<RoomInvitation> {
    return isTauriRuntime() ? invoke('snooze_invitation', { id })
      : browserFetch(`/api/v1/invitations/${id}/later`, { method: 'POST' });
  },

  async acceptInvitation(id: string): Promise<RoomSnapshotPayload> {
    return isTauriRuntime() ? invoke('accept_invitation', { id })
      : browserFetch(`/api/v1/invitations/${id}/accept`, { method: 'POST' });
  },

  async dismissInvitation(id: string): Promise<void> {
    return isTauriRuntime() ? invoke('dismiss_invitation', { id })
      : browserFetch(`/api/v1/invitations/${id}`, { method: 'DELETE' });
  },

  async listPeople(query = ''): Promise<DirectoryPeopleResponse> {
    const trimmed = query.trim();
    if (isTauriRuntime()) {
      return invoke<DirectoryPeopleResponse>('list_people', { query: trimmed || null });
    }
    const qs = trimmed ? `?q=${encodeURIComponent(trimmed)}` : '';
    return browserFetch<DirectoryPeopleResponse>(`/api/v1/people${qs}`, { cache: 'no-store' });
  },

  async createCall(
    request: CreateCallRequest,
    workspaceRoot?: string | null,
    stageId?: string,
  ): Promise<DesktopDispatch> {
    if (isTauriRuntime()) {
      return invoke<DesktopDispatch>('create_call', {
        request, stageId,
        workspaceRoot: workspaceRoot ?? null,
      });
    }
    const { token, serverUrl } = browserState;
    const sameAccount = () => browserState.serverUrl === serverUrl && browserState.token === token;
    const changed = '账号已变化，请在原账号中查看邀请结果';
    try {
      const response = await browserFetch<CreateCallResponse>('/api/v1/calls', {
        method: 'POST', body: JSON.stringify(request), signal: AbortSignal.timeout(15000),
      });
      if (!sameAccount()) throw new Error(changed);
      return response;
    } catch (error) {
      if (!sameAccount()) throw new Error(changed);
      if (!request.creation_id || !(uncertainWrite(error) || (error instanceof DOMException && error.name === 'TimeoutError'))) {
        throw error;
      }
      const receipt = await browserFetch<CreateCallResponse | null>(
        `/api/v1/calls/creations/${request.creation_id}`, { cache: 'no-store', signal: AbortSignal.timeout(6000) },
      ).catch(() => null);
      if (!sameAccount()) throw new Error(changed);
      if (receipt) return receipt;
      throw new Error('暂时无法确认是否送达。请核对群聊列表，原样重试不会重复建群。');
    }
  },

  async answerCall(
    id: string,
    request: AnswerCallRequest,
    workspaceRoot?: string | null,
    senderId?: string,
  ): Promise<RoomSnapshotPayload> {
    if (isTauriRuntime()) {
      return invoke<RoomSnapshotPayload>('answer_call', {
        id,
        request,
        workspaceRoot: workspaceRoot ?? null,
        senderId: senderId ?? null,
      });
    }
    return browserFetch<RoomSnapshotPayload>(`/api/v1/invitations/${id}/answer`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async declineCall(id: string, request: DeclineCallRequest = {}): Promise<RoomInvitation> {
    if (isTauriRuntime()) {
      return invoke<RoomInvitation>('decline_call', { id, request });
    }
    return browserFetch<RoomInvitation>(`/api/v1/invitations/${id}/decline`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async getCallOutcome(callId: string): Promise<CallOutcomeResponse> {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(callId)) {
      throw new Error('请提供明确的邀请 ID');
    }
    if (isTauriRuntime()) {
      return invoke<CallOutcomeResponse>('get_call_outcome', { callId });
    }
    const path = `/api/v1/calls/${callId}/outcome`;
    return browserFetch<CallOutcomeResponse>(path, { cache: 'no-store' });
  },

  async matchCallSessions(
    roomTitle: string,
    openingBrief?: CallOpeningBrief | null,
    senderId?: string,
  ): Promise<SessionMatchResult> {
    if (!isTauriRuntime()) {
      return { recommended: null, candidates: [] };
    }
    return invoke<SessionMatchResult>('match_call_sessions', {
      roomTitle,
      openingBrief: openingBrief ?? null,
      senderId: senderId ?? null,
    });
  },

  async listContactAliases(): Promise<Record<string, string[]>> {
    if (!isTauriRuntime()) return {};
    return invoke<Record<string, string[]>>('list_contact_aliases');
  },

  async saveContactAliases(userId: string, aliases: string[]): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke('save_contact_aliases', { userId, aliases });
  },

  async resolveStagedCall(stageId: string, response: IpcStageCallResponse): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke('resolve_staged_call', { stageId, response });
  },

  async listenStagedCall(cb: (payload: StagedCallEventPayload) => void, ended: (id: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    const end = await listen<string>('veon://stage-ended', event => ended(event.payload), { target: 'main' });
    try {
      const start = await listen<StagedCallEventPayload>('veon://call-staged', event => cb(event.payload), { target: 'main' });
      return () => { start(); end(); };
    } catch (error) {
      end();
      throw error;
    }
  },

  async getMcpRegistrationStatuses(): Promise<McpClientRegistrationStatus[]> {
    if (!isTauriRuntime()) return [];
    return invoke<McpClientRegistrationStatus[]>('get_mcp_registration_statuses');
  },

  async registerMcpClientConfig(
    client: string,
    daemonCommand?: string | null,
  ): Promise<McpClientRegistrationStatus> {
    return invoke<McpClientRegistrationStatus>('register_mcp_client_config', {
      client,
      daemonCommand: daemonCommand ?? null,
    });
  },

  async createInvite(roomId: string, request: CreateInviteRequest): Promise<RoomInvite> {
    if (isTauriRuntime()) {
      return invoke<RoomInvite>('create_invite', {
        roomId, ttlSeconds: request.ttl_seconds ?? null, reuseActive: request.reuse_active ?? false,
      });
    }
    return browserFetch<RoomInvite>(`/api/v1/rooms/${roomId}/invites`, {
      method: 'POST',
      body: JSON.stringify(request),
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

  async updateProject(projectId: string, request: UpdateProjectRequest): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('update_project', { projectId, request });
    }
    return browserFetch<ProjectResponse>(`/api/v1/projects/${projectId}`, {
      method: 'PATCH',
      body: JSON.stringify(request),
    });
  },

  async setProjectMember(
    projectId: string,
    request: SetProjectMemberRequest,
  ): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('set_project_member', { projectId, request });
    }
    return browserFetch<ProjectResponse>(`/api/v1/projects/${projectId}/members`, {
      method: 'PATCH',
      body: JSON.stringify(request),
    });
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

  async unlinkProjectRoom(projectId: string, roomId: string, review?: RoomUnlinkReview): Promise<RoomSnapshotPayload> {
    if (isTauriRuntime()) {
      return invoke<RoomSnapshotPayload>('unlink_project_room', { projectId, roomId, review });
    }
    return browserFetch<RoomSnapshotPayload>(`/api/v1/projects/${projectId}/rooms/${roomId}${unlinkQuery(review)}`, {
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

  async unlinkWorkItemRoom(projectId: string, workItemId: string, review?: RoomUnlinkReview): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('unlink_work_item_room', { projectId, workItemId, review });
    }
    return browserFetch<ProjectResponse>(
      `/api/v1/projects/${projectId}/work-items/${workItemId}/room${unlinkQuery(review)}`,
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

  async addWorkItemEvidence(
    projectId: string,
    workItemId: string,
    request: AddWorkItemEvidenceRequest,
  ): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('add_work_item_evidence', {
        projectId,
        workItemId,
        request,
      });
    }
    return browserFetch<ProjectResponse>(
      `/api/v1/projects/${projectId}/work-items/${workItemId}/evidences`,
      {
        method: 'POST',
        body: JSON.stringify(request),
      },
    );
  },

  async rollbackRoadmapPatch(projectId: string, patchId: string): Promise<ProjectResponse> {
    if (isTauriRuntime()) {
      return invoke<ProjectResponse>('rollback_roadmap_patch', { projectId, patchId });
    }
    return browserFetch<ProjectResponse>(
      `/api/v1/projects/${projectId}/patches/${patchId}/rollback`,
      { method: 'POST' },
    );
  },

  async publishSummary(roomId: string, request: PublishSummaryRequest): Promise<RoomMessage> {
    if (isTauriRuntime()) return invoke('publish_summary', { roomId, request });
    return browserFetch<RoomMessage>(`/api/v1/rooms/${roomId}/summaries`, {
      method: 'POST', body: JSON.stringify(request),
    });
  },

  async createCheckpoint(roomId: string, request: CreateCheckpointRequest): Promise<Checkpoint> {
    if (isTauriRuntime()) {
      return invoke<Checkpoint>('create_checkpoint', { roomId, request });
    }
    return browserFetch<Checkpoint>(`/api/v1/rooms/${roomId}/checkpoints`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async resolveCheckpoint(roomId: string, checkpointId: string): Promise<Checkpoint> {
    if (isTauriRuntime()) {
      return invoke<Checkpoint>('resolve_checkpoint', { roomId, checkpointId });
    }
    return browserFetch<Checkpoint>(`/api/v1/rooms/${roomId}/checkpoints/${checkpointId}/resolve`, {
      method: 'POST',
    });
  },

  async upsertDecisionDraft(
    roomId: string,
    request: UpsertDecisionDraftRequest,
  ): Promise<DecisionRecord> {
    if (isTauriRuntime()) {
      return invoke<DecisionRecord>('upsert_decision_draft', { roomId, request });
    }
    return browserFetch<DecisionRecord>(`/api/v1/rooms/${roomId}/decisions/draft`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async approveDecisionDraft(
    roomId: string,
    decisionId: string,
    request: ApproveDecisionDraftRequest,
  ): Promise<DecisionRecord> {
    if (isTauriRuntime()) {
      return invoke<DecisionRecord>('approve_decision_draft', { roomId, decisionId, request });
    }
    return browserFetch<DecisionRecord>(`/api/v1/rooms/${roomId}/decisions/${decisionId}/approve`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async confirmDecision(
    roomId: string,
    decisionId: string,
    request: ConfirmDecisionRequest = { emergency_override: false },
  ): Promise<DecisionRecord> {
    if (isTauriRuntime()) {
      return invoke<DecisionRecord>('confirm_decision', { roomId, decisionId, request });
    }
    return browserFetch<DecisionRecord>(`/api/v1/rooms/${roomId}/decisions/${decisionId}/confirm`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async amendDecision(
    roomId: string,
    decisionId: string,
    request: AmendDecisionRequest,
  ): Promise<DecisionRecord> {
    if (isTauriRuntime()) {
      return invoke<DecisionRecord>('amend_decision', { roomId, decisionId, request });
    }
    return browserFetch<DecisionRecord>(`/api/v1/rooms/${roomId}/decisions/${decisionId}/amend`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async verifyDecision(
    roomId: string,
    decisionId: string,
    request: VerifyDecisionRequest,
  ): Promise<DecisionRecord> {
    if (isTauriRuntime()) {
      return invoke<DecisionRecord>('verify_decision', { roomId, decisionId, request });
    }
    return browserFetch<DecisionRecord>(`/api/v1/rooms/${roomId}/decisions/${decisionId}/verify`, {
      method: 'POST',
      body: JSON.stringify(request),
    });
  },

  async reportHandoffAck(
    roomId: string,
    decisionId: string,
    request: ReportHandoffAckRequest,
  ): Promise<DecisionRecord> {
    if (isTauriRuntime()) {
      return invoke<DecisionRecord>('report_handoff_ack', { roomId, decisionId, request });
    }
    return browserFetch<DecisionRecord>(
      `/api/v1/rooms/${roomId}/decisions/${decisionId}/handoff-ack`,
      {
        method: 'POST',
        body: JSON.stringify(request),
      },
    );
  },

  async updateRoomGovernance(
    roomId: string,
    request: UpdateRoomGovernanceRequest,
  ): Promise<RoomSummary> {
    if (isTauriRuntime()) {
      return invoke<RoomSummary>('update_room_governance', { roomId, request });
    }
    return browserFetch<RoomSummary>(`/api/v1/rooms/${roomId}/governance`, {
      method: 'PATCH',
      body: JSON.stringify(request),
    });
  },

  async checkRoomContextStaleness(
    roomId: string,
    contexts: ContextPacket[],
  ): Promise<Record<string, ContextStalenessReport>> {
    if (isTauriRuntime()) {
      return invoke<Record<string, ContextStalenessReport>>('check_room_context_staleness', {
        roomId,
        contexts,
      });
    }
    return {};
  },

  async captureParticipantGitState(
    roomId: string,
    participantId: string,
  ): Promise<GitCodeState | null> {
    if (isTauriRuntime()) {
      return invoke<GitCodeState | null>('capture_participant_git_state', {
        roomId,
        participantId,
      });
    }
    return null;
  },

  async getRoomAutoWriteback(roomId: string): Promise<boolean> {
    if (isTauriRuntime()) {
      return invoke<boolean>('get_room_auto_writeback', { roomId });
    }
    return localStorage.getItem(`veon_auto_writeback_${roomId}`) === '1';
  },

  async setRoomAutoWriteback(roomId: string, enabled: boolean): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('set_room_auto_writeback', { roomId, enabled });
    }
    localStorage.setItem(`veon_auto_writeback_${roomId}`, enabled ? '1' : '0');
  },

  async applyLocalDecisionWriteback(args: LocalWritebackArgs): Promise<LocalWritebackResult> {
    if (isTauriRuntime()) {
      return invoke<LocalWritebackResult>('apply_local_decision_writeback', { args });
    }
    throw new Error('浏览器无法写入工作区，请复制交接指令');
  },

  async rebuildRoomDecisionProjections(roomId: string, participantId: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error('请在桌面端重建投影');
    return invoke<string>('rebuild_room_decision_projections', { roomId, participantId });
  },

  async resetAgentRuntimeSession(roomId: string, participantId: string): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('reset_agent_runtime_session', { roomId, participantId });
    }
  },

  async synthesizeDecisionDraft(
    input: DecisionSynthesisInput,
    roomId?: string | null,
    participantId?: string | null,
  ): Promise<SynthesizedDecisionDraft> {
    if (isTauriRuntime()) {
      return invoke<SynthesizedDecisionDraft>('synthesize_decision_draft', {
        roomId: roomId ?? null,
        participantId: participantId ?? null,
        input,
      });
    }
    return browserDecisionDraft(input);
  },

  async synthesizeCheckpointSummary(
    input: CheckpointSynthesisInput,
    roomId?: string | null,
    participantId?: string | null,
  ): Promise<SynthesizedCheckpoint> {
    if (isTauriRuntime()) {
      return invoke<SynthesizedCheckpoint>('synthesize_checkpoint_summary', {
        roomId: roomId ?? null,
        participantId: participantId ?? null,
        input,
      });
    }
    return discussionSummary(input);
  },

  async synthesizeRoadmapPatch(
    input: RoadmapSynthesisInput,
    roomId?: string | null,
    participantId?: string | null,
  ): Promise<SynthesizedRoadmapPatch> {
    if (isTauriRuntime()) {
      return invoke<SynthesizedRoadmapPatch>('synthesize_roadmap_patch', {
        roomId: roomId ?? null,
        participantId: participantId ?? null,
        input,
      });
    }
    return browserRoadmapPatch(input);
  },

  async subscribeRoom(
    roomId: string,
    lastSeq: number | null = null,
    messageLimit: number | null = null,
  ): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('subscribe_room', { roomId, lastSeq, messageLimit });
    }
    sendBrowserEvent({
      type: 'room_subscribe',
      payload: {
        room_id: roomId,
        last_seq: lastSeq,
        ...(messageLimit !== null ? { message_limit: messageLimit } : {}),
      },
    });
  },

  async unsubscribeRoom(roomId: string): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('unsubscribe_room', { roomId });
    }
    sendBrowserEvent({ type: 'room_unsubscribe', payload: { room_id: roomId } });
  },

  async localHandoffReceipt(
    preview: import('../utils/takeaway').HandoffPreview,
  ): Promise<import('../utils/takeaway').LocalReceipt | null> {
    if (!isTauriRuntime()) return null;
    return invoke('local_handoff_receipt', { preview });
  },

  async sendLocalHandoff(
    preview: import('../utils/takeaway').HandoffPreview,
    requestId: string,
    replaces?: import('../utils/takeaway').LocalReceipt,
    decisionGuard?: import('../utils/takeaway').DecisionGuard,
  ): Promise<import('../utils/takeaway').LocalDelivery> {
    // Never route a personal prompt through the browser's HTTP/WebSocket fallback.
    if (!isTauriRuntime()) return 'manual';
    return invoke('send_local_handoff', { preview, requestId, replaces, decisionGuard });
  },

  async openLocalSession(
    roomId: string,
    participantId: string,
    sessionRef?: string | null,
  ): Promise<OpenLocalSessionResult> {
    if (isTauriRuntime()) {
      return invoke<OpenLocalSessionResult>('open_local_session', {
        roomId,
        participantId,
        sessionRef: sessionRef ?? null,
      });
    }
    throw new Error('打开本地工具会话仅在桌面端可用，可先复制交接指令继续');
  },

  async scrubOutboundPreview(text: string): Promise<ScrubPreviewResult> {
    if (isTauriRuntime()) {
      return invoke<ScrubPreviewResult>('scrub_outbound_preview', { text });
    }
    const findings: ScrubPreviewResult['findings'] = [];
    let redacted = text;
    const patterns: Array<{ id: string; desc: string; re: RegExp; replacement: string }> = [
      { id: 'api_key', desc: 'API Key', re: /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})\b/g, replacement: '[REDACTED_API_KEY]' },
      { id: 'github_token', desc: 'GitHub Token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
      { id: 'jwt', desc: 'JWT / Bearer Token', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replacement: '[REDACTED_JWT]' },
      { id: 'private_key', desc: 'Private Key Block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: '[REDACTED_PRIVATE_KEY]' },
      { id: 'env_secret', desc: 'Environment Secret', re: /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY|DATABASE_URL))\s*=\s*(?:"[^"\n]+"|'[^'\n]+'|[^\s'"]+)/gi, replacement: '[REDACTED_ENV_SECRET]' },
    ];
    for (const rule of patterns) {
      redacted = redacted.replace(rule.re, () => {
        findings.push({
          rule_id: rule.id,
          description: rule.desc,
          sample_preview: '***',
        });
        return rule.replacement;
      });
    }
    return { redacted_text: redacted, findings };
  },

  async sendMessage(
    roomId: string,
    content: string,
    mentions: string[] = [],
    attachments: MessageAttachment[] = [],
    replyToSeq: number | null = null,
  ): Promise<void> {
    if (isTauriRuntime()) {
      return invoke('send_message', {
        roomId,
        content,
        mentions,
        attachments,
        replyToSeq,
      });
    }
    sendBrowserEvent({
      type: 'message_send',
      payload: {
        room_id: roomId,
        content,
        mentions,
        attachments,
        ...(replyToSeq !== null ? { reply_to_seq: replyToSeq } : {}),
      },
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

  async discoverLocalSessions(limit?: number): Promise<DiscoveredSession[]> {
    if (isTauriRuntime()) {
      return invoke<DiscoveredSession[]>('discover_local_sessions', { limit: limit ?? null });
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

  async extractL0Draft(
    adapterKind: AdapterKind,
    sessionId: string,
    options?: { mode?: L0ExtractionMode; forceRefresh?: boolean },
  ): Promise<ContextPacketDraft> {
    if (isTauriRuntime()) {
      const payload: Record<string, unknown> = { adapterKind, sessionId };
      if (options?.mode && options.mode !== 'quick') {
        payload.mode = options.mode;
      }
      if (options?.forceRefresh) {
        payload.forceRefresh = true;
      }
      return invoke<ContextPacketDraft>('extract_l0_draft', payload);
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
        rejected_options: args.rejected_options ?? [],
        open_questions: args.open_questions ?? [],
        assumptions: args.assumptions,
        files: args.files,
        branch_name: args.branch_name ?? null,
        source_session_updated_at: args.source_session_updated_at ?? undefined,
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
