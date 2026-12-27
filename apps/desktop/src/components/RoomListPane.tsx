import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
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
import type { RoomMessage, RoomSnapshotPayload, RoomState, RoomSummary } from '../types/protocol';
import { GroupAvatar, formatShortTime } from './Avatar';

interface RoomListPaneProps {
  rooms: RoomSummary[];
  snapshots: Record<string, RoomSnapshotPayload>;
  projectNameById: Record<string, string>;
  activeRoomId: string | null;
  currentUserId: string;
  unreadByRoom: Record<string, number>;
  onSelectRoom: (roomId: string) => void;
  onUnarchiveRoom: (roomId: string) => void;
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
  projectNameById,
  activeRoomId,
  currentUserId,
  unreadByRoom,
  onSelectRoom,
  onUnarchiveRoom,
  onOpenCreateModal,
  onOpenJoinModal,
}: RoomListPaneProps) {
  const [query, setQuery] = useState('');
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [highlightedIdx, setHighlightedIdx] = useState(-1);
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
  const isArchivedExpanded = archivedOpen || Boolean(query.trim());
  const visibleRooms = useMemo(() => {
    const list: RoomSummary[] = [];
    for (const group of projectGroups) {
      if (query.trim() || !collapsedProjects[group.projectId]) {
        list.push(...group.rooms);
      }
    }
    list.push(...standaloneRooms);
    if (isArchivedExpanded) {
      list.push(...archivedRooms);
    }
    return list;
  }, [archivedRooms, collapsedProjects, isArchivedExpanded, projectGroups, query, standaloneRooms]);

  useEffect(() => {
    if (visibleRooms.length === 0) {
      setHighlightedIdx(-1);
      return;
    }
    setHighlightedIdx((prev) => {
      if (prev < 0) return -1;
      return Math.min(prev, visibleRooms.length - 1);
    });
  }, [visibleRooms.length]);

  const highlightedRoom =
    highlightedIdx >= 0 && highlightedIdx < visibleRooms.length
      ? visibleRooms[highlightedIdx]
      : null;

  useEffect(() => {
    if (!highlightedRoom) return;
    roomItemRefs.current[highlightedRoom.id]?.scrollIntoView({ block: 'nearest' });
  }, [highlightedRoom]);

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.key === 'Process') return;

    if (e.key === 'Escape') {
      if (query || highlightedIdx !== -1) {
        e.preventDefault();
        setQuery('');
        setHighlightedIdx(-1);
      }
      return;
    }

    if (visibleRooms.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightedIdx((prev) => (prev < 0 ? 0 : (prev + 1) % visibleRooms.length));
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightedIdx((prev) =>
        prev < 0
          ? visibleRooms.length - 1
          : (prev - 1 + visibleRooms.length) % visibleRooms.length,
      );
      return;
    }

    if (e.key === 'Enter') {
      const target =
        highlightedIdx >= 0 && highlightedIdx < visibleRooms.length
          ? visibleRooms[highlightedIdx]
          : query.trim()
            ? visibleRooms[0]
            : null;
      if (target) {
        e.preventDefault();
        onSelectRoom(target.id);
      }
    }
  };

  const renderRoom = (room: RoomSummary) => {
    const snap = snapshots[room.id];
    const lastMsg = snap?.messages[snap.messages.length - 1];
    const unread = unreadByRoom[room.id] ?? 0;
    const badge = stateBadge(room.state);
    const linkedProjectName = room.project_id ? projectNameById[room.project_id] ?? null : null;
    const isArchived = room.state === 'archived';
    const canRestore = isArchived && room.created_by === currentUserId;
    const isHighlighted = highlightedRoom?.id === room.id;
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
      <div key={room.id} className={`room-item-wrap${isArchived ? ' archived' : ''}`}>
        <button
          id={`room-item-${room.id}`}
          ref={(el) => {
            roomItemRefs.current[room.id] = el;
          }}
          type="button"
          className={`room-item${activeRoomId === room.id ? ' active' : ''}${isHighlighted ? ' highlighted' : ''}${isArchived ? ' archived' : ''}`}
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
              <span className="room-item-title" title={room.title}>{room.title}</span>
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
              <span className="room-item-preview">{preview}</span>
              {unread > 0 ? (
                <span className="unread-pill">{unread}</span>
              ) : (
                badge && <span className={`state-tag ${badge.cls}`}>{badge.label}</span>
              )}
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
              setHighlightedIdx(next.trim() ? 0 : -1);
            }}
            onKeyDown={handleSearchKeyDown}
            onBlur={() => setHighlightedIdx(-1)}
            placeholder="搜索群聊"
            aria-label="搜索群聊"
            aria-activedescendant={highlightedRoom ? `room-item-${highlightedRoom.id}` : undefined}
          />
        </div>
      </div>

      <div className="room-list-scroll">
        {projectGroups.map((group) => {
          const isOpen = Boolean(query.trim()) || !collapsedProjects[group.projectId];
          return (
            <div key={group.projectId} className="room-list-section">
              <button
                type="button"
                className="room-list-section-toggle"
                onClick={() =>
                  setCollapsedProjects((prev) => ({
                    ...prev,
                    [group.projectId]: !prev[group.projectId],
                  }))
                }
                aria-expanded={isOpen}
              >
                <span className="room-list-section-label">
                  <ChevronDown size={14} className={isOpen ? '' : 'collapsed'} />
                  <FolderKanban size={13} />
                  {group.name}
                </span>
                <span className="room-list-section-count">{group.rooms.length}</span>
              </button>
              {isOpen && group.rooms.map(renderRoom)}
            </div>
          );
        })}

        <div className="room-list-section">
          <div className="room-list-section-head">
            <span>{projectGroups.length > 0 ? '独立快速群' : '进行中'}</span>
            <span className="room-list-section-count">{standaloneRooms.length}</span>
          </div>
          {standaloneRooms.length > 0 ? (
            standaloneRooms.map(renderRoom)
          ) : projectGroups.length === 0 ? (
            <div className="room-list-empty">{query ? '没有匹配的群聊' : '暂无群聊'}</div>
          ) : null}
        </div>

        {archivedRooms.length > 0 && (
          <div className="room-list-section archived-section">
            <button
              type="button"
              className="room-list-section-toggle"
              onClick={() => setArchivedOpen((open) => !open)}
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
