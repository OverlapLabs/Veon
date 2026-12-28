import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  Archive,
  ChevronDown,
  FolderKanban,
  MessageSquarePlus,
  Plus,
  RotateCcw,
  Search,
  UserPlus,
} from 'lucide-react';
import type { RoomSnapshotPayload, RoomState, RoomSummary } from '../types/protocol';
import { GroupAvatar, formatShortTime } from './Avatar';
import { computeRoomAttention, attentionSummary } from '../utils/attention';
import { unreadMentionsMe } from '../utils/round';
import { groupedRoomTitle, nextRoomId, type RoomListState } from '../utils/roomList';
import type { UnreadByRoom } from '../utils/unread';

interface RoomListPaneProps {
  rooms: RoomSummary[];
  listState: RoomListState;
  onReload: () => void;
  snapshots: Record<string, RoomSnapshotPayload>;
  projectNameById: Record<string, string>;
  activeRoomId: string | null;
  currentUserId: string;
  unreadByRoom: UnreadByRoom;
  dismissedAttentionKeys?: ReadonlySet<string>;
  onSelectRoom: (roomId: string) => void;
  onUnarchiveRoom: (roomId: string) => void;
  onOpenCreateModal: () => void;
  onOpenJoinModal: () => void;
}

function stateBadge(state: RoomState): { label: string; cls: string } | null {
  switch (state) {
    case 'agent_speaking':
      return { label: '讨论中', cls: 'speaking' };
    case 'archived':
      return { label: '归档', cls: 'archived' };
    default:
      return null;
  }
}

export function RoomListPane({
  rooms,
  listState = 'ready',
  onReload,
  snapshots,
  projectNameById,
  activeRoomId,
  currentUserId,
  unreadByRoom,
  dismissedAttentionKeys,
  onSelectRoom,
  onUnarchiveRoom,
  onOpenCreateModal,
  onOpenJoinModal,
}: RoomListPaneProps) {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ archived: true });
  const [searchCollapsed, setSearchCollapsed] = useState<Record<string, boolean>>({});
  const searching = !!query.trim();
  const folded = searching ? searchCollapsed : collapsed;
  function toggleGroup(key: string) {
    const update = searching ? setSearchCollapsed : setCollapsed;
    update((prev) => ({ ...prev, [key]: !prev[key] }));
  }
  function selectRoom(room: RoomSummary) {
    const group = room.state === 'archived' ? 'archived' : room.project_id;
    if (searching && group) setCollapsed((prev) => ({ ...prev, [group]: false }));
    onSelectRoom(room.id);
  }
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const firstMatch = useRef(false);
  const resultsId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const roomItemRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    if (!menuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rooms.filter((room) => {
      if (!q) return true;
      const projectName = room.project_id ? projectNameById[room.project_id] ?? '' : '';
      return (
        room.title.toLowerCase().includes(q) || projectName.toLowerCase().includes(q)
      );
    });
  }, [projectNameById, rooms, query]);

  const activeRooms = useMemo(
    () => filtered.filter((room) => room.state !== 'archived'),
    [filtered],
  );
  const projectGroups = useMemo(() => {
    const byProject = new Map<string, RoomSummary[]>();
    for (const room of activeRooms) {
      if (!room.project_id) continue;
      const list = byProject.get(room.project_id) ?? [];
      list.push(room);
      byProject.set(room.project_id, list);
    }
    return Array.from(byProject.entries())
      .map(([projectId, items]) => ({
        projectId,
        name: projectNameById[projectId] ?? '已关联项目',
        rooms: items,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }, [activeRooms, projectNameById]);
  const standaloneRooms = useMemo(
    () => activeRooms.filter((room) => !room.project_id),
    [activeRooms],
  );
  const archivedRooms = useMemo(
    () => filtered.filter((room) => room.state === 'archived'),
    [filtered],
  );
  const isArchivedExpanded = !folded.archived;
  const visibleRooms = useMemo(() => {
    const list: RoomSummary[] = [];
    for (const group of projectGroups) {
      if (!folded[group.projectId]) {
        list.push(...group.rooms);
      }
    }
    list.push(...standaloneRooms);
    if (isArchivedExpanded) {
      list.push(...archivedRooms);
    }
    return list;
  }, [archivedRooms, folded, isArchivedExpanded, projectGroups, standaloneRooms]);

  // New queries start at the first match. Later messages can reorder that same result set.
  useLayoutEffect(() => {
    if (!firstMatch.current || !visibleRooms.length) return;
    firstMatch.current = false;
    setHighlightedId(visibleRooms[0].id);
  }, [visibleRooms]);

  const highlightedRoom = visibleRooms.find((room) => room.id === highlightedId);

  useEffect(() => {
    if (!highlightedRoom) return;
    roomItemRefs.current[highlightedRoom.id]?.scrollIntoView({ block: 'nearest' });
  }, [highlightedRoom, visibleRooms]);

  useEffect(() => {
    if (!searching && activeRoomId) roomItemRefs.current[activeRoomId]?.scrollIntoView({ block: 'nearest' });
  }, [searching, activeRoomId]);

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.key === 'Process') return;

    if (e.key === 'Escape') {
      if (query || highlightedId) {
        e.preventDefault();
        setQuery('');
        firstMatch.current = false;
        setHighlightedId(null);
      }
      return;
    }

    if (visibleRooms.length === 0) return;

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setHighlightedId((prev) => nextRoomId(visibleRooms, prev, step));
      return;
    }

    if (e.key === 'Enter' && highlightedRoom) {
      e.preventDefault();
      selectRoom(highlightedRoom);
    }
  };

  const renderRoom = (room: RoomSummary) => {
    const snap = snapshots[room.id];
    const pending = unreadByRoom[room.id];
    const unread = pending?.size ?? 0;
    const unreadLabel = unread > 99 ? '99+' : String(unread);
    const mentioned = unreadMentionsMe(snap, pending, currentUserId);
    const attentionItems = computeRoomAttention(snap, currentUserId, dismissedAttentionKeys);
    const topAttention = attentionItems[0];
    const badge = stateBadge(room.state);
    const linkedProjectName = room.project_id ? projectNameById[room.project_id] ?? null : null;
    const title = groupedRoomTitle(room, linkedProjectName);
    const isArchived = room.state === 'archived';
    const canRestore = isArchived && room.created_by === currentUserId;
    const isHighlighted = highlightedRoom?.id === room.id;
    const agentCount =
      snap?.participants.filter((p) => p.kind === 'agent' && p.status !== 'detached').length ?? 0;
    const humanCount = snap?.participants.filter((p) => p.kind === 'human').length ?? 0;

    const memberSummary = snap
      ? `${humanCount} 人${agentCount > 0 ? ` · ${agentCount} 个 Agent` : ''}`
      : isArchived ? '已归档' : '群聊';

    return (
      <div key={room.id} className={`room-item-wrap${isArchived ? ' archived' : ''}`}>
        <button
          id={`room-item-${room.id}`}
          ref={(el) => {
            roomItemRefs.current[room.id] = el;
          }}
          type="button"
          className={`room-item${activeRoomId === room.id ? ' active' : ''}${isHighlighted ? ' highlighted' : ''}${isArchived ? ' archived' : ''}`}
          onClick={() => selectRoom(room)}
        >
          <GroupAvatar
            title={title}
            participants={snap?.participants}
            size={38}
            archived={isArchived}
          />
          <span className="room-item-body">
            <span className="room-item-head">
              <span className="room-item-title" title={room.title}>{title}</span>
              <span className="room-item-time">{formatShortTime(room.updated_at)}</span>
            </span>
            {isArchived && linkedProjectName && (
              <span className="room-item-project-row">
                <span className="room-project-tag" title={`已关联项目：${linkedProjectName}`}>
                  <FolderKanban size={10} />
                  <span>{linkedProjectName}</span>
                </span>
              </span>
            )}
            <span className="room-item-sub">
              {topAttention ? (
                <span className="room-item-meta room-attention" title={topAttention.title}>
                  {attentionSummary(attentionItems)}
                </span>
              ) : <span className="room-item-meta">{memberSummary}</span>}
              {unread > 0 ? (
                <span className={'unread-pill' + (mentioned ? ' mentioned' : '')} title={unread + ' 条未读'}>
                  {mentioned && !topAttention ? '@你 · ' + unreadLabel : unreadLabel}
                </span>
              ) : !topAttention && badge && <span className={'state-tag ' + badge.cls}>{badge.label}</span>}
            </span>
          </span>
        </button>
        {canRestore && (
          <button
            type="button"
            className="room-item-restore-btn"
            onClick={(e) => {
              e.stopPropagation();
              onUnarchiveRoom(room.id);
            }}
            title="取消归档"
            aria-label={`取消归档 ${room.title}`}
          >
            <RotateCcw size={13} />
          </button>
        )}
      </div>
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
            aria-expanded={menuOpen}
            aria-haspopup="menu"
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
            onChange={(e) => {
              const next = e.target.value;
              setQuery(next);
              setSearchCollapsed({});
              firstMatch.current = !!next.trim();
              setHighlightedId(null);
            }}
            onKeyDown={handleSearchKeyDown}
            onFocus={() => { if (query.trim()) setHighlightedId(visibleRooms[0]?.id ?? null); }}
            onBlur={() => { firstMatch.current = false; setHighlightedId(null); }}
            placeholder="搜索群聊"
            aria-label="搜索群聊"
            aria-controls={resultsId}
            aria-activedescendant={highlightedRoom ? `room-item-${highlightedRoom.id}` : undefined}
          />
        </div>
      </div>

      {activeRoomId && listState === 'error' && (
        <div className="room-list-retry" role="alert">
          群聊列表刷新失败
          <button type="button" className="btn btn-ghost btn-sm" aria-label="重试加载群聊" onClick={onReload}>
            重试
          </button>
        </div>
      )}
      <div className="room-list-scroll" id={resultsId} aria-busy={listState === 'loading'}>
        {activeRoomId && listState === 'loading' && !filtered.length && (
          <div className="room-list-empty" role="status">正在加载群聊…</div>
        )}
        {projectGroups.map((group) => {
          const isOpen = !folded[group.projectId];
          return (
            <div key={group.projectId} className="room-list-section">
              <button
                type="button"
                className="room-list-section-toggle"
                onClick={() => toggleGroup(group.projectId)}
                aria-expanded={isOpen}
              >
                <span className="room-list-section-label">
                  <ChevronDown size={14} className={isOpen ? '' : 'collapsed'} />
                  <FolderKanban size={13} />
                  <span title={group.name}>{group.name}</span>
                </span>
                <span className="room-list-section-count">{group.rooms.length}</span>
              </button>
              {isOpen && group.rooms.map(renderRoom)}
            </div>
          );
        })}

        {(standaloneRooms.length > 0 || (!filtered.length && listState === 'ready')) && <div className="room-list-section">
          <div className="room-list-section-head">
            <span>{projectGroups.length > 0 ? '独立快速群' : '进行中'}</span>
            <span className="room-list-section-count">{standaloneRooms.length}</span>
          </div>
          {standaloneRooms.length > 0 ? (
            standaloneRooms.map(renderRoom)
          ) : (
            <div className="room-list-empty">{searching ? '没有匹配的群聊' : '暂无群聊'}</div>
          )}
        </div>}

        {archivedRooms.length > 0 && (
          <div className="room-list-section archived-section">
            <button
              type="button"
              className="room-list-section-toggle"
              onClick={() => toggleGroup('archived')}
              aria-expanded={isArchivedExpanded}
            >
              <span className="room-list-section-label">
                <ChevronDown size={14} className={isArchivedExpanded ? '' : 'collapsed'} />
                <Archive size={13} />
                已归档
              </span>
              <span className="room-list-section-count">{archivedRooms.length}</span>
            </button>
            {isArchivedExpanded && archivedRooms.map(renderRoom)}
          </div>
        )}
      </div>
    </section>
  );
}
