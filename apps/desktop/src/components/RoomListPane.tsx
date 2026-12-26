import { useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ChevronDown, MessageSquarePlus, Plus, Search, UserPlus } from 'lucide-react';
import type { RoomMessage, RoomSnapshotPayload, RoomState, RoomSummary } from '../types/protocol';
import { GroupAvatar, formatShortTime } from './Avatar';

interface RoomListPaneProps {
  rooms: RoomSummary[];
  snapshots: Record<string, RoomSnapshotPayload>;
  activeRoomId: string | null;
  unreadByRoom: Record<string, number>;
  onSelectRoom: (roomId: string) => void;
  onOpenCreateModal: () => void;
  onOpenJoinModal: () => void;
}

function stateBadge(state: RoomState): { label: string; cls: string } | null {
  switch (state) {
    case 'agent_speaking':
      return { label: '讨论中', cls: 'speaking' };
    case 'awaiting_human':
      return { label: '待回应', cls: 'awaiting' };
    case 'archived':
      return { label: '归档', cls: 'archived' };
    default:
      return null;
  }
}

function formatLastMessagePreview(lastMsg: RoomMessage): string {
  const cleanText = lastMsg.content.replace(/\s+/g, ' ').trim();
  const attCount = lastMsg.attachments?.length ?? 0;
  if (!cleanText && attCount > 0) {
    return attCount === 1 ? '[图片]' : `[${attCount} 张图片]`;
  }
  if (cleanText && attCount > 0) {
    return `${cleanText.slice(0, 32)} [图片]`;
  }
  return cleanText.slice(0, 38);
}

export function RoomListPane({
  rooms,
  snapshots,
  activeRoomId,
  unreadByRoom,
  onSelectRoom,
  onOpenCreateModal,
  onOpenJoinModal,
}: RoomListPaneProps) {
  const [query, setQuery] = useState('');
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [menuOpen]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rooms.filter((room) => {
      if (!q) return true;
      return room.title.toLowerCase().includes(q);
    });
  }, [rooms, query]);

  const activeRooms = filtered.filter((room) => room.state !== 'archived');
  const archivedRooms = filtered.filter((room) => room.state === 'archived');

  const renderRoom = (room: RoomSummary) => {
    const snap = snapshots[room.id];
    const lastMsg = snap?.messages[snap.messages.length - 1];
    const unread = unreadByRoom[room.id] ?? 0;
    const badge = stateBadge(room.state);
    const isArchived = room.state === 'archived';
    const agentCount =
      snap?.participants.filter((p) => p.kind === 'agent' && p.status !== 'detached').length ?? 0;
    const humanCount = snap?.participants.filter((p) => p.kind === 'human').length ?? 0;

    const lastSender = lastMsg?.sender_participant_id
      ? snap?.participants.find((p) => p.id === lastMsg.sender_participant_id)?.display_name
      : null;

    const preview = lastMsg
      ? `${lastSender ? `${lastSender}: ` : ''}${formatLastMessagePreview(lastMsg)}`
      : snap
        ? `${humanCount} 人${agentCount > 0 ? ` · ${agentCount} 个 Agent` : ''}`
        : '点击进入群聊';

    return (
      <button
        key={room.id}
        type="button"
        className={`room-item${activeRoomId === room.id ? ' active' : ''}${isArchived ? ' archived' : ''}`}
        onClick={() => onSelectRoom(room.id)}
      >
        <GroupAvatar
          title={room.title}
          participants={snap?.participants}
          size={38}
          archived={isArchived}
        />
        <span className="room-item-body">
          <span className="room-item-head">
            <span className="room-item-title">{room.title}</span>
            <span className="room-item-time">{formatShortTime(room.updated_at)}</span>
          </span>
          <span className="room-item-sub">
            <span className="room-item-preview">{preview}</span>
            {unread > 0 ? (
              <span className="unread-pill">{unread}</span>
            ) : (
              badge && <span className={`state-tag ${badge.cls}`}>{badge.label}</span>
            )}
          </span>
        </span>
      </button>
    );
  };

  return (
    <section className="room-list-pane" aria-label="群聊列表">
      <div className="room-list-header" data-tauri-drag-region>
        <div className="room-list-title-wrap" data-tauri-drag-region>
          <span className="pane-eyebrow" data-tauri-drag-region>
            工作区
          </span>
          <span className="room-list-heading" data-tauri-drag-region>
            群聊
          </span>
        </div>
        <div className="plus-menu-wrap" ref={menuRef}>
          <button
            type="button"
            className={`icon-btn plus-trigger${menuOpen ? ' active' : ''}`}
            onClick={() => setMenuOpen((v) => !v)}
            title="创建群聊或通过邀请码加入"
            aria-label="创建或加入群聊"
          >
            <Plus size={18} />
          </button>
          {menuOpen && (
            <div className="feishu-dropdown" role="menu">
              <button
                type="button"
                className="feishu-dropdown-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenCreateModal();
                }}
              >
                <MessageSquarePlus size={15} />
                <span>创建新群聊</span>
              </button>
              <button
                type="button"
                className="feishu-dropdown-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenJoinModal();
                }}
              >
                <UserPlus size={15} />
                <span>通过邀请码加入</span>
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="room-list-search">
        <div className="search-box feishu-search">
          <Search size={14} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索群聊"
            aria-label="搜索群聊"
          />
        </div>
      </div>

      <div className="room-list-scroll">
        <div className="room-list-section">
          <div className="room-list-section-head">
            <span>进行中</span>
            <span className="room-list-section-count">{activeRooms.length}</span>
          </div>
          {activeRooms.length > 0 ? (
            activeRooms.map(renderRoom)
          ) : (
            <div className="room-list-empty">{query ? '没有匹配的群聊' : '暂无群聊'}</div>
          )}
        </div>

        {archivedRooms.length > 0 && (
          <div className="room-list-section archived-section">
            <button
              type="button"
              className="room-list-section-toggle"
              onClick={() => setArchivedOpen((open) => !open)}
              aria-expanded={archivedOpen}
            >
              <span className="room-list-section-label">
                <ChevronDown size={14} className={archivedOpen ? '' : 'collapsed'} />
                <Archive size={13} />
                已归档
              </span>
              <span className="room-list-section-count">{archivedRooms.length}</span>
            </button>
            {archivedOpen && archivedRooms.map(renderRoom)}
          </div>
        )}
      </div>
    </section>
  );
}
