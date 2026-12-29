import assert from 'node:assert/strict';
import test from 'node:test';
import { messageLink, parseMessageLink } from '../src/utils/messageLink.ts';

test('message citations allow one exact room and a positive safe sequence only', () => {
  const pos = { room_id: crypto.randomUUID(), seq: 42 };
  const uri = messageLink(pos);
  assert.equal(uri, `veon://rooms/${pos.room_id}/messages/42`);
  assert.deepEqual(parseMessageLink('  ' + uri + ' '), pos);
  for (const link of [
    uri + '?invite=true', uri + '/1', uri.replace('veon://', 'https://'),
    uri.replace('/42', '/042'), uri.replace(pos.room_id,'latest'),
    ...[0, -2, 1.1, 2 ** 53].map(seq => messageLink({ ...pos, seq })),
  ]) assert.equal(parseMessageLink(link), null);
});
