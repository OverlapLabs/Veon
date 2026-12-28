import assert from 'node:assert/strict';
import test from 'node:test';
import { readMessages, unreadArrivals } from '../src/utils/unread.ts';

const message = (seq, from = 'peer') => ({ seq, id: String(seq), room_id: 'r', sender_participant_id: from });
const room = {
  participants: [{ id: 'me', kind: 'human', owner_user_id: 'user' }, { id: 'agent', kind: 'agent', owner_user_id: 'user' }],
  messages: [message(1)],
};

test('initial history stays quiet, reconnects only add new messages and repeated events count once', () => {
  const empty = {};
  assert.equal(unreadArrivals(empty, undefined, room.messages, 'user', 'snapshot'), empty);
  const live = unreadArrivals(empty, undefined, [message(2)], 'user', 'live');
  const sync = unreadArrivals(live, room, [message(1), message(2), message(3)], 'user', 'snapshot');
  assert.deepEqual([...sync.r], ['2', '3']);
  assert.equal(unreadArrivals(sync, room, [message(2)], 'user', 'live'), sync);
  assert.equal(unreadArrivals(empty, room, [message(1)], 'user', 'live'), empty);
});

test('messages sent by the viewer stay quiet, messages from their Agent are still incoming', () => {
  const result = unreadArrivals({}, room, [message(2, 'me'), message(3, 'agent')], 'user', 'snapshot');
  assert.deepEqual([...result.r], ['3']);
  const late = unreadArrivals(result, { ...room, messages: [message(3)] }, [message(2)], 'user', 'live');
  assert.deepEqual([...late.r], ['3', '2']);
});

test('a filtered view or delayed read cannot clear a different room or later arrivals', () => {
  const state = { r: new Set(['2', '3', '4']), other: new Set(['2']) };
  const next = readMessages(state, 'r', [message(3), { ...message(2), room_id: 'other' }]);
  assert.deepEqual([...next.r], ['2', '4']);
  assert.deepEqual([...state.r], ['2', '3', '4']);
  assert.equal(next.other, state.other);
  assert.equal(readMessages(next, 'r', [message(3)]), next);
  assert.deepEqual(readMessages(next, 'r', [message(2), message(4)]), { other: state.other });
});

test('metadata-only baseline latest_seq prevents historical page loads from triggering false unreads', () => {
  const empty = {};
  const metadataOnly = { participants: room.participants, messages: [], latest_seq: 50 };
  // Opening the room and loading history [1..50] stays quiet and preserves state reference.
  assert.equal(
    unreadArrivals(empty, metadataOnly, [message(1), message(25), message(50)], 'user', 'snapshot'),
    empty,
  );
  // A live arrival after latest_seq counts as unread, and loading older history keeps only that arrival.
  const withLive = unreadArrivals(empty, metadataOnly, [message(51)], 'user', 'live');
  assert.deepEqual([...withLive.r], ['51']);
  const withOlder = unreadArrivals(
    withLive,
    { ...metadataOnly, messages: [message(51)], latest_seq: 51 },
    [message(10), message(50), message(51)],
    'user',
    'snapshot',
  );
  assert.deepEqual([...withOlder.r], ['51']);
});
