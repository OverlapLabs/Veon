import { Moon, Settings, Sun } from 'lucide-react';
import type { BridgeConnectionStatus, ThemeMode } from '../types/protocol';
import { Avatar } from './Avatar';

interface Props {
  displayName: string;
  connectionStatus: BridgeConnectionStatus;
  theme: ThemeMode;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
}

export function RoomAccount({ displayName, connectionStatus, theme, onOpenSettings, onToggleTheme }: Props) {
  const online = connectionStatus.state === 'connected';
  const busy = connectionStatus.state === 'reconnecting' || connectionStatus.state === 'connecting';
  const status = online ? '本地 Bridge 在线' : busy ? '正在连接' : '未连接';
  return (
    <footer className="room-account">
      <div className="account-avatar" title={status} aria-label={status}>
        <Avatar name={displayName} kind="human" size={30} round />
        <i className={`status-dot${online ? '' : busy ? ' amber' : ' offline'}`} />
      </div>
      <span className="account-name" title={displayName}>{displayName}</span>
      <button type="button" className="icon-btn" onClick={onToggleTheme}
        title={theme === 'light' ? '切换深色主题' : '切换浅色主题'} aria-label="切换主题">
        {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
      </button>
      <button type="button" className="icon-btn" onClick={onOpenSettings} title="设置" aria-label="设置">
        <Settings size={17} />
      </button>
    </footer>
  );
}
