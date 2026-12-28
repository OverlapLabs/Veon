import { projectAccess } from '../utils/projectAccess';
import type { RoomOpenState } from '../utils/roomEntry';
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowUpRight,
  Bot,
  ChevronDown,
  FolderKanban,
  Link2,
  LoaderCircle,
  MoreHorizontal,
  PanelRight,
  RotateCcw,
  Unlink,
  UserPlus,
} from 'lucide-react';
import type {
  BackgroundL0SummaryState,
  Project,
  RoomLinkReview,
  RoomSnapshotPayload,
  RoomUnlinkReview,
  StreamingTurnState,
} from '../types/protocol';
import { roomUnlinkReview } from '../utils/roomLinkReview';
import { useRoomLinkReview } from './RoomLinkDialog';
import { useDisclosure } from '../utils/useDisclosure';
import { Avatar, GroupAvatar } from './Avatar';

interface RoomHeaderProps {
  snapshot: RoomSnapshotPayload;
  displayTitle: string;
  openState: RoomOpenState;
  onRetry: () => void;
  projects: Project[];
  streaming: StreamingTurnState | null;
  l0SummariesByParticipant: Record<string, BackgroundL0SummaryState>;
  currentUserId: string;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  onOpenMembersDrawer: () => void;
  onOpenContextDrawer: () => void;
  onLinkProject: (projectId: string, expected: RoomLinkReview) => Promise<void>;
  onUnlinkProject: (projectId: string, expected: RoomUnlinkReview) => Promise<void>;
  onOpenProject: (projectId: string | null) => void;
  onInviteTeammate: () => void;
  onOpenInviteAgent: () => void;
  onArchive: () => void;
  onUnarchive: () => void;
}

const MENU_ITEMS = '[role="menuitem"]:enabled';

function useHeaderMenu() {
  const { open, toggle, close, rootRef, triggerRef } = useDisclosure();
  const id = useId();
  const startAtEnd = useRef(false);

  useLayoutEffect(() => {
    if (!open) return;
    const items = rootRef.current?.querySelectorAll<HTMLButtonElement>(MENU_ITEMS);
    items?.[startAtEnd.current ? items.length - 1 : 0]?.focus();
    startAtEnd.current = false;
  }, [open, rootRef]);

  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const { key } = event;
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!open && (key === 'ArrowUp' || key === 'ArrowDown')) {
      event.preventDefault();
      startAtEnd.current = key === 'ArrowUp';
      toggle();
      return;
    }
    if (open && key === 'Tab' && event.shiftKey && event.target !== triggerRef.current) {
      event.preventDefault();
      close();
      return;
    }
    if (!open || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(MENU_ITEMS));
    if (!items.length) return;
    const index = items.findIndex((item) => item === event.target);
    const offset = key === 'ArrowDown' ? 1 : -1;
    const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1 : (index + offset + items.length) % items.length;
    items[next].focus();
  };

  const run = (action: () => void) => {
    close();
    action();
  };
  return {
    open, close, run, id,
    root: { ref: rootRef, onKeyDown: handleKey },
    trigger: {
      ref: triggerRef, onClick: toggle,
      'aria-haspopup': 'menu' as const, 'aria-expanded': open, 'aria-controls': open ? id : undefined,
    },
  };
}

export function RoomHeader(props: RoomHeaderProps) {
  const { id, state } = props.snapshot.room;
  return <RoomHeaderContent key={`${id}:${state === 'archived'}`} {...props} />;
}

function RoomHeaderContent({
  snapshot,
  displayTitle,
  openState,
  onRetry,
  projects,
  streaming,
  l0SummariesByParticipant,
  currentUserId,
  drawerOpen,
  onToggleDrawer,
  onOpenMembersDrawer,
  onOpenContextDrawer,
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
  const summaryStates = Object.values(l0SummariesByParticipant);
  const runningSummaries = summaryStates.filter((s) => s.status === 'running');
  const failedSummaries = summaryStates.filter((s) => s.status === 'failed');
  const isArchived = room.state === 'archived';
  const isCreator = room.created_by === currentUserId;

  const projectMenu = useHeaderMenu();
  const link = useRoomLinkReview(room.id, onRetry);
  const actions = useHeaderMenu();
  const [linkingProject, setLinkingProject] = useState(false);

  const linkedProject = room.project_id
    ? projects.find((project) => project.id === room.project_id) ?? null
    : null;

  const canRelink = !room.project_id || projectAccess(linkedProject ?? undefined, currentUserId).manage;
  const choices = canRelink ? projects.filter((p) => p.id !== room.project_id && projectAccess(p, currentUserId).manage) : [];

  const changeProject = async (projectId: string | null) => {
    if (linkingProject) return;
    projectMenu.close();
    if (room.project_id === projectId) return;
    const toProject = choices.find((project) => project.id === projectId);
    if (projectId && !toProject) return;
    const expected = await link.review({ room, fromProject: linkedProject?.name, toProject });
    if (!expected) return;
    setLinkingProject(true);
    try {
      if (projectId) await onLinkProject(projectId, expected);
      else if (room.project_id) await onUnlinkProject(room.project_id, roomUnlinkReview(room));
    } finally {
      setLinkingProject(false);
    }
  };

  const visibleRoster = [...humans, ...activeAgents].slice(0, 4);

  return (
    <header className="room-header" data-tauri-drag-region>
      <GroupAvatar
        title={displayTitle}
        participants={participants}
        size={34}
        archived={isArchived}
      />

      <div className="room-header-identity" data-tauri-drag-region>
        <div className="room-header-title" data-tauri-drag-region>
          <h2 data-tauri-drag-region title={room.title}>{displayTitle}</h2>
          {room.project_id && !linkedProject && (
            <span className="room-project-trigger linked" role="note" aria-label="已关联项目，正式决策会共享"
              title="已关联项目。项目成员可查看正式决策，聊天内容仍限群内。">
              <FolderKanban size={12} /><span>已关联项目</span>
            </span>
          )}
          {(linkedProject || canRelink) && <div className="room-project-picker" {...projectMenu.root}>
            <button
              type="button"
              className={`room-project-trigger${linkedProject ? ' linked' : ''}`}
              {...projectMenu.trigger}
              disabled={linkingProject}
              aria-label={linkedProject ? `项目：${linkedProject.name}` : '关联项目'}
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
            {projectMenu.open && (
              <div className="feishu-dropdown room-project-menu" id={projectMenu.id} role="menu" aria-label="关联项目">
                {linkedProject && (
                  <>
                    <button
                      type="button"
                      className="feishu-dropdown-item"
                      role="menuitem" tabIndex={-1}
                      onClick={() => projectMenu.run(() => onOpenProject(linkedProject.id))}
                      title={`前往项目「${linkedProject.name}」`}
                    >
                      <ArrowUpRight size={14} />
                      <span className="dropdown-item-text">前往项目「{linkedProject.name}」</span>
                    </button>
                  </>
                )}
                {!!choices.length && <div className="dropdown-section-label">关联已有项目</div>}
                {!choices.length && !linkedProject ? (
                  <button
                    type="button"
                    className="feishu-dropdown-item"
                    role="menuitem" tabIndex={-1}
                    onClick={() => projectMenu.run(() => onOpenProject(null))}
                  >
                    <FolderKanban size={14} />
                    <span>前往项目工作区</span>
                  </button>
                ) : (
                  choices.map((project) => {
                    return (
                      <button
                        key={project.id}
                        type="button"
                        className="feishu-dropdown-item"
                        role="menuitem" tabIndex={-1}
                        title={project.name}
                        onClick={() => void changeProject(project.id)}
                      >
                        <FolderKanban size={14} />
                        <span className="dropdown-item-text">{project.name}</span>
                      </button>
                    );
                  })
                )}
                {room.project_id && canRelink && (
                  <>
                    <div className="dropdown-divider" role="separator" />
                    <button
                      type="button"
                      className="feishu-dropdown-item danger"
                      role="menuitem" tabIndex={-1}
                      onClick={() => void changeProject(null)}
                    >
                      <Unlink size={14} />
                      <span>取消关联项目</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>}
        </div>
        <div className="room-header-sub" data-tauri-drag-region>
          <i className={`status-dot${!isArchived && (streaming || liveAgents.length) ? '' : ' offline'}`} />
          {openState === 'unavailable' || openState === 'subscription_failed' ? (
            <button className="room-sync-retry" type="button" onClick={onRetry}>
              {openState === 'unavailable' ? '刷新失败' : '实时同步中断'} · 重试
            </button>
          ) : !isArchived && streaming ? (
            <span className="room-turn-status" data-tauri-drag-region>
              发言中 {streaming.round_index}/{streaming.round_limit} · 只读
            </span>
          ) : isArchived ? (
            <span data-tauri-drag-region>已归档</span>
          ) : (
            <span data-tauri-drag-region title={`${activeAgents.length} 个 Agent，${liveAgents.length} 个在线`}>
              {humans.length} 人{activeAgents.length > 0 ? ` · ${activeAgents.length} 个 Agent` : ''}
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
        {runningSummaries.length > 0 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onOpenContextDrawer}
            title="点击查看后台 L0 总结进度"
            style={{ color: 'var(--accent-primary)' }}
          >
            <LoaderCircle size={13} className="spin" />
            <span>后台总结 L0 ({runningSummaries.length})</span>
          </button>
        )}
        {runningSummaries.length === 0 && failedSummaries.length > 0 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onOpenContextDrawer}
            title="部分 Agent 后台 L0 总结失败，点击前往上下文栏重试"
            style={{ color: 'var(--status-amber-text)' }}
          >
            <AlertTriangle size={13} />
            <span>L0 总结失败 ({failedSummaries.length})</span>
          </button>
        )}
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
          <button type="button" className="btn btn-primary btn-sm"
            onClick={onOpenInviteAgent} title="接入 Agent" aria-label="接入 Agent">
            <Bot size={15} />
            <span>接入 Agent</span>
          </button>
        )}
        <button
          type="button"
          className={`icon-btn${drawerOpen ? ' active' : ''}`}
          onClick={onToggleDrawer}
          title={drawerOpen ? '收起群信息' : '查看群信息'}
          aria-label={drawerOpen ? '收起群信息' : '查看群信息'}
          aria-expanded={drawerOpen}
        >
          <PanelRight size={17} />
        </button>
        {!isArchived && (
          <div className="room-actions-menu" {...actions.root}>
            <button type="button" className={`icon-btn${actions.open ? ' active' : ''}`}
              {...actions.trigger} title="更多群聊操作" aria-label="更多群聊操作">
              <MoreHorizontal size={18} />
            </button>
            {actions.open && (
              <div className="feishu-dropdown" id={actions.id} role="menu" aria-label="更多群聊操作">
                <button type="button" className="feishu-dropdown-item" role="menuitem" tabIndex={-1}
                  onClick={() => actions.run(onInviteTeammate)} title="生成并复制邀请码">
                  <UserPlus size={15} /> 复制邀请码
                </button>
                {isCreator && (
                  <>
                    <div className="dropdown-divider" role="separator" />
                    <button type="button" className="feishu-dropdown-item" role="menuitem" tabIndex={-1}
                      onClick={() => actions.run(onArchive)}>
                      <Archive size={15} /> 归档群聊
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      {link.dialog}
    </header>
  );
}
