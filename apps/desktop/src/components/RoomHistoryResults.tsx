import { useEffect, useRef, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { RoomSearchHit, RoomSearchPage, RoomSnapshotPayload, RoomSummary } from '../types/protocol';
import { formatShortTime } from './Avatar';

interface Props {
  rooms: RoomSummary[];
  query: string;
  decisionsOnly: boolean;
  activeRoomId: string | null;
  onOpen: (snapshot: RoomSnapshotPayload, messageId: string) => void;
}

function highlight(text: string, query: string) {
  const start = text.toLowerCase().indexOf(query.toLowerCase());
  if (start < 0) return text;
  return <>{text.slice(0, start)}<mark>{text.slice(start, start + query.length)}</mark>{text.slice(start + query.length)}</>;
}

export function RoomHistoryResults({ rooms, query, decisionsOnly, activeRoomId, onOpen }: Props) {
  const [page, setPage] = useState<RoomSearchPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [opening, setOpening] = useState('');
  const [openError, setOpenError] = useState('');
  const request = useRef(0);
  const selection = useRef(0);
  const tooLong = Array.from(query).length > 128;
  const roomById = new Map(rooms.map((r) => [r.id, r]));

  async function search(before: RoomSearchPage['next']) {
    const id = ++request.current;
    setLoading(true);
    setFailed(false);
    try {
      const result = await veonClient.searchRoomHistory({ query, before, decisions_only: decisionsOnly });
      if (id === request.current) setPage((old) => before && old
        ? { hits: [...old.hits, ...result.hits], next: result.next } : result);
    } catch {
      if (id === request.current) setFailed(true);
    } finally {
      if (id === request.current) setLoading(false);
    }
  }

  // The parent keys this list by query and scope. Don't let a late result switch rooms.
  useEffect(() => {
    if (tooLong) return;
    const timer = window.setTimeout(() => void search(null), 220);
    return () => { window.clearTimeout(timer); request.current++; };
  }, [query, decisionsOnly]);
  useEffect(() => {
    setOpening('');
    setOpenError('');
    return () => { selection.current++; };
  }, [activeRoomId]);

  async function open(hit: RoomSearchHit) {
    const id = ++selection.current;
    const messageId = hit.position.message_id;
    setOpening(messageId);
    setOpenError('');
    try {
      // Keep the timeline contiguous through its current end and recheck membership.
      const snapshot = await veonClient.getRoomSnapshot(hit.room_id, {
        afterSeq: Math.max(0, hit.seq - 6), omitAttachmentData: true,
      });
      if (id !== selection.current) return;
      if (snapshot.room.id !== hit.room_id || !snapshot.messages.some((m) => m.id === messageId && m.seq === hit.seq)) {
        setOpenError('原消息已变化，请重新搜索。');
        return;
      }
      onOpen(snapshot, messageId);
    } catch {
      if (id === selection.current) setOpenError('无法查看原消息，请重试或检查群聊权限。');
    } finally {
      if (id === selection.current) setOpening('');
    }
  }

  if (tooLong) return <div className="room-list-empty" role="alert">最多输入 128 个字符</div>;
  const hits = page?.hits.filter((hit) => roomById.has(hit.room_id)) ?? [];
  return (
    <div className="room-history-list" aria-busy={loading}>
      {openError && <div role="alert">{openError}</div>}
      {hits.map((hit) => {
        const room = roomById.get(hit.room_id)!;
        const id = hit.position.message_id;
        return (
          <button className="room-history-hit" key={id} type="button" onClick={() => void open(hit)}
            disabled={opening === id} title={`在「${room.title}」中定位消息 #${hit.seq}`}>
            <span><strong>{room.title}</strong><time>{formatShortTime(hit.position.created_at)}</time></span>
            <span className="room-history-excerpt">{highlight(hit.excerpt, query)}</span>
            <small>{opening === id ? '正在定位…' : [
              room.state === 'archived' && '已归档',
              hit.kind === 'decision' && (hit.decision_status === 'superseded' ? '已替代' : '结论'),
              `#${hit.seq}`,
            ].filter(Boolean).join(' · ')}</small>
          </button>
        );
      })}
      {loading ? <div className="room-list-empty" role="status">正在搜索…</div>
        : failed ? <div className="room-list-empty" role="alert">暂时无法搜索
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void search(page?.next ?? null)}>重试</button>
        </div> : !hits.length ? <div className="room-list-empty" role="status">{decisionsOnly ? '没有匹配的结论' : '没有匹配的聊天记录'}</div>
          : page?.next && <button type="button" className="btn btn-ghost btn-sm" onClick={() => void search(page.next)}>查看更多</button>}
    </div>
  );
}
