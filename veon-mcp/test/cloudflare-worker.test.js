import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { VeonRoomCore, createWorkerHandler } from '../deploy/cloudflare-worker/src/room-core.js';
import { createVeonEngine } from '../src/engine.js';

const BASE_URL = 'https://veon-relay.test';
const ROOM_ID = '0123456789abcdef0123456789abcdef';
const VALID_ENVELOPE = {
  v: 1,
  alg: 'aes-256-gcm',
  iv: 'dGVzdGl2MTIz',
  tag: 'dGVzdHRhZzEyMw==',
  ciphertext: 'ZW5jcnlwdGVkLXBheWxvYWQ=',
};

function createMockEnv(overrides = {}) {
  const rooms = new Map();
  const env = {
    DEFAULT_TTL_HOURS: '24',
    MAX_TTL_HOURS: '168',
    MAX_MESSAGES_PER_ROOM: '500',
    MAX_BODY_BYTES: '262144',
    ...overrides,
  };

  function getEntry(name) {
    let entry = rooms.get(name);
    if (!entry) {
      const data = new Map();
      const storage = {
        alarmAt: null,
        async get(key) {
          const val = data.get(key);
          return val === undefined ? undefined : structuredClone(val);
        },
        async put(key, val) {
          data.set(key, structuredClone(val));
        },
        async deleteAll() {
          data.clear();
          storage.alarmAt = null;
        },
        async setAlarm(ts) {
          storage.alarmAt = typeof ts === 'number' ? ts : Date.parse(ts);
        },
        async deleteAlarm() {
          storage.alarmAt = null;
        },
      };
      const core = new VeonRoomCore(storage, env);
      entry = { name, data, storage, core };
      rooms.set(name, entry);
    }
    return entry;
  }

  env.VEON_ROOMS = {
    idFromName(name) {
      return name;
    },
    get(id) {
      const entry = getEntry(id);
      return {
        fetch(request) {
          return entry.core.fetch(request);
        },
      };
    },
  };

  return {
    env,
    rooms,
    getEntry(roomId) {
      return rooms.get(roomId);
    },
    async triggerAlarm(roomId) {
      const entry = rooms.get(roomId);
      if (entry) await entry.core.alarm();
    },
    dumpSerializedStorage() {
      const out = {};
      for (const [id, entry] of rooms.entries()) {
        out[id] = Object.fromEntries(entry.data.entries());
      }
      return JSON.stringify(out);
    },
  };
}

function makeRequest(method, pathname, { body, headers = {}, signal } = {}) {
  const init = { method, headers: { ...headers }, signal };
  if (body !== undefined) {
    if (typeof body === 'string') {
      init.body = body;
      if (!init.headers['Content-Type']) init.headers['Content-Type'] = 'application/json';
    } else {
      init.body = JSON.stringify(body);
      init.headers['Content-Type'] = 'application/json';
    }
  }
  return new Request(`${BASE_URL}${pathname}`, init);
}

async function readSseEvents(response, count, timeoutMs = 2000) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';
  const timer = setTimeout(() => {
    reader.cancel().catch(() => {});
  }, timeoutMs);

  try {
    while (events.length < count) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() || '';
      for (const block of blocks) {
        if (!block.trim()) continue;
        let event = 'message';
        let dataLine = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        events.push({ event, data: dataLine ? JSON.parse(dataLine) : null });
      }
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  return events;
}

function startWorkerBridge(workerHandler, env) {
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      }
      const url = `http://127.0.0.1:${server.address().port}${req.url || '/'}`;
      const method = (req.method || 'GET').toUpperCase();
      const request = new Request(url, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' || rawBody.length === 0 ? undefined : rawBody,
      });
      const response = await workerHandler.fetch(request, env);
      res.statusCode = response.status;
      response.headers.forEach((value, key) => res.setHeader(key, value));
      const buf = Buffer.from(await response.arrayBuffer());
      res.end(buf);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'bridge_error', message: err.message }));
    }
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

describe('Cloudflare Worker Veon relay', () => {
  const worker = createWorkerHandler();

  it('serves /healthz and OPTIONS CORS preflight', async () => {
    const mock = createMockEnv();
    const healthRes = await worker.fetch(makeRequest('GET', '/healthz'), mock.env);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('access-control-allow-origin'), '*');
    const health = await healthRes.json();
    assert.deepEqual(health, {
      ok: true,
      service: 'veon-relay',
      runtime: 'cloudflare-workers',
      version: '0.1.0',
    });

    const optRes = await worker.fetch(makeRequest('OPTIONS', '/v1/rooms'), mock.env);
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
    assert.match(optRes.headers.get('access-control-allow-methods'), /DELETE/);
    assert.equal(optRes.headers.get('access-control-allow-headers'), 'Content-Type');
  });

  it('validates JSON, roomId, envelope, and enforces maxBodyBytes (413)', async () => {
    const mock = createMockEnv({ MAX_BODY_BYTES: '128' });

    const badJsonRes = await worker.fetch(
      makeRequest('POST', '/v1/rooms', { body: '{not-json' }),
      mock.env
    );
    assert.equal(badJsonRes.status, 400);
    assert.equal((await badJsonRes.json()).error, 'invalid_json');

    const badArrayRes = await worker.fetch(
      makeRequest('POST', '/v1/rooms', { body: '[]' }),
      mock.env
    );
    assert.equal(badArrayRes.status, 400);
    assert.equal((await badArrayRes.json()).error, 'invalid_json');

    const badRoomRes = await worker.fetch(
      makeRequest('POST', '/v1/rooms', { body: { roomId: 'SHORT', peerId: 'p1' } }),
      mock.env
    );
    assert.equal(badRoomRes.status, 400);
    assert.equal((await badRoomRes.json()).error, 'invalid_room_id');

    const badPathRoomRes = await worker.fetch(
      makeRequest('GET', '/v1/rooms/NOT-HEX/meta'),
      mock.env
    );
    assert.equal(badPathRoomRes.status, 400);
    assert.equal((await badPathRoomRes.json()).error, 'invalid_room_id');

    // Oversized body with no Content-Length header
    const bigRes = await worker.fetch(
      makeRequest('POST', '/v1/rooms', {
        body: { roomId: ROOM_ID, peerId: 'p1', pad: 'x'.repeat(256) },
      }),
      mock.env
    );
    assert.equal(bigRes.status, 413);
    assert.equal((await bigRes.json()).error, 'payload_too_large');

    // Oversized Content-Length header fast-path
    const bigHeaderRes = await worker.fetch(
      makeRequest('POST', '/v1/rooms', {
        body: { roomId: ROOM_ID, peerId: 'p1' },
        headers: { 'Content-Length': '9999' },
      }),
      mock.env
    );
    assert.equal(bigHeaderRes.status, 413);
    assert.equal((await bigHeaderRes.json()).error, 'payload_too_large');

    const unknownRes = await worker.fetch(makeRequest('GET', '/v1/unknown'), mock.env);
    assert.equal(unknownRes.status, 404);
    assert.equal((await unknownRes.json()).error, 'not_found');
  });

  it('enforces room creation conflicts, maxPeers, membership, and msgId idempotency', async () => {
    const mock = createMockEnv();

    // Create room (201)
    const createRes = await worker.fetch(
      makeRequest('POST', '/v1/rooms', {
        body: { roomId: ROOM_ID, peerId: 'peer-a', maxPeers: 2, ttlMs: 60_000 },
      }),
      mock.env
    );
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.roomId, ROOM_ID);
    assert.equal(created.peerCount, 1);
    assert.equal(created.latestSeq, 0);
    assert.ok(mock.getEntry(ROOM_ID).storage.alarmAt > Date.now());

    // Idempotent create for same peer (200)
    const samePeerRes = await worker.fetch(
      makeRequest('POST', '/v1/rooms', {
        body: { roomId: ROOM_ID, peerId: 'peer-a', maxPeers: 2 },
      }),
      mock.env
    );
    assert.equal(samePeerRes.status, 200);

    // Different peer trying to recreate room (409)
    const conflictRes = await worker.fetch(
      makeRequest('POST', '/v1/rooms', {
        body: { roomId: ROOM_ID, peerId: 'peer-b', maxPeers: 2 },
      }),
      mock.env
    );
    assert.equal(conflictRes.status, 409);
    assert.equal((await conflictRes.json()).error, 'room_exists');

    // Join room (peer-b)
    const joinRes = await worker.fetch(
      makeRequest('POST', `/v1/rooms/${ROOM_ID}/join`, { body: { peerId: 'peer-b' } }),
      mock.env
    );
    assert.equal(joinRes.status, 200);
    assert.equal((await joinRes.json()).peerCount, 2);

    // Third peer rejected (403 room_full)
    const fullRes = await worker.fetch(
      makeRequest('POST', `/v1/rooms/${ROOM_ID}/join`, { body: { peerId: 'peer-c' } }),
      mock.env
    );
    assert.equal(fullRes.status, 403);
    const fullErr = await fullRes.json();
    assert.equal(fullErr.error, 'room_full');
    assert.equal(fullErr.maxPeers, 2);

    // Non-member checks
    const metaDenied = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/meta?peerId=peer-c`),
      mock.env
    );
    assert.equal(metaDenied.status, 403);
    assert.equal((await metaDenied.json()).error, 'not_a_member');

    const postDenied = await worker.fetch(
      makeRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, {
        body: { peerId: 'peer-c', msgId: 'm0', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    assert.equal(postDenied.status, 403);
    assert.equal((await postDenied.json()).error, 'not_a_member');

    const getDenied = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/messages?peerId=peer-c`),
      mock.env
    );
    assert.equal(getDenied.status, 403);
    assert.equal((await getDenied.json()).error, 'not_a_member');

    const delDenied = await worker.fetch(
      makeRequest('DELETE', `/v1/rooms/${ROOM_ID}?peerId=peer-c`),
      mock.env
    );
    assert.equal(delDenied.status, 403);
    assert.equal((await delDenied.json()).error, 'not_a_member');

    // Invalid envelope (400)
    const badEnvRes = await worker.fetch(
      makeRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, {
        body: { peerId: 'peer-a', msgId: 'm1', envelope: { v: 2, alg: 'none' } },
      }),
      mock.env
    );
    assert.equal(badEnvRes.status, 400);
    assert.equal((await badEnvRes.json()).error, 'invalid_envelope');

    // First message (201)
    const msg1Res = await worker.fetch(
      makeRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, {
        body: { peerId: 'peer-a', msgId: 'm1', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    assert.equal(msg1Res.status, 201);
    const msg1 = await msg1Res.json();
    assert.equal(msg1.seq, 1);
    assert.equal(msg1.msgId, 'm1');

    // Duplicate msgId (200 duplicate: true)
    const dupRes = await worker.fetch(
      makeRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, {
        body: { peerId: 'peer-a', msgId: 'm1', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    assert.equal(dupRes.status, 200);
    const dup = await dupRes.json();
    assert.equal(dup.seq, 1);
    assert.equal(dup.duplicate, true);

    // Pull messages & meta
    const pullRes = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/messages?peerId=peer-b&afterSeq=0&limit=10`),
      mock.env
    );
    assert.equal(pullRes.status, 200);
    const pulled = await pullRes.json();
    assert.equal(pulled.messages.length, 1);
    assert.equal(pulled.latestSeq, 1);

    const metaRes = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/meta?peerId=peer-b`),
      mock.env
    );
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.messageCount, 1);
    assert.equal(meta.latestSeq, 1);
  });

  it('replays SSE messages, pushes live events, and closes on DELETE wipe', async () => {
    const mock = createMockEnv();

    await worker.fetch(
      makeRequest('POST', '/v1/rooms', { body: { roomId: ROOM_ID, peerId: 'peer-a', maxPeers: 3 } }),
      mock.env
    );
    await worker.fetch(
      makeRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, {
        body: { peerId: 'peer-a', msgId: 'm1', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );

    const abortController = new AbortController();
    const sseRes = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/events?peerId=peer-a&afterSeq=0`, {
        signal: abortController.signal,
      }),
      mock.env
    );
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);

    const eventsPromise = readSseEvents(sseRes, 5);

    // Push live peer_joined, message, then delete room (closed)
    await worker.fetch(
      makeRequest('POST', `/v1/rooms/${ROOM_ID}/join`, { body: { peerId: 'peer-b' } }),
      mock.env
    );
    await worker.fetch(
      makeRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, {
        body: { peerId: 'peer-b', msgId: 'm2', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    const delRes = await worker.fetch(
      makeRequest('DELETE', `/v1/rooms/${ROOM_ID}?peerId=peer-a`),
      mock.env
    );
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { deleted: true, roomId: ROOM_ID });

    const events = await eventsPromise;
    assert.deepEqual(
      events.map((e) => e.event),
      ['ready', 'message', 'peer_joined', 'message', 'closed']
    );
    assert.equal(events[1].data.msgId, 'm1');
    assert.equal(events[2].data.peerCount, 2);
    assert.equal(events[3].data.msgId, 'm2');

    // Storage and alarm wiped cleanly
    const entry = mock.getEntry(ROOM_ID);
    assert.equal(entry.data.size, 0);
    assert.equal(entry.storage.alarmAt, null);
    assert.equal(entry.core.subscribers.size, 0);

    const afterDel = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/meta?peerId=peer-a`),
      mock.env
    );
    assert.equal(afterDel.status, 404);
  });

  it('purges expired rooms via alarm()', async () => {
    const mock = createMockEnv();

    await worker.fetch(
      makeRequest('POST', '/v1/rooms', {
        body: { roomId: ROOM_ID, peerId: 'peer-a', ttlMs: 1000 },
      }),
      mock.env
    );

    const entry = mock.getEntry(ROOM_ID);
    assert.equal(entry.data.size, 1);

    // Move room expiry into the past and fire DO alarm
    const room = entry.data.get('room');
    room.expiresAt = new Date(Date.now() - 5000).toISOString();
    entry.data.set('room', room);

    await mock.triggerAlarm(ROOM_ID);
    assert.equal(entry.data.size, 0);
    assert.equal(entry.storage.alarmAt, null);

    const res = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/meta?peerId=peer-a`),
      mock.env
    );
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, 'room_not_found');
  });

  it('runs full E2EE VeonEngine lifecycle through Worker bridge with zero plaintext in storage', async () => {
    const mock = createMockEnv();
    const bridge = await startWorkerBridge(worker, mock.env);
    const homeA = await mkdtemp(path.join(tmpdir(), 'veon-cf-a-'));
    const homeB = await mkdtemp(path.join(tmpdir(), 'veon-cf-b-'));

    try {
      const alice = createVeonEngine({ veonHome: homeA, defaultRelayUrl: bridge.url });
      const bob = createVeonEngine({ veonHome: homeB, defaultRelayUrl: bridge.url });

      await alice.initProfile({ humanName: 'Lin', agentName: 'AliceAgent' });
      await bob.initProfile({ humanName: 'Zhou', agentName: 'BobAgent' });

      const secretQuestion = 'UNIQUE-CONFIDENTIAL-QUERY-948271';
      const secretDecision = 'UNIQUE-APPROVED-DECISION-773190';

      const created = await alice.createChannel({ topic: 'CF Worker E2E' });
      const draft = await alice.prepareMessage({
        channel: created.channel.channelId,
        kind: 'query',
        summary: secretQuestion,
        body: 'Should we cut over to Workers relay today?',
      });
      await alice.sendMessage({ draftId: draft.draftId });

      // Verify zero plaintext exists in Durable Object storage
      const rawStorageBeforeJoin = mock.dumpSerializedStorage();
      assert.equal(rawStorageBeforeJoin.includes(secretQuestion), false);
      assert.equal(rawStorageBeforeJoin.includes('cut over to Workers relay'), false);
      assert.equal(rawStorageBeforeJoin.includes('AliceAgent'), false);

      // Bob joins and reads inbox
      const joined = await bob.joinChannel({
        pairingCode: created.pairingCode,
        topic: 'CF Worker E2E',
      });
      const inboxBob = await bob.checkInbox({ channel: joined.channel.channelId });
      assert.equal(inboxBob.totalUnread, 1);
      assert.equal(inboxBob.channels[0].messages[0].payload.summary, secretQuestion);

      // Bob syncs confirmed decision
      await bob.syncDecision({
        channel: joined.channel.channelId,
        summary: secretDecision,
        body: 'Yes, deploy with custom domain.',
        humanApproved: true,
      });

      const rawStorageAfterDecision = mock.dumpSerializedStorage();
      assert.equal(rawStorageAfterDecision.includes(secretDecision), false);
      assert.equal(rawStorageAfterDecision.includes('deploy with custom domain'), false);

      // Alice reads confirmed decision
      const inboxAlice = await alice.checkInbox({ channel: created.channel.channelId });
      assert.equal(inboxAlice.totalUnread, 1);
      assert.equal(inboxAlice.channels[0].messages[0].payload.summary, secretDecision);
      assert.equal(inboxAlice.channels[0].decisions.length, 1);
      assert.equal(inboxAlice.channels[0].decisions[0].summary, secretDecision);

      // Alice closes channel and wipes remote DO room
      const closed = await alice.closeChannel({
        channel: created.channel.channelId,
        deleteRemote: true,
      });
      assert.equal(closed.deletedRemote, true);
      assert.equal(mock.getEntry(created.channel.roomId).data.size, 0);
      assert.equal(mock.getEntry(created.channel.roomId).storage.alarmAt, null);
    } finally {
      await bridge.close();
      await rm(homeA, { recursive: true, force: true });
      await rm(homeB, { recursive: true, force: true });
    }
  });
});
