import type { Checkpoint, RoomMessage, RoomSnapshotPayload } from '../types/protocol';

export function latestBoundary(checkpoints: Checkpoint[]) {
  return checkpoints.reduce<Checkpoint | null>((latest, cp) => {
    if (!cp.resets_context) return latest;
    if (!latest || cp.boundary_seq > latest.boundary_seq ||
        (cp.boundary_seq === latest.boundary_seq && cp.round_id > latest.round_id)) return cp;
    return latest;
  }, null);
}

/** A previous round is available only via an explicitly selected message. */
export function discussionForDraft(
  snapshot: Pick<RoomSnapshotPayload, 'checkpoints' | 'messages'>,
  anchor?: RoomMessage,
) {
  const boundary = latestBoundary(snapshot.checkpoints);
  const messages = snapshot.messages.filter((message) =>
    message.kind === 'chat' && (anchor
      ? message.id === anchor.id
      : message.seq > (boundary?.boundary_seq ?? 0)),
  );
  return {
    messages,
    source_checkpoint_id: anchor && boundary && anchor.seq <= boundary.boundary_seq
      ? null : boundary?.id ?? null,
  };
}

/** Apply the same seal after choosing a room or a single Agent's timeline. */
export function roomHistory(messages: RoomMessage[], boundary?: Checkpoint | null) {
  if (!boundary) return { count: 0, current: messages };
  const current = messages.filter((message) => message.seq > boundary.boundary_seq);
  return { count: messages.length - current.length, current };
}
