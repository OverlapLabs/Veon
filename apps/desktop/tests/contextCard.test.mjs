import assert from 'node:assert/strict';
import test from 'node:test';
import { collapseDuplicateContextCards } from '../src/utils/contextCard.ts';

function msg(seq, kind, sender) {
  return {
    id: `m-${seq}`,
    room_id: 'r-1',
    seq,
    sender_participant_id: sender,
    kind,
    content: `msg ${seq}`,
    attachments: [],
    referenced_files: [],
    mentions: [],
    turn_run_id: null,
    reply_to_seq: null,
    turn_input_seq: null,
    decision_id: null,
    is_interrupted: false,
    abort_reason: null,
    created_at: '2026-12-28T05:00:00Z',
  };
}

test('collapseDuplicateContextCards keeps only the original card per participant in the same round', () => {
  const messages = [
    msg(1, 'context_card', 'agent-a'),
    msg(2, 'context_card', 'agent-b'),
    msg(3, 'context_card', 'agent-a'),
    msg(4, 'chat', 'human-1'),
    msg(5, 'context_card', 'agent-a'),
  ];
  const collapsed = collapseDuplicateContextCards(messages, []);
  assert.deepEqual(
    collapsed.map((m) => m.seq),
    [1, 2, 4],
  );
});

test('collapseDuplicateContextCards allows a fresh card after a sealing checkpoint boundary', () => {
  const messages = [
    msg(1, 'context_card', 'agent-a'),
    msg(2, 'context_card', 'agent-a'),
    msg(3, 'chat', 'human-1'),
    msg(4, 'context_card', 'agent-a'),
    msg(5, 'context_card', 'agent-a'),
  ];
  const checkpoints = [{ id: 'cp-1', boundary_seq: 3, resets_context: true }];
  const collapsed = collapseDuplicateContextCards(messages, checkpoints);
  assert.deepEqual(
    collapsed.map((m) => m.seq),
    [1, 3, 4],
  );
});
