import test from 'node:test';
import assert from 'node:assert/strict';
import { roomEntryError, submitDiscussion } from '../src/utils/roomEntry.ts';

test('room entry distinguishes invalid invites, archived groups, and uncertain writes', () => {
  assert.match(roomEntryError('join',new Error('not found: invite token not found')), /邀请码无效/);
  assert.match(roomEntryError('join','forbidden: invite token has expired'), /已过期/);
  assert.match(roomEntryError('join','orchestrator error: room is archived'), /已归档/);
  assert.match(roomEntryError('create',new TypeError('Failed to fetch')), /避免重复创建/);
  assert.match(roomEntryError('join','request failed: network'), /连接失败/);
  assert.equal(roomEntryError('create','项目已归档'), '项目已归档');
});

const request = { title: '复盘', project_id: 'p', default_turn_limit: 5, mode: 'standalone' };
const snapshot = { room: { id: 'r', title: request.title } };

test('independent discussions may have identical names and different creation IDs', async () => {
  const calls = [];
  const client = { createRoom: async data => { calls.push(data); return snapshot; } };
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await submitDiscussion(request, undefined, client), { status: 'created', snapshot });
  }
  assert.match(calls[0].creation_id, /^[0-9a-f-]{36}$/);
  assert.notEqual(calls[0].creation_id, calls[1].creation_id);
  assert(!request.creation_id);
});

test('lost creation replies are resolved using only the original key, never a title search', async () => {
  for (const err of [new TypeError('Failed to fetch'), 'failed to read server response: EOF',
    'failed to parse server json: EOF', new SyntaxError('EOF'), Object.assign(new Error('Bad gateway'), { status: 502 })]) {
    let id;
    const result = await submitDiscussion(request, undefined, {
      createRoom: async data => { id = data.creation_id; throw err; },
      getCreatedRoom: async key => { assert.equal(key, id); return snapshot; },
    });
    assert.deepEqual(result, { status: 'recovered', snapshot });
  }
});

test('a failed lookup retries only the read and a confirmed absence permits the same write', async () => {
  const writes = [], reads = [];
  const client = {
    createRoom: async data => {
      writes.push(data);
      if (writes.length === 1) throw new Error('request failed: timeout');
      return snapshot;
    },
    getCreatedRoom: async key => {
      reads.push(key);
      if (reads.length === 1) throw new Error('offline');
      return null;
    },
  };
  const first = await submitDiscussion(request, undefined, client);
  const next = await submitDiscussion(request, first, client);
  const creationId = writes[0].creation_id;
  assert.deepEqual(first, { status: 'unknown', creationId });
  assert.deepEqual(next, { status: 'missing', creationId });
  assert.deepEqual(reads, [creationId, creationId]);
  assert.equal(writes.length, 1);
  assert.deepEqual(await submitDiscussion(request, next, client), { status: 'created', snapshot });
  assert.deepEqual(writes, [{ ...request, creation_id: creationId }, { ...request, creation_id: creationId }]);
});

test('a known permission rejection does not trigger a lookup', async () => {
  const denied = Object.assign(new Error('forbidden'), { status: 403 });
  let checked = false;
  await assert.rejects(submitDiscussion(request, undefined, {
    createRoom: async () => { throw denied; },
    getCreatedRoom: async () => { checked = true; },
  }), denied);
  assert.equal(checked, false);
});
