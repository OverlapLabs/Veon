import { useCallback, useEffect, useRef, useState } from 'react';
import { discardExpiredDrafts } from '../utils/invitationDraft';
import { veonClient } from '../api/veonClient';
import type { RoomInvitation } from '../types/protocol';

export function useRoomInvitations(userId?: string) {
  const [items, setItems] = useState<RoomInvitation[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const version = useRef(0);
  const refresh = useCallback(async () => {
    if (!userId) return;
    const request = ++version.current;
    try {
      const rows = await veonClient.listInvitations();
      if (request !== version.current) return;
      setItems(rows.filter((i) => (i.recipient_id === userId || i.sender_id === userId)
        && Date.parse(i.expires_at) > Date.now()));
      setStatus('ready');
    } catch {
      if (request === version.current) setStatus('error');
    }
  }, [userId]);
  useEffect(() => {
    discardExpiredDrafts();
    window.addEventListener('focus', refresh);
    return () => {
      version.current++;
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);
  useEffect(() => {
    if (!items.length) return;
    const next = Math.min(...items.map((i) => Date.parse(i.expires_at)));
    const timer = window.setTimeout(() => {
      discardExpiredDrafts();
      setItems((old) => old.filter((i) => Date.parse(i.expires_at) > Date.now()));
    }, Math.max(0, next - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [items]);
  return { refresh, status, incoming: items.filter((i) => i.recipient_id === userId),
    outgoing: items.filter((i) => i.sender_id === userId) };
}

export type RoomInvitations = ReturnType<typeof useRoomInvitations>;
