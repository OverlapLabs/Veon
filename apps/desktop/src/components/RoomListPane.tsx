import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  Archive,
  ChevronDown,
  FolderKanban,
  MessageSquarePlus,
  PhoneCall,
  Plus,
  RotateCcw,
  Search,
  UserPlus,
  X,
} from 'lucide-react';
import type { RoomInvitation, RoomSnapshotPayload, RoomState, RoomSummary } from '../types/protocol';
import veonLogo from '../assets/veon.svg';
import { GroupAvatar, formatShortTime } from './Avatar';
import { RoomHistoryResults } from './RoomHistoryResults';
import { computeRoomAttention, attentionSummary } from '../utils/attention';
import { unreadMentionsMe } from '../utils/round';
import { groupedRoomTitle, nextRoomId, type RoomListState } from '../utils/roomList';
import type { UnreadByRoom } from '../utils/unread';

interface RoomListPaneProps {
  account: ReactNode;
  invitations: ReactNode;
  outgoing: RoomInvitation[];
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
  onOpenHistory: (snapshot: RoomSnapshotPayload, messageId: string) => void;
  onUnarchiveRoom: (roomId: string) => void;
  onOpenCallModal: () => void;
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
  account,
  invitations,
  outgoing,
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
  onOpenHistory,
  onUnarchiveRoom,
  onOpenCallModal,
  onOpenCreateModal,
  onOpenJoinModal,
}: RoomListPaneProps) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<'群聊' | '聊天记录' | '结论'>('群聊');
  const [composing, setComposing] = useState(false);
  const searchBox = useRef<HTMLInputElement>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ archived: true });
  const [searchCollapsed, setSearchCollapsed] = useState<Record<string, boolean>>({});
  const searching = !!query.trim();
  const historyMode = searching && scope !== '群聊';
  function resetSearch() {
    setQuery('');
    setScope('群聊');
    firstMatch.current = false;
    setHighlightedId(null);
    searchBox.current?.focus();
  }
  const folded = searching ? searchCollapsed : collapsed;
  function toggleGroup(key: string) {
    const update = searching ? setSearchCollapsed : setCollapsed;
    update((prev) => ({ ...prev, [key]: !prev[key] }));
  }
  function selectRoom(room: RoomSummary) {
    if (searching && room.state === 'archived') setCollapsed((prev) => ({ ...prev, archived: false }));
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
  const archivedRooms = useMemo(
    () => filtered.filter((room) => room.state === 'archived'),
    [filtered],
  );
  const isArchivedExpanded = !folded.archived;
  const visibleRooms = useMemo(
    () => isArchivedExpanded ? [...activeRooms, ...archivedRooms] : activeRooms,
    [activeRooms, archivedRooms, isArchivedExpanded],
  );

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
        resetSearch();
      }
      return;
    }

    if (historyMode) {
      const result = document.getElementById(resultsId)?.querySelector<HTMLButtonElement>('.room-history-hit');
      if (e.key === 'ArrowDown') { e.preventDefault(); result?.focus(); }
      if (e.key === 'Enter') { e.preventDefault(); result?.click(); }
      return;
    }
    if (visibleRooms.length === 0) {
      if (searching && e.key === 'Enter') setScope('聊天记录');
      return;
    }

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

    const waiting = outgoing.filter(i => i.room_id === room.id).length;
    const memberSummary = waiting ? (humanCount > 1 ? humanCount + ' 人 · ' : '') + '等回复 · ' + waiting + ' 人'
      : snap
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
            {linkedProjectName && (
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
          <img src={veonLogo} alt="" width={28} data-tauri-drag-region />
          <span className="room-list-heading" data-tauri-drag-region>Veon</span>
        </div>
        <div className="room-list-header-actions">
          <button
            type="button"
            className="icon-btn"
            onClick={onOpenCallModal}
            title="呼叫队友"
            aria-label="呼叫队友"
          >
            <PhoneCall size={16} />
          </button>
          <div className="plus-menu-wrap" ref={menuRef}>
            <button
              type="button"
              className={`icon-btn plus-trigger${menuOpen ? ' active' : ''}`}
              onClick={() => setMenuOpen((v) => !v)}
              title="呼叫、创建或加入群聊"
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
                    onOpenCallModal();
                  }}
                >
                  <PhoneCall size={15} />
                  <span>呼叫队友</span>
                </button>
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
      </div>

      <div className="room-list-search">
        <div className="search-box feishu-search">
          <Search size={14} />
          <input
            ref={searchBox}
            value={query}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onChange={(e) => {
              const next = e.target.value;
              if (!next.trim()) setScope('群聊');
              setQuery(next);
              setSearchCollapsed({});
              firstMatch.current = !!next.trim();
              setHighlightedId(null);
            }}
            onKeyDown={handleSearchKeyDown}
            onFocus={() => { if (query.trim()) setHighlightedId(visibleRooms[0]?.id ?? null); }}
            onBlur={() => { firstMatch.current = false; setHighlightedId(null); }}
            placeholder="搜索群聊、消息或结论"
            aria-label="搜索群聊"
            aria-controls={resultsId}
            aria-activedescendant={!historyMode && highlightedRoom ? `room-item-${highlightedRoom.id}` : undefined}
          />
          {query && <button type="button" className="icon-btn" title="清空搜索 (Esc)" aria-label="清空搜索"
            onClick={resetSearch}><X size={14} /></button>}
        </div>
        {searching && <div className="room-search-scope" role="group" aria-label="搜索范围">
          {(['群聊', '聊天记录', '结论'] as const).map((value) => (
            <button key={value} type="button" className={`tab-pill${scope === value ? ' active' : ''}`}
              aria-pressed={scope === value} onClick={() => setScope(value)}>{value}</button>
          ))}
        </div>}
      </div>

      {activeRoomId && listState === 'error' && (
        <div className="room-list-retry" role="alert">
          群聊列表刷新失败
          <button type="button" className="btn btn-ghost btn-sm" aria-label="重试加载群聊" onClick={onReload}>
            重试
          </button>
        </div>
      )}
      {invitations}
      <div className="room-list-scroll" id={resultsId} aria-busy={listState === 'loading'}
        onKeyDown={(e) => {
          if (!historyMode || e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') resetSearch();
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          const hits = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.room-history-hit')];
          const current = hits.indexOf(e.target as HTMLButtonElement);
          if (current < 0) return;
          e.preventDefault();
          (hits[current + (e.key === 'ArrowDown' ? 1 : -1)] ?? searchBox.current)?.focus();
        }}>
        {historyMode ? !composing && (
          <RoomHistoryResults key={JSON.stringify([currentUserId, scope, query.trim()])}
            query={query.trim()} rooms={rooms} activeRoomId={activeRoomId} decisionsOnly={scope === '结论'}
            onOpen={(snapshot, id) => {
              if (snapshot.room.state === 'archived') setCollapsed((old) => ({ ...old, archived: false }));
              onOpenHistory(snapshot, id);
            }} />
        ) : <>
          {activeRoomId && listState === 'loading' && !filtered.length && (
            <div className="room-list-empty" role="status">正在加载群聊…</div>
          )}
          {(activeRooms.length > 0 || (!filtered.length && listState === 'ready')) && <div className="room-list-section">
            <div className="room-list-section-head">
              <span>进行中</span>
              <span className="room-list-section-count">{activeRooms.length}</span>
            </div>
            {activeRooms.length > 0 ? activeRooms.map(renderRoom) : (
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
        </>}
      </div>
      {account}
    </section>
  );
}
