import { useState, type FormEvent } from 'react';
import { ArrowRight, CheckCircle2, RefreshCw } from 'lucide-react';
import veonLogo from '../assets/veon.svg';
import { veonClient } from '../api/veonClient';
import type { HealthResponse } from '../types/protocol';

interface ConnectScreenProps {
  onConnect: (serverUrl: string, token: string) => Promise<void>;
}

const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';

export function ConnectScreen({ onConnect }: ConnectScreenProps) {
  const [serverUrl, setServerUrl] = useState(
    () => localStorage.getItem('veon_last_server') ?? DEFAULT_SERVER_URL,
  );
  const [handle, setHandle] = useState(() => localStorage.getItem('veon_last_handle') ?? '');
  const [displayName, setDisplayName] = useState(
    () => localStorage.getItem('veon_last_display_name') ?? '',
  );
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isLocalServer = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(serverUrl.trim());

  const checkServer = async () => {
    setChecking(true);
    setError(null);
    try {
      const res = await veonClient.checkHealth(serverUrl);
      setHealth(res);
    } catch (err) {
      setHealth(null);
      setError(`连接失败：${String(err)}`);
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
    const cleanHandle = handle.trim().toLowerCase();
    if (!cleanHandle) {
      setError('请输入唯一的英文账号');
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
    <div className="connect-screen" data-tauri-drag-region>
      <div className="window-drag-strip" data-tauri-drag-region />
      <form className="connect-card" onSubmit={handleSubmit}>
        <div className="connect-brand" style={{ marginBottom: 22 }}>
          <img src={veonLogo} alt="Veon" />
          <h1>Veon</h1>
          {isLocalServer && (
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              <button type="button" className="preset-chip" onClick={() => applyPreset('lin', '林夕')}>
                林夕
              </button>
              <button type="button" className="preset-chip" onClick={() => applyPreset('zhou', '周明')}>
                周明
              </button>
            </div>
          )}
        </div>

        <div className="field">
          <label htmlFor="serverUrl">服务端</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              id="serverUrl"
              className="input"
              value={serverUrl}
              onChange={(e) => {
                setServerUrl(e.target.value);
                setHealth(null);
              }}
              placeholder="http://127.0.0.1:8787"
              required
            />
            <button
              type="button"
              className="btn btn-secondary"
              style={{ padding: '0 12px' }}
              onClick={checkServer}
              disabled={checking}
              title="测试连通"
              aria-label="测试服务端连通"
            >
              {health ? (
                <CheckCircle2 size={15} style={{ color: 'var(--status-green)' }} />
              ) : (
                <RefreshCw size={14} className={checking ? 'spin' : undefined} />
              )}
            </button>
          </div>
        </div>

        <div className="field-row">
          <div className="field">
            <label htmlFor="devHandle">唯一账号（英文）</label>
            <input
              id="devHandle"
              className="input"
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder="如 james"
              pattern="[A-Za-z0-9._-]+"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="displayName">昵称</label>
            <input
              id="displayName"
              className="input"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="显示名称"
            />
          </div>
        </div>

        {error && <div className="connect-error">{error}</div>}

        <button
          type="submit"
          className="btn btn-primary"
          style={{ width: '100%', height: 40, marginTop: 6 }}
          disabled={submitting}
        >
          <span>{submitting ? '连接中...' : '进入 Veon'}</span>
          <ArrowRight size={15} />
        </button>
      </form>
    </div>
  );
}
