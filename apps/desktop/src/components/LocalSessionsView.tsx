import { AlertTriangle, Folder, GitBranch, Plus, RefreshCw } from 'lucide-react';
import type { DiscoveredSession } from '../types/protocol';
import { isTauriRuntime } from '../api/veonClient';
import { Avatar, adapterLabel, formatShortTime } from './Avatar';

interface LocalSessionsViewProps {
  sessions: DiscoveredSession[];
  discovering: boolean;
  hasActiveRoom: boolean;
  onRefresh: () => void;
  onAttachSession: (session: DiscoveredSession) => void;
}

export function LocalSessionsView({
  sessions,
  discovering,
  hasActiveRoom,
  onRefresh,
  onAttachSession,
}: LocalSessionsViewProps) {
  return (
    <section className="full-pane">
      <header className="full-pane-header">
        <div>
          <h2>本地 AI 会话发现</h2>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={onRefresh}
          disabled={discovering}
        >
          <RefreshCw size={14} />
          <span>{discovering ? '扫描中...' : '重新扫描'}</span>
        </button>
      </header>

      <div className="full-pane-body">
        {!isTauriRuntime() ? (
          <div className="empty-state">
            <h3>当前为浏览器预览模式</h3>
            <p style={{ margin: 0, maxWidth: 460, fontSize: 13 }}>
              通过 <code>npm run tauri dev</code> 启动 Tauri 桌面端后，内嵌的{' '}
              <code>veon-bridge</code> 会自动以只读模式扫描本机的 Antigravity、Codex 和 Claude Code 会话。
            </p>
          </div>
        ) : sessions.length === 0 ? (
          <div className="empty-state">
            <h3>暂未发现本地活跃会话</h3>
            <p style={{ margin: 0, maxWidth: 460, fontSize: 13 }}>
              请确认本机已在 Antigravity、Codex 或 Claude Code 中开启过对话，然后点击右上角「重新扫描」。
            </p>
          </div>
        ) : (
          <div className="session-grid">
            {sessions.map((s) => (
              <div key={`${s.adapter_kind}:${s.session_id}`} className="session-card">
                <div className="session-card-head">
                  <Avatar
                    name={adapterLabel(s.adapter_kind)}
                    kind="agent"
                    adapterKind={s.adapter_kind}
                    size={34}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="session-card-title" title={s.title}>
                      {s.title || s.session_id}
                    </div>
                    <div className="session-meta">
                      <span>{adapterLabel(s.adapter_kind)}</span>
                      <span>·</span>
                      <span>{s.surface.toUpperCase()}</span>
                      <span>·</span>
                      <span>{formatShortTime(s.updated_at)}</span>
                    </div>
                  </div>
                </div>

                <p
                  style={{
                    margin: 0,
                    fontSize: 12.5,
                    color: 'var(--text-secondary)',
                    display: '-webkit-box',
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: 'vertical',
                    overflow: 'hidden',
                  }}
                >
                  {s.preview || '（无预览文本）'}
                </p>

                <div className="session-meta">
                  {s.workspace_path && (
                    <span className="meta-chip" title={s.workspace_path}>
                      <Folder size={10} style={{ marginRight: 4, verticalAlign: 'middle' }} />
                      {s.workspace_path.split('/').slice(-2).join('/')}
                    </span>
                  )}
                  {s.git_branch && (
                    <span className="meta-chip">
                      <GitBranch size={10} style={{ marginRight: 4, verticalAlign: 'middle' }} />
                      {s.git_branch}
                    </span>
                  )}
                  <span className="meta-chip">
                    推荐：{s.recommended_attach_mode === 'fork_new_session' ? 'Fork' : 'Continue'}
                  </span>
                </div>

                {s.active_writer_detected && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 12,
                      color: 'var(--status-amber-text)',
                    }}
                  >
                    <AlertTriangle size={13} />
                    <span>检测到原窗口正在写入，建议使用 Fork 新会话模式</span>
                  </div>
                )}

                <div style={{ marginTop: 'auto', paddingTop: 6, display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!hasActiveRoom}
                    title={hasActiveRoom ? '将此会话接入当前选中的群聊' : '请先在群聊页选择一个群'}
                    onClick={() => onAttachSession(s)}
                  >
                    <Plus size={14} />
                    <span>接入当前群聊</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
