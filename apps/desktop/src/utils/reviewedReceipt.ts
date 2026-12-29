import type { ReviewedReplyRequest, RoomSnapshotPayload } from '../types/protocol';

// An invitation ID can identify a first reply sent on another device. Never
// confirm a draft solely because a message with the same ID is visible.
export function reviewedReceipt(
  room: RoomSnapshotPayload,
  roomId: string,
  id: string,
  userId: string,
  expected: Omit<ReviewedReplyRequest, 'audience'>,
) {
  if (room.room.id !== roomId) return;
  const message = room.messages.find(m => m.id === id && m.room_id === roomId);
  if (!message || message.kind !== 'chat' || message.is_interrupted || message.content !== expected.content.trim()
    || (message.reply_to_seq ?? null) !== (expected.reply_to_seq ?? null)) return;
  const mentions = expected.check_with ?? [];
  if (message.mentions.length !== mentions.length || message.mentions.some((p, i) => p !== mentions[i])) return;
  const author = room.participants.find(p => p.id === message.sender_participant_id);
  if (!author || author.owner_user_id !== userId || author.kind !== (expected.adapter_kind ? 'agent' : 'human')
    || (author.adapter_kind ?? null) !== (expected.adapter_kind ?? null)) return;
  return message;
}
