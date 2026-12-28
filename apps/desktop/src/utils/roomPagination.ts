import type { MessageAttachment, RoomMessage, RoomSnapshotPayload } from '../types/protocol';

export const ROOM_MESSAGE_PAGE_SIZE = 80;

export function snapshotLatestSeq(snap?: Pick<RoomSnapshotPayload, 'latest_seq' | 'messages'>): number | null {
  if (!snap) return null;
  const fromMessages = snap.messages.length > 0 ? snap.messages[snap.messages.length - 1].seq : null;
  const fromMeta = snap.latest_seq ?? null;
  if (fromMessages === null) return fromMeta;
  if (fromMeta === null) return fromMessages;
  return Math.max(fromMessages, fromMeta);
}

// Participants have no version. Keep only records replaced by live events while
// this HTTP read was in flight. A later refresh can still remove stale members.
export function mergeLiveMembers(incoming: RoomSnapshotPayload, current?: RoomSnapshotPayload, base?: RoomSnapshotPayload) {
  const participants = new Map(incoming.participants.map((p) => [p.id, p]));
  const contexts = new Map(incoming.contexts.map((c) => [c.participant_id, c]));
  const previous = new Set(base?.participants);
  for (const person of current?.participants ?? []) {
    if (!previous.has(person)) participants.set(person.id, person);
  }
  const priorPackets = new Set(base?.contexts);
  for (const packet of current?.contexts ?? []) {
    const next = contexts.get(packet.participant_id);
    if (next ? packet.version > next.version : !priorPackets.has(packet)) contexts.set(packet.participant_id, packet);
  }
  for (const person of participants.values()) {
    if (person.status === 'detached') contexts.delete(person.id);
  }
  return { participants: [...participants.values()], contexts: [...contexts.values()] };
}

function mergeAttachments(existing: MessageAttachment[], incoming: MessageAttachment[]): MessageAttachment[] {
  if (existing.length === 0 || existing.length !== incoming.length) return incoming;
  return incoming.map((att, idx) => {
    const prev = existing[idx];
    if (!att.data_base64 && prev?.data_base64 && prev.file_name === att.file_name && prev.mime_type === att.mime_type) {
      return { ...att, data_base64: prev.data_base64 };
    }
    return att;
  });
}

export function mergeRoomMessages(existing: RoomMessage[], incoming: RoomMessage[]): RoomMessage[] {
  const byId = new Map<string, RoomMessage>();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) {
    const prev = byId.get(m.id);
    byId.set(
      m.id,
      prev && prev.attachments.length > 0 && m.attachments.length > 0
        ? { ...m, attachments: mergeAttachments(prev.attachments, m.attachments) }
        : m,
    );
  }
  return Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
}

export function mergeSnapshotSeqBounds(
  existing: Pick<RoomSnapshotPayload, 'earliest_seq' | 'latest_seq' | 'has_more_messages'> | undefined,
  incoming: Pick<RoomSnapshotPayload, 'earliest_seq' | 'latest_seq' | 'has_more_messages'>,
  mergedMessages: RoomMessage[],
): { earliest_seq: number | null; latest_seq: number | null; has_more_messages: boolean } {
  const firstLoadedSeq = mergedMessages.length > 0 ? mergedMessages[0].seq : null;
  const lastLoadedSeq = mergedMessages.length > 0 ? mergedMessages[mergedMessages.length - 1].seq : null;

  const earliest = incoming.earliest_seq ?? existing?.earliest_seq ?? firstLoadedSeq;
  const latestCandidates = [existing?.latest_seq, incoming.latest_seq, lastLoadedSeq].filter(
    (v): v is number => v !== null && v !== undefined,
  );
  const latest = latestCandidates.length > 0 ? Math.max(...latestCandidates) : null;

  let hasMore = false;
  if (earliest !== null) {
    hasMore = firstLoadedSeq === null ? true : firstLoadedSeq > earliest;
  } else if (incoming.earliest_seq === undefined && existing?.earliest_seq === undefined) {
    hasMore = Boolean(incoming.has_more_messages ?? existing?.has_more_messages);
  }

  return { earliest_seq: earliest, latest_seq: latest, has_more_messages: hasMore };
}
