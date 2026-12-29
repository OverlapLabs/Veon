import { useEffect, useState } from 'react';
import { Check, Copy, RefreshCw, Terminal } from 'lucide-react';
import type { AdapterCliStatus, AdapterKind } from '../types/protocol';
import { adapterLabel } from './Avatar';
import { GrokSdkConfig } from './GrokSdkConfig';

interface AdapterCliConfigBoxProps {
  status: AdapterCliStatus;
  compact?: boolean;
  onSavePath: (adapterKind: AdapterKind, binaryPath: string | null) => Promise<AdapterCliStatus>;
  onRecheck: () => void;
}

export function AdapterCliConfigBox(props: AdapterCliConfigBoxProps) {
  if (props.status.adapter_kind !== 'grok_build') return <CliPathConfig {...props} />;
  const cli = { ...props.status, available: Boolean(props.status.resolved_path) };
  return (
    <GrokSdkConfig status={props.status} compact={props.compact} onRecheck={props.onRecheck}>
      <CliPathConfig {...props} status={cli} />
    </GrokSdkConfig>
  );
}

function CliPathConfig({
  status,
  compact = false,
  onSavePath,
  onRecheck,
}: AdapterCliConfigBoxProps) {
  const [expanded, setExpanded] = useState(!status.available);
  const [draftPath, setDraftPath] = useState(
    status.configured_path ?? status.resolved_path ?? '',
  );
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraftPath(status.configured_path ?? status.resolved_path ?? '');
    if (!status.available) {
      setExpanded(true);
    }
  }, [status.available, status.configured_path, status.resolved_path]);

  const handleSave = async () => {
    const trimmed = draftPath.trim();
    if (!trimmed) {
      setError(`请输入 ${status.cli_name} 可执行文件路径`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await onSavePath(status.adapter_kind, trimmed);
      if (updated.adapter_kind === 'grok_build') onRecheck();
      if (updated.adapter_kind === 'grok_build' ? updated.resolved_path : updated.available) {
        setExpanded(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSavePath(status.adapter_kind, null);
      if (status.adapter_kind === 'grok_build') onRecheck();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCopyInstall = async () => {
    if (!status.install_hint || !navigator.clipboard?.writeText) return;
    await navigator.clipboard.writeText(status.install_hint);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className={`cli-config-box${compact ? ' compact' : ''}${status.available ? '' : ' missing'}`}>
      <div className="cli-config-summary">
        <div className="cli-config-summary-main">
          <Terminal size={13} />
          <span className={`cli-status-badge${status.available ? '' : ' missing'}`}>
            {status.available ? `${status.cli_name} 已就绪` : status.adapter_kind === 'grok_build'
              ? '未检测到 Grok CLI' : `需要 ${status.cli_name} CLI`}
          </span>
          {status.resolved_path ? (
            <span className="cli-resolved-path mono" title={status.resolved_path}>
              {status.resolved_path}
            </span>
          ) : status.adapter_kind !== 'grok_build' && (
            <span className="cli-missing-hint">
              接入 {adapterLabel(status.adapter_kind)} 需提供本地 {status.cli_name} 路径或先安装
            </span>
          )}
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm cli-toggle-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? '收起' : status.available ? '配置路径' : '配置'}
        </button>
      </div>

      {expanded && (
        <div className="cli-config-drawer">
          <div className="cli-config-row">
            <input
              type="text"
              className="input mono cli-path-input"
              value={draftPath}
              onChange={(e) => setDraftPath(e.target.value)}
              placeholder={`例如 ~/.local/bin/${status.cli_name}`}
              aria-label={`${status.cli_name} CLI 路径`}
            />
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={saving || !draftPath.trim()}
              onClick={() => void handleSave()}
            >
              {saving ? '验证中...' : '保存路径'}
            </button>
            {status.configured_path && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={saving}
                onClick={() => void handleReset()}
              >
                自动检测
              </button>
            )}
          </div>

          {status.adapter_kind === 'grok_build' && (
            <div className="settings-meta">使用终端版 grok，安装后运行 grok login。仅在窗口里使用 MCP 无需安装。</div>
          )}
          {status.install_hint && (
            <div className="cli-install-row">
              <code className="cli-install-cmd">{status.install_hint}</code>
              <button
                type="button"
                className="icon-btn cli-mini-icon-btn"
                onClick={() => void handleCopyInstall()}
                aria-label="复制安装命令"
                title="复制安装命令"
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
              </button>
              {onRecheck && (
                <button
                  type="button"
                  className="icon-btn cli-mini-icon-btn"
                  onClick={onRecheck}
                  aria-label="重新检测 CLI"
                  title="重新检测 CLI"
                >
                  <RefreshCw size={13} />
                </button>
              )}
            </div>
          )}

          {error && <div className="cli-config-error">{error}</div>}
        </div>
      )}
    </div>
  );
}
