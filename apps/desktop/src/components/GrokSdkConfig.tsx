import { Check, Copy, ExternalLink, LoaderCircle } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import type { AdapterCliStatus } from '../types/protocol';
import { useGrokConnection } from './useGrokConnection';

const keysPage = 'https://grok.com/dashboard/api-keys';

interface Props {
  status: AdapterCliStatus;
  compact?: boolean;
  onRecheck: () => void;
  children: ReactNode;
}

export function GrokSdkConfig({ status, compact, onRecheck, children }: Props) {
  const connection = useGrokConnection(status, onRecheck);
  const { sdk, failed, busy, error, login, logout, cancel } = connection;
  const waiting = busy === 'login' || busy === 'cancel';
  const ready = Boolean(status.resolved_path || (sdk?.installed && sdk.authorized));
  const expired = sdk?.browser_connected && !sdk.authorized;
  const canLogin = !failed && sdk?.installed && sdk.browser_available;
  const connected = sdk?.browser_connected && !expired;
  const needsLogin = canLogin && !ready;
  const label = waiting ? '等待浏览器授权' : busy === 'logout' ? '正在退出…'
    : failed ? '检测失败' : !sdk ? '正在检测…'
    : connected ? '账户已连接' : ready ? '可直接使用'
    : !sdk.installed ? '缺少运行时' : !canLogin ? '缺少登录组件'
    : expired ? '登录已失效' : '尚未登录';
  const override = sdk?.source === 'environment' ? '环境密钥' : sdk?.source === 'session' ? '临时密钥' : null;
  const logoutButton = sdk?.browser_connected && (
    <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy}
      onClick={() => void logout()}>退出登录</button>
  );
  return (
    <section aria-label="Grok Build 连接" className={'cli-config-box' + (compact ? ' compact' : '')}>
      <div className="cli-config-summary">
        <div className="cli-config-summary-main" role="status">
          {waiting && <LoaderCircle size={14} className="spin" aria-hidden />}
          {ready && !waiting && <Check size={14} aria-hidden />}
          <strong>{label}</strong>
        </div>
        {waiting ? (
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy === 'cancel'}
            onClick={() => void cancel()}>{busy === 'cancel' ? '正在取消…' : '取消登录'}</button>
        ) : needsLogin ? (
          <button type="button" className="btn btn-primary btn-sm" disabled={!!busy}
            onClick={() => void login()}><ExternalLink size={13} aria-hidden />
            {expired ? '重新登录' : '登录 Grok Build'}
          </button>
        ) : failed || (sdk && !ready && !canLogin) ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onRecheck}>重新检测</button>
        ) : !compact && logoutButton}
      </div>
      {waiting ? (
        <div className="settings-meta">请在浏览器完成登录，此处会自动更新。</div>
      ) : failed ? (
        <div className="settings-meta">无法读取连接状态，请重新检测。</div>
      ) : sdk && !ready && !canLogin ? (
        <div className="settings-meta">请更新 Veon 桌面端，或在高级选项中选择其他连接方式。</div>
      ) : (
        <>
          {needsLogin && <div className="settings-meta">在浏览器登录一次，Veon 会在本机保留登录状态。</div>}
          {!compact && override && connected && (
            <div className="settings-meta">当前优先使用{override}。退出账户后仍可通过{override}回复。</div>
          )}
          <div className="settings-meta">Grok Build 在线处理问题与所需上下文，按账号计量。</div>
        </>
      )}
      {error && <div role="alert" className="cli-config-error">{error}</div>}
      <GrokAdvanced connection={connection} compact={compact}>
        {!waiting && canLogin && ready && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy}
            onClick={() => void login()}>{sdk?.browser_connected ? '重新登录' : '通过浏览器登录'}</button>
        )}
        {(compact || needsLogin || failed || !ready) && logoutButton}
        {children}
      </GrokAdvanced>
    </section>
  );
}

function GrokAdvanced({ connection, compact, children }: {
  connection: ReturnType<typeof useGrokConnection>;
  compact?: boolean;
  children: ReactNode;
}) {
  const { sdk, failed, busy, setKey } = connection;
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [hasInput, setHasInput] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const keyInUse = sdk?.source === 'environment' || sdk?.source === 'session';
  const showInput = !failed && sdk?.installed && (!keyInUse || editing);

  function reset() {
    if (field.current) field.current.value = '';
    setHasInput(false);
    setEditing(false);
    setCopyFailed(false);
  }

  async function update(clear: boolean) {
    const input = field.current;
    if (busy || (!clear && !input?.value.trim())) return;
    const pending = setKey(!clear && input ? input.value.trim() : null);
    if (input) input.value = '';
    setHasInput(false);
    if (await pending) reset();
  }

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(keysPage);
      setCopied(true);
      setCopyFailed(false);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopyFailed(true);
    }
  }

  return (
    <details className="l0-more-fields" onToggle={e => {
      setExpanded(e.currentTarget.open);
      if (!e.currentTarget.open) reset();
    }}>
      <summary>高级</summary>
      {expanded && <div className="cli-config-drawer">
        {keyInUse && (
          <div className="cli-config-summary">
            <span className="settings-meta">{sdk.source === 'session' ? '已配置 · 本次运行' : '已配置 · 环境变量'}</span>
            <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy}
              onClick={() => editing ? reset() : setEditing(true)}>{editing ? '取消更换' : '更换密钥'}</button>
          </div>
        )}
        {showInput && (
          <>
            <div className="cli-install-row">
              <code className="cli-install-cmd" title={keysPage}>{keysPage}</code>
              <button type="button" className="icon-btn cli-mini-icon-btn" onClick={() => void copyAddress()}
                aria-label="复制 Grok 密钥申请地址" title={copied ? '已复制' : '复制 Grok 密钥申请地址'}>
                {copied ? <Check size={13} /> : <Copy size={13} />}
              </button>
            </div>
            {copyFailed && <div className="cli-config-error">请手动复制上方地址。</div>}
            <div className="cli-config-row">
              <input ref={field} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
                className="input mono cli-path-input" aria-label="Grok 用户 API Key" placeholder="Grok 用户 API Key"
                disabled={!!busy} onChange={e => setHasInput(Boolean(e.currentTarget.value.trim()))}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    e.stopPropagation();
                    void update(false);
                  }
                }} />
              <button type="button" className="btn btn-primary btn-sm" disabled={!!busy || !hasInput}
                onClick={() => void update(false)}>{busy === 'save' ? '更新中…' : '临时授权'}</button>
            </div>
            <span className="field-hint">临时密钥仅存在本机内存，退出 Veon 后清除。</span>
            {!compact && <span className="field-hint">也可设置 VEON_GROK_API_KEY 或 CURSOR_API_KEY 环境变量。</span>}
          </>
        )}
        {sdk?.source === 'session' && (
          <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy}
            onClick={() => void update(true)}>清除临时授权</button>
        )}
        <div className="settings-meta">临时密钥优先于环境密钥，其次使用登录账户。原终端会话的接入、核对和带回需要 CLI。</div>
        {children}
      </div>}
    </details>
  );
}
