import { useEffect, useRef, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { AdapterCliStatus, GrokSdkStatus } from '../types/protocol';

const errors = {
  login: '登录未完成，请重试。',
  logout: '退出失败，请重试。',
  save: '授权失败，请检查 Grok 用户 API Key 和网络后重试。',
  clear: '清除失败，请重试。',
};
type Action = keyof typeof errors;

export function useGrokConnection(status: AdapterCliStatus, onRecheck: () => void) {
  const [sdk, setSdk] = useState<GrokSdkStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<Action | 'cancel' | null>(null);
  const current = useRef<{action: Action; cancelling: boolean} | null>(null);
  const scan = useRef(0);

  useEffect(() => {
    if (current.current) return;
    const request = ++scan.current;
    setFailed(false);
    void veonClient.getGrokSdkStatus().then(result => {
      if (request === scan.current) setSdk(result);
    }).catch(() => {
      if (request === scan.current) setFailed(true);
    });
    return () => { scan.current++; };
  }, [status]);

  useEffect(() => () => {
    const operation = current.current;
    current.current = null;
    if (operation?.action === 'login' && !operation.cancelling) {
      void veonClient.cancelGrokLogin().catch(() => {});
    }
  }, []);

  async function run(action: Action, request: () => Promise<GrokSdkStatus>) {
    if (current.current) return false;
    const operation = {action, cancelling: false};
    current.current = operation;
    scan.current++;
    setBusy(action);
    setError('');
    try {
      const result = await request();
      if (current.current !== operation) return false;
      setSdk(result);
      onRecheck();
      if (action === 'login' && (!result.browser_connected || !result.authorized)) {
        setError(errors.login);
        return false;
      }
      return true;
    } catch {
      // Never render provider errors, which can contain a URL or account details.
      if (current.current === operation && !operation.cancelling) setError(errors[action]);
      return false;
    } finally {
      if (current.current === operation) {
        current.current = null;
        setBusy(null);
      }
    }
  }

  async function cancel() {
    const operation = current.current;
    if (operation?.action !== 'login' || operation.cancelling) return;
    operation.cancelling = true;
    setBusy('cancel');
    try {
      await veonClient.cancelGrokLogin();
      if (current.current !== operation) return;
      current.current = null;
      setBusy(null);
      setError('');
      onRecheck();
    } catch {
      if (current.current !== operation) return;
      operation.cancelling = false;
      setBusy('login');
      setError('取消失败，请重试。');
    }
  }

  return {
    sdk, failed, error, busy, cancel,
    login: () => run('login', veonClient.loginGrokBuild),
    logout: () => run('logout', veonClient.logoutGrokBuild),
    setKey: (key: string | null) => run(key ? 'save' : 'clear', () => veonClient.setGrokSdkKey(key)),
  };
}
