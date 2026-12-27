import type { DecisionAck, DecisionRecord, ParticipantSummary } from '../types/protocol';
import { handoffTargets, showHandoffProgress } from './handoff.ts';

// Receipt ownership survives a session leaving the room. Never infer it from a
// display name or trust conflicting membership and assignment information.
function receiptOwner(decision: DecisionRecord, id: string, participant?: ParticipantSummary) {
  if (participant && (participant.room_id !== decision.room_id || participant.kind !== 'agent')) return;
  const tasks = decision.agent_actions.filter((a) => a.participant_id === id);
  const owner = participant?.owner_user_id ?? tasks[0]?.owner_user_id;
  if (owner && tasks.every((a) => a.owner_user_id === owner)) return owner;
}

/** One explicit adoption per owner satisfies this revision. Session receipts stay intact. */
export function handoffSignoffs(decision: DecisionRecord, participants: ParticipantSummary[]) {
  const members = new Map(participants.map((p) => [p.id, p]));
  const assigned = handoffTargets(decision.agent_actions, participants, decision.room_id);
  const eligible = new Set(assigned.map((p) => p.id));
  const byOwner = new Map<string, DecisionAck[]>();
  const counts = new Map<string, number>();
  for (const { participant_id: id } of decision.acks) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const ack of decision.acks) {
    const id = ack.participant_id;
    if (counts.get(id) !== 1) continue;
    const owner = receiptOwner(decision, id, members.get(id));
    if (!owner) continue;
    const group = byOwner.get(owner) ?? [];
    group.push(ack);
    byOwner.set(owner, group);
  }

  const signed = new Set<string>();
  const unsigned = new Map<string, DecisionAck[]>();
  const active = new Set<DecisionAck>();
  const open = showHandoffProgress(decision);
  for (const [owner, receipts] of byOwner) {
    const adoption = receipts.find((ack) => ack.status === 'adopted');
    if (adoption) {
      signed.add(owner);
      if (open) active.add(adoption);
    } else {
      unsigned.set(owner, receipts);
      if (open) {
        for (const ack of receipts) {
          if (eligible.has(ack.participant_id)) active.add(ack);
        }
      }
    }
  }
  const pendingIds = new Set([...active]
    .filter((a) => ['pending', 'delivered', 'failed'].includes(a.status))
    .map((a) => a.participant_id));
  return {
    assigned, signed, unsigned, total: byOwner.size,
    choices: assigned.filter((p) => pendingIds.has(p.id)),
    visible: decision.acks.filter((ack) => active.has(ack)),
    history: decision.acks.filter((ack) => !active.has(ack)),
  };
}

export type HandoffSignoffs = ReturnType<typeof handoffSignoffs>;
