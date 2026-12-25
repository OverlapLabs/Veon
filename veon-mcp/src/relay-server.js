import http from 'node:http';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { URL } from 'node:url';

const ROOM_ID_RE = /^[a-f0-9]{16,64}$/;
const SERVICE_NAME = 'veon-relay';
const SERVICE_VERSION = '0.1.0';
const STATE_FILENAME = 'relay-state.json';
const SSE_HEARTBEAT_MS = 25_000;
const MIN_TTL_MS = 1000;

/**
 * Validate a peer identifier.
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidPeerId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

/**
 * Validate a message identifier.
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidMsgId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

/**
 * Validate an opaque E2EE envelope without inspecting plaintext.
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return (
    value.v === 1 &&
    typeof value.alg === 'string' &&
    value.alg.length > 0 &&
    typeof value.iv === 'string' &&
    value.iv.length > 0 &&
    typeof value.tag === 'string' &&
    value.tag.length > 0 &&
    typeof value.ciphertext === 'string' &&
    value.ciphertext.length > 0
  );
}

/**
 * Clamp and validate requested room TTL.
 * @param {unknown} rawTtl
 * @param {number} defaultTtlMs
 * @param {number} maxTtlMs
 * @returns {number | null}
 */
function resolveTtlMs(rawTtl, defaultTtlMs, maxTtlMs) {
  if (rawTtl === undefined || rawTtl === null) return defaultTtlMs;
  if (typeof rawTtl !== 'number' || !Number.isFinite(rawTtl)) return null;
  return Math.min(Math.max(Math.floor(rawTtl), MIN_TTL_MS), maxTtlMs);
}

/**
 * Parse a non-negative integer query param with fallback.
 * @param {string | null} raw
 * @param {number} fallback
 * @returns {number}
 */
function parseIntParam(raw, fallback) {
  if (raw === null || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Format an HTTP URL for a bound Node server address.
 * @param {string} host
 * @param {number} port
 * @returns {string}
 */
function formatAddressUrl(host, port) {
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}

/**
 * Check whether a room's expiration timestamp has passed.
 * @param {{ expiresAt: string | number }} room
 * @param {number} [now]
 * @returns {boolean}
 */
function isRoomExpired(room, now = Date.now()) {
  const expiresMs = typeof room.expiresAt === 'number' ? room.expiresAt : Date.parse(room.expiresAt);
  return !Number.isFinite(expiresMs) || expiresMs <= now;
}

/**
 * Format a room summary response object.
 * @param {object} room
 */
function roomSummary(room) {
  return {
    roomId: room.roomId,
    maxPeers: room.maxPeers,
    peerCount: room.peers.length,
    peers: [...room.peers],
    createdAt: room.createdAt,
    expiresAt: room.expiresAt,
    latestSeq: room.nextSeq - 1,
  };
}

/**
 * Send a JSON response with standard security headers.
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 * @param {Record<string, string | number>} [extraHeaders]
 */
function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Read and parse a JSON request body within maxBodyBytes.
 * @param {http.IncomingMessage} req
 * @param {number} maxBodyBytes
 * @returns {Promise<Record<string, unknown>>}
 */
function readJsonBody(req, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (status, code, message, pauseStream = false) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.status = status;
      err.code = code;
      if (pauseStream) req.pause();
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBodyBytes) {
        fail(413, 'payload_too_large', `Request body exceeds ${maxBodyBytes} bytes`, true);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('Request body must be a JSON object');
          err.status = 400;
          err.code = 'invalid_json';
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Malformed JSON request body');
        err.status = 400;
        err.code = 'invalid_json';
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      err.status = 400;
      err.code = 'stream_error';
      reject(err);
    });
  });
}

/**
 * Create a zero-knowledge async HTTP(+SSE) E2EE relay server for Veon.
 *
 * @param {object} [options]
 * @param {string} [options.host='127.0.0.1']
 * @param {number} [options.port=8787]
 * @param {string | null} [options.dataDir=null]
 * @param {number} [options.defaultTtlMs=86400000]
 * @param {number} [options.maxTtlMs=604800000]
 * @param {number} [options.maxBodyBytes=262144]
 * @param {number} [options.maxMessagesPerRoom=500]
 * @param {number} [options.cleanupIntervalMs=60000]
 * @param {number} [options.rateLimitPerMinute=240]
 */
export function createRelayServer(options = {}) {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8787;
  const dataDir = options.dataDir ?? null;
  const defaultTtlMs = options.defaultTtlMs ?? 24 * 60 * 60 * 1000;
  const maxTtlMs = options.maxTtlMs ?? 7 * 24 * 60 * 60 * 1000;
  const maxBodyBytes = options.maxBodyBytes ?? 256 * 1024;
  const maxMessagesPerRoom = options.maxMessagesPerRoom ?? 500;
  const cleanupIntervalMs = options.cleanupIntervalMs ?? 60_000;
  const rateLimitPerMinute = options.rateLimitPerMinute ?? 240;

  const statePath = dataDir ? path.join(dataDir, STATE_FILENAME) : null;

  /** @type {Map<string, object>} */
  const rooms = new Map();
  /** @type {Map<string, Set<{ res: http.ServerResponse, close: () => void }>>} */
  const sseSubscribers = new Map();
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const rateBuckets = new Map();

  let startedAt = Date.now();
  let cleanupTimer = null;
  let boundAddress = null;
  let writeCounter = 0;
  let persistDirty = false;
  let persistInFlight = null;

  function countSseClients() {
    let total = 0;
    for (const set of sseSubscribers.values()) total += set.size;
    return total;
  }

  function closeRoomSubscribers(roomId, reasonEvent) {
    const set = sseSubscribers.get(roomId);
    if (!set) return;
    sseSubscribers.delete(roomId);
    const payload = reasonEvent
      ? `event: ${reasonEvent}\ndata: ${JSON.stringify({ roomId })}\n\n`
      : null;
    for (const client of [...set]) {
      if (payload && !client.res.writableEnded) {
        try {
          client.res.write(payload);
        } catch {
          // Ignore broken pipe during shutdown/close.
        }
      }
      client.close();
    }
  }

  function broadcastSse(roomId, event, data) {
    const set = sseSubscribers.get(roomId);
    if (!set || set.size === 0) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of [...set]) {
      if (client.res.writableEnded) {
        client.close();
        continue;
      }
      try {
        client.res.write(frame);
      } catch {
        client.close();
      }
    }
  }

  async function writeStateSnapshot() {
    if (!statePath) return;
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const snapshot = {
      version: 1,
      savedAt: new Date().toISOString(),
      rooms: [...rooms.values()],
    };
    const tmpPath = path.join(dataDir, `.${STATE_FILENAME}.${process.pid}.${++writeCounter}.tmp`);
    try {
      await writeFile(tmpPath, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
      await rename(tmpPath, statePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  // Coalesce concurrent writes so temp files never race or regress state.
  function persist() {
    if (!statePath) return Promise.resolve();
    persistDirty = true;
    if (persistInFlight) return persistInFlight;

    persistInFlight = (async () => {
      try {
        while (persistDirty) {
          persistDirty = false;
          await writeStateSnapshot();
        }
      } finally {
        persistInFlight = null;
      }
    })();

    return persistInFlight;
  }

  async function loadPersistedState() {
    if (!statePath) return;
    let raw;
    try {
      raw = await readFile(statePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    if (!parsed || !Array.isArray(parsed.rooms)) return;
    const now = Date.now();
    for (const room of parsed.rooms) {
      if (
        !room ||
        typeof room !== 'object' ||
        !ROOM_ID_RE.test(room.roomId) ||
        !Array.isArray(room.peers) ||
        !Array.isArray(room.messages) ||
        isRoomExpired(room, now)
      ) {
        continue;
      }
      const expiresAtIso =
        typeof room.expiresAt === 'number' ? new Date(room.expiresAt).toISOString() : room.expiresAt;
      const createdAtIso =
        typeof room.createdAt === 'number' ? new Date(room.createdAt).toISOString() : room.createdAt;
      const nextSeq =
        typeof room.nextSeq === 'number' && Number.isInteger(room.nextSeq) && room.nextSeq >= 1
          ? room.nextSeq
          : room.messages.reduce((max, m) => Math.max(max, Number(m?.seq) || 0), 0) + 1;
      rooms.set(room.roomId, {
        roomId: room.roomId,
        maxPeers: Number.isInteger(room.maxPeers) ? room.maxPeers : 2,
        peers: [...room.peers],
        createdAt: createdAtIso,
        expiresAt: expiresAtIso,
        nextSeq,
        messages: room.messages.slice(-maxMessagesPerRoom),
      });
    }
  }

  function pruneExpiredRooms(now = Date.now()) {
    let removed = 0;
    for (const [roomId, room] of rooms) {
      if (isRoomExpired(room, now)) {
        rooms.delete(roomId);
        closeRoomSubscribers(roomId, 'closed');
        removed += 1;
      }
    }
    if (removed > 0) {
      persist().catch(() => {});
    }
    for (const [ip, bucket] of rateBuckets) {
      if (bucket.resetAt <= now) rateBuckets.delete(ip);
    }
    return removed;
  }

  function getActiveRoom(roomId) {
    const room = rooms.get(roomId);
    if (!room) return null;
    if (isRoomExpired(room)) {
      rooms.delete(roomId);
      closeRoomSubscribers(roomId, 'closed');
      persist().catch(() => {});
      return null;
    }
    return room;
  }

  function checkRateLimit(req, res) {
    if (rateLimitPerMinute <= 0) return true;
    const ip = req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let bucket = rateBuckets.get(ip);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + 60_000 };
      rateBuckets.set(ip, bucket);
    }
    bucket.count += 1;
    if (bucket.count > rateLimitPerMinute) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      sendJson(
        res,
        429,
        { error: 'rate_limited', message: 'Rate limit exceeded. Retry later.' },
        { 'Retry-After': retryAfterSec }
      );
      return false;
    }
    return true;
  }

  function getStats() {
    pruneExpiredRooms();
    let totalMessages = 0;
    for (const room of rooms.values()) {
      totalMessages += room.messages.length;
    }
    return {
      rooms: rooms.size,
      totalMessages,
      sseClients: countSseClients(),
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    };
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { error: 'invalid_url', message: 'Malformed request URL' });
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/healthz') {
      const stats = getStats();
      sendJson(res, 200, {
        ok: true,
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        rooms: stats.rooms,
        uptimeSec: stats.uptimeSec,
      });
      return;
    }

    if (!checkRateLimit(req, res)) return;

    try {
      // POST /v1/rooms
      if (method === 'POST' && pathname === '/v1/rooms') {
        const body = await readJsonBody(req, maxBodyBytes);
        const { roomId, peerId, maxPeers = 2, ttlMs } = body;

        if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) {
          sendJson(res, 400, {
            error: 'invalid_room_id',
            message: 'roomId must be 16-64 lowercase hex characters',
          });
          return;
        }
        if (!isValidPeerId(peerId)) {
          sendJson(res, 400, {
            error: 'invalid_peer_id',
            message: 'peerId must be a non-empty string up to 128 characters',
          });
          return;
        }
        if (!Number.isInteger(maxPeers) || maxPeers < 2 || maxPeers > 16) {
          sendJson(res, 400, {
            error: 'invalid_max_peers',
            message: 'maxPeers must be an integer between 2 and 16',
          });
          return;
        }
        const resolvedTtl = resolveTtlMs(ttlMs, defaultTtlMs, maxTtlMs);
        if (resolvedTtl === null) {
          sendJson(res, 400, {
            error: 'invalid_ttl',
            message: 'ttlMs must be a finite number',
          });
          return;
        }

        const existing = getActiveRoom(roomId);
        if (existing) {
          if (existing.peers.includes(peerId)) {
            sendJson(res, 200, roomSummary(existing));
            return;
          }
          sendJson(res, 409, { error: 'room_exists', message: 'Room already exists' });
          return;
        }

        const now = Date.now();
        const room = {
          roomId,
          maxPeers,
          peers: [peerId],
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + resolvedTtl).toISOString(),
          nextSeq: 1,
          messages: [],
        };
        rooms.set(roomId, room);
        await persist();
        sendJson(res, 201, roomSummary(room));
        return;
      }

      // Room sub-routes: /v1/rooms/:roomId[/action]
      const roomMatch = /^\/v1\/rooms\/([^/]+)(?:\/(join|meta|messages|events))?$/.exec(pathname);
      if (!roomMatch) {
        sendJson(res, 404, { error: 'not_found', message: 'Route not found' });
        return;
      }

      let roomId;
      try {
        roomId = decodeURIComponent(roomMatch[1]);
      } catch {
        sendJson(res, 400, { error: 'invalid_room_id', message: 'Malformed roomId encoding' });
        return;
      }
      const action = roomMatch[2] || '';

      // POST /v1/rooms/:roomId/join
      if (method === 'POST' && action === 'join') {
        const body = await readJsonBody(req, maxBodyBytes);
        const { peerId } = body;
        if (!isValidPeerId(peerId)) {
          sendJson(res, 400, {
            error: 'invalid_peer_id',
            message: 'peerId must be a non-empty string up to 128 characters',
          });
          return;
        }

        const room = getActiveRoom(roomId);
        if (!room) {
          sendJson(res, 404, { error: 'room_not_found', message: 'Room not found or expired' });
          return;
        }
        if (room.peers.includes(peerId)) {
          sendJson(res, 200, roomSummary(room));
          return;
        }
        if (room.peers.length >= room.maxPeers) {
          sendJson(res, 403, {
            error: 'room_full',
            message: 'Room has reached maxPeers capacity',
            maxPeers: room.maxPeers,
          });
          return;
        }

        room.peers.push(peerId);
        await persist();
        broadcastSse(roomId, 'peer_joined', { roomId, peerCount: room.peers.length });
        sendJson(res, 200, roomSummary(room));
        return;
      }

      // GET /v1/rooms/:roomId/meta
      if (method === 'GET' && action === 'meta') {
        const room = getActiveRoom(roomId);
        if (!room) {
          sendJson(res, 404, { error: 'room_not_found', message: 'Room not found or expired' });
          return;
        }
        const peerId = url.searchParams.get('peerId');
        if (peerId !== null && peerId !== '' && !room.peers.includes(peerId)) {
          sendJson(res, 403, { error: 'not_a_member', message: 'Peer has not joined this room' });
          return;
        }
        sendJson(res, 200, {
          roomId: room.roomId,
          maxPeers: room.maxPeers,
          peerCount: room.peers.length,
          createdAt: room.createdAt,
          expiresAt: room.expiresAt,
          latestSeq: room.nextSeq - 1,
          messageCount: room.messages.length,
        });
        return;
      }

      // POST /v1/rooms/:roomId/messages
      if (method === 'POST' && action === 'messages') {
        const body = await readJsonBody(req, maxBodyBytes);
        const { peerId, msgId, envelope } = body;

        const room = getActiveRoom(roomId);
        if (!room) {
          sendJson(res, 404, { error: 'room_not_found', message: 'Room not found or expired' });
          return;
        }
        if (typeof peerId !== 'string' || !room.peers.includes(peerId)) {
          sendJson(res, 403, { error: 'not_a_member', message: 'Peer has not joined this room' });
          return;
        }
        if (!isValidMsgId(msgId)) {
          sendJson(res, 400, {
            error: 'invalid_msg_id',
            message: 'msgId must be a non-empty string up to 128 characters',
          });
          return;
        }
        if (!isValidEnvelope(envelope)) {
          sendJson(res, 400, {
            error: 'invalid_envelope',
            message: 'envelope must have v: 1 and non-empty string alg, iv, tag, ciphertext',
          });
          return;
        }

        const existing = room.messages.find((m) => m.msgId === msgId);
        if (existing) {
          sendJson(res, 200, {
            seq: existing.seq,
            msgId: existing.msgId,
            receivedAt: existing.receivedAt,
            expiresAt: room.expiresAt,
            duplicate: true,
          });
          return;
        }

        const record = {
          seq: room.nextSeq++,
          msgId,
          senderId: peerId,
          receivedAt: new Date().toISOString(),
          envelope: { ...envelope },
        };
        room.messages.push(record);
        if (room.messages.length > maxMessagesPerRoom) {
          room.messages.splice(0, room.messages.length - maxMessagesPerRoom);
        }

        await persist();
        broadcastSse(roomId, 'message', record);
        sendJson(res, 201, {
          seq: record.seq,
          msgId: record.msgId,
          receivedAt: record.receivedAt,
          expiresAt: room.expiresAt,
        });
        return;
      }

      // GET /v1/rooms/:roomId/messages
      if (method === 'GET' && action === 'messages') {
        const room = getActiveRoom(roomId);
        if (!room) {
          sendJson(res, 404, { error: 'room_not_found', message: 'Room not found or expired' });
          return;
        }
        const peerId = url.searchParams.get('peerId');
        if (!peerId || !room.peers.includes(peerId)) {
          sendJson(res, 403, { error: 'not_a_member', message: 'Peer has not joined this room' });
          return;
        }

        const afterSeq = Math.max(0, parseIntParam(url.searchParams.get('afterSeq'), 0));
        const limit = Math.min(Math.max(parseIntParam(url.searchParams.get('limit'), 100), 1), 200);
        const messages = room.messages.filter((m) => m.seq > afterSeq).slice(0, limit);

        sendJson(res, 200, {
          roomId: room.roomId,
          peerCount: room.peers.length,
          maxPeers: room.maxPeers,
          expiresAt: room.expiresAt,
          latestSeq: room.nextSeq - 1,
          messages,
        });
        return;
      }

      // GET /v1/rooms/:roomId/events (SSE)
      if (method === 'GET' && action === 'events') {
        const room = getActiveRoom(roomId);
        if (!room) {
          sendJson(res, 404, { error: 'room_not_found', message: 'Room not found or expired' });
          return;
        }
        const peerId = url.searchParams.get('peerId');
        if (!peerId || !room.peers.includes(peerId)) {
          sendJson(res, 403, { error: 'not_a_member', message: 'Peer has not joined this room' });
          return;
        }

        const afterSeq = Math.max(0, parseIntParam(url.searchParams.get('afterSeq'), 0));

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'X-Content-Type-Options': 'nosniff',
        });
        res.flushHeaders?.();

        let closed = false;
        const heartbeat = setInterval(() => {
          if (closed || res.writableEnded) return;
          try {
            res.write(': ping\n\n');
          } catch {
            close();
          }
        }, SSE_HEARTBEAT_MS);
        heartbeat.unref();

        let set = sseSubscribers.get(roomId);
        if (!set) {
          set = new Set();
          sseSubscribers.set(roomId, set);
        }

        const client = {
          res,
          close: () => {
            if (closed) return;
            closed = true;
            clearInterval(heartbeat);
            const currentSet = sseSubscribers.get(roomId);
            if (currentSet) {
              currentSet.delete(client);
              if (currentSet.size === 0) sseSubscribers.delete(roomId);
            }
            if (!res.writableEnded) {
              res.end();
            }
          },
        };
        set.add(client);

        req.on('close', client.close);
        res.on('close', client.close);

        res.write(
          `event: ready\ndata: ${JSON.stringify({ roomId, latestSeq: room.nextSeq - 1 })}\n\n`
        );
        for (const message of room.messages) {
          if (message.seq > afterSeq) {
            res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
          }
        }
        return;
      }

      // DELETE /v1/rooms/:roomId
      if (method === 'DELETE' && action === '') {
        const room = getActiveRoom(roomId);
        if (!room) {
          sendJson(res, 404, { error: 'room_not_found', message: 'Room not found or expired' });
          return;
        }
        const peerId = url.searchParams.get('peerId');
        if (!peerId || !room.peers.includes(peerId)) {
          sendJson(res, 403, { error: 'not_a_member', message: 'Peer has not joined this room' });
          return;
        }

        closeRoomSubscribers(roomId, 'closed');
        rooms.delete(roomId);
        await persist();
        sendJson(res, 200, { deleted: true, roomId });
        return;
      }

      sendJson(res, 404, { error: 'not_found', message: 'Route not found' });
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      const status = typeof err?.status === 'number' ? err.status : 500;
      const code = typeof err?.code === 'string' ? err.code : 'internal_error';
      const message = status >= 500 ? 'Internal relay error' : err.message;
      const headers = status === 413 ? { Connection: 'close' } : {};
      sendJson(res, status, { error: code, message }, headers);
      if (status === 413) {
        res.once('finish', () => {
          req.socket?.destroy();
        });
      }
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error', message: 'Internal relay error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  async function start() {
    if (boundAddress) return { ...boundAddress };
    startedAt = Date.now();
    await loadPersistedState();

    if (cleanupIntervalMs > 0) {
      cleanupTimer = setInterval(() => {
        pruneExpiredRooms();
      }, cleanupIntervalMs);
      cleanupTimer.unref();
    }

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });

    const addr = server.address();
    const resolvedHost = typeof addr === 'object' && addr ? addr.address : host;
    const resolvedPort = typeof addr === 'object' && addr ? addr.port : port;
    boundAddress = {
      host: resolvedHost,
      port: resolvedPort,
      url: formatAddressUrl(resolvedHost, resolvedPort),
    };
    return { ...boundAddress };
  }

  async function stop() {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }

    for (const roomId of [...sseSubscribers.keys()]) {
      closeRoomSubscribers(roomId, 'closed');
    }

    if (persistInFlight) {
      await persistInFlight.catch(() => {});
    }
    if (persistDirty) {
      await persist().catch(() => {});
    }

    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
    boundAddress = null;
  }

  function getAddress() {
    return boundAddress ? { ...boundAddress } : null;
  }

  return {
    server,
    start,
    stop,
    getAddress,
    getStats,
  };
}
