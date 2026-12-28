import type { Checkpoint, RoomMessage } from '../types/protocol';

/**
 * Keeps only the original (first) L0 `context_card` message per participant within each
 * discussion round so in-place L0 upgrades (e.g. v1 -> v2 background self-summary) update
 * the original card directly instead of stacking duplicate cards in the feed.
 */
export function collapseDuplicateContextCards(
  messages: RoomMessage[],
  checkpoints: Checkpoint[],
): RoomMessage[] {
  const sealingBoundaries = checkpoints
    .filter((cp) => cp.resets_context)
    .map((cp) => cp.boundary_seq)
    .sort((a, b) => a - b);

  const seenInRound = new Set<string>();
  let boundaryIdx = 0;

  return messages.filter((msg) => {
    while (
      boundaryIdx < sealingBoundaries.length &&
      msg.seq > sealingBoundaries[boundaryIdx]
    ) {
      seenInRound.clear();
      boundaryIdx += 1;
    }
    if (msg.kind !== 'context_card' || !msg.sender_participant_id) {
      return true;
    }
    if (seenInRound.has(msg.sender_participant_id)) {
      return false;
    }
    seenInRound.add(msg.sender_participant_id);
    return true;
  });
}
