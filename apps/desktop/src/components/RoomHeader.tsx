import { Archive, Bot, PanelRight, RotateCcw, UserPlus } from 'lucide-react';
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
  onUnarchive: () => void;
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
  onUnarchive,
}: RoomHeaderProps) {
  const { room, participants } = snapshot;
  const humans = participants.filter((p) => p.kind === 'human');
  const activeAgents = participants.filter((p) => p.kind === 'agent' && p.status !== 'detached');
  const liveAgents = activeAgents.filter((p) => p.status === 'live');
  const isArchived = room.state === 'archived';
  const isCreator = room.created_by === currentUserId;

  const visibleRoster = [...humans, ...activeAgents].slice(0, 6);

  return (
    <header className="room-header" data-tauri-drag-region>
      <GroupAvatar
        title={room.title}
        participants={participants}
        size={34}
        archived={isArchived}
      />

      <div className="room-header-identity" data-tauri-drag-region>
        <div className="room-header-title" data-tauri-drag-region>
          <h2 data-tauri-drag-region>{room.title}</h2>
        </div>
        <div className="room-header-sub" data-tauri-drag-region>
          <i
            className={`status-dot${
              streaming ? '' : liveAgents.length > 0 ? '' : ' offline'
            }`}
          />
          {streaming ? (
            <span style={{ color: 'var(--accent-primary)', fontWeight: 500 }} data-tauri-drag-region>
              发言中 {streaming.round_index}/{streaming.round_limit}
            </span>
          ) : isArchived ? (
            <span data-tauri-drag-region>已归档</span>
          ) : (
            <span data-tauri-drag-region>
              {humans.length} 人{activeAgents.length > 0 ? ` · ${liveAgents.length} 个 Agent` : ''}
            </span>
          )}
        </div>
      </div>

      <button
        type="button"
        className="header-roster"
        onClick={onOpenMembersDrawer}
        title="查看群成员与已接入的 Agent 会话"
        aria-label="查看群成员与已接入的 Agent 会话"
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
        {isArchived ? (
          isCreator && (
            <button
              type="button"
              className="btn btn-secondary btn-sm room-unarchive-btn"
              onClick={onUnarchive}
              title="取消归档并恢复发言"
              aria-label="取消归档"
            >
              <RotateCcw size={14} />
              <span>取消归档</span>
            </button>
          )
        ) : (
          <>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onInviteTeammate}
              title="生成并复制房间邀请码，发给队友输入即可加入"
              aria-label="复制邀请码"
            >
              <UserPlus size={14} />
              <span>复制邀请码</span>
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={onOpenInviteAgent}
              title="按 Agent → 项目 → 会话列表接入"
              aria-label="接入 Agent"
            >
              <Bot size={14} />
              <span>接入 Agent</span>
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
          aria-label={drawerOpen ? '收起房间信息' : '打开房间信息'}
          aria-expanded={drawerOpen}
        >
          <PanelRight size={17} />
        </button>
      </div>
    </header>
  );
}
