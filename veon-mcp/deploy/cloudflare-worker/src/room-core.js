const ROOM_ID_RE = /^[a-f0-9]{16,64}$/;
const ROOM_ROUTE_RE = /^\/v1\/rooms\/([^/]+)(?:\/(join|meta|messages|events))?$/;
const SERVICE_NAME = 'veon-relay';
const SERVICE_RUNTIME = 'cloudflare-workers';
const SERVICE_VERSION = '0.1.0';
const MIN_TTL_MS = 1000;
const ROOM_STORAGE_KEY = 'room';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Parse a positive integer env variable with a fallback default.
 * @param {unknown} raw
 * @param {number} fallback
 * @returns {number}
 */
function parsePositiveInt(raw, fallback) {
  const num = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

/**
 * Derive runtime limits from Worker environment bindings.
 * @param {Record<string, unknown>} [env={}]
 */
function resolveConfig(env = {}) {
  const defaultTtlHours = parsePositiveInt(env.DEFAULT_TTL_HOURS, 24);
  const maxTtlHours = parsePositiveInt(env.MAX_TTL_HOURS, 168);
  return {
    defaultTtlMs: defaultTtlHours * 3600_000,
    maxTtlMs: maxTtlHours * 3600_000,
    maxMessagesPerRoom: parsePositiveInt(env.MAX_MESSAGES_PER_ROOM, 500),
    maxBodyBytes: parsePositiveInt(env.MAX_BODY_BYTES, 262_144),
  };
}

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
 * Format a room summary response object matching the Node relay contract.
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
 * Build a JSON Response with standard security and CORS headers.
 * @param {number} status
 * @param {unknown} payload
 * @param {Record<string, string>} [extraHeaders]
 * @returns {Response}
 */
function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

/**
 * Build a typed HTTP error for request parsing failures.
 * @param {number} status
 * @param {string} code
 * @param {string} message
 */
function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/**
 * Read and parse a JSON object request body while enforcing maxBodyBytes.
 * @param {Request} request
 * @param {number} maxBodyBytes
 * @returns {Promise<Record<string, unknown>>}
 */
async function readJsonBody(request, maxBodyBytes) {
  const declared = Number.parseInt(request.headers.get('content-length') || '', 10);
  if (Number.isFinite(declared) && declared > maxBodyBytes) {
    throw httpError(413, 'payload_too_large', `Request body exceeds ${maxBodyBytes} bytes`);
  }

  let raw = '';
  if (request.body) {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBodyBytes) {
          await reader.cancel().catch(() => {});
          throw httpError(413, 'payload_too_large', `Request body exceeds ${maxBodyBytes} bytes`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    raw = decoder.decode(merged);
  }

  if (!raw.trim()) return {};

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw httpError(400, 'invalid_json', 'Malformed JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'invalid_json', 'Request body must be a JSON object');
  }
  return parsed;
}

/**
 * Decode and validate a `:roomId` route segment.
 * @param {string} rawSegment
 * @returns {{ roomId?: string, errorResponse?: Response }}
 */
function parseRoomIdSegment(rawSegment) {
  let roomId;
  try {
    roomId = decodeURIComponent(rawSegment);
  } catch {
    return {
      errorResponse: jsonResponse(400, {
        error: 'invalid_room_id',
        message: 'Malformed roomId encoding',
      }),
    };
  }
  if (!ROOM_ID_RE.test(roomId)) {
    return {
      errorResponse: jsonResponse(400, {
        error: 'invalid_room_id',
        message: 'roomId must be 16-64 lowercase hex characters',
      }),
    };
  }
  return { roomId };
}

/**
 * Convert an error caught during request handling into a JSON error Response.
 * @param {unknown} err
 * @returns {Response}
 */
function errorToResponse(err) {
  const status = typeof err?.status === 'number' ? err.status : 500;
  const code = typeof err?.code === 'string' ? err.code : 'internal_error';
  const message = status >= 500 ? 'Internal relay error' : err.message;
  return jsonResponse(status, { error: code, message });
}

/**
 * Runtime-agnostic single-room state machine backing a Cloudflare Durable Object.
 * Uses only standard Web Fetch APIs so it runs identically in Workers and Node tests.
 */
export class VeonRoomCore {
  /**
   * @param {object} storage - Durable Object storage interface (`get`, `put`, `deleteAll`, `setAlarm`, `deleteAlarm`).
   * @param {Record<string, unknown>} [env={}] - Worker environment variables.
   */
  constructor(storage, env = {}) {
    this.storage = storage;
    this.config = resolveConfig(env);
    /** @type {Set<{ send: (frame: string) => void, close: () => void }>} */
    this.subscribers = new Set();
  }

  /**
   * Broadcast an SSE event to all active subscribers in this room.
   * @param {string} event
   * @param {unknown} data
   */
  broadcast(event, data) {
    if (this.subscribers.size === 0) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const sub of [...this.subscribers]) {
      sub.send(frame);
    }
  }

  /**
   * Notify and close all active SSE subscribers.
   * @param {string | undefined} roomId
   * @param {string | null} reasonEvent
   */
  closeSubscribers(roomId, reasonEvent) {
    if (this.subscribers.size === 0) return;
    const frame =
      reasonEvent && roomId
        ? `event: ${reasonEvent}\ndata: ${JSON.stringify({ roomId })}\n\n`
        : null;
    for (const sub of [...this.subscribers]) {
      if (frame) sub.send(frame);
      sub.close();
    }
  }

  /**
   * Wipe room storage, cancel pending alarms, and disconnect SSE listeners.
   * @param {string | undefined} roomId
   */
  async wipeRoom(roomId) {
    this.closeSubscribers(roomId, 'closed');
    await this.storage.deleteAlarm?.();
    await this.storage.deleteAll();
  }

  /**
   * Load the current room, lazily wiping it if expired.
   * @returns {Promise<object | null>}
   */
  async getActiveRoom() {
    const room = await this.storage.get(ROOM_STORAGE_KEY);
    if (!room) return null;
    if (isRoomExpired(room)) {
      await this.wipeRoom(room.roomId);
      return null;
    }
    return room;
  }

  /**
   * Durable Object alarm hook for automatic TTL expiration purge.
   */
  async alarm() {
    const room = await this.storage.get(ROOM_STORAGE_KEY);
    if (!room || isRoomExpired(room)) {
      await this.wipeRoom(room?.roomId);
      return;
    }
    const expiresMs = Date.parse(room.expiresAt);
    if (Number.isFinite(expiresMs)) {
      await this.storage.setAlarm?.(expiresMs);
    }
  }

  /**
   * Handle room-scoped `/v1/rooms` HTTP and SSE requests.
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async fetch(request) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return jsonResponse(400, { error: 'invalid_url', message: 'Malformed request URL' });
    }

    const method = request.method.toUpperCase();
    const pathname = url.pathname;

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      // POST /v1/rooms
      if (method === 'POST' && pathname === '/v1/rooms') {
        const body = await readJsonBody(request, this.config.maxBodyBytes);
        const { roomId, peerId, maxPeers = 2, ttlMs } = body;

        if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) {
          return jsonResponse(400, {
            error: 'invalid_room_id',
            message: 'roomId must be 16-64 lowercase hex characters',
          });
        }
        if (!isValidPeerId(peerId)) {
          return jsonResponse(400, {
            error: 'invalid_peer_id',
            message: 'peerId must be a non-empty string up to 128 characters',
          });
        }
        if (!Number.isInteger(maxPeers) || maxPeers < 2 || maxPeers > 16) {
          return jsonResponse(400, {
            error: 'invalid_max_peers',
            message: 'maxPeers must be an integer between 2 and 16',
          });
        }
        const resolvedTtl = resolveTtlMs(ttlMs, this.config.defaultTtlMs, this.config.maxTtlMs);
        if (resolvedTtl === null) {
          return jsonResponse(400, {
            error: 'invalid_ttl',
            message: 'ttlMs must be a finite number',
          });
        }

        const existing = await this.getActiveRoom();
        if (existing) {
          if (existing.peers.includes(peerId)) {
            return jsonResponse(200, roomSummary(existing));
          }
          return jsonResponse(409, { error: 'room_exists', message: 'Room already exists' });
        }

        const now = Date.now();
        const expiresMs = now + resolvedTtl;
        const room = {
          roomId,
          maxPeers,
          peers: [peerId],
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(expiresMs).toISOString(),
          nextSeq: 1,
          messages: [],
        };
        await this.storage.put(ROOM_STORAGE_KEY, room);
        await this.storage.setAlarm?.(expiresMs);
        return jsonResponse(201, roomSummary(room));
      }

      // Room sub-routes: /v1/rooms/:roomId[/join|/meta|/messages|/events]
      const roomMatch = ROOM_ROUTE_RE.exec(pathname);
      if (!roomMatch) {
        return jsonResponse(404, { error: 'not_found', message: 'Route not found' });
      }

      const { roomId, errorResponse } = parseRoomIdSegment(roomMatch[1]);
      if (errorResponse) return errorResponse;
      const action = roomMatch[2] || '';

      // POST /v1/rooms/:roomId/join
      if (method === 'POST' && action === 'join') {
        const body = await readJsonBody(request, this.config.maxBodyBytes);
        const { peerId } = body;
        if (!isValidPeerId(peerId)) {
          return jsonResponse(400, {
            error: 'invalid_peer_id',
            message: 'peerId must be a non-empty string up to 128 characters',
          });
        }

        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }
        if (room.peers.includes(peerId)) {
          return jsonResponse(200, roomSummary(room));
        }
        if (room.peers.length >= room.maxPeers) {
          return jsonResponse(403, {
            error: 'room_full',
            message: 'Room has reached maxPeers capacity',
            maxPeers: room.maxPeers,
          });
        }

        room.peers.push(peerId);
        await this.storage.put(ROOM_STORAGE_KEY, room);
        this.broadcast('peer_joined', { roomId, peerCount: room.peers.length });
        return jsonResponse(200, roomSummary(room));
      }

      // GET /v1/rooms/:roomId/meta
      if (method === 'GET' && action === 'meta') {
        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }
        const peerId = url.searchParams.get('peerId');
        if (peerId !== null && peerId !== '' && !room.peers.includes(peerId)) {
          return jsonResponse(403, {
            error: 'not_a_member',
            message: 'Peer has not joined this room',
          });
        }
        return jsonResponse(200, {
          roomId: room.roomId,
          maxPeers: room.maxPeers,
          peerCount: room.peers.length,
          createdAt: room.createdAt,
          expiresAt: room.expiresAt,
          latestSeq: room.nextSeq - 1,
          messageCount: room.messages.length,
        });
      }

      // POST /v1/rooms/:roomId/messages
      if (method === 'POST' && action === 'messages') {
        const body = await readJsonBody(request, this.config.maxBodyBytes);
        const { peerId, msgId, envelope } = body;

        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }
        if (typeof peerId !== 'string' || !room.peers.includes(peerId)) {
          return jsonResponse(403, {
            error: 'not_a_member',
            message: 'Peer has not joined this room',
          });
        }
        if (!isValidMsgId(msgId)) {
          return jsonResponse(400, {
            error: 'invalid_msg_id',
            message: 'msgId must be a non-empty string up to 128 characters',
          });
        }
        if (!isValidEnvelope(envelope)) {
          return jsonResponse(400, {
            error: 'invalid_envelope',
            message: 'envelope must have v: 1 and non-empty string alg, iv, tag, ciphertext',
          });
        }

        const existing = room.messages.find((m) => m.msgId === msgId);
        if (existing) {
          return jsonResponse(200, {
            seq: existing.seq,
            msgId: existing.msgId,
            receivedAt: existing.receivedAt,
            expiresAt: room.expiresAt,
            duplicate: true,
          });
        }

        const record = {
          seq: room.nextSeq++,
          msgId,
          senderId: peerId,
          receivedAt: new Date().toISOString(),
          envelope: { ...envelope },
        };
        room.messages.push(record);
        if (room.messages.length > this.config.maxMessagesPerRoom) {
          room.messages.splice(0, room.messages.length - this.config.maxMessagesPerRoom);
        }

        await this.storage.put(ROOM_STORAGE_KEY, room);
        this.broadcast('message', record);
        return jsonResponse(201, {
          seq: record.seq,
          msgId: record.msgId,
          receivedAt: record.receivedAt,
          expiresAt: room.expiresAt,
        });
      }

      // GET /v1/rooms/:roomId/messages
      if (method === 'GET' && action === 'messages') {
        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }
        const peerId = url.searchParams.get('peerId');
        if (!peerId || !room.peers.includes(peerId)) {
          return jsonResponse(403, {
            error: 'not_a_member',
            message: 'Peer has not joined this room',
          });
        }

        const afterSeq = Math.max(0, parseIntParam(url.searchParams.get('afterSeq'), 0));
        const limit = Math.min(Math.max(parseIntParam(url.searchParams.get('limit'), 100), 1), 200);
        const messages = room.messages.filter((m) => m.seq > afterSeq).slice(0, limit);

        return jsonResponse(200, {
          roomId: room.roomId,
          peerCount: room.peers.length,
          maxPeers: room.maxPeers,
          expiresAt: room.expiresAt,
          latestSeq: room.nextSeq - 1,
          messages,
        });
      }

      // GET /v1/rooms/:roomId/events (SSE)
      if (method === 'GET' && action === 'events') {
        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }
        const peerId = url.searchParams.get('peerId');
        if (!peerId || !room.peers.includes(peerId)) {
          return jsonResponse(403, {
            error: 'not_a_member',
            message: 'Peer has not joined this room',
          });
        }

        const afterSeq = Math.max(0, parseIntParam(url.searchParams.get('afterSeq'), 0));
        const subscribers = this.subscribers;
        let subscriber = null;

        const stream = new ReadableStream({
          start(controller) {
            let closed = false;

            const cleanup = () => {
              if (closed) return;
              closed = true;
              if (subscriber) subscribers.delete(subscriber);
              if (request.signal) {
                request.signal.removeEventListener('abort', onAbort);
              }
            };

            const close = () => {
              if (closed) return;
              cleanup();
              try {
                controller.close();
              } catch {
                // Stream may already be closed or errored by client disconnect.
              }
            };

            const send = (frame) => {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(frame));
              } catch {
                close();
              }
            };

            const onAbort = () => close();

            subscriber = { send, close };
            subscribers.add(subscriber);
            if (request.signal) {
              if (request.signal.aborted) {
                close();
                return;
              }
              request.signal.addEventListener('abort', onAbort, { once: true });
            }

            send(
              `event: ready\ndata: ${JSON.stringify({ roomId, latestSeq: room.nextSeq - 1 })}\n\n`
            );
            for (const message of room.messages) {
              if (message.seq > afterSeq) {
                send(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
              }
            }
          },
          cancel() {
            if (subscriber) subscriber.close();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'X-Content-Type-Options': 'nosniff',
            ...CORS_HEADERS,
          },
        });
      }

      // DELETE /v1/rooms/:roomId
      if (method === 'DELETE' && action === '') {
        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }
        const peerId = url.searchParams.get('peerId');
        if (!peerId || !room.peers.includes(peerId)) {
          return jsonResponse(403, {
            error: 'not_a_member',
            message: 'Peer has not joined this room',
          });
        }

        await this.wipeRoom(roomId);
        return jsonResponse(200, { deleted: true, roomId });
      }

      return jsonResponse(404, { error: 'not_found', message: 'Route not found' });
    } catch (err) {
      return errorToResponse(err);
    }
  }
}

/**
 * Create the top-level Cloudflare Worker fetch handler that routes requests to room Durable Objects.
 * @returns {{ fetch: (request: Request, env?: Record<string, any>) => Promise<Response> }}
 */
export function createWorkerHandler() {
  return {
    async fetch(request, env = {}) {
      let url;
      try {
        url = new URL(request.url);
      } catch {
        return jsonResponse(400, { error: 'invalid_url', message: 'Malformed request URL' });
      }

      const method = request.method.toUpperCase();
      const pathname = url.pathname;

      if (method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      if (method === 'GET' && pathname === '/healthz') {
        return jsonResponse(200, {
          ok: true,
          service: SERVICE_NAME,
          runtime: SERVICE_RUNTIME,
          version: SERVICE_VERSION,
        });
      }

      const config = resolveConfig(env);

      try {
        // POST /v1/rooms — inspect roomId so we can route to the matching Durable Object.
        if (method === 'POST' && pathname === '/v1/rooms') {
          const body = await readJsonBody(request, config.maxBodyBytes);
          const { roomId } = body;
          if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) {
            return jsonResponse(400, {
              error: 'invalid_room_id',
              message: 'roomId must be 16-64 lowercase hex characters',
            });
          }
          if (!env.VEON_ROOMS) {
            return jsonResponse(500, {
              error: 'internal_error',
              message: 'Internal relay error',
            });
          }
          const stub = env.VEON_ROOMS.get(env.VEON_ROOMS.idFromName(roomId));
          const forwarded = new Request(request.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          return await stub.fetch(forwarded);
        }

        // Room sub-routes: /v1/rooms/:roomId[/join|/meta|/messages|/events]
        const roomMatch = ROOM_ROUTE_RE.exec(pathname);
        if (roomMatch) {
          const { roomId, errorResponse } = parseRoomIdSegment(roomMatch[1]);
          if (errorResponse) return errorResponse;
          if (!env.VEON_ROOMS) {
            return jsonResponse(500, {
              error: 'internal_error',
              message: 'Internal relay error',
            });
          }
          const stub = env.VEON_ROOMS.get(env.VEON_ROOMS.idFromName(roomId));
          return await stub.fetch(request);
        }

        return jsonResponse(404, { error: 'not_found', message: 'Route not found' });
      } catch (err) {
        return errorToResponse(err);
      }
    },
  };
}
