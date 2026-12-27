import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquarePlus } from 'lucide-react';
import { veonClient } from './api/veonClient';
import { Composer } from './components/Composer';
import { ConnectScreen } from './components/ConnectScreen';
import { CreateJoinRoomModal } from './components/CreateJoinRoomModal';
import { EditContextModal } from './components/EditContextModal';
import { InviteAgentModal } from './components/InviteAgentModal';
import { LeftRail } from './components/LeftRail';
import { MessageFeed } from './components/MessageFeed';
import { ProjectsView } from './components/ProjectsView';
import { RightDrawer } from './components/RightDrawer';
import { RoomHeader } from './components/RoomHeader';
import { RoomListPane } from './components/RoomListPane';
import { SettingsView } from './components/SettingsView';
import { useVeonStore } from './store/useVeonStore';
import type {
  ContextPacket,
  DiscoveredSession,
  DrawerTab,
  NavSection,
  ParticipantSummary,
  RoomMessage,
} from './types/protocol';

export function App() {
  const store = useVeonStore();
  const [section, setSection] = useState<NavSection>('chats');
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  // The room feed is the primary work surface. Context stays closed until the user asks for it.
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('members');
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [roomModal, setRoomModal] = useState<'create' | 'join' | null>(null);
  const [inviteModal, setInviteModal] = useState<{
    open: boolean;
    fromMention: boolean;
    preselected: DiscoveredSession | null;
  }>({ open: false, fromMention: false, preselected: null });
  const [editingAgent, setEditingAgent] = useState<{
    participant: ParticipantSummary;
    context?: ContextPacket;
  } | null>(null);
  const [pendingMention, setPendingMention] = useState<{
    seq: number;
    participants: ParticipantSummary[];
  } | null>(null);
  const mentionSeqRef = useRef(0);

  const totalUnread = useMemo(
    () => Object.values(store.unreadByRoom).reduce((sum, n) => sum + n, 0),
    [store.unreadByRoom],
  );

  const projectNameById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const project of store.projects) {
      map[project.id] = project.name;
    }
    return map;
  }, [store.projects]);

  const activeParticipants = store.activeSnapshot?.participants;

  useEffect(() => {
    setSelectedAgentId(null);
    setPendingMention(null);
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

  if (!store.connection || !store.connection.connected || !store.currentUser) {
    return <ConnectScreen onConnect={store.connect} />;
  }

  const currentUser = store.currentUser;
  const activeSnapshot = store.activeSnapshot;

  const handleInviteTeammate = async () => {
    if (!activeSnapshot) return;
    try {
      const invite = await veonClient.createInvite(activeSnapshot.room.id);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(invite.invite_token);
        store.showToast(
          'success',
          `邀请码已复制，发给队友在「邀请码加入」中输入即可进群：${invite.invite_token}`,
        );
      } else {
        store.showToast(
          'info',
          `房间邀请码（发给队友在「邀请码加入」中输入）：${invite.invite_token}`,
        );
      }
    } catch (err) {
      store.showToast('error', `生成邀请码失败：${String(err)}`);
    }
  };

  const openInviteAgentModal = (options?: {
    fromMention?: boolean;
    preselected?: DiscoveredSession;
  }) => {
    setInviteModal({
      open: true,
      fromMention: Boolean(options?.fromMention),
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
    model: string,
    reasoningEffort: string,
  ) => {
    if (!activeSnapshot) return;
    await veonClient.upsertParticipant(activeSnapshot.room.id, {
      participant_id: agent.id,
      model,
      reasoning_effort: reasoningEffort,
    });
    store.showToast('success', `${agent.display_name} 的模型和思考强度已更新，下一回合生效`);
  };

  const selectDecisionSource = (message: RoomMessage) => {
    if (!activeSnapshot) return;
    const sender = message.sender_participant_id
      ? activeSnapshot.participants.find((p) => p.id === message.sender_participant_id)
      : undefined;
    store.updateRoomDraft(activeSnapshot.room.id, (prev) => ({
      ...prev,
      decisionMode: true,
      decisionSource: {
        messageId: message.id,
        authorName: sender?.display_name ?? '系统',
        content: message.content,
      },
      text: message.content,
      explicitMentions: {},
    }));
    store.showToast('info', '已选择方案来源，请在决策框中确认或补充执行说明');
  };

  return (
    <div className="workspace-shell">
      <div className="window-drag-strip" data-tauri-drag-region />

      <LeftRail
        displayName={currentUser.display_name}
        connectionStatus={store.connection.status}
        section={section}
        totalUnread={totalUnread}
        theme={store.theme}
        onSelectSection={(next) => {
          setSection(next);
          if (next === 'settings') void store.refreshLocalSessions();
        }}
        onToggleTheme={() => store.setTheme(store.theme === 'light' ? 'dark' : 'light')}
      />

      {section === 'chats' && (
        <>
          <RoomListPane
            rooms={store.rooms}
            snapshots={store.snapshots}
            projectNameById={projectNameById}
            activeRoomId={store.activeRoomId}
            currentUserId={currentUser.user_id}
            unreadByRoom={store.unreadByRoom}
            onSelectRoom={(id) => {
              setPendingMention(null);
              setSelectedAgentId(null);
              void store.openRoom(id);
            }}
            onUnarchiveRoom={(id) => void store.unarchiveRoom(id)}
            onOpenCreateModal={() => setRoomModal('create')}
            onOpenJoinModal={() => setRoomModal('join')}
          />

          <main className="chat-main">
            {activeSnapshot ? (
              <>
                <RoomHeader
                  snapshot={activeSnapshot}
                  projects={store.projects}
                  streaming={store.activeStreaming}
                  currentUserId={currentUser.user_id}
                  drawerOpen={drawerOpen}
                  onToggleDrawer={() => setDrawerOpen((v) => !v)}
                  onOpenMembersDrawer={() => {
                    setDrawerTab('members');
                    setDrawerOpen(true);
                  }}
                  onLinkProject={async (projectId) => {
                    try {
                      await store.linkRoomToProject(projectId, activeSnapshot.room.id);
                      const name = projectNameById[projectId] ?? '项目';
                      store.showToast('success', `已将当前群聊关联到「${name}」`);
                    } catch (err) {
                      store.showToast('error', `关联项目失败：${String(err)}`);
                    }
                  }}
                  onUnlinkProject={async (projectId) => {
                    try {
                      await store.unlinkRoomFromProject(projectId, activeSnapshot.room.id);
                      store.showToast('info', '已取消当前群聊的项目关联');
                    } catch (err) {
                      store.showToast('error', `取消项目关联失败：${String(err)}`);
                    }
                  }}
                  onOpenProject={(projectId) => {
                    setSelectedProjectId(projectId);
                    setSection('projects');
                  }}
                  onInviteTeammate={() => void handleInviteTeammate()}
                  onOpenInviteAgent={() => openInviteAgentModal({ fromMention: false })}
                  onArchive={() => void store.archiveRoom(activeSnapshot.room.id)}
                  onUnarchive={() => void store.unarchiveRoom(activeSnapshot.room.id)}
                />

                <MessageFeed
                  snapshot={activeSnapshot}
                  streamingTurns={store.activeStreamingTurns}
                  preservedTurns={store.activePreservedTurns}
                  currentUserId={currentUser.user_id}
                  selectedAgentId={selectedAgentId}
                  onSelectAgent={setSelectedAgentId}
                  onInspectContext={() => {
                    setDrawerTab('context');
                    setDrawerOpen(true);
                  }}
                  onInspectDecisions={() => {
                    setDrawerTab('decisions');
                    setDrawerOpen(true);
                  }}
                  onOpenInviteTeammate={() => void handleInviteTeammate()}
                  onOpenInviteAgent={() => openInviteAgentModal({ fromMention: false })}
                  onReplyToAgent={(agent) => triggerMentionInsert([agent])}
                  onSelectDecisionSource={selectDecisionSource}
                  onStopTurn={async (target?: { participantId?: string; turnRunId?: string }) => {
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
                  }}
                  onDismissPreservedTurn={(turnRunId) =>
                    store.dismissPreservedTurn(activeSnapshot.room.id, turnRunId)
                  }
                />

                <Composer
                  snapshot={activeSnapshot}
                  streaming={store.activeStreaming}
                  currentUserId={currentUser.user_id}
                  localSessions={store.localSessions}
                  draft={store.activeDraft}
                  pendingMention={pendingMention}
                  onUpdateDraft={store.updateRoomDraft}
                  onClearDraft={store.clearRoomDraft}
                  onConsumePendingMention={consumePendingMention}
                  onSendMessage={(content, mentions, attachments) =>
                    veonClient.sendMessage(activeSnapshot.room.id, content, mentions, attachments)
                  }
                  onNotifyError={(message) => store.showToast('error', message)}
                  onCreateDecision={async (content, sourceMessageIds) => {
                    await veonClient.createDecision(
                      activeSnapshot.room.id,
                      content,
                      sourceMessageIds,
                    );
                    store.showToast('success', '已确认决策并同步给相关 Agent');
                  }}
                  onStartAlignment={() => veonClient.startAlignment(activeSnapshot.room.id)}
                  onContinueAlignment={(extra) =>
                    veonClient.continueAlignment(activeSnapshot.room.id, extra)
                  }
                  onStopTurn={async () => {
                    try {
                      await veonClient.stopTurn(
                        activeSnapshot.room.id,
                        store.activeStreaming
                          ? {
                              participantId: store.activeStreaming.participant_id,
                              turnRunId: store.activeStreaming.turn_run_id,
                            }
                          : undefined,
                      );
                    } catch (err) {
                      store.showToast('error', `停止回合失败：${String(err)}`);
                    }
                  }}
                  onOpenInviteModal={openInviteAgentModal}
                />
              </>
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

          {drawerOpen && activeSnapshot && (
            <RightDrawer
              snapshot={activeSnapshot}
              currentUserId={currentUser.user_id}
              tab={drawerTab}
              selectedAgentId={selectedAgentId}
              onSelectTab={setDrawerTab}
              onSelectAgent={setSelectedAgentId}
              onInviteTeammate={() => void handleInviteTeammate()}
              onOpenInviteAgent={() => openInviteAgentModal({ fromMention: false })}
              onMentionAgent={(agent) => triggerMentionInsert([agent])}
              onUpdateAgentContext={openUpdateContext}
              onUpdateAgentSettings={updateAgentSettings}
              onDetachAgent={(agent) => {
                if (selectedAgentId === agent.id) {
                  setSelectedAgentId(null);
                }
                void store.unmountSession(activeSnapshot.room.id, agent.id);
              }}
              onCopyHandoff={() => {
                const instruction =
                  '请读取 @.veon/rooms/' +
                  activeSnapshot.room.id +
                  '/decisions/ 目录中的版本化文件。它包含已确认的团队方案、讨论上下文、Agent 结论和关联文件。请先复述执行步骤，再开始修改代码。';
                if (navigator.clipboard?.writeText) {
                  void navigator.clipboard.writeText(instruction).then(
                    () => store.showToast('success', '交接指令已复制'),
                    () => store.showToast('info', instruction),
                  );
                } else {
                  store.showToast('info', instruction);
                }
              }}
            />
          )}
        </>
      )}

      {section === 'settings' && (
        <SettingsView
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
          onDisconnect={() => void store.disconnect()}
        />
      )}

      {section === 'projects' && (
        <ProjectsView
          projects={store.projects}
          projectsLoading={store.projectsLoading}
          projectsLoaded={store.projectsLoaded}
          rooms={store.rooms}
          selectedProjectId={selectedProjectId}
          onSelectProjectId={setSelectedProjectId}
          onRefreshProjects={store.refreshProjects}
          onProjectCreated={store.upsertProject}
          onRoomSnapshot={store.applyRoomSnapshot}
          onRefreshRooms={store.refreshRooms}
          onLinkProjectRoom={store.linkRoomToProject}
          onUnlinkProjectRoom={store.unlinkRoomFromProject}
          onToast={store.showToast}
          onOpenRoom={(roomId) => {
            setSection('chats');
            void store.openRoom(roomId);
          }}
        />
      )}

      {roomModal && (
        <CreateJoinRoomModal
          initialTab={roomModal}
          projects={store.projects}
          onCreate={async (title, mode, limit, projectId) => {
            await store.createRoom(title, mode, limit, projectId);
            setSelectedAgentId(null);
            setSection('chats');
          }}
          onJoin={async (token, name) => {
            await store.joinRoomByInvite(token, name);
            setSelectedAgentId(null);
            setSection('chats');
          }}
          onClose={() => setRoomModal(null)}
        />
      )}

      {inviteModal.open && activeSnapshot && (
        <InviteAgentModal
          roomId={activeSnapshot.room.id}
          roomTitle={activeSnapshot.room.title}
          participants={activeSnapshot.participants}
          localSessions={store.localSessions}
          cliStatuses={store.cliStatuses}
          discovering={store.discovering}
          defaultAttachMode={store.defaultAttachMode}
          initialSession={inviteModal.preselected}
          onRefreshSessions={() => void store.refreshLocalSessions()}
          onConfigureCliPath={store.configureAdapterCliPath}
          onMountBatch={store.mountSessionsBatch}
          onMounted={(mounted) => {
            if (inviteModal.fromMention) {
              triggerMentionInsert(mounted);
            }
          }}
          onClose={() => setInviteModal({ open: false, fromMention: false, preselected: null })}
        />
      )}

      {editingAgent && activeSnapshot && (
        <EditContextModal
          agent={editingAgent.participant}
          existingContext={editingAgent.context}
          onSave={async (payload) => {
            await veonClient.publishContext(activeSnapshot.room.id, {
              participant_id: editingAgent.participant.id,
              summary: payload.summary,
              goal: payload.goal,
              findings: payload.findings,
              contracts: [],
              assumptions: [],
              files: payload.files,
              dirty_files: [],
              branch_name: payload.branch_name ?? undefined,
            });
            store.showToast('success', '已发布新版本 L0 上下文摘要');
          }}
          onClose={() => setEditingAgent(null)}
        />
      )}

      {store.toast && <div className={`toast ${store.toast.kind}`}>{store.toast.message}</div>}
    </div>
  );
}
