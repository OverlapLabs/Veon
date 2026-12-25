import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  VeonRoomCore,
  createWorkerHandler,
  MemoryRoomStorage,
  SqlRoomStorage,
  verifyEd25519Spki,
} from '../deploy/cloudflare-worker/src/room-core.js';
import { createRelayServer } from '../src/relay-server.js';
import { createVeonEngine } from '../src/engine.js';
import {
  generateEd25519Keypair,
  signEd25519,
  canonicalRelaySignString,
  solvePow,
} from '../src/crypto.js';

const BASE_URL = 'https://veon-relay.test';
const ROOM_ID = '0123456789abcdef0123456789abcdef';
const VALID_ENVELOPE = {
  v: 1,
  alg: 'aes-256-gcm',
  iv: 'dGVzdGl2MTIz',
  tag: 'dGVzdHRhZzEyMw==',
  ciphertext: 'ZW5jcnlwdGVkLXBheWxvYWQ=',
};

function createMockWebSocketPair() {
  const clientReceived = [];
  let closed = false;
  let closeInfo = null;

  const client = {
    received: clientReceived,
    get closed() {
      return closed;
    },
    get closeInfo() {
      return closeInfo;
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      closed = true;
      closeInfo = { code, reason };
    },
  };

  const server = {
    get closed() {
      return closed;
    },
    send(data) {
      if (closed) throw new Error('WebSocket closed');
      clientReceived.push(data);
    },
    close(code = 1000, reason = '') {
      client.close(code, reason);
    },
    accept() {},
  };

  return { client, server };
}

function createMockEnv(overrides = {}, coreOptions = {}) {
  const rooms = new Map();
  const env = {
    DEFAULT_TTL_HOURS: '24',
    MAX_TTL_HOURS: '168',
    MAX_MESSAGES_PER_ROOM: '500',
    MAX_BODY_BYTES: '262144',
    VEON_POW_BITS: '0',
    ...overrides,
  };

  function getEntry(name) {
    let entry = rooms.get(name);
    if (!entry) {
      const storage = new MemoryRoomStorage();
      const acceptedSockets = [];
      let autoResponsePair = null;

      const ctx = {
        storage,
        acceptWebSocket(ws, tags = []) {
          acceptedSockets.push({ ws, tags: [...tags] });
        },
        getWebSockets(tag) {
          return acceptedSockets
            .filter((item) => !item.ws.closed && (!tag || item.tags.includes(tag)))
            .map((item) => item.ws);
        },
        setWebSocketAutoResponse(pair) {
          autoResponsePair = pair;
        },
        getAutoResponsePair() {
          return autoResponsePair;
        },
      };

      const resolvedCoreOpts = {
        createWebSocketPair: createMockWebSocketPair,
        ...coreOptions,
      };
      const core = new VeonRoomCore(ctx, env, resolvedCoreOpts);
      entry = {
        name,
        storage,
        ctx,
        acceptedSockets,
        core,
        simulateHibernation() {
          // Wipe all in-memory VeonRoomCore instance state while preserving DO storage + Hibernation sockets
          entry.core = new VeonRoomCore(ctx, env, resolvedCoreOpts);
          return entry.core;
        },
      };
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
        out[id] = entry.storage.dump();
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

function makeSignedRequest(
  method,
  pathnameWithQuery,
  keypair,
  { body, includePubKey = false, ts = String(Date.now()), powNonce, headers = {} } = {}
) {
  const url = new URL(`${BASE_URL}${pathnameWithQuery}`);
  const rawBody =
    body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const canonical = canonicalRelaySignString({
    method,
    pathname: url.pathname,
    ts,
    body: rawBody,
  });
  const sig = signEd25519(keypair.privateKeyPem, canonical);
  const reqHeaders = {
    'X-Veon-Peer': keypair.peerId,
    'X-Veon-Ts': ts,
    'X-Veon-Sig': sig,
    ...headers,
  };
  if (includePubKey) {
    reqHeaders['X-Veon-PubKey'] = keypair.publicKeyB64;
  }
  if (powNonce !== undefined) {
    reqHeaders['X-Veon-PoW'] = powNonce;
  }
  if (body !== undefined) {
    reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json';
  }
  return new Request(url.toString(), {
    method,
    headers: reqHeaders,
    body: body === undefined ? undefined : rawBody,
  });
}

function signWsUrl(roomId, keypair, { afterSeq = 0, ts = String(Date.now()) } = {}) {
  const pathname = `/v1/rooms/${roomId}/ws`;
  const canonical = canonicalRelaySignString({ method: 'GET', pathname, ts, body: '' });
  const sig = signEd25519(keypair.privateKeyPem, canonical);
  const qs = new URLSearchParams({
    peerId: keypair.peerId,
    ts,
    sig,
    afterSeq: String(afterSeq),
  });
  return `${pathname}?${qs.toString()}`;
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

describe('Cloudflare Worker Veon relay (v1.1 hardened)', () => {
  const worker = createWorkerHandler();

  it('serves /healthz with push="ws", OPTIONS CORS, and returns 410 on deprecated /events SSE', async () => {
    const mock = createMockEnv();

    const healthRes = await worker.fetch(makeRequest('GET', '/healthz'), mock.env);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await healthRes.json(), {
      ok: true,
      service: 'veon-relay',
      runtime: 'cloudflare-workers',
      version: '0.1.0',
      push: 'ws',
    });

    const optRes = await worker.fetch(makeRequest('OPTIONS', '/v1/rooms'), mock.env);
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
    assert.match(optRes.headers.get('access-control-allow-methods'), /DELETE/);
    assert.match(optRes.headers.get('access-control-allow-headers'), /X-Veon-Sig/);
    assert.match(optRes.headers.get('access-control-allow-headers'), /X-Veon-PoW/);

    const sseRes = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/events?peerId=peer_a`),
      mock.env
    );
    assert.equal(sseRes.status, 410);
    assert.equal((await sseRes.json()).error, 'SSE_DEPRECATED_USE_WS');
  });

  it('validates JSON, roomId, and enforces maxBodyBytes (413)', async () => {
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

    const bigRes = await worker.fetch(
      makeRequest('POST', '/v1/rooms', {
        body: { roomId: ROOM_ID, peerId: 'p1', pad: 'x'.repeat(256) },
      }),
      mock.env
    );
    assert.equal(bigRes.status, 413);
    assert.equal((await bigRes.json()).error, 'payload_too_large');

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

  it('enforces strict Ed25519 auth, peerId derivation, privacy (no peers[]), senderId check, and creator-only DELETE', async () => {
    const mock = createMockEnv({ VEON_POW_BITS: '0' });
    const alice = generateEd25519Keypair();
    const bob = generateEd25519Keypair();
    const carol = generateEd25519Keypair();

    // Unauthenticated create -> 401
    const unauthCreate = await worker.fetch(
      makeRequest('POST', '/v1/rooms', { body: { roomId: ROOM_ID, peerId: alice.peerId } }),
      mock.env
    );
    assert.equal(unauthCreate.status, 401);
    assert.equal((await unauthCreate.json()).error, 'AUTH_REQUIRED');

    // Spoofed X-Veon-Peer vs derived pubkey -> 401
    const spoofedPeerReq = makeSignedRequest('POST', '/v1/rooms', alice, {
      body: { roomId: ROOM_ID, peerId: alice.peerId },
      includePubKey: true,
      headers: { 'X-Veon-Peer': bob.peerId },
    });
    const spoofedPeerRes = await worker.fetch(spoofedPeerReq, mock.env);
    assert.equal(spoofedPeerRes.status, 401);
    assert.equal((await spoofedPeerRes.json()).error, 'PEER_PUBKEY_MISMATCH');

    // Mismatched body.peerId vs X-Veon-Peer -> 403
    const bodyMismatchRes = await worker.fetch(
      makeSignedRequest('POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: bob.peerId },
        includePubKey: true,
      }),
      mock.env
    );
    assert.equal(bodyMismatchRes.status, 403);
    assert.equal((await bodyMismatchRes.json()).error, 'PEER_MISMATCH');

    // Expired timestamp (>300s) -> 401
    const expiredRes = await worker.fetch(
      makeSignedRequest('POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId },
        includePubKey: true,
        ts: String(Date.now() - 360_000),
      }),
      mock.env
    );
    assert.equal(expiredRes.status, 401);
    assert.equal((await expiredRes.json()).error, 'AUTH_TIMESTAMP_EXPIRED');

    // Invalid signature -> 401
    const badSigRes = await worker.fetch(
      makeSignedRequest('POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId },
        includePubKey: true,
        headers: { 'X-Veon-Sig': 'A'.repeat(86) },
      }),
      mock.env
    );
    assert.equal(badSigRes.status, 401);
    assert.equal((await badSigRes.json()).error, 'INVALID_SIGNATURE');

    // Valid signed create -> 201, peers[] stripped!
    const createRes = await worker.fetch(
      makeSignedRequest('POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId, maxPeers: 2, ttlMs: 60_000 },
        includePubKey: true,
      }),
      mock.env
    );
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.roomId, ROOM_ID);
    assert.equal(created.peerCount, 1);
    assert.equal(created.maxPeers, 2);
    assert.equal(created.messageCount, 0);
    assert.equal(created.latestSeq, 0);
    assert.equal('peers' in created, false, 'roomSummary must strip peers[] on create');
    assert.ok(mock.getEntry(ROOM_ID).storage.alarmAt > Date.now());

    // Idempotent create for creator -> 200
    const idempCreate = await worker.fetch(
      makeSignedRequest('POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId, maxPeers: 2 },
        includePubKey: true,
      }),
      mock.env
    );
    assert.equal(idempCreate.status, 200);

    // Different peer trying to create same room -> 409
    const conflictCreate = await worker.fetch(
      makeSignedRequest('POST', '/v1/rooms', bob, {
        body: { roomId: ROOM_ID, peerId: bob.peerId, maxPeers: 2 },
        includePubKey: true,
      }),
      mock.env
    );
    assert.equal(conflictCreate.status, 409);
    assert.equal((await conflictCreate.json()).error, 'room_exists');

    // Unauthenticated join -> 401
    const unauthJoin = await worker.fetch(
      makeRequest('POST', `/v1/rooms/${ROOM_ID}/join`, { body: { peerId: bob.peerId } }),
      mock.env
    );
    assert.equal(unauthJoin.status, 401);

    // Bob joins with valid Ed25519 signature -> 200, peers[] stripped
    const joinRes = await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/join`, bob, {
        body: { peerId: bob.peerId },
        includePubKey: true,
      }),
      mock.env
    );
    assert.equal(joinRes.status, 200);
    const joined = await joinRes.json();
    assert.equal(joined.peerCount, 2);
    assert.equal('peers' in joined, false, 'roomSummary must strip peers[] on join');

    // Carol rejected -> 403 room_full
    const fullRes = await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/join`, carol, {
        body: { peerId: carol.peerId },
        includePubKey: true,
      }),
      mock.env
    );
    assert.equal(fullRes.status, 403);
    assert.equal((await fullRes.json()).error, 'room_full');

    // Meta: unauth -> 401, non-member Carol -> 403, member Bob -> 200 (no peers[])
    const metaUnauth = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/meta`),
      mock.env
    );
    assert.equal(metaUnauth.status, 401);

    const metaCarol = await worker.fetch(
      makeSignedRequest('GET', `/v1/rooms/${ROOM_ID}/meta`, carol),
      mock.env
    );
    assert.equal(metaCarol.status, 403);
    assert.equal((await metaCarol.json()).error, 'not_a_member');

    const metaBob = await worker.fetch(
      makeSignedRequest('GET', `/v1/rooms/${ROOM_ID}/meta`, bob),
      mock.env
    );
    assert.equal(metaBob.status, 200);
    const meta = await metaBob.json();
    assert.equal(meta.peerCount, 2);
    assert.equal(meta.messageCount, 0);
    assert.equal('peers' in meta, false, 'roomSummary must strip peers[] on meta');

    // POST /messages: unauth -> 401, spoofed senderId -> 403, spoofed peerId -> 403, non-member -> 403
    const msgUnauth = await worker.fetch(
      makeRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, {
        body: { peerId: alice.peerId, msgId: 'm0', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    assert.equal(msgUnauth.status, 401);

    const msgSpoofSender = await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, bob, {
        body: { peerId: bob.peerId, senderId: alice.peerId, msgId: 'm0', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    assert.equal(msgSpoofSender.status, 403);
    assert.equal((await msgSpoofSender.json()).error, 'SENDER_MISMATCH');

    const msgSpoofPeer = await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, bob, {
        body: { peerId: alice.peerId, msgId: 'm0', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    assert.equal(msgSpoofPeer.status, 403);
    assert.equal((await msgSpoofPeer.json()).error, 'PEER_MISMATCH');

    const msgCarol = await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, carol, {
        body: { peerId: carol.peerId, msgId: 'm0', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    assert.equal(msgCarol.status, 403);
    assert.equal((await msgCarol.json()).error, 'not_a_member');

    // Valid POST /messages + duplicate idempotency + GET /messages
    const msg1Res = await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, alice, {
        body: { peerId: alice.peerId, senderId: alice.peerId, msgId: 'm1', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    assert.equal(msg1Res.status, 201);
    assert.equal((await msg1Res.json()).seq, 1);

    const dupRes = await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, alice, {
        body: { peerId: alice.peerId, msgId: 'm1', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    assert.equal(dupRes.status, 200);
    assert.equal((await dupRes.json()).duplicate, true);

    const pullUnauth = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/messages?peerId=${bob.peerId}`),
      mock.env
    );
    assert.equal(pullUnauth.status, 401);

    const pullBob = await worker.fetch(
      makeSignedRequest('GET', `/v1/rooms/${ROOM_ID}/messages?afterSeq=0&limit=10`, bob),
      mock.env
    );
    assert.equal(pullBob.status, 200);
    const pulled = await pullBob.json();
    assert.equal(pulled.messages.length, 1);
    assert.equal(pulled.messages[0].senderId, alice.peerId);

    // Creator-only DELETE: Bob (joined member) -> 403 CREATOR_ONLY; Carol -> 403 not_a_member; Alice -> 200
    const bobDelete = await worker.fetch(
      makeSignedRequest('DELETE', `/v1/rooms/${ROOM_ID}`, bob),
      mock.env
    );
    assert.equal(bobDelete.status, 403);
    assert.equal((await bobDelete.json()).error, 'CREATOR_ONLY');

    const carolDelete = await worker.fetch(
      makeSignedRequest('DELETE', `/v1/rooms/${ROOM_ID}`, carol),
      mock.env
    );
    assert.equal(carolDelete.status, 403);
    assert.equal((await carolDelete.json()).error, 'not_a_member');

    const aliceDelete = await worker.fetch(
      makeSignedRequest('DELETE', `/v1/rooms/${ROOM_ID}`, alice),
      mock.env
    );
    assert.equal(aliceDelete.status, 200);
    assert.deepEqual(await aliceDelete.json(), { deleted: true, roomId: ROOM_ID });

    // Authenticated meta after DELETE -> 404
    const afterDel = await worker.fetch(
      makeSignedRequest('GET', `/v1/rooms/${ROOM_ID}/meta`, alice),
      mock.env
    );
    assert.equal(afterDel.status, 404);
    assert.equal((await afterDel.json()).error, 'room_not_found');
  });

  it('enforces 18-bit SHA-256 PoW on POST /v1/rooms (defaults to 18 when unset)', async () => {
    const mock = createMockEnv({ VEON_POW_BITS: undefined });
    const alice = generateEd25519Keypair();
    const ts = String(Date.now());

    // Missing X-Veon-PoW -> 400 POW_REQUIRED
    const missingPow = await worker.fetch(
      makeSignedRequest('POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId },
        includePubKey: true,
        ts,
      }),
      mock.env
    );
    assert.equal(missingPow.status, 400);
    assert.equal((await missingPow.json()).error, 'POW_REQUIRED');

    // Invalid X-Veon-PoW -> 400 INVALID_POW
    const badPow = await worker.fetch(
      makeSignedRequest('POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId },
        includePubKey: true,
        ts,
        powNonce: 'definitely-not-valid-nonce',
      }),
      mock.env
    );
    assert.equal(badPow.status, 400);
    assert.equal((await badPow.json()).error, 'INVALID_POW');

    // Real 18-bit PoW nonce -> 201 Created
    const nonce = solvePow({ roomId: ROOM_ID, peerId: alice.peerId, ts, bits: 18 });
    const validPow = await worker.fetch(
      makeSignedRequest('POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId },
        includePubKey: true,
        ts,
        powNonce: nonce,
      }),
      mock.env
    );
    assert.equal(validPow.status, 201);
    assert.equal((await validPow.json()).roomId, ROOM_ID);
  });

  it('enforces VEON_RATE_LIMIT binding on /v1/rooms* and returns 429 RATE_LIMITED', async () => {
    const seenKeys = [];
    let allow = false;
    const mock = createMockEnv({
      VEON_RATE_LIMIT: {
        async limit({ key }) {
          seenKeys.push(key);
          return { success: allow };
        },
      },
    });

    // /healthz bypasses rate limiter
    const healthRes = await worker.fetch(makeRequest('GET', '/healthz'), mock.env);
    assert.equal(healthRes.status, 200);
    assert.equal(seenKeys.length, 0);

    // /v1/rooms with CF-Connecting-IP -> 429 RATE_LIMITED
    const limitedRes = await worker.fetch(
      makeRequest('POST', '/v1/rooms', {
        body: { roomId: ROOM_ID, peerId: 'peer_x' },
        headers: { 'CF-Connecting-IP': '203.0.113.42' },
      }),
      mock.env
    );
    assert.equal(limitedRes.status, 429);
    assert.equal((await limitedRes.json()).error, 'RATE_LIMITED');
    assert.deepEqual(seenKeys, ['203.0.113.42']);

    // /v1/rooms/:id/meta without CF-Connecting-IP falls back to 'unknown'
    const limitedFallback = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/meta`),
      mock.env
    );
    assert.equal(limitedFallback.status, 429);
    assert.deepEqual(seenKeys, ['203.0.113.42', 'unknown']);

    // Allowing passes through to normal auth handling
    allow = true;
    const allowedRes = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/meta`),
      mock.env
    );
    assert.equal(allowedRes.status, 401);
  });

  it('scales RoomStorageAdapter to 500 x 64 KiB envelopes, prunes at 501, and wipes on alarm()', async () => {
    const mock = createMockEnv({ VEON_POW_BITS: '0', MAX_MESSAGES_PER_ROOM: '500' });
    const alice = generateEd25519Keypair();

    const createRes = await worker.fetch(
      makeSignedRequest('POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId, ttlMs: 60_000 },
        includePubKey: true,
      }),
      mock.env
    );
    assert.equal(createRes.status, 201);

    const entry = mock.getEntry(ROOM_ID);
    const payload64KiB = 'A'.repeat(64 * 1024);
    const largeEnv = { ...VALID_ENVELOPE, ciphertext: payload64KiB };

    // Insert 500 x 64 KiB envelopes directly through RoomStorageAdapter (same path as POST /messages)
    for (let i = 1; i <= 500; i++) {
      const rec = entry.storage.appendMessage(
        {
          msgId: `msg-${i}`,
          senderId: alice.peerId,
          receivedAt: new Date().toISOString(),
          envelope: largeEnv,
        },
        500
      );
      assert.equal(rec.seq, i);
    }
    assert.equal(entry.storage.countMessages(), 500);

    // 501st message via HTTP POST /messages prunes oldest (seq 1)
    const msg501Res = await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, alice, {
        body: { peerId: alice.peerId, msgId: 'msg-501', envelope: largeEnv },
      }),
      mock.env
    );
    assert.equal(msg501Res.status, 201);
    assert.equal((await msg501Res.json()).seq, 501);
    assert.equal(entry.storage.countMessages(), 500);

    const listed = entry.storage.listMessages({ afterSeq: 0 });
    assert.equal(listed.length, 500);
    assert.equal(listed[0].seq, 2);
    assert.equal(listed[499].seq, 501);
    assert.equal(listed[499].envelope.ciphertext.length, 64 * 1024);

    // Expire room and trigger alarm() -> wipes all rows + alarm
    entry.storage.meta.expiresAt = new Date(Date.now() - 5000).toISOString();
    await mock.triggerAlarm(ROOM_ID);
    assert.equal(entry.storage.getMeta(), null);
    assert.equal(entry.storage.countPeers(), 0);
    assert.equal(entry.storage.countMessages(), 0);
    assert.equal(entry.storage.alarmAt, null);

    // Also validate SqlRoomStorage directly against real SQLite when node:sqlite is available
    let sqliteMod = null;
    try {
      sqliteMod = await import('node:sqlite');
    } catch {
      sqliteMod = null;
    }
    if (sqliteMod?.DatabaseSync) {
      const db = new sqliteMod.DatabaseSync(':memory:');
      let sqlAlarm = null;
      const sqlBacking = {
        sql: {
          exec(query, ...bindings) {
            const stmt = db.prepare(query);
            const upper = query.trim().toUpperCase();
            if (upper.startsWith('SELECT') || upper.startsWith('PRAGMA')) {
              const rows = stmt.all(...bindings);
              return { toArray: () => rows, one: () => rows[0] };
            }
            stmt.run(...bindings);
            return { toArray: () => [] };
          },
        },
        async setAlarm(ts) {
          sqlAlarm = ts;
        },
        async deleteAlarm() {
          sqlAlarm = null;
        },
        async deleteAll() {
          db.exec('DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS peers; DROP TABLE IF EXISTS room_meta;');
          sqlAlarm = null;
        },
      };
      try {
        const sqlStore = new SqlRoomStorage(sqlBacking);
        const nowIso = new Date().toISOString();
        sqlStore.createRoom(
          {
            roomId: ROOM_ID,
            creatorPeerId: alice.peerId,
            maxPeers: 2,
            ttlMs: 60_000,
            createdAt: nowIso,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            nextSeq: 1,
          },
          { peerId: alice.peerId, pubKey: alice.publicKeyB64, role: 'creator', joinedAt: nowIso }
        );
        await sqlStore.setAlarm(Date.now() + 60_000);
        assert.ok(sqlAlarm > Date.now());

        for (let i = 1; i <= 501; i++) {
          sqlStore.appendMessage(
            { msgId: `sql-m-${i}`, senderId: alice.peerId, receivedAt: nowIso, envelope: largeEnv },
            500
          );
        }
        assert.equal(sqlStore.countMessages(), 500);
        const sqlMsgs = sqlStore.listMessages({ afterSeq: 0 });
        assert.equal(sqlMsgs.length, 500);
        assert.equal(sqlMsgs[0].seq, 2);
        assert.equal(sqlMsgs[499].seq, 501);
        assert.equal(sqlMsgs[499].envelope.ciphertext.length, 64 * 1024);

        await sqlStore.deleteAll();
        assert.equal(sqlAlarm, null);
        assert.equal(sqlStore.getMeta(), null);
        assert.equal(sqlStore.countMessages(), 0);
      } finally {
        db.close();
      }
    }
  });

  it('supports WebSocket Hibernation: signed /ws upgrade, afterSeq replay, hibernation wipe broadcast, ping/pong, and DELETE close', async () => {
    const mock = createMockEnv({ VEON_POW_BITS: '0' });
    const alice = generateEd25519Keypair();
    const bob = generateEd25519Keypair();
    const carol = generateEd25519Keypair();

    // Create room + Bob joins + 2 messages posted before WS connect
    await worker.fetch(
      makeSignedRequest('POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId, maxPeers: 2 },
        includePubKey: true,
      }),
      mock.env
    );
    await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/join`, bob, {
        body: { peerId: bob.peerId },
        includePubKey: true,
      }),
      mock.env
    );
    await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, alice, {
        body: { peerId: alice.peerId, msgId: 'm1', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, alice, {
        body: { peerId: alice.peerId, msgId: 'm2', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );

    // Unauth /ws -> 401
    const wsUnauth = await worker.fetch(
      makeRequest('GET', `/v1/rooms/${ROOM_ID}/ws?peerId=${bob.peerId}`, {
        headers: { Upgrade: 'websocket' },
      }),
      mock.env
    );
    assert.equal(wsUnauth.status, 401);

    // Expired /ws query timestamp (>60s) -> 401
    const wsExpired = await worker.fetch(
      makeRequest('GET', signWsUrl(ROOM_ID, bob, { ts: String(Date.now() - 90_000) }), {
        headers: { Upgrade: 'websocket' },
      }),
      mock.env
    );
    assert.equal(wsExpired.status, 401);
    assert.equal((await wsExpired.json()).error, 'AUTH_TIMESTAMP_EXPIRED');

    // Non-member Carol /ws -> 403
    const wsCarol = await worker.fetch(
      makeRequest('GET', signWsUrl(ROOM_ID, carol), {
        headers: { Upgrade: 'websocket' },
      }),
      mock.env
    );
    assert.equal(wsCarol.status, 403);
    assert.equal((await wsCarol.json()).error, 'not_a_member');

    // Missing Upgrade header -> 426
    const wsNoUpgrade = await worker.fetch(
      makeRequest('GET', signWsUrl(ROOM_ID, bob)),
      mock.env
    );
    assert.equal(wsNoUpgrade.status, 426);
    assert.equal((await wsNoUpgrade.json()).error, 'UPGRADE_REQUIRED');

    // Valid signed /ws with afterSeq=1 -> 101 + replays m2 then ready(latestSeq=2)
    const wsRes = await worker.fetch(
      makeRequest('GET', signWsUrl(ROOM_ID, bob, { afterSeq: 1 }), {
        headers: { Upgrade: 'websocket' },
      }),
      mock.env
    );
    assert.equal(wsRes.status, 101);
    const bobWs = wsRes.webSocket;
    assert.ok(bobWs);
    assert.equal(bobWs.received.length, 2);
    const replayFrame = JSON.parse(bobWs.received[0]);
    const readyFrame = JSON.parse(bobWs.received[1]);
    assert.equal(replayFrame.type, 'message');
    assert.equal(replayFrame.data.seq, 2);
    assert.equal(replayFrame.data.msgId, 'm2');
    assert.deepEqual(readyFrame, { type: 'ready', latestSeq: 2 });

    // Simulate Durable Object hibernation wipe (brand new VeonRoomCore instance sharing storage + ctx.getWebSockets())
    const entry = mock.getEntry(ROOM_ID);
    const prevCore = entry.core;
    const freshCore = entry.simulateHibernation();
    assert.notEqual(freshCore, prevCore);

    // Ping -> Pong via webSocketMessage on fresh instance
    const serverWs = entry.ctx.getWebSockets(bob.peerId)[0];
    assert.ok(serverWs);
    freshCore.webSocketMessage(serverWs, 'ping');
    assert.equal(bobWs.received[2], 'pong');

    // POST new message after hibernation wake -> broadcasts to hibernated socket via ctx.getWebSockets()
    const msg3Res = await worker.fetch(
      makeSignedRequest('POST', `/v1/rooms/${ROOM_ID}/messages`, alice, {
        body: { peerId: alice.peerId, msgId: 'm3', envelope: VALID_ENVELOPE },
      }),
      mock.env
    );
    assert.equal(msg3Res.status, 201);
    assert.equal(bobWs.received.length, 4);
    const liveFrame = JSON.parse(bobWs.received[3]);
    assert.equal(liveFrame.type, 'message');
    assert.equal(liveFrame.data.seq, 3);
    assert.equal(liveFrame.data.msgId, 'm3');

    // Creator DELETE after hibernation -> broadcasts room_closed and closes socket
    const delRes = await worker.fetch(
      makeSignedRequest('DELETE', `/v1/rooms/${ROOM_ID}`, alice),
      mock.env
    );
    assert.equal(delRes.status, 200);
    assert.equal(bobWs.received.length, 5);
    assert.deepEqual(JSON.parse(bobWs.received[4]), { type: 'room_closed', roomId: ROOM_ID });
    assert.equal(bobWs.closed, true);
    assert.equal(entry.ctx.getWebSockets().length, 0);
  });

  it('runs full E2EE VeonEngine lifecycle through Worker bridge with strict Ed25519 auth, 18-bit PoW, and zero plaintext in storage', async () => {
    const strictWorker = createWorkerHandler();
    const mock = createMockEnv({ VEON_POW_BITS: '18' });
    const bridge = await startWorkerBridge(strictWorker, mock.env);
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
      const roomStorage = mock.getEntry(created.channel.roomId).storage;
      assert.equal(roomStorage.getMeta(), null);
      assert.equal(roomStorage.countPeers(), 0);
      assert.equal(roomStorage.countMessages(), 0);
      assert.equal(roomStorage.alarmAt, null);
    } finally {
      await bridge.close();
      await rm(homeA, { recursive: true, force: true });
      await rm(homeB, { recursive: true, force: true });
    }
  });
});

describe('Hardened Node relay server (src/relay-server.js)', () => {
  async function signedFetch(baseUrl, method, pathnameWithQuery, keypair, opts = {}) {
    const url = new URL(`${baseUrl}${pathnameWithQuery}`);
    const ts = opts.ts ?? String(Date.now());
    const rawBody = opts.body === undefined ? '' : JSON.stringify(opts.body);
    const canonical = canonicalRelaySignString({
      method,
      pathname: url.pathname,
      ts,
      body: rawBody,
    });
    const sig = signEd25519(keypair.privateKeyPem, canonical);
    const headers = {
      'X-Veon-Peer': keypair.peerId,
      'X-Veon-Ts': ts,
      'X-Veon-Sig': sig,
      ...(opts.includePubKey ? { 'X-Veon-PubKey': keypair.publicKeyB64 } : {}),
      ...(opts.powNonce ? { 'X-Veon-PoW': opts.powNonce } : {}),
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    };
    return fetch(url.toString(), {
      method,
      headers,
      body: opts.body === undefined ? undefined : rawBody,
      signal: opts.signal,
    });
  }

  it('enforces Ed25519 auth, SSE header+query auth, creator-only DELETE, strips peers[], and persists keys across restart', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'veon-node-relay-'));
    const alice = generateEd25519Keypair();
    const bob = generateEd25519Keypair();

    let relay = createRelayServer({ host: '127.0.0.1', port: 0, dataDir });
    let addr = await relay.start();

    try {
      // /healthz returns push: 'sse'
      const healthRes = await fetch(`${addr.url}/healthz`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.push, 'sse');

      // Unauth create rejected (401)
      const unauthCreate = await fetch(`${addr.url}/v1/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: ROOM_ID, peerId: alice.peerId }),
      });
      assert.equal(unauthCreate.status, 401);

      // Signed create (201) without peers[]
      const createRes = await signedFetch(addr.url, 'POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId, maxPeers: 2 },
        includePubKey: true,
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal('peers' in created, false);
      assert.equal(created.peerCount, 1);

      // Bob joins with signed request
      const joinRes = await signedFetch(addr.url, 'POST', `/v1/rooms/${ROOM_ID}/join`, bob, {
        body: { peerId: bob.peerId },
        includePubKey: true,
      });
      assert.equal(joinRes.status, 200);
      assert.equal('peers' in (await joinRes.json()), false);

      // Alice posts a message; spoofed senderId blocked
      const spoofRes = await signedFetch(addr.url, 'POST', `/v1/rooms/${ROOM_ID}/messages`, bob, {
        body: { peerId: bob.peerId, senderId: alice.peerId, msgId: 'm0', envelope: VALID_ENVELOPE },
      });
      assert.equal(spoofRes.status, 403);
      assert.equal((await spoofRes.json()).error, 'SENDER_MISMATCH');

      const msgRes = await signedFetch(addr.url, 'POST', `/v1/rooms/${ROOM_ID}/messages`, alice, {
        body: { peerId: alice.peerId, senderId: alice.peerId, msgId: 'm1', envelope: VALID_ENVELOPE },
      });
      assert.equal(msgRes.status, 201);

      // SSE: unauth rejected (401); expired query ts rejected (401); signed header & query params accepted (200)
      const sseUnauth = await fetch(`${addr.url}/v1/rooms/${ROOM_ID}/events?peerId=${bob.peerId}`);
      assert.equal(sseUnauth.status, 401);

      const expiredSseTs = String(Date.now() - 90_000);
      const expiredSseSig = signEd25519(
        bob.privateKeyPem,
        canonicalRelaySignString({
          method: 'GET',
          pathname: `/v1/rooms/${ROOM_ID}/events`,
          ts: expiredSseTs,
          body: '',
        })
      );
      const sseExpired = await fetch(
        `${addr.url}/v1/rooms/${ROOM_ID}/events?peerId=${encodeURIComponent(bob.peerId)}&ts=${expiredSseTs}&sig=${encodeURIComponent(expiredSseSig)}`
      );
      assert.equal(sseExpired.status, 401);
      assert.equal((await sseExpired.json()).error, 'AUTH_TIMESTAMP_EXPIRED');

      const acHeader = new AbortController();
      const sseHeaderRes = await signedFetch(
        addr.url,
        'GET',
        `/v1/rooms/${ROOM_ID}/events?afterSeq=0`,
        bob,
        { signal: acHeader.signal }
      );
      assert.equal(sseHeaderRes.status, 200);
      const headerReader = sseHeaderRes.body.getReader();
      const headerChunk = await headerReader.read();
      assert.match(new TextDecoder().decode(headerChunk.value), /event: ready/);
      acHeader.abort();
      headerReader.releaseLock();

      const sseTs = String(Date.now());
      const sseSig = signEd25519(
        bob.privateKeyPem,
        canonicalRelaySignString({ method: 'GET', pathname: `/v1/rooms/${ROOM_ID}/events`, ts: sseTs, body: '' })
      );
      const ac = new AbortController();
      const sseQueryRes = await fetch(
        `${addr.url}/v1/rooms/${ROOM_ID}/events?peerId=${encodeURIComponent(bob.peerId)}&ts=${sseTs}&sig=${encodeURIComponent(sseSig)}&afterSeq=0`,
        { signal: ac.signal }
      );
      assert.equal(sseQueryRes.status, 200);
      const reader = sseQueryRes.body.getReader();
      const firstChunk = await reader.read();
      const chunkText = new TextDecoder().decode(firstChunk.value);
      assert.match(chunkText, /event: ready/);
      ac.abort();
      reader.releaseLock();

      // Verify persisted state holds creatorPeerId and peerPubKeys
      const stateJson = JSON.parse(await readFile(path.join(dataDir, 'relay-state.json'), 'utf8'));
      assert.equal(stateJson.rooms[0].creatorPeerId, alice.peerId);
      assert.equal(stateJson.rooms[0].peerPubKeys[alice.peerId], alice.publicKeyB64);
      assert.equal(stateJson.rooms[0].peerPubKeys[bob.peerId], bob.publicKeyB64);

      // Restart relay from same dataDir
      await relay.stop();
      relay = createRelayServer({ host: '127.0.0.1', port: 0, dataDir });
      addr = await relay.start();

      // After restart: Bob still blocked from DELETE (403 CREATOR_ONLY)
      const bobDel = await signedFetch(addr.url, 'DELETE', `/v1/rooms/${ROOM_ID}`, bob);
      assert.equal(bobDel.status, 403);
      assert.equal((await bobDel.json()).error, 'CREATOR_ONLY');

      // After restart: Alice can read meta and DELETE room
      const metaRes = await signedFetch(addr.url, 'GET', `/v1/rooms/${ROOM_ID}/meta`, alice);
      assert.equal(metaRes.status, 200);
      assert.equal((await metaRes.json()).messageCount, 1);

      const aliceDel = await signedFetch(addr.url, 'DELETE', `/v1/rooms/${ROOM_ID}`, alice);
      assert.equal(aliceDel.status, 200);
      assert.deepEqual(await aliceDel.json(), { deleted: true, roomId: ROOM_ID });
    } finally {
      await relay.stop().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('supports trustProxy rate limiting and optional powBits on Node relay', async () => {
    const alice = generateEd25519Keypair();
    const relay = createRelayServer({
      host: '127.0.0.1',
      port: 0,
      trustProxy: true,
      rateLimitPerMinute: 2,
      powBits: 10,
    });
    const addr = await relay.start();

    try {
      // Missing PoW rejected with 400 POW_REQUIRED
      const ts = String(Date.now());
      const noPow = await signedFetch(addr.url, 'POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId },
        includePubKey: true,
        ts,
        headers: { 'X-Forwarded-For': '198.51.100.1, 10.0.0.1' },
      });
      assert.equal(noPow.status, 400);
      assert.equal((await noPow.json()).error, 'POW_REQUIRED');

      // Valid PoW succeeds (2nd request for 198.51.100.1)
      const nonce = solvePow({ roomId: ROOM_ID, peerId: alice.peerId, ts, bits: 10 });
      const okPow = await signedFetch(addr.url, 'POST', '/v1/rooms', alice, {
        body: { roomId: ROOM_ID, peerId: alice.peerId },
        includePubKey: true,
        ts,
        powNonce: nonce,
        headers: { 'X-Forwarded-For': '198.51.100.1, 10.0.0.1' },
      });
      assert.equal(okPow.status, 201);

      // 3rd request from same X-Forwarded-For IP -> 429 RATE_LIMITED
      const limited = await signedFetch(addr.url, 'GET', `/v1/rooms/${ROOM_ID}/meta`, alice, {
        headers: { 'X-Forwarded-For': '198.51.100.1' },
      });
      assert.equal(limited.status, 429);
      assert.equal((await limited.json()).error, 'RATE_LIMITED');

      // Different X-Forwarded-For IP has its own bucket -> 200
      const otherIp = await signedFetch(addr.url, 'GET', `/v1/rooms/${ROOM_ID}/meta`, alice, {
        headers: { 'X-Forwarded-For': '198.51.100.2' },
      });
      assert.equal(otherIp.status, 200);
    } finally {
      await relay.stop().catch(() => {});
    }

    // With trustProxy=false (default), spoofed X-Forwarded-For does NOT bypass socket IP bucket
    const strictProxyRelay = createRelayServer({
      host: '127.0.0.1',
      port: 0,
      trustProxy: false,
      rateLimitPerMinute: 1,
    });
    const strictAddr = await strictProxyRelay.start();
    try {
      const r1 = await fetch(`${strictAddr.url}/v1/rooms/${ROOM_ID}/meta`, {
        headers: { 'X-Forwarded-For': '198.51.100.10' },
      });
      assert.equal(r1.status, 401);
      const r2 = await fetch(`${strictAddr.url}/v1/rooms/${ROOM_ID}/meta`, {
        headers: { 'X-Forwarded-For': '198.51.100.11' },
      });
      assert.equal(r2.status, 429);
      assert.equal((await r2.json()).error, 'RATE_LIMITED');
    } finally {
      await strictProxyRelay.stop().catch(() => {});
    }
  });

  it('verifyEd25519Spki falls back to NODE-ED25519 when Ed25519 algorithm is rejected', async () => {
    const kp = generateEd25519Keypair();
    const msg = 'GET\n/v1/rooms/test/meta\n1700000000000\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const sig = signEd25519(kp.privateKeyPem, msg);

    const origImportKey = crypto.subtle.importKey.bind(crypto.subtle);
    const origVerify = crypto.subtle.verify.bind(crypto.subtle);
    const seenAlgos = [];
    crypto.subtle.importKey = async (fmt, keyData, algo, extractable, usages) => {
      seenAlgos.push(algo);
      if (algo === 'Ed25519') {
        throw new Error('NotSupportedError: simulated CF Workers Ed25519 quirk');
      }
      return origImportKey(fmt, keyData, 'Ed25519', extractable, usages);
    };
    crypto.subtle.verify = async (algo, key, signature, data) => {
      return origVerify('Ed25519', key, signature, data);
    };

    try {
      const ok = await verifyEd25519Spki(kp.publicKeyB64, msg, sig);
      assert.equal(ok, true);
      assert.deepEqual(seenAlgos, [
        'Ed25519',
        { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' },
      ]);
    } finally {
      crypto.subtle.importKey = origImportKey;
      crypto.subtle.verify = origVerify;
    }
  });
});
