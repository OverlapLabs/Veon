import { Archive, Bot, PanelRight, UserPlus } from 'lucide-react';
import type { RoomSnapshotPayload, StreamingTurnState } from '../types/protocol';
import { Avatar, GroupAvatar } from './Avatar';

interface RoomHeaderProps {
  snapshot: RoomSnapshotPayload;
  streaming: StreamingTurnState | null;
  currentUserId: string;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  onOpenMembersDrawer: () => void;
  onInviteTeammate: () => void;
  onOpenInviteAgent: () => void;
  onArchive: () => void;
}

export function RoomHeader({
  snapshot,
  streaming,
  currentUserId,
  drawerOpen,
  onToggleDrawer,
  onOpenMembersDrawer,
  onInviteTeammate,
  onOpenInviteAgent,
  onArchive,
}: RoomHeaderProps) {
  const { room, participants } = snapshot;
  const humans = participants.filter((p) => p.kind === 'human');
  const activeAgents = participants.filter((p) => p.kind === 'agent' && p.status !== 'detached');
  const liveAgents = activeAgents.filter((p) => p.status === 'live');
  const isArchived = room.state === 'archived';
  const isCreator = room.created_by === currentUserId;

  const visibleRoster = [...humans, ...activeAgents].slice(0, 6);

  return (
    <header className="room-header">
      <GroupAvatar
        title={room.title}
        participants={participants}
        size={34}
        archived={isArchived}
      />

      <div className="room-header-identity">
        <div className="room-header-title">
          <h2>{room.title}</h2>
        </div>
        <div className="room-header-sub">
          <i
            className={`status-dot${
              streaming ? '' : liveAgents.length > 0 ? '' : ' offline'
            }`}
          />
          {streaming ? (
            <span style={{ color: 'var(--accent-primary)', fontWeight: 500 }}>
              Agent 讨论中 · 第 {streaming.round_index}/{streaming.round_limit} 轮
            </span>
          ) : isArchived ? (
            <span>已归档（只读）</span>
          ) : (
            <span>
              {humans.length} 位成员 ·{' '}
              {activeAgents.length > 0
                ? `${liveAgents.length}/${activeAgents.length} 个 Agent 对话在线`
                : '尚未邀请 Agent 对话'}
            </span>
          )}
        </div>
      </div>

      <button
        type="button"
        className="header-roster"
        onClick={onOpenMembersDrawer}
        title="查看群成员与已邀请的 Agent 对话"
      >
        {visibleRoster.map((p) => (
          <Avatar
            key={p.id}
            name={p.display_name}
            kind={p.kind}
            adapterKind={p.adapter_kind}
            size={26}
            round
          />
        ))}
      </button>

      <div className="header-actions">
        {!isArchived && (
          <>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onInviteTeammate}
              title="生成并复制房间邀请码发给队友"
            >
              <UserPlus size={14} />
              <span>邀队友</span>
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={onOpenInviteAgent}
              title="按 Agent → Project → 对话列表邀请进群"
            >
              <Bot size={14} />
              <span>邀对话</span>
            </button>
            {isCreator && (
              <button
                type="button"
                className="icon-btn"
                onClick={onArchive}
                title="归档群聊"
                aria-label="归档群聊"
              >
                <Archive size={16} />
              </button>
            )}
          </>
        )}
        <button
          type="button"
          className={`icon-btn${drawerOpen ? ' active' : ''}`}
          onClick={onToggleDrawer}
          title={drawerOpen ? '收起群信息' : '查看群信息'}
          aria-label="切换群信息抽屉"
        >
          <PanelRight size={17} />
        </button>
      </div>
    </header>
  );
}
