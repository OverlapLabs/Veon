import { useMemo, useState } from 'react';
import { Hash, Plus, Search, UserPlus } from 'lucide-react';
import type { RoomSnapshotPayload, RoomState, RoomSummary } from '../types/protocol';
import { formatShortTime } from './Avatar';

interface RoomListPaneProps {
  rooms: RoomSummary[];
  snapshots: Record<string, RoomSnapshotPayload>;
  activeRoomId: string | null;
  unreadByRoom: Record<string, number>;
  onSelectRoom: (roomId: string) => void;
  onOpenCreateModal: () => void;
  onOpenJoinModal: () => void;
}

function stateBadge(state: RoomState): { label: string; cls: string } {
  switch (state) {
    case 'agent_speaking':
      return { label: 'Agent 讨论中', cls: 'speaking' };
    case 'awaiting_human':
      return { label: '等你回复', cls: 'awaiting' };
    case 'archived':
      return { label: '已归档', cls: 'archived' };
    default:
      return { label: '空闲', cls: 'idle' };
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
      <div className="room-list-top">
        <div className="search-box">
          <Search size={14} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索群聊"
            aria-label="搜索群聊"
          />
        </div>
        <button
          type="button"
          className="icon-btn"
          onClick={onOpenJoinModal}
          title="通过邀请码加入群聊"
          aria-label="加入群聊"
        >
          <UserPlus size={16} />
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={onOpenCreateModal}
          title="新建群聊"
          aria-label="新建群聊"
        >
          <Plus size={18} />
        </button>
      </div>

      <div className="room-list-tabs">
        <button
          type="button"
          className={`tab-pill${tab === 'active' ? ' active' : ''}`}
          onClick={() => setTab('active')}
        >
          进行中 ({rooms.filter((r) => r.state !== 'archived').length})
        </button>
        <button
          type="button"
          className={`tab-pill${tab === 'archived' ? ' active' : ''}`}
          onClick={() => setTab('archived')}
        >
          已归档 ({rooms.filter((r) => r.state === 'archived').length})
        </button>
      </div>

      <div className="room-list-scroll">
        {filtered.length === 0 ? (
          <div className="empty-state" style={{ padding: '42px 14px' }}>
            <p style={{ margin: 0, fontSize: 13 }}>
              {tab === 'active' ? '还没有群聊，点击右上角 + 新建或加入' : '暂无已归档群聊'}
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

            const preview = lastMsg
              ? lastMsg.content.replace(/\s+/g, ' ').slice(0, 42)
              : snap
                ? `${humanCount} 人 · ${agentCount} 个 Agent`
                : '点击查看群聊';

            return (
              <button
                key={room.id}
                type="button"
                className={`room-item${activeRoomId === room.id ? ' active' : ''}${isArchived ? ' archived' : ''}`}
                onClick={() => onSelectRoom(room.id)}
              >
                <span className="room-item-icon">
                  <Hash size={17} />
                </span>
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
                      <span className={`state-tag ${badge.cls}`}>{badge.label}</span>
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
