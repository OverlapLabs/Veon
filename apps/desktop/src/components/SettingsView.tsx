import { LogOut, Moon, Sun } from 'lucide-react';
import type { ConnectionInfo, SessionAttachMode, ThemeMode } from '../types/protocol';

interface SettingsViewProps {
  connection: ConnectionInfo;
  theme: ThemeMode;
  defaultAttachMode: SessionAttachMode;
  onChangeTheme: (mode: ThemeMode) => void;
  onChangeAttachMode: (mode: SessionAttachMode) => void;
  onDisconnect: () => void;
}

export function SettingsView({
  connection,
  theme,
  defaultAttachMode,
  onChangeTheme,
  onChangeAttachMode,
  onDisconnect,
}: SettingsViewProps) {
  const ack = connection.status.state === 'connected' ? connection.status.ack : null;

  return (
    <section className="full-pane">
      <header className="full-pane-header">
        <h2>工作区设置</h2>
      </header>

      <div className="full-pane-body">
        <div className="settings-card">
          <div className="drawer-section-title" style={{ marginBottom: 12 }}>
            连接与本机身份
          </div>
          <div className="settings-row">
            <div>
              <div style={{ fontWeight: 600 }}>当前用户</div>
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                {ack ? `${ack.display_name} (${ack.user_id})` : '未认证'}
              </div>
            </div>
            <button type="button" className="btn btn-danger-soft btn-sm" onClick={onDisconnect}>
              <LogOut size={14} />
              <span>断开并切换账号</span>
            </button>
          </div>
          <div className="settings-row">
            <div>
              <div style={{ fontWeight: 600 }}>Veon Server</div>
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                {connection.server_url ?? '未连接'}
              </div>
            </div>
            <span className="state-tag speaking">{connection.status.state}</span>
          </div>
          <div className="settings-row">
            <div>
              <div style={{ fontWeight: 600 }}>持久 Device ID</div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                {connection.device_id}
              </div>
            </div>
          </div>
        </div>

        <div className="settings-card">
          <div className="drawer-section-title" style={{ marginBottom: 12 }}>
            外观与默认协作偏好
          </div>
          <div className="settings-row">
            <div>
              <div style={{ fontWeight: 600 }}>界面主题</div>
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                默认采用飞书清爽浅色，随时可切换为 Veon 官网暗黑风格
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`btn btn-sm ${theme === 'light' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => onChangeTheme('light')}
              >
                <Sun size={13} />
                <span>浅色</span>
              </button>
              <button
                type="button"
                className={`btn btn-sm ${theme === 'dark' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => onChangeTheme('dark')}
              >
                <Moon size={13} />
                <span>深色</span>
              </button>
            </div>
          </div>

          <div className="settings-row">
            <div>
              <div style={{ fontWeight: 600 }}>默认会话附着模式</div>
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                推荐使用 Fork 新会话，避免群聊修改你原编辑器里的对话主线
              </div>
            </div>
            <select
              className="select"
              style={{ width: 210 }}
              value={defaultAttachMode}
              onChange={(e) => onChangeAttachMode(e.target.value as SessionAttachMode)}
            >
              <option value="fork_new_session">Fork 新会话（推荐）</option>
              <option value="continue_in_place">原地继续</option>
            </select>
          </div>
        </div>
      </div>
    </section>
  );
}
