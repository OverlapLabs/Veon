import { LogOut, Moon, RefreshCw, Sun } from 'lucide-react';
import type {
  ConnectionInfo,
  DiscoveredSession,
  SessionAttachMode,
  ThemeMode,
} from '../types/protocol';
import { groupSessionsByAgentAndProject } from '../utils/sessionTree';
import { Avatar } from './Avatar';

interface SettingsViewProps {
  connection: ConnectionInfo;
  localSessions: DiscoveredSession[];
  discovering: boolean;
  theme: ThemeMode;
  defaultAttachMode: SessionAttachMode;
  onRefreshSessions: () => void;
  onChangeTheme: (mode: ThemeMode) => void;
  onChangeAttachMode: (mode: SessionAttachMode) => void;
  onDisconnect: () => void;
}

export function SettingsView({
  connection,
  localSessions,
  discovering,
  theme,
  defaultAttachMode,
  onRefreshSessions,
  onChangeTheme,
  onChangeAttachMode,
  onDisconnect,
}: SettingsViewProps) {
  const ack = connection.status.state === 'connected' ? connection.status.ack : null;
  const agentGroups = groupSessionsByAgentAndProject(localSessions);

  return (
    <section className="full-pane">
      <header className="full-pane-header">
        <h2>设置</h2>
      </header>

      <div className="full-pane-body">
        <div className="settings-card">
          <div className="drawer-section-title" style={{ marginBottom: 10 }}>
            账号与连接
          </div>
          <div className="settings-row">
            <div>
              <div style={{ fontWeight: 600 }}>{ack?.display_name ?? '未认证'}</div>
              <div
                style={{
                  fontSize: 12,
                  color: 'var(--text-muted)',
                  fontFamily: 'var(--font-mono)',
                }}
              >
                {connection.server_url ?? '未连接'}
              </div>
            </div>
            <button type="button" className="btn btn-danger-soft btn-sm" onClick={onDisconnect}>
              <LogOut size={14} />
              <span>切换账号</span>
            </button>
          </div>
          <div className="settings-row">
            <div style={{ fontWeight: 550 }}>设备 ID</div>
            <div
              style={{
                fontSize: 12,
                color: 'var(--text-muted)',
                fontFamily: 'var(--font-mono)',
              }}
            >
              {connection.device_id}
            </div>
          </div>
        </div>

        <div className="settings-card">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: 10,
            }}
          >
            <div className="drawer-section-title" style={{ marginBottom: 0 }}>
              本地 Agent
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onRefreshSessions}
              disabled={discovering}
            >
              <RefreshCw size={12} className={discovering ? 'spin' : undefined} />
              <span>刷新</span>
            </button>
          </div>
          {agentGroups.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>暂无</div>
          ) : (
            agentGroups.map((group) => (
              <div key={group.adapterKind} className="settings-row">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <Avatar
                    name={group.label}
                    kind="agent"
                    adapterKind={group.adapterKind}
                    size={26}
                    round
                  />
                  <span style={{ fontWeight: 550 }}>{group.label}</span>
                </div>
                <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  {group.projects.length} 项目 · {group.totalCount} 对话
                </span>
              </div>
            ))
          )}
        </div>

        <div className="settings-card">
          <div className="drawer-section-title" style={{ marginBottom: 10 }}>
            通用
          </div>
          <div className="settings-row">
            <div style={{ fontWeight: 550 }}>外观</div>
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
            <div style={{ fontWeight: 550 }}>默认会话模式</div>
            <select
              className="select"
              style={{ width: 180 }}
              value={defaultAttachMode}
              onChange={(e) => onChangeAttachMode(e.target.value as SessionAttachMode)}
            >
              <option value="fork_new_session">Fork 新会话</option>
              <option value="continue_in_place">原地继续</option>
            </select>
          </div>
        </div>
      </div>
    </section>
  );
}
