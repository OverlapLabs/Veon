import { Check, Copy, KeyRound } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { veonClient } from '../api/veonClient';
import type { AdapterCliStatus, GrokSdkStatus } from '../types/protocol';

const keysPage = 'https://grok.com/dashboard/api-keys';

interface Props {
  status: AdapterCliStatus;
  compact?: boolean;
  onRecheck: () => void;
  children: ReactNode;
}

export function GrokSdkConfig({ status, compact, onRecheck, children }: Props) {
  const [sdk, setSdk] = useState<GrokSdkStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [hasInput, setHasInput] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const generation = useRef(0);

  useEffect(() => {
    const request = ++generation.current;
    setFailed(false);
    void veonClient.getGrokSdkStatus().then(result => {
      if (request === generation.current) setSdk(result);
    }).catch(() => {
      if (request === generation.current) setFailed(true);
    });
    return () => { generation.current++; };
  }, [status]);

  async function update(clear: boolean) {
    const input = field.current;
    if (busy || (!clear && !input?.value.trim())) return;
    generation.current++;
    setBusy(true);
    setError('');
    try {
      const pending = veonClient.setGrokSdkKey(!clear && input ? input.value.trim() : null);
      if (input) input.value = '';
      setHasInput(false);
      setSdk(await pending);
      setEditing(false);
      onRecheck();
    } catch {
      setError(clear ? '清除失败，请重试。' : '授权失败，请检查 Grok 用户 API Key 和网络后重试。');
    } finally {
      setBusy(false);
    }
  }

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(keysPage);
      setCopied(true);
      setError('');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError('请手动复制上方地址。');
    }
  }

  const ready = !failed && sdk?.installed && sdk.authorized;
  const showInput = !failed && sdk?.installed && (!sdk.authorized || editing);
  const label = failed ? '检测失败' : !sdk ? '检测中…' : !sdk.installed ? '缺少运行时'
    : !sdk.authorized ? '待授权' : sdk.source === 'environment' ? '已配置 · 环境变量' : '已配置 · 本次运行';
  return (
    <section aria-label="Grok Build SDK" className={'cli-config-box' + (compact ? ' compact' : '')}>
      <div className="cli-config-summary">
        <div className="cli-config-summary-main">
          <KeyRound size={13} aria-hidden />
          <strong>Grok SDK</strong>
          <span role="status" className={'cli-status-badge' + (ready ? '' : ' missing')}>{label}</span>
        </div>
        {failed || sdk?.installed === false ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onRecheck}>重新检测</button>
        ) : ready && (
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
            onClick={() => { setHasInput(false); setEditing(!editing); setError(''); }}>
            {editing ? '取消更换' : '更换密钥'}
          </button>
        )}
      </div>
      <div className="settings-meta">
        {failed ? '无法检测 SDK 状态，请重新检测。' : sdk?.installed === false
          ? '当前桌面端缺少 Grok SDK 运行时，请更新桌面端。'
          : ready ? '新讨论和窗口会话优先用 SDK 只读回复。'
          : status.resolved_path ? '当前由 CLI 回复。配置 SDK 后，新讨论和窗口会话优先用 SDK。'
          : '推荐用 SDK 在群内只读回复，无需安装 Grok CLI。'}
      </div>
      {sdk?.installed && !failed && (
        <div className="settings-meta">文件工具在本机运行。Grok Build 在线处理问题与所需上下文，按账号计量。</div>
      )}
      {showInput && (
        <div className="cli-config-drawer">
          <div className="cli-install-row">
            <code className="cli-install-cmd" title={keysPage}>{keysPage}</code>
            <button type="button" className="icon-btn cli-mini-icon-btn" onClick={() => void copyAddress()}
              aria-label="复制 Grok 密钥申请地址" title={copied ? '已复制' : '复制 Grok 密钥申请地址'}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
            </button>
          </div>
          <div className="cli-config-row">
            <input ref={field} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
              className="input mono cli-path-input" aria-label="Grok 用户 API Key" placeholder="Grok 用户 API Key"
              disabled={busy} onChange={e => setHasInput(Boolean(e.currentTarget.value.trim()))}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.stopPropagation();
                  void update(false);
                }
              }} />
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || !hasInput}
              onClick={() => void update(false)}>{busy ? '更新中…' : '临时授权'}</button>
          </div>
          <span className="field-hint">密钥仅保留在本机内存，退出 Veon 后清除。</span>
          {!compact && <span className="field-hint">也可通过 VEON_GROK_API_KEY 或 CURSOR_API_KEY 环境变量授权。</span>}
        </div>
      )}
      {sdk?.source === 'session' && (
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
          onClick={() => void update(true)}>清除临时授权</button>
      )}
      {error && <div role="alert" className="cli-config-error">{error}</div>}
      <details className="l0-more-fields">
        <summary>高级 · Grok CLI（可选）{status.resolved_path ? ' · 已就绪' : ''}</summary>
        <div className="settings-meta">原终端会话的接入、核对和带回需要 CLI。未授权 SDK 时也可用 CLI 回复。</div>
        {children}
      </details>
    </section>
  );
}
