import type { Checkpoint, PreservedTurn, RoomMessage, RoomSnapshotPayload } from '../types/protocol';

export function latestBoundary(checkpoints: Checkpoint[]) {
  return checkpoints.reduce<Checkpoint | null>((latest, cp) => {
    if (!cp.resets_context) return latest;
    if (!latest || cp.boundary_seq > latest.boundary_seq ||
        (cp.boundary_seq === latest.boundary_seq && cp.round_id > latest.round_id)) return cp;
    return latest;
  }, null);
}

/** A paused room is not a request for this particular person. */
export function unreadMentionsMe(snapshot: RoomSnapshotPayload | undefined, unread: number, userId: string) {
  if (!snapshot || !userId || unread <= 0 || snapshot.room.state === 'archived') return false;
  const me = snapshot.participants.find((p) => p.kind === 'human' && p.owner_user_id === userId &&
    p.room_id === snapshot.room.id && p.status !== 'detached');
  if (!me) return false;
  const boundary = latestBoundary(snapshot.checkpoints)?.boundary_seq ?? 0;
  return snapshot.messages.slice(-unread).some((m) => m.seq > boundary && m.kind === 'chat' &&
    !m.is_interrupted && m.sender_participant_id !== me.id && m.mentions.includes(me.id));
}

/** Resume a real queue or an Agent exchange. Ordinary human chat can start a fresh alignment. */
export function canResumeDiscussion(snapshot: RoomSnapshotPayload) {
  if (snapshot.room.state !== 'awaiting_human') return false;
  const boundary = latestBoundary(snapshot.checkpoints)?.boundary_seq ?? 0;
  if (snapshot.queued_turns.some((t) => t.state === 'deferred' && (t.trigger_seq ?? Infinity) > boundary)) {
    return true;
  }
  return snapshot.messages.some((m) => m.seq > boundary && m.kind === 'chat' && m.turn_run_id);
}

/** A previous round is available only via an explicitly selected message. */
export function discussionForDraft(
  snapshot: Pick<RoomSnapshotPayload, 'checkpoints' | 'messages'>,
  anchor?: RoomMessage | RoomMessage[],
) {
  const boundary = latestBoundary(snapshot.checkpoints);
  const anchors = anchor ? (Array.isArray(anchor) ? anchor : [anchor]) : null;
  const ids = anchors && new Set(anchors.map((message) => message.id));
  const messages = snapshot.messages.filter((message) =>
    message.kind === 'chat' && !message.is_interrupted && message.content.trim() && (ids
      ? ids.has(message.id)
      : message.seq > (boundary?.boundary_seq ?? 0)),
  );
  return {
    messages,
    source_checkpoint_id: anchors && boundary && messages.some((m) => m.seq <= boundary.boundary_seq)
      ? null : boundary?.id ?? null,
  };
}

/** Apply the same seal after choosing a room or a single Agent's timeline. */
export function roomHistory(messages: RoomMessage[], boundary?: Checkpoint | null) {
  if (!boundary) return { count: 0, current: messages };
  const current = messages.filter((message) => message.seq > boundary.boundary_seq);
  return { count: messages.length - current.length, current };
}

/** An interrupted local turn has an anchor instead of a server message sequence. */
export function draftHistory(turns: PreservedTurn[], seal?: Checkpoint | null) {
  if (!seal) return { count: 0, current: turns };
  const current = turns.filter((turn) => turn.after_seq > seal.boundary_seq ||
    (turn.after_seq === seal.boundary_seq && Date.parse(turn.created_at) > Date.parse(seal.created_at)));
  return { count: turns.length - current.length, current };
}
