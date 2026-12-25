import { useMemo, useState } from 'react';
import { MessageSquarePlus } from 'lucide-react';
import { veonClient } from './api/veonClient';
import { AttachSessionModal } from './components/AttachSessionModal';
import { Composer } from './components/Composer';
import { ConnectScreen } from './components/ConnectScreen';
import { CreateJoinRoomModal } from './components/CreateJoinRoomModal';
import { LeftRail } from './components/LeftRail';
import { LocalSessionsView } from './components/LocalSessionsView';
import { MessageFeed } from './components/MessageFeed';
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
} from './types/protocol';

export function App() {
  const store = useVeonStore();
  const [section, setSection] = useState<NavSection>('chats');
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('members');
  const [roomModal, setRoomModal] = useState<'create' | 'join' | null>(null);
  const [attachModalOpen, setAttachModalOpen] = useState(false);
  const [preselectedSession, setPreselectedSession] = useState<DiscoveredSession | null>(null);
  const [editingAgent, setEditingAgent] = useState<{
    participant: ParticipantSummary;
    context?: ContextPacket;
  } | null>(null);

  const totalUnread = useMemo(
    () => Object.values(store.unreadByRoom).reduce((sum, n) => sum + n, 0),
    [store.unreadByRoom],
  );

  if (!store.connection || !store.connection.connected || !store.currentUser) {
    return <ConnectScreen onConnect={store.connect} />;
  }

  const currentUser = store.currentUser;
  const activeSnapshot = store.activeSnapshot;

  const handleInvite = async () => {
    if (!activeSnapshot) return;
    try {
      const invite = await veonClient.createInvite(activeSnapshot.room.id);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(invite.invite_token);
        store.showToast('success', `邀请码已复制：${invite.invite_token}`);
      } else {
        store.showToast('info', `房间邀请码：${invite.invite_token}`);
      }
    } catch (err) {
      store.showToast('error', `生成邀请码失败：${String(err)}`);
    }
  };

  const openAttachForRoom = (session?: DiscoveredSession) => {
    setEditingAgent(null);
    setPreselectedSession(session ?? null);
    setAttachModalOpen(true);
    void store.refreshLocalSessions();
  };

  const openUpdateContext = (agent: ParticipantSummary) => {
    const existingCtx = activeSnapshot?.contexts.find((c) => c.participant_id === agent.id);
    setPreselectedSession(null);
    setEditingAgent({ participant: agent, context: existingCtx });
    setAttachModalOpen(true);
  };

  return (
    <div className="workspace-shell">
      <div className="rail-drag-region" data-tauri-drag-region />

      <LeftRail
        displayName={currentUser.display_name}
        connectionStatus={store.connection.status}
        section={section}
        totalUnread={totalUnread}
        localSessionCount={store.localSessions.length}
        theme={store.theme}
        onSelectSection={(next) => {
          setSection(next);
          if (next === 'sessions') void store.refreshLocalSessions();
        }}
        onToggleTheme={() => store.setTheme(store.theme === 'light' ? 'dark' : 'light')}
      />

      {section === 'chats' && (
        <>
          <RoomListPane
            rooms={store.rooms}
            snapshots={store.snapshots}
            activeRoomId={store.activeRoomId}
            unreadByRoom={store.unreadByRoom}
            onSelectRoom={(id) => void store.openRoom(id)}
            onOpenCreateModal={() => setRoomModal('create')}
            onOpenJoinModal={() => setRoomModal('join')}
          />

          <main className="chat-main">
            {activeSnapshot ? (
              <>
                <RoomHeader
                  snapshot={activeSnapshot}
                  streaming={store.activeStreaming}
                  currentUserId={currentUser.user_id}
                  drawerOpen={drawerOpen}
                  onToggleDrawer={() => setDrawerOpen((v) => !v)}
                  onOpenMembersDrawer={() => {
                    setDrawerTab('members');
                    setDrawerOpen(true);
                  }}
                  onInvite={() => void handleInvite()}
                  onOpenAttachModal={() => openAttachForRoom()}
                  onArchive={() => void store.archiveRoom(activeSnapshot.room.id)}
                />

                <MessageFeed
                  snapshot={activeSnapshot}
                  streaming={store.activeStreaming}
                  currentUserId={currentUser.user_id}
                  onInspectContext={() => {
                    setDrawerTab('context');
                    setDrawerOpen(true);
                  }}
                  onInspectDecisions={() => {
                    setDrawerTab('decisions');
                    setDrawerOpen(true);
                  }}
                />

                <Composer
                  snapshot={activeSnapshot}
                  streaming={store.activeStreaming}
                  onSendMessage={(content, mentions) =>
                    veonClient.sendMessage(activeSnapshot.room.id, content, mentions)
                  }
                  onCreateDecision={(content) =>
                    veonClient.createDecision(activeSnapshot.room.id, content)
                  }
                  onStartAlignment={() => veonClient.startAlignment(activeSnapshot.room.id)}
                  onContinueAlignment={(extra) =>
                    veonClient.continueAlignment(activeSnapshot.room.id, extra)
                  }
                  onStopTurn={() => veonClient.stopTurn(activeSnapshot.room.id)}
                  onOpenAttachModal={() => openAttachForRoom()}
                />
              </>
            ) : (
              <div className="empty-state">
                <MessageSquarePlus size={36} style={{ color: 'var(--accent-primary)' }} />
                <h3>欢迎来到 Veon</h3>
                <p style={{ margin: 0, maxWidth: 380, fontSize: 13.5 }}>
                  新建一个群聊，或粘贴队友发来的邀请码加入讨论，再把各自聊到一半的 AI 会话拉进群。
                </p>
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
                    邀请码加入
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
              onSelectTab={setDrawerTab}
              onInvite={() => void handleInvite()}
              onOpenAttachModal={() => openAttachForRoom()}
              onUpdateAgentContext={openUpdateContext}
              onDetachAgent={(agent) =>
                void store.unmountSession(activeSnapshot.room.id, agent.id)
              }
            />
          )}
        </>
      )}

      {section === 'sessions' && (
        <LocalSessionsView
          sessions={store.localSessions}
          discovering={store.discovering}
          hasActiveRoom={Boolean(activeSnapshot && activeSnapshot.room.state !== 'archived')}
          onRefresh={() => void store.refreshLocalSessions()}
          onAttachSession={(session) => {
            setSection('chats');
            openAttachForRoom(session);
          }}
        />
      )}

      {section === 'settings' && (
        <SettingsView
          connection={store.connection}
          theme={store.theme}
          defaultAttachMode={store.defaultAttachMode}
          onChangeTheme={store.setTheme}
          onChangeAttachMode={store.setDefaultAttachMode}
          onDisconnect={() => void store.disconnect()}
        />
      )}

      {roomModal && (
        <CreateJoinRoomModal
          initialTab={roomModal}
          onCreate={async (title, mode, limit) => {
            await store.createRoom(title, mode, limit);
            setSection('chats');
          }}
          onJoin={async (token, name) => {
            await store.joinRoomByInvite(token, name);
            setSection('chats');
          }}
          onClose={() => setRoomModal(null)}
        />
      )}

      {attachModalOpen && activeSnapshot && (
        <AttachSessionModal
          roomId={activeSnapshot.room.id}
          roomTitle={activeSnapshot.room.title}
          localSessions={store.localSessions}
          defaultAttachMode={store.defaultAttachMode}
          preselectedSession={preselectedSession}
          editingAgent={editingAgent}
          onRefreshSessions={() => void store.refreshLocalSessions()}
          onMount={async (args) => {
            await store.mountSession(args);
          }}
          onUpdateContext={async (participantId, payload) => {
            await veonClient.publishContext(activeSnapshot.room.id, {
              participant_id: participantId,
              summary: payload.summary,
              goal: payload.goal,
              findings: payload.findings,
              contracts: [],
              assumptions: [],
              files: payload.files,
              branch_name: payload.branch_name ?? undefined,
            });
            store.showToast('success', '已发布新版本 L0 上下文摘要');
          }}
          onClose={() => {
            setAttachModalOpen(false);
            setPreselectedSession(null);
            setEditingAgent(null);
          }}
        />
      )}

      {store.toast && <div className={`toast ${store.toast.kind}`}>{store.toast.message}</div>}
    </div>
  );
}
