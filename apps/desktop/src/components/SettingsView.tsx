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
        <h2>工作区与本地 Bridge 设置</h2>
      </header>

      <div className="full-pane-body">
        <div className="settings-card">
          <div className="drawer-section-title" style={{ marginBottom: 12 }}>
            连接与本机身份
          </div>
          <div className="settings-row">
            <div>
              <div style={{ fontWeight: 600 }}>当前账号</div>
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
              <div
                style={{
                  fontSize: 12.5,
                  color: 'var(--text-muted)',
                  fontFamily: 'var(--font-mono)',
                }}
              >
                {connection.server_url ?? '未连接'}
              </div>
            </div>
            <span className="state-tag speaking">{connection.status.state}</span>
          </div>
          <div className="settings-row">
            <div>
              <div style={{ fontWeight: 600 }}>持久 Device ID</div>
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
        </div>

        <div className="settings-card">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: 12,
            }}
          >
            <div className="drawer-section-title" style={{ marginBottom: 0 }}>
              本机已连接的 Agent 索引（按需邀入群聊，不自动上传）
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onRefreshSessions}
              disabled={discovering}
            >
              <RefreshCw size={12} className={discovering ? 'spin' : undefined} />
              <span>刷新</span>
            </button>
          </div>
          {agentGroups.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              暂未扫描到本机 Agent 会话（仅在 Tauri 桌面端自动扫描 Antigravity / Codex / Claude Code）。
            </div>
          ) : (
            agentGroups.map((group) => (
              <div key={group.adapterKind} className="settings-row">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <Avatar
                    name={group.label}
                    kind="agent"
                    adapterKind={group.adapterKind}
                    size={28}
                    round
                  />
                  <div>
                    <div style={{ fontWeight: 600 }}>{group.label}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {group.projects.length} 个项目 · {group.totalCount} 个可邀请对话
                    </div>
                  </div>
                </div>
                <span className="role-tag">只读就绪</span>
              </div>
            ))
          )}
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
