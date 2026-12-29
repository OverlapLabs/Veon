import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { IpcStageCallResponse, StagedCallEventPayload } from '../types/protocol';

interface Options {
  server?: string | null;
  userId?: string;
  blocked: boolean;
  onOpen: (payload: StagedCallEventPayload) => void;
  onExpired: (payload: StagedCallEventPayload) => void;
}

export function useDesktopReview(options: Options) {
  const active = useRef<StagedCallEventPayload | null>(null);
  const [pending, setPending] = useState<StagedCallEventPayload | null>(null);
  const handlers = useRef(options);
  useLayoutEffect(() => { handlers.current = options; });
  const { server, userId } = options;

  function settle(id: string, response?: IpcStageCallResponse) {
    if (active.current?.stage_id !== id) return;
    active.current = null;
    setPending(null);
    if (response) void veonClient.resolveStagedCall(id, response);
  }

  useEffect(() => {
    if (!server || !userId) return;
    let disposed = false;
    const listen = veonClient.listenStagedCall(payload => {
      if (disposed) return;
      const id = payload.stage_id;
      if (payload.user_id !== userId || payload.server_url !== server || Date.parse(payload.expires_at) <= Date.now()) {
        void veonClient.resolveStagedCall(id, { status: 'cancelled', message: '账号已切换或确认已失效' });
        return;
      }
      if (active.current?.stage_id === id) return;
      if (active.current || handlers.current.blocked || document.querySelector('dialog[open]')) {
        void veonClient.resolveStagedCall(id, { status: 'busy', message: '请先在 Veon 处理当前草稿' });
        return;
      }
      active.current = payload;
      setPending(payload);
      handlers.current.onOpen(payload);
    }, id => {
      if (!disposed && active.current?.stage_id === id) {
        handlers.current.onExpired(active.current);
        settle(id);
      }
    });
    return () => {
      disposed = true;
      void listen.then(unlisten => unlisten());
      const current = active.current;
      if (current) {
        handlers.current.onExpired(current);
        settle(current.stage_id, { status: 'cancelled', message: 'Veon 连接已切换' });
      }
    };
  }, [server, userId]);

  return { pending, settle };
}
