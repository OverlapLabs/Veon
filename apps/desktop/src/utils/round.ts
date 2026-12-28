import type { Checkpoint, CheckpointKind, DiscussionReview, PreservedTurn, QueuedAgentTurn, RoomMessage, RoomSnapshotPayload } from '../types/protocol';

export function latestBoundary(checkpoints: Checkpoint[]) {
  return checkpoints.reduce<Checkpoint | null>((latest, cp) => {
    if (!cp.resets_context) return latest;
    if (!latest || cp.boundary_seq > latest.boundary_seq ||
        (cp.boundary_seq === latest.boundary_seq && cp.round_id > latest.round_id)) return cp;
    return latest;
  }, null);
}

// Blockers remain actionable until resolved. Artifacts belong to one round.
export function activePin(checkpoint: Checkpoint, round: number) {
  if (checkpoint.resets_context || checkpoint.resolved_at) return false;
  return (checkpoint.kind === 'blocked' && checkpoint.round_id <= round)
    || (checkpoint.kind === 'artifact' && checkpoint.round_id === round);
}

// Resolutions are final even if a create response or an older snapshot arrives late.
export function mergeCheckpoints(current: Checkpoint[], received: Checkpoint[]) {
  const byId = new Map(current.map((cp) => [cp.id, cp]));
  for (const cp of received) {
    if (!byId.get(cp.id)?.resolved_at) byId.set(cp.id, cp);
  }
  return [...byId.values()];
}

// A new alignment can start without a message anchor. Only retire those entries
// when a seal actually advances, never on a duplicate HTTP/WebSocket response.
export function queueAfterCheckpoint(snapshot: RoomSnapshotPayload, cp: Checkpoint) {
  const previous = latestBoundary(snapshot.checkpoints);
  if (!cp.resets_context || cp.round_id <= (previous?.round_id ?? 0)) return snapshot.queued_turns;
  return (snapshot.queued_turns ?? []).filter((q) => q.trigger_seq != null && q.trigger_seq > cp.boundary_seq);
}

export function currentQueue(queue: QueuedAgentTurn[] = [], boundary: Checkpoint | null) {
  return boundary ? queue.filter((q) => q.trigger_seq == null || q.trigger_seq > boundary.boundary_seq) : queue;
}

// An old refresh must not replay a sealed queue or interrupt a newer speaker.
export function preserveRoundActivity(current: RoomSnapshotPayload | undefined, incoming: RoomSnapshotPayload) {
  if (!current || current.room.id !== incoming.room.id) return incoming;
  const previous = latestBoundary(current.checkpoints)?.round_id ?? 0;
  if (previous <= (latestBoundary(incoming.checkpoints)?.round_id ?? 0)) return incoming;
  return {
    ...incoming, room: { ...incoming.room, state: current.room.state },
    queued_turns: current.queued_turns, active_turn: current.active_turn, active_turns: current.active_turns,
  };
}

type Timeline = Pick<RoomSnapshotPayload, 'checkpoints' | 'messages'>;

export function discussionPosition(snapshot: Timeline): DiscussionReview {
  return {
    round_id: latestBoundary(snapshot.checkpoints)?.round_id ?? 0,
    through_seq: snapshot.messages.at(-1)?.seq ?? 0,
  };
}

/** Late messages deserve attention even if they have no text or were outside a selected excerpt. */
export function discussionUpdates(snapshot: Timeline, reviewed: DiscussionReview) {
  const boundary = latestBoundary(snapshot.checkpoints);
  const changed = reviewed.round_id !== (boundary?.round_id ?? 0);
  const after = Math.max(reviewed.through_seq, boundary?.boundary_seq ?? 0);
  const messages = snapshot.messages.filter((m) => m.seq > after && !m.is_interrupted && m.kind !== 'system');
  return { changed, messages, boundary, pending: changed || messages.length > 0 };
}

export function checkpointReview(snapshot: RoomSnapshotPayload, reviewed: DiscussionReview, kind: CheckpointKind) {
  const pin = kind === 'blocked' || kind === 'artifact';
  const updates = discussionUpdates(snapshot, reviewed);
  const answering = !pin && (snapshot.room.state === 'agent_speaking' || snapshot.active_turns.length > 0 ||
    Boolean(snapshot.active_turn));
  return { pin, updates, needsReview: pin ? updates.changed : updates.pending, answering };
}

/** A paused room is not a request for this particular person. */
export function unreadMentionsMe(snapshot: RoomSnapshotPayload | undefined, unread: ReadonlySet<string> | undefined, userId: string) {
  if (!snapshot || !userId || !unread?.size || snapshot.room.state === 'archived') return false;
  const me = snapshot.participants.find((p) => p.kind === 'human' && p.owner_user_id === userId &&
    p.room_id === snapshot.room.id && p.status !== 'detached');
  if (!me) return false;
  const boundary = latestBoundary(snapshot.checkpoints)?.boundary_seq ?? 0;
  return snapshot.messages.some((m) => unread.has(m.id) && m.seq > boundary && m.kind === 'chat' &&
    !m.is_interrupted && m.sender_participant_id !== me.id && m.mentions.includes(me.id));
}

/** Resume a real queue or an Agent exchange. Ordinary human chat can start a fresh alignment. */
export function canResumeDiscussion(snapshot: RoomSnapshotPayload) {
  if (snapshot.room.state !== 'awaiting_human') return false;
  const boundary = latestBoundary(snapshot.checkpoints);
  if (currentQueue(snapshot.queued_turns, boundary).some((t) => t.state === 'deferred')) return true;
  return snapshot.messages.some((m) => m.seq > (boundary?.boundary_seq ?? 0) && m.kind === 'chat' && m.turn_run_id);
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
