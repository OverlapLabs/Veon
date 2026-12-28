import { useEffect, useMemo, type RefObject } from 'react';
import type { RoomMessage } from '../types/protocol';
import { NEAR_BOTTOM_THRESHOLD_PX } from '../utils/feedScroll';

export function useFeedRead(
  feedRef: RefObject<HTMLDivElement | null>,
  roomId: string,
  messages: RoomMessage[],
  unread: ReadonlySet<string> | undefined,
  onRead: (roomId: string, messages: RoomMessage[]) => void,
) {
  const pending = useMemo(() => unread?.size ? messages.filter((m) => unread.has(m.id)) : [],
    [messages, unread]);

  useEffect(() => {
    const feed = feedRef.current;
    if (!feed || !pending.length) return;
    // React can remove a modal before its close event reaches the document.
    const coverChanges = new MutationObserver(() => check());
    const check = () => {
      if (document.hidden || !feed.clientHeight) return;
      const cover = document.querySelector('dialog[open], .modal-backdrop, [aria-modal="true"]');
      if (cover?.parentNode) {
        coverChanges.observe(cover, { attributeFilter: ['open', 'aria-modal'] });
        coverChanges.observe(cover.parentNode, { childList: true });
        return;
      }
      coverChanges.disconnect();
      if (feed.scrollHeight - feed.scrollTop - feed.clientHeight <= NEAR_BOTTOM_THRESHOLD_PX) {
        onRead(roomId, pending);
      }
    };
    // Opening a room can restore a saved scroll position on the next frame.
    const frame = requestAnimationFrame(check);
    const resize = new ResizeObserver(check);
    resize.observe(feed);
    feed.addEventListener('scroll', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      coverChanges.disconnect();
      feed.removeEventListener('scroll', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [feedRef, roomId, pending, onRead]);

  return { inFeed: pending.length, hidden: (unread?.size ?? 0) - pending.length };
}
