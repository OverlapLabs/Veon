import { CornerUpLeft } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { RoomMessage, RoomSnapshotPayload } from '../types/protocol';

export type RevealSource = (messageId: string, loaded?: RoomSnapshotPayload) => void;

// A new selection, filter, room or unmount supersedes a pending history lookup.
export function useReferenceJump(viewKey: string, target: { roomId: string; messageId: string } | null, reveal: RevealSource) {
  const request = useRef(0);
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useLayoutEffect(() => {
    setPending(null);
    setFailed(null);
    return () => { request.current++; };
  }, [viewKey, target]);

  async function jump(reply: RoomMessage, source?: RoomMessage) {
    const id = ++request.current;
    setFailed(null);
    if (source) {
      setPending(null);
      reveal(source.id);
      return;
    }
    const seq = reply.reply_to_seq;
    if (!seq) return;
    setPending(reply.id);
    try {
      // As with search results, load a contiguous range and check access again on the server.
      const loaded = await veonClient.getRoomSnapshot(reply.room_id, {
        afterSeq: Math.max(0, seq - 6), omitAttachmentData: true,
      });
      if (request.current !== id) return;
      const original = loaded.messages.find(m => m.seq === seq && m.room_id === reply.room_id);
      if (loaded.room.id === reply.room_id && original) reveal(original.id, loaded);
      else setFailed(reply.id);
    } catch {
      if (request.current === id) setFailed(reply.id);
    } finally {
      if (request.current === id) setPending(null);
    }
  }

  return { jump, pending, failed };
}

interface Props {
  reply: RoomMessage;
  source?: RoomMessage;
  author?: string;
  navigation: ReturnType<typeof useReferenceJump>;
}

export function MessageReference({ reply, source, author, navigation }: Props) {
  const pending = navigation.pending === reply.id;
  const failed = navigation.failed === reply.id;
  const seq = reply.reply_to_seq;
  const name = author || '消息 #' + seq;
  const text = source?.content.replace(/^\*\*开场问题\*\*\s*\n+/, '').trim().replace(/\s+/g, ' ');
  const chars = Array.from(text?.slice(0, 256) ?? '');
  const excerpt = chars.length > 80 ? chars.slice(0, 80).join('') + '…'
    : text || (source?.attachments.length ? '[图片]' : '');
  const label = pending ? '正在定位原消息…' : failed ? '无法查看原消息，点击重试'
    : '回复 ' + name + (excerpt && seq !== reply.seq - 1 ? ' · ' + excerpt : '');
  return (
    <button type="button" className="msg-reference" disabled={pending}
      aria-label={failed ? '重试查看原消息 #' + seq : '查看原消息 #' + seq + ' · ' + name}
      title={excerpt || '查看原消息 #' + seq} onClick={() => void navigation.jump(reply, source)}>
      <CornerUpLeft size={13} aria-hidden />
      <span aria-live="polite">{label}</span>
    </button>
  );
}
