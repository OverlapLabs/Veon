import { Archive, Hash, Link2, PanelRight, Plus } from 'lucide-react';
import type { RoomSnapshotPayload, StreamingTurnState } from '../types/protocol';
import { Avatar } from './Avatar';

interface RoomHeaderProps {
  snapshot: RoomSnapshotPayload;
  streaming: StreamingTurnState | null;
  currentUserId: string;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  onOpenMembersDrawer: () => void;
  onInvite: () => void;
  onOpenAttachModal: () => void;
  onArchive: () => void;
}

export function RoomHeader({
  snapshot,
  streaming,
  currentUserId,
  drawerOpen,
  onToggleDrawer,
  onOpenMembersDrawer,
  onInvite,
  onOpenAttachModal,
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
      <div className="room-header-identity">
        <div className="room-header-title">
          <Hash size={17} style={{ color: 'var(--text-muted)', flex: 'none' }} />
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
              Agent 讨论中 · {streaming.round_index}/{streaming.round_limit}
            </span>
          ) : isArchived ? (
            <span>已归档（只读）</span>
          ) : (
            <span>
              {humans.length} 人 · {liveAgents.length}/{activeAgents.length} 个 Agent 在线
            </span>
          )}
        </div>
      </div>

      <button
        type="button"
        className="header-roster"
        onClick={onOpenMembersDrawer}
        title="查看群成员与接入的会话"
      >
        {visibleRoster.map((p) => (
          <Avatar
            key={p.id}
            name={p.display_name}
            kind={p.kind}
            adapterKind={p.adapter_kind}
            size={28}
            round
          />
        ))}
      </button>

      <div className="header-actions">
        {!isArchived && (
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onInvite}>
              <Link2 size={14} />
              <span>邀请</span>
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={onOpenAttachModal}>
              <Plus size={14} />
              <span>挂载会话</span>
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
          title={drawerOpen ? '收起右侧信息栏' : '展开右侧信息栏'}
          aria-label="切换右侧信息栏"
        >
          <PanelRight size={17} />
        </button>
      </div>
    </header>
  );
}
