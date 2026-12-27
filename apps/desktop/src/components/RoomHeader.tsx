import { useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  FolderKanban,
  Link2,
  PanelRight,
  RotateCcw,
  Unlink,
  UserPlus,
} from 'lucide-react';
import type { Project, RoomSnapshotPayload, StreamingTurnState } from '../types/protocol';
import { Avatar, GroupAvatar } from './Avatar';

interface RoomHeaderProps {
  snapshot: RoomSnapshotPayload;
  projects: Project[];
  streaming: StreamingTurnState | null;
  currentUserId: string;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  onOpenMembersDrawer: () => void;
  onLinkProject: (projectId: string) => Promise<void>;
  onUnlinkProject: (projectId: string) => Promise<void>;
  onOpenProject: (projectId: string | null) => void;
  onInviteTeammate: () => void;
  onOpenInviteAgent: () => void;
  onArchive: () => void;
  onUnarchive: () => void;
}

export function RoomHeader({
  snapshot,
  projects,
  streaming,
  currentUserId,
  drawerOpen,
  onToggleDrawer,
  onOpenMembersDrawer,
  onLinkProject,
  onUnlinkProject,
  onOpenProject,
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

  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [linkingProject, setLinkingProject] = useState(false);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);

  const linkedProject = room.project_id
    ? projects.find((project) => project.id === room.project_id) ?? null
    : null;

  useEffect(() => {
    setProjectMenuOpen(false);
  }, [room.id]);

  useEffect(() => {
    if (!projectMenuOpen) return;
    const onDocClick = (event: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(event.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setProjectMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [projectMenuOpen]);

  const handleSelectProject = async (projectId: string) => {
    if (linkingProject) return;
    if (room.project_id === projectId) {
      setProjectMenuOpen(false);
      return;
    }
    setLinkingProject(true);
    try {
      await onLinkProject(projectId);
      setProjectMenuOpen(false);
    } finally {
      setLinkingProject(false);
    }
  };

  const handleUnlinkProject = async () => {
    if (!room.project_id || linkingProject) return;
    setLinkingProject(true);
    try {
      await onUnlinkProject(room.project_id);
      setProjectMenuOpen(false);
    } finally {
      setLinkingProject(false);
    }
  };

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
          <div className="room-project-picker" ref={projectMenuRef}>
            <button
              type="button"
              className={`room-project-trigger${linkedProject ? ' linked' : ''}`}
              onClick={() => setProjectMenuOpen((open) => !open)}
              aria-expanded={projectMenuOpen}
              aria-label={linkedProject ? `项目：${linkedProject.name}` : '关联项目'}
              aria-haspopup="menu"
              title={
                linkedProject
                  ? `已关联项目「${linkedProject.name}」，点击切换或进入项目`
                  : '将当前群聊关联到已有项目'
              }
            >
              {linkedProject ? <FolderKanban size={12} /> : <Link2 size={12} />}
              <span>{linkedProject ? linkedProject.name : '关联项目'}</span>
              <ChevronDown size={11} />
            </button>
            {projectMenuOpen && (
              <div className="feishu-dropdown room-project-menu" role="menu">
                {linkedProject && (
                  <>
                    <button
                      type="button"
                      className="feishu-dropdown-item"
                      role="menuitem"
                      onClick={() => {
                        setProjectMenuOpen(false);
                        onOpenProject(linkedProject.id);
                      }}
                    >
                      <ArrowUpRight size={14} />
                      <span>前往项目「{linkedProject.name}」</span>
                    </button>
                    <div className="dropdown-divider" />
                  </>
                )}
                <div className="dropdown-section-label">关联已有项目</div>
                {projects.length === 0 ? (
                  <button
                    type="button"
                    className="feishu-dropdown-item"
                    role="menuitem"
                    onClick={() => {
                      setProjectMenuOpen(false);
                      onOpenProject(null);
                    }}
                  >
                    <FolderKanban size={14} />
                    <span>暂无项目，前往创建</span>
                  </button>
                ) : (
                  projects.map((project) => {
                    const isCurrent = room.project_id === project.id;
                    return (
                      <button
                        key={project.id}
                        type="button"
                        className={`feishu-dropdown-item${isCurrent ? ' active' : ''}`}
                        role="menuitem"
                        disabled={linkingProject}
                        onClick={() => void handleSelectProject(project.id)}
                      >
                        <FolderKanban size={14} />
                        <span className="dropdown-item-text">{project.name}</span>
                        {isCurrent && <Check size={13} className="dropdown-check" />}
                      </button>
                    );
                  })
                )}
                {room.project_id && (
                  <>
                    <div className="dropdown-divider" />
                    <button
                      type="button"
                      className="feishu-dropdown-item danger"
                      role="menuitem"
                      disabled={linkingProject}
                      onClick={() => void handleUnlinkProject()}
                    >
                      <Unlink size={14} />
                      <span>取消关联项目</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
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
