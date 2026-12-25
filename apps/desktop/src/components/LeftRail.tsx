import { Cpu, MessageSquare, Moon, Settings, Sun } from 'lucide-react';
import type { BridgeConnectionStatus, NavSection, ThemeMode } from '../types/protocol';
import { Avatar } from './Avatar';

interface LeftRailProps {
  displayName: string;
  connectionStatus: BridgeConnectionStatus;
  section: NavSection;
  totalUnread: number;
  localSessionCount: number;
  theme: ThemeMode;
  onSelectSection: (section: NavSection) => void;
  onToggleTheme: () => void;
}

export function LeftRail({
  displayName,
  connectionStatus,
  section,
  totalUnread,
  localSessionCount,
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
      ? `${displayName} · 已连接`
      : connectionStatus.state === 'reconnecting'
        ? `重连中：${connectionStatus.error}`
        : '未连接';

  return (
    <aside className="left-rail" aria-label="主导航">
      <div className="rail-avatar-wrap" title={statusTitle}>
        <Avatar name={displayName} kind="human" size={36} round />
        <i className={`status-dot ${dotClass}`} />
      </div>

      <nav className="rail-nav">
        <button
          type="button"
          className={`rail-btn${section === 'chats' ? ' active' : ''}`}
          onClick={() => onSelectSection('chats')}
          title="群聊"
          aria-label="群聊"
        >
          <MessageSquare size={20} />
          {totalUnread > 0 && <span className="rail-badge">{totalUnread > 99 ? '99+' : totalUnread}</span>}
        </button>

        <button
          type="button"
          className={`rail-btn${section === 'sessions' ? ' active' : ''}`}
          onClick={() => onSelectSection('sessions')}
          title={`本地会话 (${localSessionCount})`}
          aria-label="本地会话"
        >
          <Cpu size={20} />
        </button>

        <button
          type="button"
          className={`rail-btn${section === 'settings' ? ' active' : ''}`}
          onClick={() => onSelectSection('settings')}
          title="工作区设置"
          aria-label="工作区设置"
        >
          <Settings size={20} />
        </button>
      </nav>

      <div className="rail-bottom">
        <button
          type="button"
          className="rail-btn"
          onClick={onToggleTheme}
          title={theme === 'light' ? '切换深色主题' : '切换飞书浅色主题'}
          aria-label="切换主题"
        >
          {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
        </button>
      </div>
    </aside>
  );
}
