import type { RoomMessage, RoomSnapshotPayload } from '../types/protocol';

type Inbox = RoomSnapshotPayload['reply_inbox'];

export function latestInbox(current: Inbox, incoming: Inbox): Inbox {
  if (!current) return incoming;
  if (!incoming) return current;
  if (current.participant_id !== incoming.participant_id) return incoming;
  return current.through_seq > incoming.through_seq ? current : incoming;
}

// Informational mentions use normal unread indicators. Avoid keeping URLs,
// quoted questions and examples in code in someone's to-do list forever.
export function requestsReply(content: string): boolean {
  const prose = content
    .replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/g, '')
    .replace(/^\s*>.*$/gm, '')
    .replace(/`[^`\n]*`|https?:\/\/[^\s，。？]+/g, '');
  return /[?？]|请(?:你|您|帮忙|协助)?(?:确认|补充|回复|回答|选择|提供|判断|决定|核对|说明|协助)|麻烦(?:你|您)?(?:确认|补充|回复|看)|(?:可以|需要|行|对|好)吗[。！\s]*$|\bplease (?:confirm|choose|clarify|reply|review)\b/i.test(prose);
}

export function pendingQuestions(snapshot: RoomSnapshotPayload, member: string): RoomMessage[] {
  const inbox = snapshot.reply_inbox?.participant_id === member ? snapshot.reply_inbox : undefined;
  const open = new Map<number, RoomMessage>();
  for (const msg of inbox?.pending ?? []) {
    if (msg.room_id === snapshot.room.id && msg.mentions.includes(member)) open.set(msg.seq, msg);
  }
  // Overlay only messages newer than the authoritative projection. Loading an
  // old question without its answer must never re-open a resolved item.
  for (const msg of snapshot.messages) {
    if (msg.kind !== 'chat' || msg.is_interrupted) continue;
    if (inbox && msg.seq <= inbox.through_seq) {
      if (open.get(msg.seq)?.id === msg.id) open.set(msg.seq, msg);
    } else if (msg.sender_participant_id === member) {
      if (msg.reply_to_seq != null && msg.reply_to_seq < msg.seq) open.delete(msg.reply_to_seq);
    } else if (msg.mentions.includes(member)) {
      open.set(msg.seq, msg);
    }
  }
  return [...open.values()].filter((msg) => requestsReply(msg.content)).sort((a, b) => b.seq - a.seq);
}
