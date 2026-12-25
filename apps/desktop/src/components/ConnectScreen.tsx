import { useState, type FormEvent } from 'react';
import { ArrowRight, CheckCircle2, RefreshCw } from 'lucide-react';
import veonLogo from '../assets/veon.svg';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type { HealthResponse } from '../types/protocol';

interface ConnectScreenProps {
  onConnect: (serverUrl: string, token: string) => Promise<void>;
}

const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';

export function ConnectScreen({ onConnect }: ConnectScreenProps) {
  const [serverUrl, setServerUrl] = useState(
    () => localStorage.getItem('veon_last_server') ?? DEFAULT_SERVER_URL,
  );
  const [handle, setHandle] = useState(() => localStorage.getItem('veon_last_handle') ?? 'lin');
  const [displayName, setDisplayName] = useState(
    () => localStorage.getItem('veon_last_display_name') ?? '林夕',
  );
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const checkServer = async () => {
    setChecking(true);
    setError(null);
    try {
      const res = await veonClient.checkHealth(serverUrl);
      setHealth(res);
    } catch (err) {
      setHealth(null);
      setError(`无法访问服务端：${String(err)}`);
    } finally {
      setChecking(false);
    }
  };

  const applyPreset = (presetHandle: string, presetName: string) => {
    setHandle(presetHandle);
    setDisplayName(presetName);
    setError(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleanHandle = handle.trim();
    if (!cleanHandle) {
      setError('请输入英文 Handle（如 lin 或 zhou）');
      return;
    }
    const cleanName = displayName.trim() || cleanHandle;
    const token = `dev:${cleanHandle}:${encodeURIComponent(cleanName)}`;

    setSubmitting(true);
    setError(null);
    try {
      localStorage.setItem('veon_last_server', serverUrl.trim());
      localStorage.setItem('veon_last_handle', cleanHandle);
      localStorage.setItem('veon_last_display_name', cleanName);
      await onConnect(serverUrl.trim(), token);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="connect-screen">
      <form className="connect-card" onSubmit={handleSubmit}>
        <div className="connect-brand">
          <img src={veonLogo} alt="Veon" />
          <h1>Veon</h1>
          <span className="role-tag" style={{ marginLeft: 'auto' }}>
            {isTauriRuntime() ? 'Tauri 本地 Bridge' : '浏览器预览'}
          </span>
        </div>
        <p className="connect-subtitle">你、队友和各自的 AI 会话，进同一个群协作。</p>

        <div className="field">
          <label htmlFor="serverUrl">Veon Server 地址</label>
          <input
            id="serverUrl"
            className="input"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            placeholder="http://127.0.0.1:8787"
            required
          />
        </div>

        <div className="health-row">
          <span>
            {health ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--status-green-text)' }}>
                <CheckCircle2 size={14} />
                在线 · 协议 v{health.protocol_version} ·{' '}
                {health.database_connected ? 'PostgreSQL' : '内存模式'}
              </span>
            ) : (
              '点击右侧按钮可先测试服务端连通性'
            )}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={checkServer}
            disabled={checking}
          >
            <RefreshCw size={13} />
            {checking ? '检测中' : '测试连通'}
          </button>
        </div>

        <div className="preset-row">
          <span>快速联调身份：</span>
          <button type="button" className="preset-chip" onClick={() => applyPreset('lin', '林夕')}>
            林夕 (lin)
          </button>
          <button type="button" className="preset-chip" onClick={() => applyPreset('zhou', '周明')}>
            周明 (zhou)
          </button>
        </div>

        <div className="field-row">
          <div className="field">
            <label htmlFor="devHandle">Dev Handle</label>
            <input
              id="devHandle"
              className="input"
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder="lin"
              pattern="[A-Za-z0-9._-]+"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="displayName">群内昵称</label>
            <input
              id="displayName"
              className="input"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="林夕"
            />
          </div>
        </div>

        {error && <div className="connect-error">{error}</div>}

        <button
          type="submit"
          className="btn btn-primary"
          style={{ width: '100%', height: 40, marginTop: 4 }}
          disabled={submitting}
        >
          <span>{submitting ? '正在连接工作区...' : '连接并进入 Veon'}</span>
          <ArrowRight size={16} />
        </button>
      </form>
    </div>
  );
}
