import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedReceipt } from '../src/utils/reviewedReceipt.ts';

test('receipts distinguish competing devices, signatures, quotes, and pair requests', () => {
  const msg = { id: 'offer', room_id: 'room', sender_participant_id: 'author', kind: 'chat',
    content: 'Only null', reply_to_seq: 1, mentions: [], seq: 2 };
  const author = { id: 'author', kind: 'human', owner_user_id: 'me' };
  const verify = (request = {}, changes = {}, person = {}) => reviewedReceipt({
    room: { id: 'room' }, messages: [{ ...msg, ...changes }], participants: [{ ...author, ...person }],
  }, 'room', 'offer', 'me', { content: msg.content, reply_to_seq: 1, ...request });
  assert.equal(verify()?.seq, 2);
  const agent = { kind: 'agent', adapter_kind: 'codex' };
  assert.equal(verify({ adapter_kind: 'codex' }, {}, agent)?.seq, 2);
  assert.equal(verify({}, {}, agent), undefined);
  assert.equal(verify({ adapter_kind: 'claude_code' }, {}, agent), undefined);
  assert.equal(verify({}, {}, { owner_user_id: 'another' }), undefined);
  for (const change of [{ reply_to_seq: 9 }, { id: 'different' }, { room_id: 'other' },
    { content: 'only null' }, { mentions: ['someone'] }, { is_interrupted: true }]) {
    assert.equal(verify({}, change), undefined);
  }
  assert.equal(verify({ check_with: ['a', 'b'] }, { mentions: ['a', 'b'] })?.seq, 2);
  assert.equal(verify({ check_with: ['a', 'b'] }, { mentions: ['b', 'a'] }), undefined);
});
