import test from 'node:test';
import assert from 'node:assert/strict';
import { discussionForDraft } from '../src/utils/round.ts';

const old = { id: 'old', kind: 'chat', seq: 1 };
const last = { id: 'last', boundary_seq: 1, round_id: 2, resets_context: true };
const checkpoints = [
  last,
  { ...last, id: 'earlier', round_id: 1 },
  { ...last, id: 'pin', boundary_seq: 3, resets_context: false },
];

test('an empty round never falls back to sealed history or decision messages', () => {
  const messages = [old, { kind: 'decision', seq: 2 }];
  assert.deepEqual(discussionForDraft({ messages, checkpoints }), {
    messages: [], source_checkpoint_id: 'last',
  });
});

test('a pin does not cut the round and an explicit historical anchor is isolated', () => {
  const fresh = { id: 'fresh', kind: 'chat', seq: 3 };
  const room = { checkpoints, messages: [old, fresh] };
  assert.deepEqual(discussionForDraft(room).messages, [fresh]);
  assert.deepEqual(discussionForDraft(room, old), { messages: [old], source_checkpoint_id: null });
  assert.deepEqual(discussionForDraft(room, { ...old, id: 'missing' }).messages, []);
});
