import type {
  DecisionAck, DecisionRecord, ParticipantSummary, ReportHandoffAckRequest, RoomSnapshotPayload,
} from '../types/protocol';
import { assignmentState } from './assignmentState.ts';
import { assignmentChoices } from './takeaway.ts';
import { deliveryOf, handoffTargets, showHandoffProgress } from './handoff.ts';

// Receipt ownership survives a session leaving the room. Never infer it from a
// display name or trust conflicting membership and assignment information.
function receiptOwner(decision: DecisionRecord, id: string, participant?: ParticipantSummary) {
  if (participant && (participant.room_id !== decision.room_id || participant.kind !== 'agent')) return;
  const tasks = decision.agent_actions.filter((a) => a.participant_id === id);
  const owner = participant?.owner_user_id ?? tasks[0]?.owner_user_id;
  if (owner && tasks.every((a) => a.owner_user_id === owner)) return owner;
}

/** One explicit adoption per owner satisfies this revision. Session receipts stay intact. */
export function handoffSignoffs(decision: DecisionRecord, participants: ParticipantSummary[], archived = false) {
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
  const open = !archived && showHandoffProgress(decision);
  const covered = new Set<DecisionAck>();
  for (const [owner, receipts] of byOwner) {
    const adoption = receipts.find((ack) => ack.status === 'adopted');
    if (adoption) {
      signed.add(owner);
      // File and session receipts carry no personal answer, even when delivery failed.
      for (const ack of receipts) {
        if (ack.status !== 'adopted' && ack.status !== 'rejected') covered.add(ack);
      }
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
    open, assigned, signed, unsigned, covered, total: byOwner.size,
    choices: assigned.filter((p) => pendingIds.has(p.id)),
    visible: decision.acks.filter((ack) => active.has(ack)),
    history: decision.acks.filter((ack) => !active.has(ack)),
  };
}

export type HandoffSignoffs = ReturnType<typeof handoffSignoffs>;

export function inspectHandoffAnswer(
  snapshot: RoomSnapshotPayload, original: DecisionRecord, userId: string, request: ReportHandoffAckRequest,
) {
  const { room, participants, decisions } = snapshot;
  const decision = decisions.find((d) => d.id === original.id && d.room_id === room.id && d.version === original.version);
  if (!decision || room.id !== original.room_id || room.state === 'archived' || !showHandoffProgress(decision) ||
    decisions.some((d) => d.status === 'confirmed' && d.supersedes_decision_id === decision.id)) return 'closed';
  const id = request.participant_id;
  const agent = participants.find((p) => p.id === id);
  const entries = decision.acks.filter((a) => a.participant_id === id);
  if (entries.length !== 1 || receiptOwner(decision, id, agent) !== userId) return 'closed';
  const ack = entries[0];
  if (ack.status === 'adopted' || ack.status === 'rejected') {
    return ack.status === request.status && (ack.status !== 'rejected' || ack.detail === request.detail)
      ? 'recorded' : 'answered';
  }
  const signoffs = handoffSignoffs(decision, participants);
  if (signoffs.signed.has(userId)) return 'signed';
  return signoffs.choices.some((p) => p.id === id) ? 'retry' : 'closed';
}

/** A signed owner can still take each session's tasks home. This is not a new invitation. */
export function personalHandoffs(
  decision: DecisionRecord, participants: ParticipantSummary[], userId: string, signoffs: HandoffSignoffs,
) {
  if (decision.verification_status === 'verified') return [];
  const waiting = new Set(signoffs.choices.map((p) => p.id));
  return assignmentChoices(decision, participants, userId).flatMap((choice) => {
    const actions = choice.actions.filter((task) => !assignmentState(decision, task).verified);
    if (!actions.length) return [];
    const receipts = decision.acks.filter((a) => a.participant_id === choice.targetId);
    const ack = receipts[0];
    if (receipts.length > 1 || ack?.status === 'rejected') return [];
    const delivery = ack && deliveryOf(ack);
    const needsHelp = Boolean(delivery && (delivery.status === 'failed' ||
      !['veon:original', 'veon:runtime', 'veon:new'].includes(delivery.detail ?? '')));
    return [{
      ...choice, actions, label: choice.recipient + ' · ' + actions.length + ' 项分工',
      ack, canSign: waiting.has(choice.id), delivery, needsHelp,
    }];
  }).sort((a, b) => Number(b.canSign) - Number(a.canSign) || Number(b.needsHelp) - Number(a.needsHelp));
}
