import { FolderKanban, MessageSquare, Moon, Settings, Sun } from 'lucide-react';
import type { BridgeConnectionStatus, NavSection, ThemeMode } from '../types/protocol';
import veonLogo from '../assets/veon.svg';
import { Avatar } from './Avatar';

interface LeftRailProps {
  displayName: string;
  connectionStatus: BridgeConnectionStatus;
  section: NavSection;
  totalUnread: number;
  theme: ThemeMode;
  onSelectSection: (section: NavSection) => void;
  onToggleTheme: () => void;
}

export function LeftRail({
  displayName,
  connectionStatus,
  section,
  totalUnread,
  theme,
  onSelectSection,
  onToggleTheme,
}: LeftRailProps) {
  const dotClass =
    connectionStatus.state === 'connected'
      ? ''
      : connectionStatus.state === 'reconnecting' || connectionStatus.state === 'connecting'
        ? 'amber'
        : 'offline';

  const statusTitle =
    connectionStatus.state === 'connected'
      ? `${displayName} · 本地 Bridge 在线`
      : connectionStatus.state === 'reconnecting'
        ? `重连中：${connectionStatus.error}`
        : '未连接';

  return (
    <aside className="left-rail" aria-label="主导航" data-tauri-drag-region>
      <div className="rail-brand" title="Veon">
        <img src={veonLogo} alt="Veon" />
      </div>
      <div className="rail-avatar-wrap" title={statusTitle}>
        <Avatar name={displayName} kind="human" size={36} round />
        <i className={`status-dot ${dotClass}`} />
      </div>

      <nav className="rail-nav">
        <button
          type="button"
          className={`rail-btn${section === 'projects' ? ' active' : ''}`}
          onClick={() => onSelectSection('projects')}
          title="项目路线图"
          aria-label="项目"
        >
          <FolderKanban size={20} strokeWidth={section === 'projects' ? 2.1 : 1.75} />
          <span className="rail-label">项目</span>
        </button>

        <button
          type="button"
          className={`rail-btn${section === 'chats' ? ' active' : ''}`}
          onClick={() => onSelectSection('chats')}
          title="群聊工作区"
          aria-label="群聊"
          aria-description={totalUnread ? `${section === 'chats' ? '其他群聊有' : ''}${totalUnread} 条未读消息` : undefined}
        >
          <MessageSquare size={20} strokeWidth={section === 'chats' ? 2.1 : 1.75} />
          <span className="rail-label">群聊</span>
          {totalUnread > 0 && (
            <span className="rail-badge">{totalUnread > 99 ? '99+' : totalUnread}</span>
          )}
        </button>

        <button
          type="button"
          className={`rail-btn${section === 'settings' ? ' active' : ''}`}
          onClick={() => onSelectSection('settings')}
          title="工作区设置"
          aria-label="设置"
        >
          <Settings size={20} strokeWidth={section === 'settings' ? 2.1 : 1.75} />
          <span className="rail-label">设置</span>
        </button>
      </nav>

      <div className="rail-bottom">
        <button
          type="button"
          className="rail-btn rail-theme-btn"
          onClick={onToggleTheme}
          title={theme === 'light' ? '切换深色主题' : '切换浅色主题'}
          aria-label="切换主题"
        >
          {theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}
        </button>
      </div>
    </aside>
  );
}
