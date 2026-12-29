import { Bot, Cable, Check, ChevronRight, LogOut, Moon, Palette, Plug, RefreshCw, ShieldCheck, Sun } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type {
  AdapterCliStatus,
  AdapterKind,
  ConnectionInfo,
  DiscoveredSession,
  McpClientRegistrationStatus,
  SessionAttachMode,
  ThemeMode,
} from '../types/protocol';
import { groupSessionsByAgentAndWorkspace } from '../utils/sessionTree';
import { AdapterCliConfigBox } from './AdapterCliConfigBox';
import { Avatar, adapterLabel } from './Avatar';

interface SettingsViewProps {
  connection: ConnectionInfo;
  localSessions: DiscoveredSession[];
  cliStatuses: AdapterCliStatus[];
  discovering: boolean;
  theme: ThemeMode;
  defaultAttachMode: SessionAttachMode;
  onRefreshSessions: () => void;
  onConfigureCliPath: (
    adapterKind: AdapterKind,
    binaryPath: string | null,
  ) => Promise<AdapterCliStatus>;
  onChangeTheme: (mode: ThemeMode) => void;
  onChangeAttachMode: (mode: SessionAttachMode) => void;
  onDisconnect: () => void;
}

type SettingsPanel = 'connection' | 'agents' | 'appearance';

export function SettingsView({
  connection,
  localSessions,
  cliStatuses,
  discovering,
  theme,
  defaultAttachMode,
  onRefreshSessions,
  onConfigureCliPath,
  onChangeTheme,
  onChangeAttachMode,
  onDisconnect,
}: SettingsViewProps) {
  const [activePanel, setActivePanel] = useState<SettingsPanel>('connection');
  const [mcpStatuses, setMcpStatuses] = useState<McpClientRegistrationStatus[]>([]);
  const [mcpBusy, setMcpBusy] = useState('');
  const [mcpError, setMcpError] = useState('');

  useEffect(() => {
    if (activePanel !== 'agents' || !isTauriRuntime()) return;
    let active = true;
    void veonClient
      .getMcpRegistrationStatuses()
      .then((list) => {
        if (active) setMcpStatuses(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activePanel]);

  async function registerMcp(client: string) {
    if (mcpBusy) return;
    setMcpBusy(client);
    setMcpError('');
    try {
      const updated = await veonClient.registerMcpClientConfig(client);
      setMcpStatuses((prev) => prev.map((item) => (item.client === client ? updated : item)));
    } catch (err) {
      setMcpError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusy('');
    }
  }
  const ack = connection.status.state === 'connected' ? connection.status.ack : null;
  const agentGroups = useMemo(() => groupSessionsByAgentAndWorkspace(localSessions), [localSessions]);
  const attachableCount = agentGroups.reduce((sum, g) => sum + g.totalCount, 0);
  const filteredInternalCount = Math.max(0, localSessions.length - attachableCount);
  const groupByAdapter = new Map(agentGroups.map((g) => [g.adapterKind, g]));
  const orderedAdapters: AdapterKind[] =
    cliStatuses.length > 0
      ? cliStatuses.map((s) => s.adapter_kind)
      : agentGroups.map((g) => g.adapterKind);

  return (
    <section className="full-pane settings-pane">
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置导航">
          <div className="settings-nav-heading">设置</div>
          <button
            type="button"
            className={`settings-nav-item${activePanel === 'connection' ? ' active' : ''}`}
            onClick={() => setActivePanel('connection')}
            aria-current={activePanel === 'connection' ? 'page' : undefined}
          >
            <Cable size={16} />
            <span>
              <strong>连接与账号</strong>
              <small>服务端、设备与登录</small>
            </span>
            <ChevronRight size={14} className="settings-nav-arrow" />
          </button>
          <button
            type="button"
            className={`settings-nav-item${activePanel === 'agents' ? ' active' : ''}`}
            onClick={() => setActivePanel('agents')}
            aria-current={activePanel === 'agents' ? 'page' : undefined}
          >
            <Bot size={16} />
            <span>
              <strong>本地 Agent</strong>
              <small>{attachableCount > 0 ? `${attachableCount} 个本地会话` : '发现本地会话'}</small>
            </span>
            <ChevronRight size={14} className="settings-nav-arrow" />
          </button>
          <button
            type="button"
            className={`settings-nav-item${activePanel === 'appearance' ? ' active' : ''}`}
            onClick={() => setActivePanel('appearance')}
            aria-current={activePanel === 'appearance' ? 'page' : undefined}
          >
            <Palette size={16} />
            <span>
              <strong>外观与行为</strong>
              <small>主题与会话默认值</small>
            </span>
            <ChevronRight size={14} className="settings-nav-arrow" />
          </button>

          <div className="settings-nav-footnote">
            <ShieldCheck size={14} />
            <span>本地会话和源代码仍保留在你的设备上。</span>
          </div>
        </nav>

        <div className="full-pane-body settings-content">
          {activePanel === 'connection' && (
            <div className="settings-panel">
              <div className="settings-panel-heading">
                <div>
                  <span className="panel-kicker">连接</span>
                  <h3>连接与账号</h3>
                  <p>管理当前工作区使用的 Veon 服务端和设备。</p>
                </div>
                <span className="settings-status-dot">
                  <i className={`status-dot${connection.connected ? '' : ' offline'}`} />
                  {connection.connected ? '已连接' : '未连接'}
                </span>
              </div>

              <div className="settings-card">
                <div className="settings-row">
                  <div>
                    <div className="settings-value">{ack?.display_name ?? '未认证'}</div>
                    <div className="settings-meta">当前账号</div>
                  </div>
                  <button type="button" className="btn btn-danger-soft btn-sm" onClick={onDisconnect}>
                    <LogOut size={14} />
                    <span>切换账号</span>
                  </button>
                </div>
                <div className="settings-row">
                  <div>
                    <div className="settings-label">服务端</div>
                    <div className="settings-meta mono">{connection.server_url ?? '未连接'}</div>
                  </div>
                </div>
                <div className="settings-row">
                  <div className="settings-label">设备 ID</div>
                  <div className="settings-meta mono settings-device-id">{connection.device_id}</div>
                </div>
              </div>

              <div className="settings-info-card">
                <ShieldCheck size={17} />
                <div>
                  <strong>本地优先</strong>
                  <p>Veon 只同步你确认过的上下文、群聊消息和决策，不上传完整的本地会话。</p>
                </div>
              </div>
            </div>
          )}

          {activePanel === 'agents' && (
            <div className="settings-panel">
              <div className="settings-panel-heading">
                <div>
                  <span className="panel-kicker">接入</span>
                  <h3>本地 Agent</h3>
                  <p>查看本机的工具、工作区与会话。</p>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onRefreshSessions}
                  disabled={discovering}
                >
                  <RefreshCw size={12} className={discovering ? 'spin' : undefined} />
                  <span>刷新会话</span>
                </button>
              </div>

              <div className="settings-card agent-overview-card">
                <div className="settings-card-title-row">
                  <div>
                    <div className="settings-label">已发现的本地会话</div>
                    <div className="settings-meta">
                      接入群聊时会在选择器中按 Agent、本地工作区、会话展开。
                      {filteredInternalCount > 0 &&
                        ` 已隐藏 ${filteredInternalCount} 个内部或空白会话。`}
                    </div>
                  </div>
                  <span className="settings-count-badge">{attachableCount}</span>
                </div>
              </div>

              {isTauriRuntime() && mcpStatuses.length > 0 && (
                <div className="settings-card">
                  <div className="settings-card-title-row">
                    <div className="settings-label">本地 MCP</div>
                  </div>
                  {mcpStatuses.map((item) => (
                    <div key={item.client} className="settings-row mcp-reg-row">
                      <div>
                        <div className="settings-label">{item.label}</div>
                        <div className="settings-meta mono">{item.config_path}</div>
                        {item.client === 'grok_build' && (
                          <div className="settings-meta">与 Cursor 共用，Grok CLI 默认也会读取</div>
                        )}
                        {item.client === 'grok_cli' && (
                          <div className="settings-meta">终端已有 Veon 工具时无需重复配置</div>
                        )}
                      </div>
                      <button
                        type="button"
                        className={`btn btn-sm ${item.registered ? 'btn-secondary' : 'btn-primary'}`}
                        disabled={Boolean(mcpBusy)}
                        onClick={() => void registerMcp(item.client)}
                      >
                        {item.registered ? <Check size={13} /> : <Plug size={13} />}
                        <span>
                          {mcpBusy === item.client
                            ? '配置中…'
                            : item.registered
                              ? '已配置'
                              : '一键配置'}
                        </span>
                      </button>
                    </div>
                  ))}
                  {mcpError && <div className="form-error">{mcpError}</div>}
                </div>
              )}

              <div className="settings-card">
                {orderedAdapters.length === 0 ? (
                  <div className="settings-empty-copy">暂无本地会话，点击右上角刷新后重试。</div>
                ) : (
                  orderedAdapters.map((kind) => {
                    const group = groupByAdapter.get(kind);
                    const cli = cliStatuses.find((s) => s.adapter_kind === kind);
                    const label = group?.label ?? adapterLabel(kind);
                    return (
                      <div key={kind} className="settings-agent-item">
                        <div className="settings-agent-row">
                          <div className="settings-agent-identity">
                            <Avatar name={label} kind="agent" adapterKind={kind} size={30} round />
                            <div>
                              <strong>{label}</strong>
                              <span>
                                {group
                                  ? `${group.workspaces.filter(ws => ws.path).length} 个本地工作区 · ${group.totalCount} 个会话`
                                  : '暂未扫描到会话'}
                              </span>
                            </div>
                          </div>
                          <span
                            className={`settings-agent-state${cli && !cli.available ? ' missing' : ''}`}
                          >
                            {cli && !cli.available ? (kind === 'grok_build' ? '待配置' : `缺少 ${cli.cli_name}`) : '可接入'}
                          </span>
                        </div>
                        {cli && (kind === 'antigravity' || kind === 'grok_build' || !cli.available) && (
                          <AdapterCliConfigBox
                            status={cli}
                            onSavePath={onConfigureCliPath}
                            onRecheck={onRefreshSessions}
                          />
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {activePanel === 'appearance' && (
            <div className="settings-panel">
              <div className="settings-panel-heading">
                <div>
                  <span className="panel-kicker">偏好</span>
                  <h3>外观与行为</h3>
                  <p>让工作台保持安静，常用选项集中在这里。</p>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-row">
                  <div>
                    <div className="settings-label">主题</div>
                    <div className="settings-meta">浅色适合长时间阅读，深色与官网品牌视觉保持一致。</div>
                  </div>
                  <div className="settings-choice-group">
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
                    <div className="settings-label">默认会话模式</div>
                    <div className="settings-meta">邀请本地会话时使用的默认接入方式。</div>
                  </div>
                  <select
                    className="select settings-select"
                    aria-label="默认会话模式"
                    value={defaultAttachMode}
                    onChange={(e) => onChangeAttachMode(e.target.value as SessionAttachMode)}
                  >
                    <option value="fork_new_session">Fork 新会话</option>
                    <option value="continue_in_place">原地继续</option>
                  </select>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
