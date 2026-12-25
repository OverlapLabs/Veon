import { useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquarePlus, Plus, Search, UserPlus } from 'lucide-react';
import type { RoomSnapshotPayload, RoomState, RoomSummary } from '../types/protocol';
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
  const [tab, setTab] = useState<'active' | 'archived'>('active');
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

  const activeCount = rooms.filter((r) => r.state !== 'archived').length;
  const archivedCount = rooms.length - activeCount;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rooms.filter((room) => {
      const tabMatch = tab === 'archived' ? room.state === 'archived' : room.state !== 'archived';
      if (!tabMatch) return false;
      if (!q) return true;
      return room.title.toLowerCase().includes(q);
    });
  }, [rooms, query, tab]);

  return (
    <section className="room-list-pane" aria-label="群聊列表">
      <div className="room-list-header">
        <span className="room-list-heading">消息</span>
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

      <div className="room-list-tabs">
        <button
          type="button"
          className={`tab-pill${tab === 'active' ? ' active' : ''}`}
          onClick={() => setTab('active')}
        >
          全部 ({activeCount})
        </button>
        {archivedCount > 0 && (
          <button
            type="button"
            className={`tab-pill${tab === 'archived' ? ' active' : ''}`}
            onClick={() => setTab('archived')}
          >
            已归档 ({archivedCount})
          </button>
        )}
      </div>

      <div className="room-list-scroll">
        {filtered.length === 0 ? (
          <div className="empty-state" style={{ padding: '44px 16px' }}>
            <p style={{ margin: 0, fontSize: 13 }}>
              {tab === 'active' ? '点击右上角 + 拉队友建群，再在群里邀请 AI 对话' : '暂无已归档群聊'}
            </p>
          </div>
        ) : (
          filtered.map((room) => {
            const snap = snapshots[room.id];
            const lastMsg = snap?.messages[snap.messages.length - 1];
            const unread = unreadByRoom[room.id] ?? 0;
            const badge = stateBadge(room.state);
            const isArchived = room.state === 'archived';
            const agentCount =
              snap?.participants.filter((p) => p.kind === 'agent' && p.status !== 'detached')
                .length ?? 0;
            const humanCount =
              snap?.participants.filter((p) => p.kind === 'human').length ?? 0;

            const lastSender = lastMsg?.sender_participant_id
              ? snap?.participants.find((p) => p.id === lastMsg.sender_participant_id)?.display_name
              : null;

            const preview = lastMsg
              ? `${lastSender ? `${lastSender}: ` : ''}${lastMsg.content.replace(/\s+/g, ' ').slice(0, 38)}`
              : snap
                ? `${humanCount} 人${agentCount > 0 ? ` · ${agentCount} 个对话` : ''}`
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
          })
        )}
      </div>
    </section>
  );
}
