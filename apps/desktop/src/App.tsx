import { DirectQuestion } from './components/DirectQuestion';
import { useTrustedContacts } from './store/useTrustedContacts';
import { useDesktopReview } from './store/useDesktopReview';
import { decisionAgentFor } from './utils/decisionAgent';
import type { DecisionFocus, InspectDecision } from './utils/assignmentState';
import { projectAccess } from './utils/projectAccess';
import { groupedRoomTitle } from './utils/roomList';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, CircleAlert, CircleCheck, Info, LoaderCircle, MessageSquarePlus, RefreshCw } from 'lucide-react';
import { isTauriRuntime, veonClient } from './api/veonClient';
import { PairCheckDialog, checkCandidates } from './components/PairCheckDialog';
import { ContinueDiscussionDialog } from './components/ContinueDiscussionDialog';
import { CheckMessageDialog } from './components/CheckMessageDialog';
import { Composer } from './components/Composer';
import { ConnectScreen } from './components/ConnectScreen';
import type { DecisionDraftModalSeed } from './components/DecisionDraftModal';
import type { SummarySeed } from './components/DiscussionSummaryDialog';
import {
  ExecutionFeedbackDialog,
  type ExecutionFeedbackSeed,
} from './components/ExecutionFeedbackDialog';
import { RoomAccount } from './components/RoomAccount';
import type { InviteDraft, NewDiscussion } from './components/InviteWithQuestionDialog';
import { InvitationPreview } from './components/InvitationPreview';
import { PendingInvitations } from './components/PendingInvitations';
import { IncomingCallDock } from './components/IncomingCallDock';
import { recentTeammates } from './utils/teammates';
import { hasModKey, isEditableElement } from './utils/shortcuts';
import { MessageFeed } from './components/MessageFeed';
import { RoomHeader } from './components/RoomHeader';
import { RoomListPane } from './components/RoomListPane';
import { WorkItemEdits } from './components/WorkItemEdits';
import { RoomRuleEdits } from './components/RoomRuleEdits';
import type { TakeawaySeed } from './components/TakeawayDialog';
import {
  computeRoomAttention,
  loadDismissedAttentionKeys,
  saveDismissedAttentionKeys,
  type AttentionItem,
} from './utils/attention';
import { beginReply, shortAnswer, singleQuestion } from './utils/reply';
import { originalQuestion } from './utils/replyInbox';
import { decisionSourceText, messageSources } from './utils/takeaway';
import { localSessionBindings, sessionKey } from './utils/sessionTree';
import { useVeonStore } from './store/useVeonStore';
import { useWorkspaceConnection, type WorkspaceConnection } from './store/useWorkspaceConnection';

const CallDispatchCard = lazy(() =>
  import('./components/CallDispatchCard').then((m) => ({ default: m.CallDispatchCard })),
);
const CreateJoinRoomModal = lazy(() =>
  import('./components/CreateJoinRoomModal').then((m) => ({ default: m.CreateJoinRoomModal })),
);
const DecisionDraftModal = lazy(() =>
  import('./components/DecisionDraftModal').then((m) => ({ default: m.DecisionDraftModal })),
);
const DiscussionSummaryDialog = lazy(() =>
  import('./components/DiscussionSummaryDialog').then((m) => ({ default: m.DiscussionSummaryDialog })),
);
const EditContextModal = lazy(() =>
  import('./components/EditContextModal').then((m) => ({ default: m.EditContextModal })),
);
const InviteAgentModal = lazy(() =>
  import('./components/InviteAgentModal').then((m) => ({ default: m.InviteAgentModal })),
);
const ProjectsView = lazy(() =>
  import('./components/ProjectsView').then((m) => ({ default: m.ProjectsView })),
);
const RightDrawer = lazy(() =>
  import('./components/RightDrawer').then((m) => ({ default: m.RightDrawer })),
);
const RoadmapPatchModal = lazy(() =>
  import('./components/RoadmapPatchModal').then((m) => ({ default: m.RoadmapPatchModal })),
);
const InviteWithQuestionDialog = lazy(() =>
  import('./components/InviteWithQuestionDialog').then((m) => ({ default: m.InviteWithQuestionDialog })),
);
const RoomInviteDialog = lazy(() =>
  import('./components/RoomInviteDialog').then((m) => ({ default: m.RoomInviteDialog })),
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView })),
);
const TakeawayDialog = lazy(() =>
  import('./components/TakeawayDialog').then((m) => ({ default: m.TakeawayDialog })),
);
import type {
  ContextPacket,
  DecisionRecord,
  DiscoveredSession,
  DrawerTab,
  NavSection,
  ParticipantSummary,
  ProjectSnapshot,
  RoomMessage,
  RoomInvitation,
  StagedCallEventPayload,
} from './types/protocol';

export function App() {
  const session = useWorkspaceConnection();
  return <RoomRuleEdits key={session.scope}>
    <WorkItemEdits><Workspace session={session} /></WorkItemEdits>
  </RoomRuleEdits>;
}

function Workspace({ session }: { session: WorkspaceConnection }) {
  const store = useVeonStore(session);
  const [section, setSection] = useState<NavSection>('chats');
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  // The room feed is the primary work surface. Context stays closed until the user asks for it.
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('members');
  const [decisionFocus, setDecisionFocus] = useState<DecisionFocus | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [historyTarget, setHistoryTarget] = useState<{ roomId: string; messageId: string } | null>(null);
  const [roomModal, setRoomModal] = useState<'create' | 'join' | 'new-topic' | null>(null);
  const [pairMessage, setPairMessage] = useState<RoomMessage | null>(null);
  const [checkMessage, setCheckMessage] = useState<RoomMessage | null>(null);
  const [preview, setPreview] = useState<RoomInvitation | null>(null);
  const [syncingOffer, setSyncingOffer] = useState<string | null>(null);
  const [manualCall, setCallModal] = useState<{ staged: StagedCallEventPayload | null; seed?: NewDiscussion } | null>(null);
  const [offerDraft, setOfferDraft] = useState<InviteDraft | null>(null);
  const [roomInvite, setRoomInvite] = useState<string | null>(null);
  const [inviteModal, setInviteModal] = useState<{
    roomId: string;
    fromMention: boolean;
    query?: string;
    preselected: DiscoveredSession | null;
  } | null>(null);
  const [editingAgent, setEditingAgent] = useState<{
    participant: ParticipantSummary;
    context?: ContextPacket;
  } | null>(null);
  const [summary, setSummary] = useState<SummarySeed | null>(null);
  const [takeaway, setTakeaway] = useState<TakeawaySeed | null>(null);
  const [executionFeedback, setExecutionFeedback] = useState<ExecutionFeedbackSeed | null>(null);
  const [dismissedAttentionKeys, setDismissedAttentionKeys] = useState<Set<string>>(() =>
    loadDismissedAttentionKeys(),
  );
  const [draftModalSeed, setDraftModalSeed] = useState<DecisionDraftModalSeed | null>(null);
  const [roomPatchReview, setRoomPatchReview] = useState<{
    decision: DecisionRecord;
    projectSnapshot: ProjectSnapshot;
  } | null>(null);
  const [pendingMention, setPendingMention] = useState<{
    seq: number;
    participants: ParticipantSummary[];
  } | null>(null);
  const mentionSeqRef = useRef(0);

  const navigationUnread = useMemo(
    () => Object.entries(store.unreadByRoom).reduce((sum, [id, messages]) =>
      section === 'chats' && !preview && store.activeSnapshot?.room.id === id ? sum : sum + messages.size, 0),
    [store.unreadByRoom, section, preview, store.activeSnapshot?.room.id],
  );

  const projectNameById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const project of store.projects) {
      map[project.id] = project.name;
    }
    return map;
  }, [store.projects]);

  const activeParticipants = store.activeSnapshot?.participants;
  const localBindings = useMemo(() => localSessionBindings(
    activeParticipants ?? [], store.localSessions, store.currentUser?.user_id, store.connection?.device_id,
  ), [activeParticipants, store.localSessions, store.currentUser?.user_id, store.connection?.device_id]);
  const mountedSessionKeys = useMemo(
    () => new Set(Array.from(localBindings.values(), sessionKey)), [localBindings],
  );

  useEffect(() => {
    setSelectedAgentId(null);
    setPendingMention(null);
    setDraftModalSeed(null);
    setTakeaway(null);
    setExecutionFeedback(null);
    setSummary(null);
    setCheckMessage(null);
    setPairMessage(null);
    setOfferDraft(null);
    setDecisionFocus(null);
    setRoomInvite(null);
    setHistoryTarget((old) => old?.roomId === store.activeRoomId ? old : null);
    setInviteModal((current) => current?.roomId === store.activeRoomId ? current : null);
  }, [store.activeRoomId]);

  useEffect(() => {
    if (!selectedAgentId) return;
    const stillMounted = activeParticipants?.some(
      (p) => p.id === selectedAgentId && p.kind === 'agent' && p.status !== 'detached',
    );
    if (!stillMounted) {
      setSelectedAgentId(null);
    }
  }, [activeParticipants, selectedAgentId]);

  const consumePendingMention = useCallback(() => {
    setPendingMention(null);
  }, []);

  const currentUser = store.currentUser;
  const suspended = !store.connection?.connected || !currentUser;
  const contacts = useTrustedContacts(store.connection?.server_url, currentUser?.user_id);
  const reloadRooms = () => { void store.refreshRooms().catch(() => {}); };
  const activeSnapshot = preview ? null : store.activeSnapshot;
  const review = useDesktopReview({
    userId: suspended ? undefined : currentUser.user_id,
    server: store.connection?.server_url,
    blocked: !!(manualCall || preview || roomInvite || offerDraft || inviteModal || checkMessage || pairMessage || roomModal || draftModalSeed || takeaway),
    onOpen: payload => {
      setSection('chats');
      if (payload.review.action === 'reply') {
        const { invitation } = payload.review;
        setDrawerOpen(false);
        setPendingMention(null);
        setSelectedAgentId(null);
        setSyncingOffer(invitation.id);
        setPreview(invitation);
        void store.invitations.refresh().finally(() => setSyncingOffer(id => id === invitation.id ? null : id));
      } else if (payload.review.action === 'new') {
        void store.refreshLocalSessions();
      }
    },
    onExpired: payload => {
      if (payload.review.action === 'reply') setPreview(null);
      store.showToast('info', '会话确认已结束');
    },
  });
  const stagedReply = review.pending?.review.action === 'reply'
    ? { id: review.pending.stage_id, ...review.pending.review } : null;
  useEffect(() => {
    if (stagedReply && (section !== 'chats' || preview?.id !== stagedReply.invitation.id)) {
      review.settle(stagedReply.id, { status: 'cancelled', message: '已离开邀请预览' });
    }
  }, [stagedReply, section, preview?.id, review]);

  const callModal = review.pending?.review.action === 'new'
    ? { staged: review.pending, seed: undefined } : manualCall;
  function closeCall() {
    if (callModal?.staged) review.settle(callModal.staged.stage_id);
    setCallModal(null);
  }

  useEffect(() => {
    if (suspended || section !== 'chats' || !activeSnapshot || offerDraft || pairMessage || checkMessage || callModal || roomModal || draftModalSeed || takeaway) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || !hasModKey(e) || (e.key !== '.' && isEditableElement(e.target))) return;
      const key = e.key.toLowerCase();
      if (key === 'd' && activeSnapshot.room.state !== 'archived') {
        e.preventDefault();
        setDraftModalSeed({ roomId: activeSnapshot.room.id, autoSynthesize: true });
      } else if (key === 'b') {
        e.preventDefault();
        const confirmed = [...activeSnapshot.decisions].reverse().find((d) => d.status === 'confirmed');
        if (confirmed) {
          setTakeaway({
            roomId: activeSnapshot.room.id,
            decision: confirmed,
            sources: [decisionSourceText(confirmed)],
          });
        } else {
          const recent = activeSnapshot.messages
            .filter((m) => (m.kind === 'chat' || m.kind === 'opening_card') && !m.is_interrupted && m.content.trim())
            .slice(-4);
          if (recent.length) {
            setTakeaway({
              roomId: activeSnapshot.room.id,
              sources: messageSources(recent, activeSnapshot.participants, activeSnapshot.room.id),
            });
          }
        }
      } else if (key === '.' && store.activeStreaming) {
        e.preventDefault();
        void veonClient.stopTurn(activeSnapshot.room.id, { turnRunId: store.activeStreaming.turn_run_id });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeSnapshot, offerDraft, pairMessage, checkMessage, callModal, draftModalSeed, roomModal, section, store.activeStreaming, suspended, takeaway]);
  const displayTitle = activeSnapshot
    ? groupedRoomTitle(activeSnapshot.room, projectNameById[activeSnapshot.room.project_id ?? '']) : '';
  const decisionAgent = activeSnapshot && decisionAgentFor(
    activeSnapshot, currentUser?.user_id ?? '', isTauriRuntime() ? store.connection?.device_id ?? null : null,
  );
  const managedProjects = currentUser ? store.projects.filter((p) => projectAccess(p, currentUser.user_id).manage) : [];
  const manageRoadmap = managedProjects.some((p) => p.id === activeSnapshot?.room.project_id);
  const activeProjectWorkItems = activeSnapshot?.room.project_id
    ? store.projectSnapshots[activeSnapshot.room.project_id]?.work_items
    : undefined;

  const activeAttentionItems = useMemo(
    () =>
      computeRoomAttention(
        activeSnapshot ?? undefined,
        currentUser?.user_id ?? '',
        dismissedAttentionKeys,
      ),
    [activeSnapshot, currentUser?.user_id, dismissedAttentionKeys],
  );

  const roomTeammates = useMemo(
    () =>
      (activeSnapshot?.participants ?? []).filter(
        (p) =>
          p.kind === 'human' &&
          p.status !== 'detached' &&
          p.owner_user_id !== currentUser?.user_id,
      ),
    [activeSnapshot?.participants, currentUser?.user_id],
  );

  const answerCandidate = activeSnapshot && !store.activeStreaming
    ? singleQuestion(activeSnapshot, activeAttentionItems, selectedAgentId) : undefined;

  const dismissAttention = useCallback((key: string) => {
    setDismissedAttentionKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      saveDismissedAttentionKeys(next);
      return next;
    });
  }, []);

  const handleStopTurn = async (target?: { participantId?: string; turnRunId?: string }) => {
    if (!activeSnapshot) return;
    try {
      const resolved =
        target ??
        (store.activeStreaming
          ? {
              participantId: store.activeStreaming.participant_id,
              turnRunId: store.activeStreaming.turn_run_id,
            }
          : undefined);
      await veonClient.stopTurn(activeSnapshot.room.id, resolved);
    } catch (err) {
      store.showToast('error', `停止回合失败：${String(err)}`);
    }
  };

  const handleTakeDecision = (decision: DecisionRecord, assignedId?: string) => {
    if (!activeSnapshot) return;
    setTakeaway({
      decision,
      assignedId,
      onReceipt: assignedId ? store.upsertDecisionInRoom : undefined,
      roomId: activeSnapshot.room.id,
      sources: [decisionSourceText(decision)],
    });
  };

  const handleReplyToMessage = (sender?: ParticipantSummary, msg?: RoomMessage, quoteOnly = false) => {
    if (!activeSnapshot) return;
    if (!msg) {
      if (sender) triggerMentionInsert([sender]);
      return;
    }
    if (store.activeDraft.replyTarget) {
      if (store.activeDraft.replyTarget.messageId !== msg.id) {
        store.showToast('info', '请先发送或取消当前回复');
      }
      return;
    }
    const question = quoteOnly ? msg : originalQuestion(activeSnapshot, msg);
    const author = activeSnapshot.participants.find((p) => p.id === question.sender_participant_id);
    store.updateRoomDraft(activeSnapshot.room.id, (current) => beginReply(current, msg, author, question, quoteOnly));
  };

  const transferQuestion = async (item: AttentionItem, teammate: ParticipantSummary) => {
    const source = item.message;
    if (!source || !activeSnapshot || source.room_id !== activeSnapshot.room.id ||
      !roomTeammates.some((p) => p.id === teammate.id)) throw new Error('请重新选择成员');
    const text = '@' + teammate.display_name + ' 请协助确认消息 #' + source.seq + ' 中的问题。';
    await veonClient.sendMessage(item.roomId, text, [teammate.id], [], source.seq);
  };

  const openDecisions: InspectDecision = (id, focus) => {
    setDecisionFocus(id ? { id, ...focus } : null);
    setDrawerTab('decisions');
    setDrawerOpen(true);
  };

  const openInviteAgentModal = (options?: {
    roomId?: string;
    fromMention?: boolean;
    query?: string;
    preselected?: DiscoveredSession;
  }) => {
    const roomId = options?.roomId ?? activeSnapshot?.room.id;
    if (!roomId) return;
    setInviteModal({
      roomId,
      fromMention: Boolean(options?.fromMention),
      query: options?.query,
      preselected: options?.preselected ?? null,
    });
    void store.refreshLocalSessions();
  };

  const triggerMentionInsert = (participants: ParticipantSummary[]) => {
    if (participants.length === 0) return;
    mentionSeqRef.current += 1;
    setPendingMention({ seq: mentionSeqRef.current, participants });
  };

  const openUpdateContext = (agent: ParticipantSummary) => {
    const existingCtx = activeSnapshot?.contexts.find((c) => c.participant_id === agent.id);
    setEditingAgent({ participant: agent, context: existingCtx });
  };

  const updateAgentSettings = async (
    agent: ParticipantSummary,
    displayName: string,
    model: string,
    reasoningEffort: string,
  ) => {
    if (!activeSnapshot) return;
    await veonClient.upsertParticipant(activeSnapshot.room.id, {
      participant_id: agent.id,
      display_name: displayName !== agent.display_name ? displayName : undefined,
      model: model !== (agent.model ?? '') ? model : undefined,
      reasoning_effort: reasoningEffort !== (agent.reasoning_effort ?? '') ? reasoningEffort : undefined,
    });
    store.showToast('success', `已更新「${displayName}」的群内配置`);
  };

  const toggleAgentDormant = async (agent: ParticipantSummary) => {
    if (!activeSnapshot) return;
    const nextStatus = agent.status === 'dormant' ? 'live' : 'dormant';
    try {
      await veonClient.upsertParticipant(activeSnapshot.room.id, {
        participant_id: agent.id,
        status: nextStatus,
      });
      store.showToast(
        'info',
        nextStatus === 'dormant'
          ? `${agent.display_name} 已进入休眠，不再参与自动对齐轮询`
          : `${agent.display_name} 已唤醒，恢复在线参与讨论`,
      );
    } catch (err) {
      store.showToast('error', `切换休眠状态失败：${String(err)}`);
    }
  };

  const resetAgentSession = async (agent: ParticipantSummary) => {
    if (!activeSnapshot) return;
    try {
      await veonClient.resetAgentRuntimeSession(activeSnapshot.room.id, agent.id);
      store.showToast('success', `已重置 ${agent.display_name} 的运行会话，下轮按接入设置启动，可能继承历史`);
    } catch (err) {
      store.showToast('error', `重置运行时会话失败：${String(err)}`);
    }
  };

  const openStructuredDraftFromRound = (autoSynthesize: boolean, text?: string) => {
    if (activeSnapshot) setDraftModalSeed({ roomId: activeSnapshot.room.id, autoSynthesize, text });
  };

  const openSummary = (messages: RoomMessage[], onDone?: () => void) => {
    if (activeSnapshot && messages.length) {
      setSummary({ roomId: activeSnapshot.room.id, messages, participants: activeSnapshot.participants, onDone });
    }
  };

  const closeSummary = () => {
    summary?.onDone?.();
    setSummary(null);
  };

  const selectDecisionSource = (messages: RoomMessage[]) => {
    if (!activeSnapshot) return;
    setDraftModalSeed({ roomId: activeSnapshot.room.id, anchors: messages, autoSynthesize: true });
  };

  const openRoadmapPatchFromRoom = async (decision: DecisionRecord) => {
    if (!currentUser) return;
    const projectId = activeSnapshot?.room.project_id;
    if (!projectId) {
      store.showToast('info', '当前群聊尚未关联项目，请先在顶部关联项目后再生成路线图补丁');
      return;
    }
    try {
      const res = await veonClient.getProject(projectId);
      const fresh = store.upsertProjectSnapshot(res.snapshot);
      if (!projectAccess(fresh.project, currentUser.user_id).manage) {
        store.showToast('info', '当前项目为只读，或你没有管理路线图的权限');
        return;
      }
      setRoomPatchReview({ decision, projectSnapshot: fresh });
    } catch (err) {
      store.showToast('error', `加载关联项目失败：${String(err)}`);
    }
  };

  const screen = !store.connection?.connected || !currentUser ? <ConnectScreen onConnect={store.connect} /> : (
    <div className={`workspace-shell${section === 'chats' ? '' : ' secondary-screen'}${isTauriRuntime() && navigator.platform.startsWith('Mac') ? ' mac-overlay' : ''}`}>
      <div className="window-drag-strip" data-tauri-drag-region />

      {section !== 'chats' && (
        <div className="return-bar" data-tauri-drag-region>
          <button type="button" className="btn btn-sm btn-ghost" aria-label="返回群聊" onClick={() => setSection('chats')}>
            <ArrowLeft size={16} /> 返回群聊
            {navigationUnread > 0 && <span className="unread-pill">{navigationUnread > 99 ? '99+' : navigationUnread}</span>}
          </button>
        </div>
      )}

      {section === 'chats' && (
        <>
          <RoomListPane
            outgoing={store.invitations.outgoing}
            invitations={<>
              <IncomingCallDock
                invitations={store.invitations}
                selectedId={preview?.id}
                onPreview={(invite) => {
                  setDrawerOpen(false);
                  setPendingMention(null);
                  setSelectedAgentId(null);
                  setPreview(invite);
                }}
              />
              {!!contacts.people.length && <DirectQuestion key={contacts.key} contacts={contacts}
                onReview={seed => setCallModal({ staged: null, seed })}
                onSent={created => {
                  setPreview(null);
                  setDrawerOpen(false);
                  setSelectedAgentId(null);
                  reloadRooms();
                  void store.invitations.refresh();
                  void store.openRoom(created.room.room.id, created.room);
                  store.showToast('success', '已发出邀请');
                }} />}
            </>}
            account={<RoomAccount
              displayName={currentUser.display_name}
              connectionStatus={store.connection.status}
              theme={store.theme}
              onOpenSettings={() => {
                setSection('settings');
                setRoomInvite(null);
                void store.refreshLocalSessions();
              }}
              onToggleTheme={() => store.setTheme(store.theme === 'light' ? 'dark' : 'light')}
            />}
            rooms={store.rooms}
            listState={store.roomListState}
            onReload={reloadRooms}
            snapshots={store.snapshots}
            projectNameById={projectNameById}
            activeRoomId={preview ? null : store.activeRoomId}
            currentUserId={currentUser.user_id}
            unreadByRoom={store.unreadByRoom}
            dismissedAttentionKeys={dismissedAttentionKeys}
            onSelectRoom={(id) => {
              setPreview(null);
              setPendingMention(null);
              setSelectedAgentId(null);
              void store.openRoom(id);
            }}
            onOpenHistory={(snapshot, messageId) => {
              setPreview(null);
              setPendingMention(null);
              setSelectedAgentId(null);
              setDrawerOpen(false);
              setHistoryTarget({ roomId: snapshot.room.id, messageId });
              void store.openRoom(snapshot.room.id, snapshot);
            }}
            onUnarchiveRoom={(id) => void store.unarchiveRoom(id)}
            onOpenCallModal={() => {
              setCallModal({ staged: null });
              void store.refreshLocalSessions();
            }}
            onOpenCreateModal={() => setRoomModal('create')}
            onOpenJoinModal={() => setRoomModal('join')}
          />

          <main className="chat-main">
            {preview ? (
              <InvitationPreview key={preview.id} invite={preview} owner={currentUser.display_name} server={store.connection.server_url ?? ''}
                proposal={stagedReply?.invitation.id === preview.id ? stagedReply : undefined}
                available={syncingOffer === preview.id || store.invitations.incoming.some(i => i.id === preview.id)}
                onClose={status => {
                  if (stagedReply) review.settle(stagedReply.id, {
                    status, call_id: preview.id, message: {
                      waiting: '已稍后处理', declined: '已拒绝', unavailable: '邀请已结束', cancelled: '已收起邀请',
                    }[status],
                  });
                  setPreview(null);
                }} onRefresh={() => void store.invitations.refresh()}
                onJoined={(snap, draft, seq, elsewhere) => {
                  if (stagedReply) review.settle(stagedReply.id, {
                    status: seq ? 'sent' : 'joined', state: 'joined', room_id: snap.room.id, call_id: preview.id,
                    message_seq: seq, message: seq ? '已回复并加入' : '已加入，本机未发送回复',
                  });
                  setPreview(null);
                  setDrawerOpen(false);
                  setSelectedAgentId(null);
                  if (draft) store.updateRoomDraft(snap.room.id, old => ({
                    ...old, text: old.text && old.text !== draft ? old.text + '\n' + draft : draft,
                  }));
                  if (elsewhere) store.showToast('info', draft
                    ? '已在其他设备加入，本机草稿已保留在输入框' : '已在其他设备加入群聊');
                  void store.openRoom(snap.room.id, snap);
                  reloadRooms();
                }} />
            ) : activeSnapshot && decisionAgent ? (
              <>
                <RoomHeader
                  snapshot={activeSnapshot}
                  displayTitle={displayTitle}
                  openState={store.roomOpenState}
                  onRetry={() => void store.openRoom(activeSnapshot.room.id)}
                  projects={store.projects}
                  streaming={store.activeStreaming}
                  l0SummariesByParticipant={store.activeL0Summaries}
                  currentUserId={currentUser.user_id}
                  drawerOpen={drawerOpen}
                  onToggleDrawer={() => setDrawerOpen((v) => !v)}
                  onOpenMembersDrawer={() => {
                    setDrawerTab('members');
                    setDrawerOpen(true);
                  }}
                  onOpenContextDrawer={() => {
                    setDrawerTab('context');
                    setDrawerOpen(true);
                  }}
                  onLinkProject={async (projectId, expected) => {
                    try {
                      await store.linkRoomToProject(projectId, activeSnapshot.room.id, expected);
                      const name = projectNameById[projectId] ?? '项目';
                      store.showToast('success', `「${activeSnapshot.room.title}」已关联到「${name}」`);
                    } catch (err) {
                      store.showToast('error', `关联项目失败：${err instanceof Error ? err.message : String(err)}`);
                    }
                  }}
                  onUnlinkProject={async (projectId, expected) => {
                    try {
                      await store.unlinkRoomFromProject(projectId, activeSnapshot.room.id, expected);
                      store.showToast('info', `已取消「${activeSnapshot.room.title}」的项目关联`);
                    } catch (err) {
                      store.showToast('error', `取消项目关联失败：${err instanceof Error ? err.message : String(err)}`);
                    }
                  }}
                  onOpenProject={(projectId) => {
                    setSelectedProjectId(projectId);
                    setSection('projects');
                  }}
                  onInviteTeammate={() => setRoomInvite(activeSnapshot.room.id)}
                  onInviteWithQuestion={() => setOfferDraft({ room: activeSnapshot.room })}
                  onOpenInviteAgent={() => openInviteAgentModal({ fromMention: false })}
                  onNewTopic={() => setRoomModal('new-topic')}
                  onArchive={() => void store.archiveRoom(activeSnapshot.room.id)}
                  onUnarchive={() => void store.unarchiveRoom(activeSnapshot.room.id)}
                />

                <PendingInvitations key={activeSnapshot.room.id} roomId={activeSnapshot.room.id}
                  invitations={store.invitations} />
                <MessageFeed
                  snapshot={activeSnapshot}
                  historyTarget={historyTarget}
                  unread={store.unreadByRoom[activeSnapshot.room.id]}
                  onRead={store.markRead}
                  loadingOlderMessages={store.activeLoadingOlder}
                  onLoadOlderMessages={() => store.loadOlderMessages(activeSnapshot.room.id)}
                  streamingTurns={store.activeStreamingTurns}
                  preservedTurns={store.activePreservedTurns}
                  stalenessByParticipant={store.activeStaleness}
                  l0SummariesByParticipant={store.activeL0Summaries}
                  currentUserId={currentUser.user_id}
                  selectedAgentId={selectedAgentId}
                  onSelectAgent={setSelectedAgentId}
                  onInspectContext={() => {
                    setDrawerTab('context');
                    setDrawerOpen(true);
                  }}
                  onRetryL0Summary={(agent) =>
                    store.retryBackgroundL0Summary(activeSnapshot.room.id, agent)
                  }
                  onInspectDecisions={openDecisions}
                  onTakeDecision={handleTakeDecision}
                  onOpenInviteTeammate={() => setRoomInvite(activeSnapshot.room.id)}
                  onInvite={source => setOfferDraft({ room: activeSnapshot.room, source })}
                  onCheck={setCheckMessage}
                  onPair={checkCandidates(activeSnapshot.participants, currentUser.user_id).available ? setPairMessage : undefined}
                  onReplyToAgent={handleReplyToMessage}
                  onSummary={openSummary}
                  onTake={(messages, onDone) => {
                    const roomId = activeSnapshot.room.id;
                    setTakeaway({ roomId, sources: messageSources(messages, activeSnapshot.participants, roomId), onDone });
                  }}
                  onSelectDecisionSource={selectDecisionSource}
                  onOpenFeedback={setExecutionFeedback}
                  attention={{
                    items: activeAttentionItems,
                    editingReplyId: store.activeDraft.replyTarget?.messageId
                      ?? shortAnswer(store.activeDraft, answerCandidate)?.message.id,
                    teammates: roomTeammates,
                    onDismiss: dismissAttention,
                    onTransfer: transferQuestion,
                    onSelect: (item) => {
                      if (item.kind === 'awaiting_reply') handleReplyToMessage(item.sender, item.message);
                      else if ((item.kind === 'awaiting_cosign' || item.kind === 'awaiting_confirmation') && item.decision) {
                        setDraftModalSeed({ roomId: item.roomId, existingDecision: item.decision });
                      } else openDecisions(item.decision?.id, {
                        review: item.kind === 'awaiting_review',
                        participantId: item.participantId, assignmentId: item.assignmentId,
                      });
                    },
                  }}
                  onResolveCheckpoint={async (checkpointId) => {
                    try {
                      const cp = await veonClient.resolveCheckpoint(activeSnapshot.room.id, checkpointId);
                      store.upsertCheckpointInRoom(cp);
                      store.showToast('success', cp.kind === 'blocked' ? '已解除阻塞' : '已取消工件置顶');
                    } catch (err) {
                      store.showToast('error', `解除失败：${String(err)}`);
                    }
                  }}
                  onStopTurn={handleStopTurn}
                  onDismissPreservedTurn={(turnRunId) =>
                    store.dismissPreservedTurn(activeSnapshot.room.id, turnRunId)
                  }
                />

                <Composer
                  snapshot={activeSnapshot}
                  answerCandidate={answerCandidate}
                  mountedSessionKeys={mountedSessionKeys}
                  streaming={store.activeStreaming}
                  currentUserId={currentUser.user_id}
                  localSessions={store.localSessions}
                  decisionTarget={decisionAgent.target}
                  draft={store.activeDraft}
                  pendingMention={pendingMention}
                  onUpdateDraft={store.updateRoomDraft}
                  onClearDraft={store.clearRoomDraft}
                  onConsumePendingMention={consumePendingMention}
                  onSendMessage={(content, mentions, attachments, replyToSeq) =>
                    veonClient.sendMessage(
                      activeSnapshot.room.id,
                      content,
                      mentions,
                      attachments,
                      replyToSeq ?? null,
                    )
                  }
                  onStopTurn={(target) => veonClient.stopTurn(activeSnapshot.room.id, target)}
                  onNotifyError={(message) => store.showToast('error', message)}
                  onStartAlignment={() => veonClient.startAlignment(activeSnapshot.room.id)}
                  onContinueAlignment={(extra) =>
                    veonClient.continueAlignment(activeSnapshot.room.id, extra)
                  }
                  onOpenInviteModal={openInviteAgentModal}
                  onSummary={openSummary}
                  onOpenStructuredDraft={openStructuredDraftFromRound}
                  onOpenDecisions={() => openDecisions()}
                  onOpenCheckpoints={() => {
                    setDrawerTab('context');
                    setDrawerOpen(true);
                  }}
                />
              </>
            ) : store.activeRoomId ? (
              <div className="empty-state">
                {store.roomOpenState === 'unavailable' ? (
                  <>
                    <h3 role="alert">暂时无法打开群聊</h3>
                    <button type="button" className="btn btn-secondary"
                      onClick={() => void store.openRoom(store.activeRoomId!)}>
                      重新加载
                    </button>
                  </>
                ) : <span role="status">正在打开群聊…</span>}
              </div>
            ) : store.roomListState === 'loading' ? (
              <div className="empty-state" role="status">
                <LoaderCircle size={20} className="spin" aria-hidden />
                <span>正在加载群聊…</span>
              </div>
            ) : store.roomListState === 'error' ? (
              <div className="empty-state">
                <h3 role="alert">群聊列表加载失败</h3>
                <button type="button" className="btn btn-secondary" onClick={reloadRooms}>
                  <RefreshCw size={15} aria-hidden /> 重试加载群聊
                </button>
              </div>
            ) : (
              <div className="empty-state">
                <div className="empty-icon-circle">
                  <MessageSquarePlus size={26} />
                </div>
                <h3>开始群聊</h3>
                <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setRoomModal('create')}
                  >
                    新建群聊
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setRoomModal('join')}
                  >
                    加入群聊
                  </button>
                </div>
              </div>
            )}
          </main>

          {drawerOpen && activeSnapshot && decisionAgent && (
            <Suspense fallback={null}>
              <RightDrawer
                key={activeSnapshot.room.id}
                snapshot={activeSnapshot}
                localBindings={localBindings}
                currentUserId={currentUser.user_id}
                decisionAgent={decisionAgent}
                tab={drawerTab}
                decisionFocus={decisionFocus}
                onFocusDecision={(id) => setDecisionFocus({ id })}
                selectedAgentId={selectedAgentId}
                stalenessByParticipant={store.activeStaleness}
                l0SummariesByParticipant={store.activeL0Summaries}
                onSelectTab={setDrawerTab}
                onSelectAgent={setSelectedAgentId}
                onInviteTeammate={() => setRoomInvite(activeSnapshot.room.id)}
                onOpenInviteAgent={() => openInviteAgentModal({ fromMention: false })}
                onMentionAgent={(agent) => triggerMentionInsert([agent])}
                onUpdateAgentContext={openUpdateContext}
                onRetryL0Summary={(agent) =>
                  store.retryBackgroundL0Summary(activeSnapshot.room.id, agent)
                }
                onCancelL0Summary={(participantId) =>
                  store.cancelBackgroundL0Summary(activeSnapshot.room.id, participantId)
                }
                onUpdateAgentSettings={updateAgentSettings}
                onToggleAgentDormant={toggleAgentDormant}
                onResetAgentSession={resetAgentSession}
                onDetachAgent={(agent) => {
                  if (selectedAgentId === agent.id) {
                    setSelectedAgentId(null);
                  }
                  void store.unmountSession(activeSnapshot.room.id, agent.id);
                }}
                onTakeDecision={handleTakeDecision}
                onOpenFeedback={setExecutionFeedback}
                deviceId={store.connection?.device_id ?? ''}
                projectWorkItems={activeProjectWorkItems}
                onOpenDraftModal={(decision?: DecisionRecord) => {
                  if (decision) {
                    setDraftModalSeed({ roomId: decision.room_id, existingDecision: decision });
                  } else {
                    void openStructuredDraftFromRound(false);
                  }
                }}
                onDecisionSaved={store.upsertDecisionInRoom}
                onRefresh={store.applyRoomSnapshot}
                onCheckpointSaved={store.upsertCheckpointInRoom}
                onRoomGovernanceUpdated={store.applyRoomSummaryUpdate}
                onRefreshStaleness={() => void store.refreshRoomStaleness(activeSnapshot.room.id)}
                onGenerateRoadmapPatch={manageRoadmap ? (dec) => void openRoadmapPatchFromRoom(dec) : undefined}
                onToast={store.showToast}
              />
            </Suspense>
          )}
        </>
      )}

      {section === 'settings' && (
        <Suspense
          fallback={
            <main className="chat-main">
              <div className="empty-state" role="status">
                <LoaderCircle size={20} className="spin" aria-hidden />
                <span>正在加载设置…</span>
              </div>
            </main>
          }
        >
          <SettingsView
            onOpenProjects={store.projects.length || !store.projectsLoaded ? () => setSection('projects') : undefined}
            connection={store.connection}
            localSessions={store.localSessions}
            cliStatuses={store.cliStatuses}
            discovering={store.discovering}
            theme={store.theme}
            defaultAttachMode={store.defaultAttachMode}
            onRefreshSessions={() => void store.refreshLocalSessions()}
            onConfigureCliPath={store.configureAdapterCliPath}
            onChangeTheme={store.setTheme}
            onChangeAttachMode={store.setDefaultAttachMode}
            onDisconnect={() => void store.disconnect().catch(() =>
              store.showToast('error', '切换账号失败，请重试。'))}
          />
        </Suspense>
      )}

      {section === 'projects' && (
        <Suspense
          fallback={
            <main className="chat-main">
              <div className="empty-state" role="status">
                <LoaderCircle size={20} className="spin" aria-hidden />
                <span>正在加载项目…</span>
              </div>
            </main>
          }
        >
          <ProjectsView
            currentUserId={currentUser.user_id}
            projects={store.projects}
            projectsLoading={store.projectsLoading}
            projectsLoaded={store.projectsLoaded}
            projectSnapshots={store.projectSnapshots}
            rooms={store.rooms}
            roomSnapshots={store.snapshots}
            selectedProjectId={selectedProjectId}
            onSelectProjectId={setSelectedProjectId}
            onRefreshProjects={store.refreshProjects}
            onProjectCreated={store.upsertProject}
            onProjectSnapshot={store.upsertProjectSnapshot}
            onEvictProjectSnapshot={store.evictProjectSnapshot}
            onRoomSnapshot={store.applyRoomSnapshot}
            onRefreshRooms={store.refreshRooms}
            onLinkProjectRoom={store.linkRoomToProject}
            onUnlinkProjectRoom={store.unlinkRoomFromProject}
            onToast={store.showToast}
            onOpenRoom={(roomId, initial) => {
              setSection('chats');
              setPreview(null);
              void store.openRoom(roomId, initial);
            }}
          />
        </Suspense>
      )}

      <Suspense fallback={null}>
        {roomInvite && activeSnapshot?.room.id === roomInvite && (
          <RoomInviteDialog room={activeSnapshot.room}
            onQuestion={() => { setRoomInvite(null); setOfferDraft({ room: activeSnapshot.room }); }}
            invitations={store.invitations}
            people={recentTeammates(store.rooms, store.snapshots, activeSnapshot, currentUser.user_id)}
            onClose={() => setRoomInvite(null)} onToast={store.showToast} />
        )}

        {offerDraft && activeSnapshot?.room.id === offerDraft.room.id && activeSnapshot.room.state !== 'archived' && (
          <InviteWithQuestionDialog draft={offerDraft} userId={currentUser.user_id}
            recent={recentTeammates(store.rooms, store.snapshots, activeSnapshot, currentUser.user_id)}
            onSent={() => {
              setOfferDraft(null);
              void store.invitations.refresh();
              store.showToast('success', '邀请已发出，对方可以直接回复并加入');
            }}
            onNew={seed => { setOfferDraft(null); setCallModal({ staged: null, seed }); }}
            onClose={() => setOfferDraft(null)} />
        )}

        {inviteModal && activeSnapshot?.room.id === inviteModal.roomId && activeSnapshot.room.state !== 'archived' && (
          <InviteAgentModal
            key={inviteModal.roomId}
            roomId={activeSnapshot.room.id}
            mountedSessionKeys={mountedSessionKeys}
            roomTitle={activeSnapshot.room.title}
            participants={activeSnapshot.participants}
            localSessions={store.localSessions}
            cliStatuses={store.cliStatuses}
            discovering={store.discovering}
            defaultAttachMode={store.defaultAttachMode}
            initialSession={inviteModal.preselected}
            initialQuery={inviteModal.query}
            onRefreshSessions={() => void store.refreshLocalSessions()}
            onConfigureCliPath={store.configureAdapterCliPath}
            onMountBatch={store.mountSessionsBatch}
            onMounted={(mounted) => {
              if (inviteModal.fromMention) {
                triggerMentionInsert(mounted);
              }
            }}
            onClose={() => setInviteModal(null)}
          />
        )}

        {editingAgent && activeSnapshot?.room.id === editingAgent.participant.room_id && (
          <EditContextModal
            roomId={activeSnapshot.room.id}
            agent={editingAgent.participant}
            existingContext={editingAgent.context}
            suspended={suspended}
            latestContext={activeSnapshot.contexts.find(c => c.participant_id === editingAgent.participant.id)}
            onSave={async (payload) => {
              await veonClient.publishContext(activeSnapshot.room.id, {
                participant_id: editingAgent.participant.id,
                expected_version: payload.expected_version,
                summary: payload.summary,
                goal: payload.goal,
                findings: payload.findings,
                contracts: payload.contracts,
                rejected_options: payload.rejected_options,
                open_questions: payload.open_questions,
                assumptions: payload.assumptions,
                files: payload.files,
                branch_name: payload.branch_name ?? undefined,
                repo_identifier: payload.repo_identifier ?? undefined,
                head_commit: payload.head_commit ?? undefined,
                dirty_files: payload.dirty_files,
                local_session_ref: payload.local_session_ref ?? undefined,
                source_session_updated_at: payload.source_session_updated_at ?? undefined,
                test_status: payload.test_status ?? undefined,
                build_status: payload.build_status ?? undefined,
              });
              store.cancelBackgroundL0Summary(activeSnapshot.room.id, editingAgent.participant.id);
              void store.refreshRoomStaleness(activeSnapshot.room.id);
              store.showToast('success', '已发布新版本 L0 上下文摘要');
            }}
            onClose={() => setEditingAgent(null)}
          />
        )}

        {roomPatchReview && activeSnapshot && (
          <RoadmapPatchModal
            decision={roomPatchReview.decision}
            projectSnapshot={roomPatchReview.projectSnapshot}
            roomId={activeSnapshot.room.id}
            localAgentId={
              activeSnapshot.participants.find(
                (p) =>
                  p.kind === 'agent' &&
                  p.status !== 'detached' &&
                  p.owner_user_id === currentUser.user_id,
              )?.id ?? null
            }
            onApplied={(nextSnap) => {
              store.upsertProjectSnapshot(nextSnap);
            }}
            onToast={store.showToast}
            onClose={() => setRoomPatchReview(null)}
          />
        )}
      </Suspense>

      {store.toast && (
        <div className={`toast ${store.toast.kind}`} role={store.toast.kind === 'error' ? 'alert' : 'status'}>
          {store.toast.kind === 'error' ? <CircleAlert size={16} aria-hidden />
            : store.toast.kind === 'success' ? <CircleCheck size={16} aria-hidden /> : <Info size={16} aria-hidden />}
          <span>{store.toast.message}</span>
        </div>
      )}
    </div>
  );

  // Editors stay in this identity-keyed workspace. During reconnect they keep
  // their form state but return no DOM, so the login screen has no private fields.
  return (
    <>
      {screen}
      <Suspense fallback={null}>
        {!suspended && review.pending?.review.action === 'invite' && (
          <InviteWithQuestionDialog key={review.pending.stage_id} userId={currentUser.user_id}
            draft={{
              room: review.pending.review.room, source: review.pending.review.source ?? undefined,
              to: review.pending.review.to, question: review.pending.review.question ?? undefined, stageId: review.pending.stage_id,
            }}
            recent={store.snapshots[review.pending.review.room.id]
              ? recentTeammates(store.rooms, store.snapshots, store.snapshots[review.pending.review.room.id], currentUser.user_id) : []}
            onSent={invite => {
              if (!review.pending) return;
              review.settle(review.pending.stage_id, {
                status: 'sent', room_id: invite.room_id, call_id: invite.id, state: invite.state, message: '已邀请到原群',
              });
              void store.invitations.refresh();
              void store.openRoom(invite.room_id);
              store.showToast('success', '已发出邀请');
            }}
            onNew={seed => {
              if (!review.pending) return;
              review.settle(review.pending.stage_id, { status: 'redirected', message: '改为另开小群，未发出原群邀请' });
              setCallModal({ staged: null, seed });
            }}
            onClose={() => review.pending && review.settle(review.pending.stage_id, { status: 'cancelled', message: '已取消邀请' })} />
        )}
        {!suspended && review.pending?.review.action === 'continue' && (
          <ContinueDiscussionDialog key={review.pending.stage_id} stageId={review.pending.stage_id}
            userId={currentUser.user_id} review={review.pending.review}
            onClose={() => review.pending && review.settle(review.pending.stage_id, {
              status: 'cancelled', message: '已取消续聊',
            })}
            onSent={(snapshot, seq) => {
              if (!review.pending) return;
              review.settle(review.pending.stage_id, {
                status: 'sent', room_id: snapshot.room.id, message_seq: seq, message: '已发到原群',
              });
              setPreview(null);
              setDrawerOpen(false);
              setSelectedAgentId(null);
              void store.openRoom(snapshot.room.id, snapshot);
              store.showToast('success', '已发到原群');
            }} />
        )}

        {callModal && (
          <CallDispatchCard
            key={callModal.staged?.stage_id ?? 'manual'} contacts={contacts}
            owner={currentUser?.display_name ?? ''}
            suspended={suspended}
            seed={callModal.seed}
            staged={callModal.staged}
            localSessions={store.localSessions}
            defaultAttachMode={store.defaultAttachMode}
            onSent={(created) => {
              closeCall();
              setDrawerOpen(false);
              setSelectedAgentId(null);
              setSection('chats');
              void store.refreshRooms().catch(() => {});
              void store.invitations.refresh();
              setPreview(null);
              void store.openRoom(created.room.room.id, created.room);
              if (created.agent_warning) store.showToast('info', '邀请已发出。' + created.agent_warning);
              else store.showToast('success', `已发出邀请 · ${created.room.room.title}`);
            }}
            onClose={closeCall}
          />
        )}

        {roomModal && (
          <CreateJoinRoomModal
            initialTab={roomModal === 'join' ? 'join' : 'create'} suspended={suspended}
            newTopic={roomModal === 'new-topic'} canPickSession={isTauriRuntime()}
            onReload={reloadRooms}
            onCreate={async (request, retry, pickSession) => {
              const result = await store.createRoom(request, retry);
              if (!('snapshot' in result)) return result;
              setDrawerOpen(false);
              setSelectedAgentId(null);
              setSection('chats');
              if (pickSession && result.snapshot.room.state !== 'archived') {
                openInviteAgentModal({ roomId: result.snapshot.room.id });
              }
              return null;
            }}
            onJoin={async (token) => {
              await store.joinRoomByInvite(token);
              setDrawerOpen(false);
              setSelectedAgentId(null);
              setSection('chats');
            }}
            onClose={() => setRoomModal(null)}
          />
        )}

        {pairMessage && activeSnapshot?.room.id === pairMessage.room_id && currentUser && (
          <PairCheckDialog key={pairMessage.id} message={pairMessage} snapshot={activeSnapshot}
            userId={currentUser.user_id} suspended={suspended}
            onClose={() => setPairMessage(null)} onSent={snap => {
              store.applyRoomSnapshot(snap);
              setPairMessage(null);
              store.showToast('success', '已请求双方各核对一次');
            }} />
        )}
        {checkMessage && activeSnapshot?.room.id === checkMessage.room_id && currentUser && (
          <CheckMessageDialog key={checkMessage.id} message={checkMessage} snapshot={activeSnapshot}
            owner={currentUser.display_name} userId={currentUser.user_id} suspended={suspended}
            onClose={() => setCheckMessage(null)} onSent={snap => {
              store.applyRoomSnapshot(snap);
              setCheckMessage(null);
              store.showToast('success', '已发送这一次核对结果');
            }} />
        )}
        {summary && activeSnapshot && summary.roomId === activeSnapshot.room.id && (
          <DiscussionSummaryDialog seed={summary} suspended={suspended} archived={activeSnapshot.room.state === 'archived'}
            onClose={() => setSummary(null)}
            onShared={() => {
              closeSummary();
              store.showToast('success', '小结已发到本群');
            }}
            onTake={(content) => setTakeaway({
              roomId: summary.roomId, sources: [{ id: 'summary', label: '讨论小结 · 未定案', content }],
              onDone: closeSummary,
            })} />
        )}

        {takeaway && activeSnapshot && takeaway.roomId === activeSnapshot.room.id && (
          <TakeawayDialog seed={takeaway} suspended={suspended}
            decisions={activeSnapshot.decisions} participants={activeSnapshot.participants} userId={currentUser?.user_id ?? ''}
            deviceId={store.connection?.device_id ?? ''} sessions={store.localSessions} onToast={store.showToast}
            onClose={() => setTakeaway(null)} />
        )}

        {executionFeedback && activeSnapshot && currentUser && executionFeedback.decision.room_id === activeSnapshot.room.id && (
          <ExecutionFeedbackDialog
            suspended={suspended}
            snapshot={activeSnapshot}
            seed={executionFeedback}
            currentUserId={currentUser.user_id}
            onDecisionSaved={store.upsertDecisionInRoom}
            onCheckpointSaved={store.upsertCheckpointInRoom}
            onToast={store.showToast}
            onClose={() => setExecutionFeedback(null)}
          />
        )}

        {draftModalSeed && activeSnapshot && decisionAgent && draftModalSeed.roomId === activeSnapshot.room.id && (
          <DecisionDraftModal
            key={draftModalSeed.roomId}
            snapshot={activeSnapshot}
            currentUserId={currentUser?.user_id ?? ''}
            suspended={suspended}
            decisionAgent={decisionAgent}
            seed={draftModalSeed}
            onRefresh={store.applyRoomSnapshot}
            onDecisionSaved={store.upsertDecisionInRoom}
            onInspect={(id) => {
              setDraftModalSeed(null);
              openDecisions(id);
            }}
            onToast={store.showToast}
            onClose={(savedId) => {
              setDraftModalSeed(null);
              if (savedId && drawerOpen && drawerTab === 'decisions') setDecisionFocus({ id: savedId });
            }}
          />
        )}
      </Suspense>
    </>
  );
}
