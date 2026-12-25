const ROOM_ID_RE = /^[a-f0-9]{16,64}$/;
const ROOM_ROUTE_RE = /^\/v1\/rooms\/([^/]+)(?:\/(join|meta|messages|events|ws))?$/;
const SERVICE_NAME = 'veon-relay';
const SERVICE_RUNTIME = 'cloudflare-workers';
const SERVICE_VERSION = '0.1.0';
const MIN_TTL_MS = 1000;
const HTTP_AUTH_WINDOW_MS = 300_000;
const WS_AUTH_WINDOW_MS = 60_000;
const DEFAULT_POW_BITS = 18;
const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, X-Veon-Peer, X-Veon-Ts, X-Veon-Sig, X-Veon-PubKey, X-Veon-PoW',
};

const ED25519_ALGOS = [
  'Ed25519',
  { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' },
];

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const memoryAdapters = new WeakMap();

function parsePositiveInt(raw, fallback) {
  const num = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function parseNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number.parseInt(String(raw), 10);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function isTruthyEnv(raw) {
  if (typeof raw === 'boolean') return raw;
  const val = String(raw ?? '').trim().toLowerCase();
  return val === '1' || val === 'true' || val === 'yes';
}

function resolveConfig(env = {}, options = {}) {
  const defaultTtlHours = parsePositiveInt(env.DEFAULT_TTL_HOURS, 24);
  const maxTtlHours = parsePositiveInt(env.MAX_TTL_HOURS, 168);
  const powBits =
    options.powBits !== undefined
      ? Math.max(0, Math.floor(Number(options.powBits) || 0))
      : parseNonNegativeInt(env.VEON_POW_BITS, DEFAULT_POW_BITS);
  const allowLegacyUnauth =
    options.allowLegacyUnauth !== undefined
      ? Boolean(options.allowLegacyUnauth)
      : isTruthyEnv(env.ALLOW_LEGACY_V1);

  return {
    defaultTtlMs: defaultTtlHours * 3600_000,
    maxTtlMs: maxTtlHours * 3600_000,
    maxMessagesPerRoom: parsePositiveInt(env.MAX_MESSAGES_PER_ROOM, 500),
    maxBodyBytes: parsePositiveInt(env.MAX_BODY_BYTES, 262_144),
    powBits,
    allowLegacyUnauth,
    createWebSocketPair: options.createWebSocketPair ?? env.__createWebSocketPair ?? null,
  };
}

function isValidPeerId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function isValidMsgId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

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

function resolveTtlMs(rawTtl, defaultTtlMs, maxTtlMs) {
  if (rawTtl === undefined || rawTtl === null) return defaultTtlMs;
  if (typeof rawTtl !== 'number' || !Number.isFinite(rawTtl)) return null;
  return Math.min(Math.max(Math.floor(rawTtl), MIN_TTL_MS), maxTtlMs);
}

function parseIntParam(raw, fallback) {
  if (raw === null || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isRoomExpired(meta, now = Date.now()) {
  const expiresMs = typeof meta.expiresAt === 'number' ? meta.expiresAt : Date.parse(meta.expiresAt);
  return !Number.isFinite(expiresMs) || expiresMs <= now;
}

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

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

// ---------------------------------------------------------------------------
// Standalone WebCrypto Auth & PoW Helpers (Works identically in CF & Node)
// ---------------------------------------------------------------------------

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Bytes(data) {
  const input = typeof data === 'string' ? encoder.encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', input);
  return new Uint8Array(digest);
}

async function sha256Hex(data) {
  if (data === '') return EMPTY_BODY_SHA256;
  return bytesToHex(await sha256Bytes(data));
}

function base64ToBytes(b64) {
  if (typeof b64 !== 'string' || !b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function base64UrlToBytes(b64url) {
  if (typeof b64url !== 'string' || !b64url || !/^[A-Za-z0-9_-]+={0,2}$/.test(b64url)) return null;
  let b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4 !== 0) b64 += '=';
  return base64ToBytes(b64);
}

export async function derivePeerIdFromPubKey(pubKeyB64) {
  const spkiBytes = base64ToBytes(pubKeyB64);
  if (!spkiBytes || spkiBytes.byteLength === 0) return null;
  const hex = await sha256Hex(spkiBytes);
  return `peer_${hex.slice(0, 12)}`;
}

export async function canonicalSignString(method, pathname, ts, rawBodyText = '') {
  const bodyHash = await sha256Hex(rawBodyText);
  return `${method.toUpperCase()}\n${pathname}\n${ts}\n${bodyHash}`;
}

export async function verifyEd25519Spki(pubKeyB64, messageStr, sigB64Url) {
  const spkiBytes = base64ToBytes(pubKeyB64);
  const sigBytes = base64UrlToBytes(sigB64Url);
  if (!spkiBytes || !sigBytes || sigBytes.byteLength !== 64) return false;
  const data = encoder.encode(messageStr);

  for (const algo of ED25519_ALGOS) {
    try {
      const key = await crypto.subtle.importKey('spki', spkiBytes, algo, false, ['verify']);
      return await crypto.subtle.verify(algo, key, sigBytes, data);
    } catch {
      // Fall back between standard 'Ed25519' and CF Workers 'NODE-ED25519'.
    }
  }
  return false;
}

function hasLeadingZeroBits(bytes, bits) {
  if (bits <= 0) return true;
  let remaining = bits;
  for (let i = 0; i < bytes.length && remaining > 0; i++) {
    const b = bytes[i];
    if (remaining >= 8) {
      if (b !== 0) return false;
      remaining -= 8;
    } else {
      const mask = (0xff << (8 - remaining)) & 0xff;
      return (b & mask) === 0;
    }
  }
  return remaining <= 0;
}

export async function verifyPow({ roomId, peerId, ts, nonce, bits = DEFAULT_POW_BITS }) {
  if (bits <= 0) return true;
  if (typeof nonce !== 'string' || nonce.length === 0 || nonce.length > 128) return false;
  const input = `veon:pow:v1:${roomId}:${peerId}:${ts}:${nonce}`;
  const digest = await sha256Bytes(input);
  return hasLeadingZeroBits(digest, bits);
}

function isTimestampWithinWindow(tsStr, windowMs, now = Date.now()) {
  if (typeof tsStr !== 'string' || !/^\d{10,16}$/.test(tsStr)) return false;
  const ts = Number(tsStr);
  return Number.isSafeInteger(ts) && Math.abs(now - ts) <= windowMs;
}

function hasAuthHeaders(headers) {
  return Boolean(
    headers.get('x-veon-peer') ||
      headers.get('x-veon-ts') ||
      headers.get('x-veon-sig') ||
      headers.get('x-veon-pubkey')
  );
}

async function verifyPubKeyRequestAuth({ method, pathname, rawBody, headers, bodyPeerId, allowLegacyUnauth }) {
  if (!hasAuthHeaders(headers) && allowLegacyUnauth) {
    return { legacy: true, peerId: bodyPeerId, pubKey: null, ts: headers.get('x-veon-ts') || '' };
  }

  const peerId = headers.get('x-veon-peer');
  const ts = headers.get('x-veon-ts');
  const sig = headers.get('x-veon-sig');
  const pubKey = headers.get('x-veon-pubkey');

  if (!peerId || !ts || !sig || !pubKey) {
    return {
      errorResponse: jsonResponse(401, {
        error: 'AUTH_REQUIRED',
        message: 'X-Veon-Peer, X-Veon-Ts, X-Veon-Sig, and X-Veon-PubKey headers are required',
      }),
    };
  }
  if (!isTimestampWithinWindow(ts, HTTP_AUTH_WINDOW_MS)) {
    return {
      errorResponse: jsonResponse(401, {
        error: 'AUTH_TIMESTAMP_EXPIRED',
        message: 'Request timestamp is outside the allowed replay window',
      }),
    };
  }

  const derivedPeerId = await derivePeerIdFromPubKey(pubKey);
  if (!derivedPeerId) {
    return {
      errorResponse: jsonResponse(401, {
        error: 'INVALID_PUBKEY',
        message: 'X-Veon-PubKey must be valid base64 SPKI DER',
      }),
    };
  }
  if (derivedPeerId !== peerId) {
    return {
      errorResponse: jsonResponse(401, {
        error: 'PEER_PUBKEY_MISMATCH',
        message: 'X-Veon-Peer does not match derived peerId from X-Veon-PubKey',
      }),
    };
  }
  if (bodyPeerId !== peerId) {
    return {
      errorResponse: jsonResponse(403, {
        error: 'PEER_MISMATCH',
        message: 'Request body peerId must match X-Veon-Peer',
      }),
    };
  }

  const canonical = await canonicalSignString(method, pathname, ts, rawBody);
  const validSig = await verifyEd25519Spki(pubKey, canonical, sig);
  if (!validSig) {
    return {
      errorResponse: jsonResponse(401, {
        error: 'INVALID_SIGNATURE',
        message: 'Ed25519 request signature verification failed',
      }),
    };
  }

  return { legacy: false, peerId, pubKey, ts };
}

async function verifyCreatePow({ roomId, peerId, ts, headers, powBits }) {
  if (powBits <= 0) return { ok: true };
  const nonce = headers.get('x-veon-pow');
  if (!nonce) {
    return {
      errorResponse: jsonResponse(400, {
        error: 'POW_REQUIRED',
        message: `X-Veon-PoW header is required (${powBits}-bit SHA-256 PoW)`,
      }),
    };
  }
  if (!ts) {
    return {
      errorResponse: jsonResponse(400, {
        error: 'INVALID_POW',
        message: 'X-Veon-Ts header is required for PoW verification',
      }),
    };
  }
  const ok = await verifyPow({ roomId, peerId, ts, nonce, bits: powBits });
  if (!ok) {
    return {
      errorResponse: jsonResponse(400, {
        error: 'INVALID_POW',
        message: `PoW nonce failed ${powBits}-bit leading zero check`,
      }),
    };
  }
  return { ok: true };
}

function parseMemberHeaderAuth(headers, allowLegacyUnauth) {
  if (!hasAuthHeaders(headers)) {
    if (allowLegacyUnauth) return { legacy: true };
    return {
      errorResponse: jsonResponse(401, {
        error: 'AUTH_REQUIRED',
        message: 'X-Veon-Peer, X-Veon-Ts, and X-Veon-Sig headers are required',
      }),
    };
  }

  const peerId = headers.get('x-veon-peer');
  const ts = headers.get('x-veon-ts');
  const sig = headers.get('x-veon-sig');
  if (!peerId || !ts || !sig) {
    return {
      errorResponse: jsonResponse(401, {
        error: 'AUTH_REQUIRED',
        message: 'X-Veon-Peer, X-Veon-Ts, and X-Veon-Sig headers are required',
      }),
    };
  }
  if (!isTimestampWithinWindow(ts, HTTP_AUTH_WINDOW_MS)) {
    return {
      errorResponse: jsonResponse(401, {
        error: 'AUTH_TIMESTAMP_EXPIRED',
        message: 'Request timestamp is outside the allowed replay window',
      }),
    };
  }
  return { legacy: false, peerId, ts, sig };
}

function parseWsQueryAuth(url, allowLegacyUnauth) {
  const peerId = url.searchParams.get('peerId');
  const ts = url.searchParams.get('ts');
  const sig = url.searchParams.get('sig');

  if (!ts && !sig && allowLegacyUnauth) {
    return { legacy: true, peerId };
  }
  if (!peerId || !ts || !sig) {
    return {
      errorResponse: jsonResponse(401, {
        error: 'AUTH_REQUIRED',
        message: 'Signed peerId, ts, and sig query parameters are required',
      }),
    };
  }
  if (!isTimestampWithinWindow(ts, WS_AUTH_WINDOW_MS)) {
    return {
      errorResponse: jsonResponse(401, {
        error: 'AUTH_TIMESTAMP_EXPIRED',
        message: 'WebSocket auth timestamp is outside the ±60s window',
      }),
    };
  }
  return { legacy: false, peerId, ts, sig };
}

// ---------------------------------------------------------------------------
// RoomStorageAdapter: SqlRoomStorage (CF DO SQLite) & MemoryRoomStorage (Tests)
// ---------------------------------------------------------------------------

export class SqlRoomStorage {
  constructor(storage) {
    this.storage = storage;
    this.sql = storage.sql;
    this.initialized = false;
  }

  ensureSchema() {
    if (this.initialized) return;
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS room_meta (id INTEGER PRIMARY KEY CHECK (id = 1), room_id TEXT NOT NULL, creator_peer_id TEXT NOT NULL, max_peers INTEGER NOT NULL, ttl_ms INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, next_seq INTEGER NOT NULL)'
    );
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS peers (peer_id TEXT PRIMARY KEY, pub_key TEXT, role TEXT NOT NULL, joined_at TEXT NOT NULL)'
    );
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY, msg_id TEXT UNIQUE NOT NULL, sender_id TEXT NOT NULL, received_at TEXT NOT NULL, envelope_json TEXT NOT NULL)'
    );
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_messages_seq ON messages(seq)');
    this.initialized = true;
  }

  getMeta() {
    this.ensureSchema();
    const row = this.sql.exec('SELECT * FROM room_meta WHERE id = 1').toArray()[0];
    if (!row) return null;
    return {
      roomId: row.room_id,
      creatorPeerId: row.creator_peer_id,
      maxPeers: Number(row.max_peers),
      ttlMs: Number(row.ttl_ms),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      nextSeq: Number(row.next_seq),
    };
  }

  createRoom(meta, creatorPeer) {
    this.ensureSchema();
    this.sql.exec(
      'INSERT INTO room_meta (id, room_id, creator_peer_id, max_peers, ttl_ms, created_at, expires_at, next_seq) VALUES (1, ?, ?, ?, ?, ?, ?, ?)',
      meta.roomId,
      meta.creatorPeerId,
      meta.maxPeers,
      meta.ttlMs,
      meta.createdAt,
      meta.expiresAt,
      meta.nextSeq
    );
    this.addPeer(creatorPeer);
  }

  getPeer(peerId) {
    this.ensureSchema();
    const row = this.sql
      .exec('SELECT peer_id, pub_key, role, joined_at FROM peers WHERE peer_id = ?', peerId)
      .toArray()[0];
    if (!row) return null;
    return { peerId: row.peer_id, pubKey: row.pub_key ?? null, role: row.role, joinedAt: row.joined_at };
  }

  countPeers() {
    this.ensureSchema();
    const row = this.sql.exec('SELECT COUNT(*) AS cnt FROM peers').toArray()[0];
    return Number(row?.cnt || 0);
  }

  addPeer(peer) {
    this.ensureSchema();
    this.sql.exec(
      'INSERT OR IGNORE INTO peers (peer_id, pub_key, role, joined_at) VALUES (?, ?, ?, ?)',
      peer.peerId,
      peer.pubKey ?? null,
      peer.role || 'member',
      peer.joinedAt
    );
  }

  getMessageByMsgId(msgId) {
    this.ensureSchema();
    const row = this.sql
      .exec(
        'SELECT seq, msg_id, sender_id, received_at, envelope_json FROM messages WHERE msg_id = ?',
        msgId
      )
      .toArray()[0];
    return row ? this.#rowToMessage(row) : null;
  }

  appendMessage({ msgId, senderId, receivedAt, envelope }, maxMessages) {
    this.ensureSchema();
    const metaRow = this.sql.exec('SELECT next_seq FROM room_meta WHERE id = 1').toArray()[0];
    const seq = Number(metaRow.next_seq);
    this.sql.exec('UPDATE room_meta SET next_seq = ? WHERE id = 1', seq + 1);
    this.sql.exec(
      'INSERT INTO messages (seq, msg_id, sender_id, received_at, envelope_json) VALUES (?, ?, ?, ?, ?)',
      seq,
      msgId,
      senderId,
      receivedAt,
      JSON.stringify(envelope)
    );
    this.sql.exec(
      'DELETE FROM messages WHERE seq <= (SELECT seq FROM messages ORDER BY seq DESC LIMIT 1 OFFSET ?)',
      maxMessages
    );
    return { seq, msgId, senderId, receivedAt, envelope: { ...envelope } };
  }

  listMessages({ afterSeq = 0, limit = null } = {}) {
    this.ensureSchema();
    const rows =
      limit !== null
        ? this.sql
            .exec(
              'SELECT seq, msg_id, sender_id, received_at, envelope_json FROM messages WHERE seq > ? ORDER BY seq ASC LIMIT ?',
              afterSeq,
              limit
            )
            .toArray()
        : this.sql
            .exec(
              'SELECT seq, msg_id, sender_id, received_at, envelope_json FROM messages WHERE seq > ? ORDER BY seq ASC',
              afterSeq
            )
            .toArray();
    return rows.map((row) => this.#rowToMessage(row));
  }

  countMessages() {
    this.ensureSchema();
    const row = this.sql.exec('SELECT COUNT(*) AS cnt FROM messages').toArray()[0];
    return Number(row?.cnt || 0);
  }

  async setAlarm(tsMs) {
    await this.storage.setAlarm?.(tsMs);
  }

  async deleteAll() {
    this.ensureSchema();
    this.sql.exec('DELETE FROM messages');
    this.sql.exec('DELETE FROM peers');
    this.sql.exec('DELETE FROM room_meta');
    await this.storage.deleteAlarm?.();
    await this.storage.deleteAll?.();
    this.initialized = false;
  }

  #rowToMessage(row) {
    return {
      seq: Number(row.seq),
      msgId: row.msg_id,
      senderId: row.sender_id,
      receivedAt: row.received_at,
      envelope: JSON.parse(row.envelope_json),
    };
  }
}

export class MemoryRoomStorage {
  constructor(backingStorage = null) {
    this.backingStorage = backingStorage;
    this.meta = null;
    this.peers = new Map();
    this.messages = [];
    this.alarmAt = null;
  }

  getMeta() {
    return this.meta ? { ...this.meta } : null;
  }

  createRoom(meta, creatorPeer) {
    this.meta = { ...meta };
    this.addPeer(creatorPeer);
  }

  getPeer(peerId) {
    const p = this.peers.get(peerId);
    return p ? { ...p } : null;
  }

  countPeers() {
    return this.peers.size;
  }

  addPeer(peer) {
    if (!this.peers.has(peer.peerId)) {
      this.peers.set(peer.peerId, {
        peerId: peer.peerId,
        pubKey: peer.pubKey ?? null,
        role: peer.role || 'member',
        joinedAt: peer.joinedAt,
      });
    }
  }

  getMessageByMsgId(msgId) {
    const row = this.messages.find((m) => m.msgId === msgId);
    return row ? this.#rowToMessage(row) : null;
  }

  appendMessage({ msgId, senderId, receivedAt, envelope }, maxMessages) {
    const seq = this.meta.nextSeq++;
    const row = { seq, msgId, senderId, receivedAt, envelopeJson: JSON.stringify(envelope) };
    this.messages.push(row);
    if (this.messages.length > maxMessages) {
      this.messages.splice(0, this.messages.length - maxMessages);
    }
    return this.#rowToMessage(row);
  }

  listMessages({ afterSeq = 0, limit = null } = {}) {
    const matched = this.messages.filter((m) => m.seq > afterSeq);
    const sliced = limit !== null ? matched.slice(0, limit) : matched;
    return sliced.map((row) => this.#rowToMessage(row));
  }

  countMessages() {
    return this.messages.length;
  }

  async setAlarm(tsMs) {
    this.alarmAt = typeof tsMs === 'number' ? tsMs : Date.parse(tsMs);
    await this.backingStorage?.setAlarm?.(this.alarmAt);
  }

  async deleteAll() {
    this.meta = null;
    this.peers.clear();
    this.messages.length = 0;
    this.alarmAt = null;
    await this.backingStorage?.deleteAlarm?.();
    await this.backingStorage?.deleteAll?.();
  }

  dump() {
    return {
      meta: this.meta ? { ...this.meta } : null,
      peers: [...this.peers.values()],
      messages: [...this.messages],
    };
  }

  #rowToMessage(row) {
    return {
      seq: row.seq,
      msgId: row.msgId,
      senderId: row.senderId,
      receivedAt: row.receivedAt,
      envelope: JSON.parse(row.envelopeJson),
    };
  }
}

export function createRoomStorage(storage) {
  if (storage && typeof storage.getMeta === 'function' && typeof storage.appendMessage === 'function') {
    return storage;
  }
  if (storage && storage.sql && typeof storage.sql.exec === 'function') {
    return new SqlRoomStorage(storage);
  }
  if (storage && typeof storage === 'object') {
    let adapter = memoryAdapters.get(storage);
    if (!adapter) {
      adapter = new MemoryRoomStorage(storage);
      memoryAdapters.set(storage, adapter);
    }
    return adapter;
  }
  return new MemoryRoomStorage();
}

// ---------------------------------------------------------------------------
// Request Parsing & WebSocket Upgrade Helpers
// ---------------------------------------------------------------------------

async function readJsonBodyWithRaw(request, maxBodyBytes) {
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

  if (!raw.trim()) return { raw, body: {} };

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw httpError(400, 'invalid_json', 'Malformed JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'invalid_json', 'Request body must be a JSON object');
  }
  return { raw, body: parsed };
}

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

function errorToResponse(err) {
  const status = typeof err?.status === 'number' ? err.status : 500;
  const code = typeof err?.code === 'string' ? err.code : 'internal_error';
  const message = status >= 500 ? 'Internal relay error' : err.message;
  return jsonResponse(status, { error: code, message });
}

function createWsPair(factory) {
  let pair;
  if (typeof factory === 'function') {
    pair = factory();
  } else if (typeof WebSocketPair === 'function') {
    pair = new WebSocketPair();
  } else {
    throw httpError(501, 'WS_UNSUPPORTED', 'WebSocketPair is not available in this runtime');
  }
  if (Array.isArray(pair)) return { client: pair[0], server: pair[1] };
  return { client: pair.client ?? pair[0], server: pair.server ?? pair[1] };
}

function createWebSocketUpgradeResponse(clientSocket) {
  try {
    return new Response(null, { status: 101, webSocket: clientSocket });
  } catch {
    // Node's WHATWG Fetch Response rejects status 101; return a Response-like object for tests.
    return {
      status: 101,
      ok: false,
      headers: new Headers({ Upgrade: 'websocket', Connection: 'Upgrade' }),
      webSocket: clientSocket,
    };
  }
}

// ---------------------------------------------------------------------------
// VeonRoomCore: Single-room Durable Object state machine (SQLite + WS Hibernation)
// ---------------------------------------------------------------------------

export class VeonRoomCore {
  /**
   * @param {object} ctx - DurableObjectState (`storage`, `acceptWebSocket`, `getWebSockets`, `setWebSocketAutoResponse`).
   * @param {Record<string, unknown>} [env={}] - Worker environment variables.
   * @param {object} [options={}] - Optional runtime/test overrides (`powBits`, `allowLegacyUnauth`, `createWebSocketPair`).
   */
  constructor(ctx, env = {}, options = {}) {
    const isCtx =
      ctx &&
      typeof ctx === 'object' &&
      ('storage' in ctx || typeof ctx.getWebSockets === 'function' || typeof ctx.acceptWebSocket === 'function');
    this.ctx = isCtx ? ctx : { storage: ctx, getWebSockets: () => [] };
    this.storage = this.ctx.storage;
    this.store = createRoomStorage(this.ctx.storage);
    this.config = resolveConfig(env, options);

    if (
      typeof this.ctx.setWebSocketAutoResponse === 'function' &&
      typeof WebSocketRequestResponsePair === 'function'
    ) {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  getLiveWebSockets() {
    if (typeof this.ctx?.getWebSockets !== 'function') return [];
    return this.ctx.getWebSockets() || [];
  }

  broadcastWs(payload) {
    const sockets = this.getLiveWebSockets();
    if (sockets.length === 0) return;
    const frame = JSON.stringify(payload);
    for (const ws of sockets) {
      try {
        ws.send(frame);
      } catch {
        // Ignore broken sockets during broadcast.
      }
    }
  }

  closeAllWebSockets(roomId) {
    const sockets = this.getLiveWebSockets();
    if (sockets.length === 0) return;
    const frame = roomId ? JSON.stringify({ type: 'room_closed', roomId }) : null;
    for (const ws of sockets) {
      if (frame) {
        try {
          ws.send(frame);
        } catch {
          // Ignore broken sockets on close.
        }
      }
      try {
        ws.close(1000, 'room_closed');
      } catch {
        // Ignore already-closed sockets.
      }
    }
  }

  buildRoomSummary(meta) {
    return {
      roomId: meta.roomId,
      maxPeers: meta.maxPeers,
      peerCount: this.store.countPeers(),
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      messageCount: this.store.countMessages(),
      latestSeq: meta.nextSeq - 1,
    };
  }

  async wipeRoom(roomId) {
    this.closeAllWebSockets(roomId);
    await this.store.deleteAll();
  }

  async getActiveRoom() {
    const meta = this.store.getMeta();
    if (!meta) return null;
    if (isRoomExpired(meta)) {
      await this.wipeRoom(meta.roomId);
      return null;
    }
    return meta;
  }

  async alarm() {
    const meta = this.store.getMeta();
    if (!meta || isRoomExpired(meta)) {
      await this.wipeRoom(meta?.roomId);
      return;
    }
    const expiresMs = Date.parse(meta.expiresAt);
    if (Number.isFinite(expiresMs)) {
      await this.store.setAlarm(expiresMs);
    }
  }

  webSocketMessage(ws, message) {
    if (message === 'ping') {
      try {
        ws.send('pong');
      } catch {
        // Ignore closed socket.
      }
    }
  }

  webSocketClose(ws, code = 1000, reason = '', _wasClean = true) {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  webSocketError(ws, _error) {
    try {
      ws.close(1011, 'websocket_error');
    } catch {
      // Already closed.
    }
  }

  async #verifyMemberAccess({ auth, method, pathname, rawBody = '', queryPeerId = null }) {
    const roomPeer = this.store.getPeer(auth.peerId);
    if (!roomPeer) {
      return {
        errorResponse: jsonResponse(403, {
          error: 'not_a_member',
          message: 'Peer has not joined this room',
        }),
      };
    }
    if (queryPeerId !== null && queryPeerId !== '' && queryPeerId !== auth.peerId) {
      return {
        errorResponse: jsonResponse(403, {
          error: 'PEER_MISMATCH',
          message: 'Query peerId must match authenticated peerId',
        }),
      };
    }
    if (!roomPeer.pubKey) {
      return {
        errorResponse: jsonResponse(401, {
          error: 'AUTH_PUBKEY_MISSING',
          message: 'Peer has no pinned public key in this room',
        }),
      };
    }
    const canonical = await canonicalSignString(method, pathname, auth.ts, rawBody);
    const ok = await verifyEd25519Spki(roomPeer.pubKey, canonical, auth.sig);
    if (!ok) {
      return {
        errorResponse: jsonResponse(401, {
          error: 'INVALID_SIGNATURE',
          message: 'Ed25519 request signature verification failed',
        }),
      };
    }
    return { peer: roomPeer };
  }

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
        const { raw, body } = await readJsonBodyWithRaw(request, this.config.maxBodyBytes);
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

        const auth = await verifyPubKeyRequestAuth({
          method,
          pathname,
          rawBody: raw,
          headers: request.headers,
          bodyPeerId: peerId,
          allowLegacyUnauth: this.config.allowLegacyUnauth,
        });
        if (auth.errorResponse) return auth.errorResponse;

        const pow = await verifyCreatePow({
          roomId,
          peerId: auth.peerId,
          ts: auth.ts,
          headers: request.headers,
          powBits: this.config.powBits,
        });
        if (pow.errorResponse) return pow.errorResponse;

        const existing = await this.getActiveRoom();
        if (existing) {
          const existingPeer = this.store.getPeer(peerId);
          if (existingPeer) {
            if (!auth.legacy && existingPeer.pubKey && existingPeer.pubKey !== auth.pubKey) {
              return jsonResponse(403, {
                error: 'PUBKEY_MISMATCH',
                message: 'Public key does not match existing peer registration',
              });
            }
            return jsonResponse(200, this.buildRoomSummary(existing));
          }
          return jsonResponse(409, { error: 'room_exists', message: 'Room already exists' });
        }

        const now = Date.now();
        const expiresMs = now + resolvedTtl;
        const createdAt = new Date(now).toISOString();
        const meta = {
          roomId,
          creatorPeerId: peerId,
          maxPeers,
          ttlMs: resolvedTtl,
          createdAt,
          expiresAt: new Date(expiresMs).toISOString(),
          nextSeq: 1,
        };
        this.store.createRoom(meta, {
          peerId,
          pubKey: auth.pubKey,
          role: 'creator',
          joinedAt: createdAt,
        });
        await this.store.setAlarm(expiresMs);
        return jsonResponse(201, this.buildRoomSummary(meta));
      }

      // Room sub-routes: /v1/rooms/:roomId[/join|/meta|/messages|/events|/ws]
      const roomMatch = ROOM_ROUTE_RE.exec(pathname);
      if (!roomMatch) {
        return jsonResponse(404, { error: 'not_found', message: 'Route not found' });
      }

      const { roomId, errorResponse } = parseRoomIdSegment(roomMatch[1]);
      if (errorResponse) return errorResponse;
      const action = roomMatch[2] || '';

      // GET /v1/rooms/:roomId/events (Deprecated SSE -> 410 Gone)
      if (method === 'GET' && action === 'events') {
        return jsonResponse(410, {
          error: 'SSE_DEPRECATED_USE_WS',
          message: 'Use GET /v1/rooms/:roomId/ws with WebSocket Hibernation.',
        });
      }

      // POST /v1/rooms/:roomId/join
      if (method === 'POST' && action === 'join') {
        const { raw, body } = await readJsonBodyWithRaw(request, this.config.maxBodyBytes);
        const { peerId } = body;
        if (!isValidPeerId(peerId)) {
          return jsonResponse(400, {
            error: 'invalid_peer_id',
            message: 'peerId must be a non-empty string up to 128 characters',
          });
        }

        const auth = await verifyPubKeyRequestAuth({
          method,
          pathname,
          rawBody: raw,
          headers: request.headers,
          bodyPeerId: peerId,
          allowLegacyUnauth: this.config.allowLegacyUnauth,
        });
        if (auth.errorResponse) return auth.errorResponse;

        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }

        const existingPeer = this.store.getPeer(peerId);
        if (existingPeer) {
          if (!auth.legacy && existingPeer.pubKey && existingPeer.pubKey !== auth.pubKey) {
            return jsonResponse(403, {
              error: 'PUBKEY_MISMATCH',
              message: 'Public key does not match existing peer registration',
            });
          }
          return jsonResponse(200, this.buildRoomSummary(room));
        }

        if (this.store.countPeers() >= room.maxPeers) {
          return jsonResponse(403, {
            error: 'room_full',
            message: 'Room has reached maxPeers capacity',
            maxPeers: room.maxPeers,
          });
        }

        this.store.addPeer({
          peerId,
          pubKey: auth.pubKey,
          role: 'member',
          joinedAt: new Date().toISOString(),
        });
        const summary = this.buildRoomSummary(room);
        this.broadcastWs({ type: 'peer_joined', data: { roomId, peerCount: summary.peerCount } });
        return jsonResponse(200, summary);
      }

      // GET /v1/rooms/:roomId/meta
      if (method === 'GET' && action === 'meta') {
        const auth = parseMemberHeaderAuth(request.headers, this.config.allowLegacyUnauth);
        if (auth.errorResponse) return auth.errorResponse;

        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }

        const queryPeerId = url.searchParams.get('peerId');
        if (auth.legacy) {
          if (queryPeerId !== null && queryPeerId !== '' && !this.store.getPeer(queryPeerId)) {
            return jsonResponse(403, {
              error: 'not_a_member',
              message: 'Peer has not joined this room',
            });
          }
        } else {
          const verified = await this.#verifyMemberAccess({ auth, method, pathname, queryPeerId });
          if (verified.errorResponse) return verified.errorResponse;
        }

        return jsonResponse(200, this.buildRoomSummary(room));
      }

      // POST /v1/rooms/:roomId/messages
      if (method === 'POST' && action === 'messages') {
        const { raw, body } = await readJsonBodyWithRaw(request, this.config.maxBodyBytes);
        const auth = parseMemberHeaderAuth(request.headers, this.config.allowLegacyUnauth);
        if (auth.errorResponse) return auth.errorResponse;

        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }

        let senderId;
        if (auth.legacy) {
          if (
            body.peerId !== undefined &&
            body.senderId !== undefined &&
            body.peerId !== body.senderId
          ) {
            return jsonResponse(403, {
              error: 'SENDER_MISMATCH',
              message: 'body.senderId must match body.peerId',
            });
          }
          senderId = body.peerId ?? body.senderId;
          if (typeof senderId !== 'string' || !this.store.getPeer(senderId)) {
            return jsonResponse(403, {
              error: 'not_a_member',
              message: 'Peer has not joined this room',
            });
          }
        } else {
          const verified = await this.#verifyMemberAccess({
            auth,
            method,
            pathname,
            rawBody: raw,
          });
          if (verified.errorResponse) return verified.errorResponse;

          if (body.senderId !== undefined && body.senderId !== auth.peerId) {
            return jsonResponse(403, {
              error: 'SENDER_MISMATCH',
              message: 'body.senderId must match authenticated peerId',
            });
          }
          if (body.peerId !== undefined && body.peerId !== auth.peerId) {
            return jsonResponse(403, {
              error: 'PEER_MISMATCH',
              message: 'body.peerId must match authenticated peerId',
            });
          }
          senderId = auth.peerId;
        }

        const { msgId, envelope } = body;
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

        const existing = this.store.getMessageByMsgId(msgId);
        if (existing) {
          return jsonResponse(200, {
            seq: existing.seq,
            msgId: existing.msgId,
            receivedAt: existing.receivedAt,
            expiresAt: room.expiresAt,
            duplicate: true,
          });
        }

        const record = this.store.appendMessage(
          {
            msgId,
            senderId,
            receivedAt: new Date().toISOString(),
            envelope: { ...envelope },
          },
          this.config.maxMessagesPerRoom
        );
        this.broadcastWs({ type: 'message', data: record });

        return jsonResponse(201, {
          seq: record.seq,
          msgId: record.msgId,
          receivedAt: record.receivedAt,
          expiresAt: room.expiresAt,
        });
      }

      // GET /v1/rooms/:roomId/messages
      if (method === 'GET' && action === 'messages') {
        const auth = parseMemberHeaderAuth(request.headers, this.config.allowLegacyUnauth);
        if (auth.errorResponse) return auth.errorResponse;

        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }

        const queryPeerId = url.searchParams.get('peerId');
        if (auth.legacy) {
          if (!queryPeerId || !this.store.getPeer(queryPeerId)) {
            return jsonResponse(403, {
              error: 'not_a_member',
              message: 'Peer has not joined this room',
            });
          }
        } else {
          const verified = await this.#verifyMemberAccess({ auth, method, pathname, queryPeerId });
          if (verified.errorResponse) return verified.errorResponse;
        }

        const afterSeq = Math.max(0, parseIntParam(url.searchParams.get('afterSeq'), 0));
        const limit = Math.min(Math.max(parseIntParam(url.searchParams.get('limit'), 100), 1), 200);
        const messages = this.store.listMessages({ afterSeq, limit });

        return jsonResponse(200, {
          roomId: room.roomId,
          peerCount: this.store.countPeers(),
          maxPeers: room.maxPeers,
          expiresAt: room.expiresAt,
          latestSeq: room.nextSeq - 1,
          messages,
        });
      }

      // GET /v1/rooms/:roomId/ws (WebSocket Hibernation API)
      if (method === 'GET' && action === 'ws') {
        const auth = parseWsQueryAuth(url, this.config.allowLegacyUnauth);
        if (auth.errorResponse) return auth.errorResponse;

        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }

        let authPeerId;
        if (auth.legacy) {
          if (!auth.peerId || !this.store.getPeer(auth.peerId)) {
            return jsonResponse(403, {
              error: 'not_a_member',
              message: 'Peer has not joined this room',
            });
          }
          authPeerId = auth.peerId;
        } else {
          const verified = await this.#verifyMemberAccess({ auth, method, pathname });
          if (verified.errorResponse) return verified.errorResponse;
          authPeerId = auth.peerId;
        }

        if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') {
          return jsonResponse(426, {
            error: 'UPGRADE_REQUIRED',
            message: 'Expected Upgrade: websocket header',
          });
        }

        const { client, server } = createWsPair(this.config.createWebSocketPair);
        if (typeof this.ctx.acceptWebSocket === 'function') {
          this.ctx.acceptWebSocket(server, [authPeerId]);
        } else {
          server.accept?.();
        }
        if (
          typeof this.ctx.setWebSocketAutoResponse === 'function' &&
          typeof WebSocketRequestResponsePair === 'function'
        ) {
          this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
        }

        const afterSeq = Math.max(0, parseIntParam(url.searchParams.get('afterSeq'), 0));
        const missed = this.store.listMessages({ afterSeq });
        for (const msg of missed) {
          server.send(JSON.stringify({ type: 'message', data: msg }));
        }
        server.send(JSON.stringify({ type: 'ready', latestSeq: room.nextSeq - 1 }));

        return createWebSocketUpgradeResponse(client);
      }

      // DELETE /v1/rooms/:roomId (Creator ONLY)
      if (method === 'DELETE' && action === '') {
        const auth = parseMemberHeaderAuth(request.headers, this.config.allowLegacyUnauth);
        if (auth.errorResponse) return auth.errorResponse;

        const room = await this.getActiveRoom();
        if (!room || room.roomId !== roomId) {
          return jsonResponse(404, {
            error: 'room_not_found',
            message: 'Room not found or expired',
          });
        }

        const queryPeerId = url.searchParams.get('peerId');
        let actorPeerId;
        if (auth.legacy) {
          if (!queryPeerId || !this.store.getPeer(queryPeerId)) {
            return jsonResponse(403, {
              error: 'not_a_member',
              message: 'Peer has not joined this room',
            });
          }
          actorPeerId = queryPeerId;
        } else {
          const verified = await this.#verifyMemberAccess({ auth, method, pathname, queryPeerId });
          if (verified.errorResponse) return verified.errorResponse;
          actorPeerId = auth.peerId;
        }

        if (room.creatorPeerId && actorPeerId !== room.creatorPeerId) {
          return jsonResponse(403, {
            error: 'CREATOR_ONLY',
            message: 'Only the room creator can delete this room',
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
 * Create the top-level Cloudflare Worker fetch handler that enforces rate limiting
 * and routes room requests to Durable Objects.
 * @param {object} [options={}]
 * @returns {{ fetch: (request: Request, env?: Record<string, any>) => Promise<Response> }}
 */
export function createWorkerHandler(options = {}) {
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
          push: 'ws',
        });
      }

      const isRoomPath = pathname === '/v1/rooms' || pathname.startsWith('/v1/rooms/');
      if (isRoomPath && env.VEON_RATE_LIMIT && typeof env.VEON_RATE_LIMIT.limit === 'function') {
        const clientIp = request.headers.get('cf-connecting-ip') || 'unknown';
        const outcome = await env.VEON_RATE_LIMIT.limit({ key: clientIp });
        if (!outcome || !outcome.success) {
          return jsonResponse(429, {
            error: 'RATE_LIMITED',
            message: 'Rate limit exceeded. Retry later.',
          });
        }
      }

      const config = resolveConfig(env, options);

      try {
        // POST /v1/rooms — validate roomId, auth, and PoW at the edge before waking a DO.
        if (method === 'POST' && pathname === '/v1/rooms') {
          const { raw, body } = await readJsonBodyWithRaw(request, config.maxBodyBytes);
          const { roomId, peerId } = body;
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

          const auth = await verifyPubKeyRequestAuth({
            method,
            pathname,
            rawBody: raw,
            headers: request.headers,
            bodyPeerId: peerId,
            allowLegacyUnauth: config.allowLegacyUnauth,
          });
          if (auth.errorResponse) return auth.errorResponse;

          const pow = await verifyCreatePow({
            roomId,
            peerId: auth.peerId,
            ts: auth.ts,
            headers: request.headers,
            powBits: config.powBits,
          });
          if (pow.errorResponse) return pow.errorResponse;

          if (!env.VEON_ROOMS) {
            return jsonResponse(500, {
              error: 'internal_error',
              message: 'Internal relay error',
            });
          }

          const forwardedHeaders = new Headers(request.headers);
          forwardedHeaders.delete('content-length');
          const stub = env.VEON_ROOMS.get(env.VEON_ROOMS.idFromName(roomId));
          const forwarded = new Request(request.url, {
            method: 'POST',
            headers: forwardedHeaders,
            body: raw,
          });
          return await stub.fetch(forwarded);
        }

        // Room sub-routes: /v1/rooms/:roomId[/join|/meta|/messages|/events|/ws]
        const roomMatch = ROOM_ROUTE_RE.exec(pathname);
        if (roomMatch) {
          const { roomId, errorResponse } = parseRoomIdSegment(roomMatch[1]);
          if (errorResponse) return errorResponse;

          if (method === 'GET' && roomMatch[2] === 'events') {
            return jsonResponse(410, {
              error: 'SSE_DEPRECATED_USE_WS',
              message: 'Use GET /v1/rooms/:roomId/ws with WebSocket Hibernation.',
            });
          }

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
