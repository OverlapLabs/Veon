import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalRelaySignString, signEd25519, solvePow } from './crypto.js';

const ROOM_ID_RE = /^[a-f0-9]{16,64}$/;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_MESSAGES_PER_ROOM = 500;
const MIN_TTL_MS = 1000;
const DEFAULT_POW_BITS = 18;
const WS_PING_INTERVAL_MS = 30_000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
const ADAPTIVE_POLL_MAX_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 5000;

/**
 * Error thrown by HTTP or file mailbox transports.
 */
export class TransportError extends Error {
  /**
   * @param {string} message
   * @param {object} [opts]
   * @param {number} [opts.status=0]
   * @param {string} [opts.code='TRANSPORT_ERROR']
   * @param {unknown} [opts.details=null]
   * @param {unknown} [opts.cause]
   */
  constructor(message, { status = 0, code = 'TRANSPORT_ERROR', details = null, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'TransportError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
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

function resolvePowBits(options) {
  if (options.powBits !== undefined && options.powBits !== null) {
    const parsed = Number.parseInt(String(options.powBits), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_POW_BITS;
  }
  const envVal = process.env.VEON_POW_BITS;
  if (envVal !== undefined && envVal !== '') {
    const parsed = Number.parseInt(String(envVal), 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_POW_BITS;
}

function normalizeAuth(auth) {
  if (!auth) return null;
  if (
    typeof auth !== 'object' ||
    typeof auth.peerId !== 'string' ||
    !auth.peerId.trim() ||
    typeof auth.publicKeyB64 !== 'string' ||
    !auth.publicKeyB64.trim() ||
    !auth.privateKeyPem
  ) {
    throw new TransportError(
      'auth option must provide non-empty peerId, publicKeyB64, and privateKeyPem',
      { status: 0, code: 'INVALID_AUTH' }
    );
  }
  return {
    peerId: auth.peerId.trim(),
    publicKeyB64: auth.publicKeyB64.trim(),
    privateKeyPem: auth.privateKeyPem,
  };
}

function supportsNativeWebSocket() {
  if (typeof globalThis.WebSocket !== 'function') return false;
  const parts = String(process.versions?.node || '0.0.0')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  const [major = 0, minor = 0] = parts;
  return major > 22 || (major === 22 && minor >= 4);
}

function computeReconnectDelayMs(attempt) {
  const exp = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, Math.min(attempt, 6)));
  const jitterCap = Math.min(500, Math.floor(exp * 0.25));
  const jitter = jitterCap > 0 ? Math.floor(Math.random() * jitterCap) : 0;
  return Math.min(RECONNECT_MAX_MS, exp + jitter);
}

function buildAuthHeaders({ auth, method, pathname, rawBody = '', includePubKey = false, ts }) {
  if (!auth) return {};
  const timestamp = ts ?? String(Date.now());
  const canonical = canonicalRelaySignString({
    method,
    pathname,
    ts: timestamp,
    body: rawBody,
  });
  const sig = signEd25519(auth.privateKeyPem, canonical);
  const headers = {
    'X-Veon-Peer': auth.peerId,
    'X-Veon-Ts': timestamp,
    'X-Veon-Sig': sig,
  };
  if (includePubKey) {
    headers['X-Veon-PubKey'] = auth.publicKeyB64;
  }
  return headers;
}

function attachWsListener(ws, event, handler) {
  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener(event, handler);
    return;
  }
  ws[`on${event}`] = handler;
}

function decodeWsMessageData(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return String(data ?? '');
}

function startAdaptivePollSubscription({
  pullMessages,
  roomId,
  peerId,
  afterSeq = 0,
  onMessage,
  onRoomClosed,
  onError,
  signal,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
}) {
  let closed = Boolean(signal?.aborted);
  let timer = null;
  let currentAfterSeq = Number.isFinite(afterSeq) ? Math.max(0, Math.floor(afterSeq)) : 0;
  const baseIntervalMs = Math.max(
    50,
    Number.isFinite(pollIntervalMs) ? Math.floor(pollIntervalMs) : DEFAULT_POLL_INTERVAL_MS
  );
  const maxIntervalMs = Math.max(baseIntervalMs, ADAPTIVE_POLL_MAX_MS);
  let currentIntervalMs = baseIntervalMs;

  function cleanupAbort() {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    cleanupAbort();
  }

  const onAbort = () => close();
  if (signal && !closed) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  function scheduleNext(delayMs) {
    if (closed) return;
    timer = setTimeout(() => {
      timer = null;
      tick().catch((err) => {
        if (!closed) onError?.(err);
      });
    }, delayMs);
    timer.unref?.();
  }

  async function tick() {
    if (closed) return;
    try {
      const res = await pullMessages({
        roomId,
        peerId,
        afterSeq: currentAfterSeq,
        limit: 100,
      });
      if (closed) return;
      const batch = Array.isArray(res?.messages) ? res.messages : [];
      let delivered = 0;
      for (const msg of batch) {
        if (closed) return;
        const seq = typeof msg?.seq === 'number' ? msg.seq : 0;
        if (seq > currentAfterSeq) {
          currentAfterSeq = seq;
          delivered += 1;
          try {
            await onMessage?.(msg);
          } catch (cbErr) {
            onError?.(cbErr);
          }
        }
      }
      if (delivered > 0) {
        currentIntervalMs = baseIntervalMs;
      } else {
        currentIntervalMs = Math.min(maxIntervalMs, Math.round(currentIntervalMs * 1.5));
      }
    } catch (err) {
      if (closed) return;
      if (err instanceof TransportError && err.status === 404) {
        close();
        try {
          onRoomClosed?.({ roomId, reason: err.code || 'room_not_found' });
        } catch (cbErr) {
          onError?.(cbErr);
        }
        return;
      }
      onError?.(err);
      currentIntervalMs = Math.min(maxIntervalMs, Math.round(currentIntervalMs * 1.5));
    }

    scheduleNext(currentIntervalMs);
  }

  if (!closed) {
    scheduleNext(0);
  }

  return { close, mode: 'poll' };
}

function roomSummary(room) {
  return {
    roomId: room.roomId,
    maxPeers: room.maxPeers,
    peerCount: room.peers.length,
    createdAt: room.createdAt,
    expiresAt: room.expiresAt,
    messageCount: room.messages.length,
    latestSeq: room.nextSeq - 1,
  };
}

function isRoomExpired(room, now = Date.now()) {
  const expiresMs = typeof room.expiresAt === 'number' ? room.expiresAt : Date.parse(room.expiresAt);
  return !Number.isFinite(expiresMs) || expiresMs <= now;
}

function createHttpTransport(rawUrl, options) {
  const url = rawUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const auth = normalizeAuth(options.auth);
  const powBits = resolvePowBits(options);
  let cachedHealth = null;

  async function request(
    method,
    pathname,
    { query, body, sign = true, includePubKey = false, powRoomId = null, powPeerId = null } = {}
  ) {
    let target = `${url}${pathname}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
      }
      const qs = params.toString();
      if (qs) target += `?${qs}`;
    }

    const parsedTarget = new URL(target);
    const rawBody = body !== undefined ? JSON.stringify(body) : '';
    const headers = { Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const ts = String(Date.now());
    if (sign && auth) {
      Object.assign(
        headers,
        buildAuthHeaders({
          auth,
          method,
          pathname: parsedTarget.pathname,
          rawBody,
          includePubKey,
          ts,
        })
      );
    }

    if (powRoomId && powBits > 0) {
      const effectivePowPeer = powPeerId || auth?.peerId || '';
      if (effectivePowPeer) {
        if (!headers['X-Veon-Ts']) {
          headers['X-Veon-Ts'] = ts;
        }
        headers['X-Veon-PoW'] = solvePow({
          roomId: powRoomId,
          peerId: effectivePowPeer,
          ts: headers['X-Veon-Ts'],
          bits: powBits,
        });
      }
    }

    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== undefined) {
      init.body = rawBody;
    }

    let res;
    try {
      res = await fetch(target, init);
    } catch (err) {
      const causeCode = err?.cause?.code || err?.code;
      if (causeCode === 'ECONNREFUSED') {
        throw new TransportError(
          `Could not connect to Veon relay at ${url} (ECONNREFUSED). Start the relay with \`veon relay\` or set VEON_RELAY_URL.`,
          { status: 0, code: 'ECONNREFUSED', cause: err }
        );
      }
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new TransportError(`Veon relay request timed out after ${timeoutMs}ms (${url}).`, {
          status: 0,
          code: 'TIMEOUT',
          cause: err,
        });
      }
      throw new TransportError(
        `Network error communicating with Veon relay at ${url}: ${err?.message || String(err)}`,
        { status: 0, code: causeCode || 'NETWORK_ERROR', cause: err }
      );
    }

    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const message =
        (parsed && typeof parsed.message === 'string' && parsed.message) ||
        res.statusText ||
        `HTTP ${res.status}`;
      const code =
        (parsed && typeof parsed.error === 'string' && parsed.error) || `HTTP_${res.status}`;
      throw new TransportError(message, {
        status: res.status,
        code,
        details: parsed,
      });
    }

    return parsed ?? {};
  }

  async function healthCheck() {
    try {
      const data = await request('GET', '/healthz', { sign: false });
      const result = { ...data, ok: Boolean(data.ok), kind: 'http', url };
      if (result.ok) {
        cachedHealth = result;
      }
      return result;
    } catch (err) {
      return {
        ok: false,
        kind: 'http',
        url,
        error: err.message,
        code: err instanceof TransportError ? err.code : 'UNKNOWN',
      };
    }
  }

  async function getCachedHealth() {
    if (cachedHealth) return cachedHealth;
    return healthCheck();
  }

  async function pullMessages({ roomId, peerId, afterSeq = 0, limit = 100 }) {
    const effectivePeerId = peerId || auth?.peerId;
    return request('GET', `/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
      query: { peerId: effectivePeerId, afterSeq, limit },
    });
  }

  function startWsSubscription({
    roomId,
    peerId,
    afterSeq = 0,
    onMessage,
    onRoomClosed,
    onError,
    signal,
    WsCtor,
  }) {
    const effectivePeerId = peerId || auth?.peerId || '';
    let closed = Boolean(signal?.aborted);
    let currentAfterSeq = Number.isFinite(afterSeq) ? Math.max(0, Math.floor(afterSeq)) : 0;
    let reconnectAttempt = 0;
    let ws = null;
    let pingTimer = null;
    let reconnectTimer = null;

    function stopPing() {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
    }

    function stopReconnect() {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    function cleanupAbort() {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }

    function close() {
      if (closed) return;
      closed = true;
      stopPing();
      stopReconnect();
      cleanupAbort();
      const active = ws;
      ws = null;
      if (active) {
        try {
          active.close?.(1000, 'client_closed');
        } catch {
          // Ignore close errors during teardown.
        }
      }
    }

    const onAbort = () => close();
    if (signal && !closed) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    function buildWsUrl() {
      const httpTarget = new URL(`${url}/v1/rooms/${encodeURIComponent(roomId)}/ws`);
      const wsTarget = new URL(httpTarget.toString());
      wsTarget.protocol = httpTarget.protocol === 'https:' ? 'wss:' : 'ws:';

      const ts = String(Date.now());
      if (effectivePeerId) {
        wsTarget.searchParams.set('peerId', effectivePeerId);
      }
      if (auth) {
        const canonical = canonicalRelaySignString({
          method: 'GET',
          pathname: httpTarget.pathname,
          ts,
          body: '',
        });
        const sig = signEd25519(auth.privateKeyPem, canonical);
        wsTarget.searchParams.set('ts', ts);
        wsTarget.searchParams.set('sig', sig);
      }
      wsTarget.searchParams.set('afterSeq', String(currentAfterSeq));
      return wsTarget.toString();
    }

    function scheduleReconnect() {
      if (closed) return;
      stopReconnect();
      const delay = computeReconnectDelayMs(reconnectAttempt);
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
      reconnectTimer.unref?.();
    }

    function connect() {
      if (closed) return;
      stopPing();
      let socket;
      try {
        socket = new WsCtor(buildWsUrl());
      } catch (err) {
        onError?.(err);
        scheduleReconnect();
        return;
      }
      ws = socket;

      attachWsListener(socket, 'open', () => {
        if (closed || ws !== socket) return;
        reconnectAttempt = 0;
        stopPing();
        pingTimer = setInterval(() => {
          if (closed || ws !== socket) {
            stopPing();
            return;
          }
          try {
            if (socket.readyState === undefined || socket.readyState === 1) {
              socket.send('ping');
            }
          } catch (err) {
            onError?.(err);
          }
        }, WS_PING_INTERVAL_MS);
        pingTimer.unref?.();
      });

      attachWsListener(socket, 'message', async (event) => {
        if (closed || ws !== socket) return;
        const raw = decodeWsMessageData(event?.data ?? event);
        if (!raw || raw === 'pong') return;
        let frame;
        try {
          frame = JSON.parse(raw);
        } catch {
          return;
        }
        if (!frame || typeof frame !== 'object') return;
        if (frame.type === 'message' && frame.data) {
          const seq = typeof frame.data.seq === 'number' ? frame.data.seq : 0;
          if (seq > currentAfterSeq) {
            currentAfterSeq = seq;
            try {
              await onMessage?.(frame.data);
            } catch (cbErr) {
              onError?.(cbErr);
            }
          }
        } else if (frame.type === 'room_closed' || frame.type === 'closed') {
          close();
          try {
            onRoomClosed?.({ roomId, ...frame });
          } catch (cbErr) {
            onError?.(cbErr);
          }
        }
      });

      attachWsListener(socket, 'error', (event) => {
        if (closed || ws !== socket) return;
        const err =
          event instanceof Error
            ? event
            : event?.error instanceof Error
              ? event.error
              : new TransportError('WebSocket connection error', {
                  status: 0,
                  code: 'WS_ERROR',
                  details: event,
                });
        onError?.(err);
      });

      attachWsListener(socket, 'close', () => {
        if (ws === socket) {
          ws = null;
          stopPing();
        }
        if (!closed) {
          scheduleReconnect();
        }
      });
    }

    if (!closed) {
      connect();
    }

    return { close, mode: 'ws' };
  }

  function startSseSubscription({
    roomId,
    peerId,
    afterSeq = 0,
    onMessage,
    onRoomClosed,
    onError,
    signal,
  }) {
    const effectivePeerId = peerId || auth?.peerId || '';
    let closed = Boolean(signal?.aborted);
    let currentAfterSeq = Number.isFinite(afterSeq) ? Math.max(0, Math.floor(afterSeq)) : 0;
    let reconnectAttempt = 0;
    let activeAbort = null;
    let reconnectTimer = null;

    function stopReconnect() {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    function cleanupAbort() {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }

    function close() {
      if (closed) return;
      closed = true;
      stopReconnect();
      cleanupAbort();
      if (activeAbort) {
        try {
          activeAbort.abort();
        } catch {
          // Ignore abort errors.
        }
        activeAbort = null;
      }
    }

    const onAbort = () => close();
    if (signal && !closed) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    function scheduleReconnect() {
      if (closed) return;
      stopReconnect();
      const delay = computeReconnectDelayMs(reconnectAttempt);
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect().catch((err) => {
          if (!closed) onError?.(err);
        });
      }, delay);
      reconnectTimer.unref?.();
    }

    async function dispatchSseEvent(eventName, dataText) {
      if (closed || !dataText) return;
      let parsed = null;
      try {
        parsed = JSON.parse(dataText);
      } catch {
        parsed = null;
      }

      if (eventName === 'message' && parsed) {
        const seq = typeof parsed.seq === 'number' ? parsed.seq : 0;
        if (seq > currentAfterSeq) {
          currentAfterSeq = seq;
          try {
            await onMessage?.(parsed);
          } catch (cbErr) {
            onError?.(cbErr);
          }
        }
      } else if (eventName === 'closed' || eventName === 'room_closed') {
        close();
        try {
          onRoomClosed?.({ roomId, ...(parsed && typeof parsed === 'object' ? parsed : {}) });
        } catch (cbErr) {
          onError?.(cbErr);
        }
      } else if (eventName === 'ready') {
        reconnectAttempt = 0;
      }
    }

    async function connect() {
      if (closed) return;
      const ac = new AbortController();
      activeAbort = ac;

      const target = new URL(`${url}/v1/rooms/${encodeURIComponent(roomId)}/events`);
      if (effectivePeerId) {
        target.searchParams.set('peerId', effectivePeerId);
      }
      target.searchParams.set('afterSeq', String(currentAfterSeq));

      const headers = {
        Accept: 'text/event-stream',
        ...buildAuthHeaders({
          auth,
          method: 'GET',
          pathname: target.pathname,
          rawBody: '',
        }),
      };

      let res;
      try {
        res = await fetch(target.toString(), {
          method: 'GET',
          headers,
          signal: ac.signal,
        });
      } catch (err) {
        if (closed || ac.signal.aborted) return;
        onError?.(
          new TransportError(`SSE connection failed for ${url}: ${err?.message || String(err)}`, {
            status: 0,
            code: err?.cause?.code || err?.code || 'SSE_ERROR',
            cause: err,
          })
        );
        scheduleReconnect();
        return;
      }

      if (closed) {
        try {
          await res.body?.cancel();
        } catch {
          // Ignore cancel error.
        }
        return;
      }

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        let parsedErr = null;
        try {
          parsedErr = bodyText ? JSON.parse(bodyText) : null;
        } catch {
          parsedErr = null;
        }
        const code = parsedErr?.error || `HTTP_${res.status}`;
        const message = parsedErr?.message || res.statusText || `HTTP ${res.status}`;

        if (res.status === 404) {
          close();
          try {
            onRoomClosed?.({ roomId, reason: code });
          } catch (cbErr) {
            onError?.(cbErr);
          }
          return;
        }

        onError?.(new TransportError(message, { status: res.status, code, details: parsedErr }));
        if (res.status === 401 || res.status === 403 || res.status === 410) {
          close();
          return;
        }
        scheduleReconnect();
        return;
      }

      if (!res.body) {
        scheduleReconnect();
        return;
      }

      reconnectAttempt = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let pendingLine = '';
      let eventName = 'message';
      let dataLines = [];

      try {
        while (!closed) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = pendingLine + decoder.decode(value, { stream: true });
          const lines = chunk.split('\n');
          pendingLine = lines.pop() ?? '';

          for (const rawLine of lines) {
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            if (line === '') {
              if (dataLines.length > 0) {
                const payloadText = dataLines.join('\n');
                const currentEvent = eventName;
                eventName = 'message';
                dataLines = [];
                await dispatchSseEvent(currentEvent, payloadText);
                if (closed) break;
              } else {
                eventName = 'message';
              }
              continue;
            }
            if (line.startsWith(':')) continue;
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim() || 'message';
            } else if (line.startsWith('data:')) {
              const val = line.slice(5);
              dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
            }
          }
        }
      } catch (err) {
        if (!closed && !ac.signal.aborted) {
          onError?.(err);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Ignore lock release errors.
        }
        if (activeAbort === ac) {
          activeAbort = null;
        }
      }

      if (!closed) {
        scheduleReconnect();
      }
    }

    if (!closed) {
      connect().catch((err) => {
        if (!closed) onError?.(err);
      });
    }

    return { close, mode: 'sse' };
  }

  return {
    url,
    kind: 'http',

    healthCheck,

    async createRoom({ roomId, peerId, maxPeers = 2, ttlMs }) {
      const effectivePeerId = peerId || auth?.peerId;
      const body = { roomId, peerId: effectivePeerId, maxPeers };
      if (ttlMs !== undefined) body.ttlMs = ttlMs;
      return request('POST', '/v1/rooms', {
        body,
        includePubKey: true,
        powRoomId: roomId,
        powPeerId: effectivePeerId,
      });
    },

    async joinRoom({ roomId, peerId }) {
      const effectivePeerId = peerId || auth?.peerId;
      return request('POST', `/v1/rooms/${encodeURIComponent(roomId)}/join`, {
        body: { peerId: effectivePeerId },
        includePubKey: true,
      });
    },

    async getRoomMeta({ roomId, peerId } = {}) {
      const effectivePeerId = peerId || auth?.peerId;
      return request('GET', `/v1/rooms/${encodeURIComponent(roomId)}/meta`, {
        query: effectivePeerId ? { peerId: effectivePeerId } : undefined,
      });
    },

    async postMessage({ roomId, peerId, msgId, envelope }) {
      const effectivePeerId = peerId || auth?.peerId;
      return request('POST', `/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
        body: { peerId: effectivePeerId, msgId, envelope },
      });
    },

    pullMessages,

    async deleteRoom({ roomId, peerId }) {
      const effectivePeerId = peerId || auth?.peerId;
      return request('DELETE', `/v1/rooms/${encodeURIComponent(roomId)}`, {
        query: effectivePeerId ? { peerId: effectivePeerId } : undefined,
      });
    },

    async subscribeRoom({
      roomId,
      peerId,
      afterSeq = 0,
      onMessage,
      onRoomClosed,
      onError,
      signal,
      pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
      WebSocketImpl,
      forcePoll = false,
    }) {
      const effectivePeerId = peerId || auth?.peerId;
      let push = null;
      if (!forcePoll) {
        const health = await getCachedHealth();
        if (health && health.ok && typeof health.push === 'string') {
          push = health.push;
        }
      }

      if (!forcePoll && push === 'ws') {
        const WsCtor =
          typeof WebSocketImpl === 'function'
            ? WebSocketImpl
            : WebSocketImpl === undefined && supportsNativeWebSocket()
              ? globalThis.WebSocket
              : null;
        if (WsCtor) {
          return startWsSubscription({
            roomId,
            peerId: effectivePeerId,
            afterSeq,
            onMessage,
            onRoomClosed,
            onError,
            signal,
            WsCtor,
          });
        }
      }

      if (!forcePoll && push === 'sse') {
        return startSseSubscription({
          roomId,
          peerId: effectivePeerId,
          afterSeq,
          onMessage,
          onRoomClosed,
          onError,
          signal,
        });
      }

      return startAdaptivePollSubscription({
        pullMessages,
        roomId,
        peerId: effectivePeerId,
        afterSeq,
        onMessage,
        onRoomClosed,
        onError,
        signal,
        pollIntervalMs,
      });
    },
  };
}

function createFileTransport(rawUrl, options) {
  let baseDir;
  try {
    baseDir = fileURLToPath(rawUrl);
  } catch (err) {
    throw new TransportError(`Invalid file:// relay URL: ${rawUrl}`, {
      status: 0,
      code: 'INVALID_RELAY_URL',
      cause: err,
    });
  }
  const url = rawUrl.replace(/\/+$/, '');
  const auth = options.auth ? normalizeAuth(options.auth) : null;
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
  const maxTtlMs = options.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
  const maxMessagesPerRoom = options.maxMessagesPerRoom ?? DEFAULT_MAX_MESSAGES_PER_ROOM;
  let tmpCounter = 0;

  function assertSafeRoomId(roomId, { notFoundOnInvalid = false } = {}) {
    if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) {
      if (notFoundOnInvalid) {
        throw new TransportError('Room not found or expired', {
          status: 404,
          code: 'room_not_found',
        });
      }
      throw new TransportError('roomId must be 16-64 lowercase hex characters', {
        status: 400,
        code: 'invalid_room_id',
      });
    }
  }

  function roomPath(roomId) {
    return path.join(baseDir, `${roomId}.json`);
  }

  async function ensureDir() {
    await mkdir(baseDir, { recursive: true, mode: 0o700 });
  }

  async function writeRoomAtomic(room) {
    await ensureDir();
    const target = roomPath(room.roomId);
    const tmp = path.join(baseDir, `.${room.roomId}.${process.pid}.${++tmpCounter}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify(room), { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async function readRoomIfActive(roomId) {
    assertSafeRoomId(roomId, { notFoundOnInvalid: true });
    let raw;
    try {
      raw = await readFile(roomPath(roomId), 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
    let room;
    try {
      room = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!room || typeof room !== 'object' || isRoomExpired(room)) {
      await unlink(roomPath(roomId)).catch(() => {});
      return null;
    }
    return room;
  }

  async function requireActiveRoom(roomId) {
    const room = await readRoomIfActive(roomId);
    if (!room) {
      throw new TransportError('Room not found or expired', {
        status: 404,
        code: 'room_not_found',
      });
    }
    return room;
  }

  async function pullMessages({ roomId, peerId, afterSeq = 0, limit = 100 }) {
    const effectivePeerId = peerId || auth?.peerId;
    const room = await requireActiveRoom(roomId);
    if (typeof effectivePeerId !== 'string' || !room.peers.includes(effectivePeerId)) {
      throw new TransportError('Peer has not joined this room', {
        status: 403,
        code: 'not_a_member',
      });
    }
    const startSeq = Number.isFinite(afterSeq) ? Math.max(0, Math.floor(afterSeq)) : 0;
    const clampedLimit = Math.min(
      Math.max(Number.isFinite(limit) ? Math.floor(limit) : 100, 1),
      200
    );
    const messages = room.messages.filter((m) => m.seq > startSeq).slice(0, clampedLimit);
    return {
      roomId: room.roomId,
      peerCount: room.peers.length,
      maxPeers: room.maxPeers,
      expiresAt: room.expiresAt,
      latestSeq: room.nextSeq - 1,
      messages,
    };
  }

  return {
    url,
    kind: 'file',

    async healthCheck() {
      try {
        await ensureDir();
        const entries = await readdir(baseDir);
        const rooms = entries.filter((f) => f.endsWith('.json') && !f.startsWith('.')).length;
        return { ok: true, kind: 'file', url, path: baseDir, rooms };
      } catch (err) {
        return {
          ok: false,
          kind: 'file',
          url,
          error: err.message,
          code: err?.code || 'FILE_ERROR',
        };
      }
    },

    async createRoom({ roomId, peerId, maxPeers = 2, ttlMs }) {
      const effectivePeerId = peerId || auth?.peerId;
      assertSafeRoomId(roomId);
      if (!isValidPeerId(effectivePeerId)) {
        throw new TransportError('peerId must be a non-empty string up to 128 characters', {
          status: 400,
          code: 'invalid_peer_id',
        });
      }
      if (!Number.isInteger(maxPeers) || maxPeers < 2 || maxPeers > 16) {
        throw new TransportError('maxPeers must be an integer between 2 and 16', {
          status: 400,
          code: 'invalid_max_peers',
        });
      }
      if (ttlMs !== undefined && ttlMs !== null && (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs))) {
        throw new TransportError('ttlMs must be a finite number', {
          status: 400,
          code: 'invalid_ttl',
        });
      }
      const clampedTtl =
        ttlMs === undefined || ttlMs === null
          ? defaultTtlMs
          : Math.min(Math.max(Math.floor(ttlMs), MIN_TTL_MS), maxTtlMs);

      const existing = await readRoomIfActive(roomId);
      if (existing) {
        if (existing.peers.includes(effectivePeerId)) {
          return roomSummary(existing);
        }
        throw new TransportError('Room already exists', {
          status: 409,
          code: 'room_exists',
        });
      }

      const now = Date.now();
      const room = {
        roomId,
        creatorPeerId: effectivePeerId,
        maxPeers,
        peers: [effectivePeerId],
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + clampedTtl).toISOString(),
        nextSeq: 1,
        messages: [],
      };
      await writeRoomAtomic(room);
      return roomSummary(room);
    },

    async joinRoom({ roomId, peerId }) {
      const effectivePeerId = peerId || auth?.peerId;
      if (!isValidPeerId(effectivePeerId)) {
        throw new TransportError('peerId must be a non-empty string up to 128 characters', {
          status: 400,
          code: 'invalid_peer_id',
        });
      }
      const room = await requireActiveRoom(roomId);
      if (room.peers.includes(effectivePeerId)) {
        return roomSummary(room);
      }
      if (room.peers.length >= room.maxPeers) {
        throw new TransportError('Room has reached maxPeers capacity', {
          status: 403,
          code: 'room_full',
          details: { maxPeers: room.maxPeers },
        });
      }
      room.peers.push(effectivePeerId);
      await writeRoomAtomic(room);
      return roomSummary(room);
    },

    async getRoomMeta({ roomId, peerId } = {}) {
      const effectivePeerId = peerId || auth?.peerId;
      const room = await requireActiveRoom(roomId);
      if (
        effectivePeerId !== undefined &&
        effectivePeerId !== null &&
        effectivePeerId !== '' &&
        !room.peers.includes(effectivePeerId)
      ) {
        throw new TransportError('Peer has not joined this room', {
          status: 403,
          code: 'not_a_member',
        });
      }
      return roomSummary(room);
    },

    async postMessage({ roomId, peerId, msgId, envelope }) {
      const effectivePeerId = peerId || auth?.peerId;
      const room = await requireActiveRoom(roomId);
      if (typeof effectivePeerId !== 'string' || !room.peers.includes(effectivePeerId)) {
        throw new TransportError('Peer has not joined this room', {
          status: 403,
          code: 'not_a_member',
        });
      }
      if (!isValidMsgId(msgId)) {
        throw new TransportError('msgId must be a non-empty string up to 128 characters', {
          status: 400,
          code: 'invalid_msg_id',
        });
      }
      if (!isValidEnvelope(envelope)) {
        throw new TransportError(
          'envelope must have v: 1 and non-empty string alg, iv, tag, ciphertext',
          { status: 400, code: 'invalid_envelope' }
        );
      }

      const existing = room.messages.find((m) => m.msgId === msgId);
      if (existing) {
        return {
          seq: existing.seq,
          msgId: existing.msgId,
          receivedAt: existing.receivedAt,
          expiresAt: room.expiresAt,
          duplicate: true,
        };
      }

      const record = {
        seq: room.nextSeq++,
        msgId,
        senderId: effectivePeerId,
        receivedAt: new Date().toISOString(),
        envelope: { ...envelope },
      };
      room.messages.push(record);
      if (room.messages.length > maxMessagesPerRoom) {
        room.messages.splice(0, room.messages.length - maxMessagesPerRoom);
      }

      await writeRoomAtomic(room);
      return {
        seq: record.seq,
        msgId: record.msgId,
        receivedAt: record.receivedAt,
        expiresAt: room.expiresAt,
      };
    },

    pullMessages,

    async deleteRoom({ roomId, peerId }) {
      const effectivePeerId = peerId || auth?.peerId;
      const room = await requireActiveRoom(roomId);
      if (typeof effectivePeerId !== 'string' || !room.peers.includes(effectivePeerId)) {
        throw new TransportError('Peer has not joined this room', {
          status: 403,
          code: 'not_a_member',
        });
      }
      if (room.creatorPeerId && effectivePeerId !== room.creatorPeerId) {
        throw new TransportError('Only the room creator can delete this room', {
          status: 403,
          code: 'CREATOR_ONLY',
        });
      }
      await unlink(roomPath(roomId)).catch((err) => {
        if (!err || err.code !== 'ENOENT') throw err;
      });
      return { deleted: true, roomId };
    },

    async subscribeRoom({
      roomId,
      peerId,
      afterSeq = 0,
      onMessage,
      onRoomClosed,
      onError,
      signal,
      pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    }) {
      return startAdaptivePollSubscription({
        pullMessages,
        roomId,
        peerId: peerId || auth?.peerId,
        afterSeq,
        onMessage,
        onRoomClosed,
        onError,
        signal,
        pollIntervalMs,
      });
    },
  };
}

/**
 * Create a unified Veon transport client for HTTP(S) relays or local/shared `file://` mailboxes.
 *
 * @param {string} relayUrl - e.g. 'http://127.0.0.1:8787', 'https://relay.example.com', or 'file:///tmp/veon-mailbox'
 * @param {object} [options]
 * @param {{ peerId: string, publicKeyB64: string, privateKeyPem: string }} [options.auth] - Ed25519 identity for signed HTTP requests and WS/SSE push.
 * @param {number} [options.powBits=18] - SHA-256 PoW bits for HTTP(S) `createRoom` (falls back to `VEON_POW_BITS` or `18`).
 * @param {number} [options.timeoutMs=15000]
 * @param {number} [options.defaultTtlMs=86400000]
 * @param {number} [options.maxTtlMs=604800000]
 * @param {number} [options.maxMessagesPerRoom=500]
 */
export function createTransport(relayUrl, options = {}) {
  if (typeof relayUrl !== 'string' || !relayUrl.trim()) {
    throw new TransportError('relayUrl must be a non-empty string', {
      status: 0,
      code: 'INVALID_RELAY_URL',
    });
  }
  const trimmed = relayUrl.trim();
  if (trimmed.startsWith('file://')) {
    return createFileTransport(trimmed, options);
  }
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return createHttpTransport(trimmed, options);
  }
  throw new TransportError(
    `Unsupported relayUrl scheme: ${trimmed}. Use http://, https://, or file://.`,
    { status: 0, code: 'INVALID_RELAY_URL' }
  );
}
