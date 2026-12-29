import { useCallback, useEffect, useRef, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { CallAudience } from '../types/protocol';

export function useReplyAudience(roomId: string, inviteId?: string) {
  const [audience, setAudience] = useState<CallAudience | null>(null);
  const [failed, setFailed] = useState(false);
  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++revision.current;
    setAudience(null);
    setFailed(false);
    try {
      const result = inviteId ? await veonClient.invitationAudience(inviteId) : await veonClient.roomAudience(roomId);
      if (version === revision.current) setAudience(result);
    } catch {
      if (version === revision.current) setFailed(true);
    }
  }, [roomId, inviteId]);
  useEffect(() => {
    void refresh();
    return () => { revision.current++; };
  }, [refresh]);
  return { audience, failed, refresh };
}

export function ReplyAudience({ state, userId }: {
  state: ReturnType<typeof useReplyAudience>;
  userId: string;
}) {
  const { audience, failed, refresh } = state;
  if (failed) return <div role="alert" className="form-error">
    无法核对群成员 <button type="button" className="btn btn-ghost btn-sm" onClick={() => void refresh()}>重试</button>
  </div>;
  if (!audience) return <span className="call-muted" role="status">正在核对群成员…</span>;
  const names = (pending: boolean) => audience.people
    .filter(p => p.pending === pending).map(p => p.user_id === userId ? '你' : p.display_name).join('、');
  const invited = names(true);
  const agents = audience.agents.map(a => a.display_name).join('、');
  return (
    <div className="reply-audience" aria-label="发送范围">
      <span>群内 · {names(false)}</span>
      {invited && <span>受邀 · {invited}</span>}
      {agents && <span>已接入 · {agents}</span>}
    </div>
  );
}
