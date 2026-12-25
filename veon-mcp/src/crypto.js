import crypto from 'node:crypto';

/**
 * Unambiguous 31-character alphabet (omits 0, O, 1, I, L) for human-friendly pairing codes.
 */
export const PAIRING_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/**
 * Minimum normalized body length for pairing codes (including custom `--code` values).
 */
export const MIN_CUSTOM_CODE_LENGTH = 12;

const SCRYPT_V1_SALT = 'veon:v1:kdf-salt';
const SCRYPT_V1_OPTIONS = Object.freeze({ N: 16384, r: 8, p: 1 });
const HKDF_V1_ROOM_INFO = Buffer.from('veon:v1:room-id', 'utf8');
const HKDF_V1_ENC_INFO = Buffer.from('veon:v1:e2ee-key', 'utf8');

const SCRYPT_V2_SALT = 'veon:v2:kdf-salt';
const SCRYPT_V2_OPTIONS = Object.freeze({ N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
const HKDF_V2_ROOM_INFO = Buffer.from('veon:v2:room-id', 'utf8');
const HKDF_V2_ENC_INFO = Buffer.from('veon:v2:e2ee-key', 'utf8');

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const V2_TOKEN_BYTES = 16;
const PAIRING_CODE_BODY_LENGTH = 12;
const ROOM_ID_HEX_RE = /^[a-f0-9]{32}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Compute lowercase hexadecimal SHA-256 digest of a UTF-8 string or byte buffer.
 * @param {string | Buffer | Uint8Array} data
 * @returns {string}
 */
export function sha256Hex(data) {
  if (typeof data === 'string') {
    return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
  }
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
    return crypto.createHash('sha256').update(data).digest('hex');
  }
  throw new TypeError('sha256Hex expects a string, Buffer, or Uint8Array');
}

function toBytes(input, label = 'data') {
  if (typeof input === 'string') {
    return Buffer.from(input, 'utf8');
  }
  if (Buffer.isBuffer(input)) {
    return input;
  }
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError(`${label} must be a string, Buffer, or Uint8Array`);
}

function decodeStrictBase64Url(encoded, expectedBytes, label) {
  if (typeof encoded !== 'string' || !B64URL_RE.test(encoded)) {
    throw new Error(`Invalid ${label}: expected base64url string`);
  }
  const buf = Buffer.from(encoded, 'base64url');
  if (buf.length !== expectedBytes || buf.toString('base64url') !== encoded) {
    throw new Error(`Invalid ${label}: expected ${expectedBytes}-byte base64url value`);
  }
  return buf;
}

function parseRelayUrlPart(relayPart) {
  const trimmed = relayPart.trim();
  if (!trimmed) {
    throw new Error('Invalid invite URI: missing relay host after "@"');
  }

  const hasExplicitScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (hasExplicitScheme && !/^https?:\/\//i.test(trimmed)) {
    throw new Error('Invalid invite URI: relay URL must use http:// or https://');
  }
  if (!hasExplicitScheme && trimmed.startsWith('/')) {
    throw new Error('Invalid invite URI: relay host cannot start with "/"');
  }

  let candidate = hasExplicitScheme ? trimmed : `https://${trimmed}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error(`Invalid invite URI: malformed relay URL "${trimmed}"`);
  }

  if (!hasExplicitScheme && url.searchParams.get('scheme')?.toLowerCase() === 'http') {
    url.protocol = 'http:';
    url.searchParams.delete('scheme');
  }

  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
    throw new Error(`Invalid invite URI: invalid relay URL "${trimmed}"`);
  }

  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function formatRelayHostPart(relayUrl) {
  if (typeof relayUrl !== 'string') return null;
  const trimmed = relayUrl.trim();
  if (!trimmed || /^file:\/\//i.test(trimmed)) return null;

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null;
  }

  const cleanedPath = url.pathname.replace(/\/+$/, '');
  if (url.protocol === 'https:') {
    return `${url.host}${cleanedPath}`;
  }
  return `http://${url.host}${cleanedPath}`;
}

/**
 * Generate a fresh pairing code formatted as `VEON-XXXX-XXXX-XXXX` using unbiased rejection sampling.
 * @returns {string}
 */
export function generatePairingCode() {
  const alphabetLen = PAIRING_ALPHABET.length;
  const maxUnbiased = Math.floor(256 / alphabetLen) * alphabetLen;
  let chars = '';

  while (chars.length < PAIRING_CODE_BODY_LENGTH) {
    const bytes = crypto.randomBytes(32);
    for (let i = 0; i < bytes.length && chars.length < PAIRING_CODE_BODY_LENGTH; i += 1) {
      const value = bytes[i];
      if (value < maxUnbiased) {
        chars += PAIRING_ALPHABET[value % alphabetLen];
      }
    }
  }

  return `VEON-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

/**
 * Normalize and validate a user-supplied pairing code into its canonical uppercase representation.
 * Rejects codes whose normalized body is shorter than `minLength` (default `MIN_CUSTOM_CODE_LENGTH = 12`).
 * @param {string} raw
 * @param {{ minLength?: number }} [options]
 * @returns {string}
 */
export function normalizePairingCode(raw, { minLength = MIN_CUSTOM_CODE_LENGTH } = {}) {
  if (typeof raw !== 'string') {
    throw new Error('Pairing code must be a string');
  }

  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) {
    throw new Error('Pairing code cannot be empty');
  }

  const compact = trimmed.replace(/[\s_-]+/g, '');
  if (!/^[A-Z0-9]+$/.test(compact)) {
    throw new Error('Pairing code must contain only alphanumeric characters, spaces, hyphens, or underscores');
  }

  const body = compact.startsWith('VEON') ? compact.slice(4) : compact;
  if (body.length < minLength) {
    throw new Error(`Pairing code must contain at least ${minLength} alphanumeric characters`);
  }

  if (body.length === PAIRING_CODE_BODY_LENGTH) {
    return `VEON-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
  }

  const hyphenated = trimmed.replace(/[\s_-]+/g, '-').replace(/^-+|-+$/g, '');
  return hyphenated.startsWith('VEON-') ? hyphenated : `VEON-${hyphenated}`;
}

/**
 * Legacy v1 KDF: derive relay room identifier and AES-256-GCM encryption key from a pairing code (`N=16384`).
 * Kept for backward compatibility when reading/joining legacy v1 channels.
 * @param {string} pairingCode
 * @returns {{ pairingCode: string, roomId: string, encKey: Buffer }}
 */
export function deriveRoomKeys(pairingCode) {
  const canonical = normalizePairingCode(pairingCode);
  const masterKey = crypto.scryptSync(canonical, SCRYPT_V1_SALT, KEY_BYTES, SCRYPT_V1_OPTIONS);
  const roomId = Buffer.from(
    crypto.hkdfSync('sha256', masterKey, Buffer.alloc(0), HKDF_V1_ROOM_INFO, 16)
  ).toString('hex');
  const encKey = Buffer.from(
    crypto.hkdfSync('sha256', masterKey, Buffer.alloc(0), HKDF_V1_ENC_INFO, KEY_BYTES)
  );

  return { pairingCode: canonical, roomId, encKey };
}

/**
 * Hardened v2 short-code KDF using OWASP minimum scrypt parameters (`N=131072, r=8, p=1`).
 * @param {string} pairingCode
 * @returns {{ pairingCode: string, roomId: string, encKey: Buffer, kdfVersion: 2 }}
 */
export function deriveShortCodeKeysV2(pairingCode) {
  const canonical = normalizePairingCode(pairingCode);
  const masterKey = crypto.scryptSync(canonical, SCRYPT_V2_SALT, KEY_BYTES, SCRYPT_V2_OPTIONS);
  const roomId = Buffer.from(
    crypto.hkdfSync('sha256', masterKey, Buffer.alloc(0), HKDF_V2_ROOM_INFO, 16)
  ).toString('hex');
  const encKey = Buffer.from(
    crypto.hkdfSync('sha256', masterKey, Buffer.alloc(0), HKDF_V2_ENC_INFO, KEY_BYTES)
  );

  return { pairingCode: canonical, roomId, encKey, kdfVersion: 2 };
}

/**
 * Format a decoupled v2 roomId (32-char lowercase hex) and 128-bit base64url secret into `veon://v2/...`.
 * Returns `null` when `relayUrl` is missing, `file://`, or not HTTP(S).
 * @param {string} roomIdHex
 * @param {string} encSecretB64
 * @param {string | null | undefined} relayUrl
 * @returns {string | null}
 */
export function formatInviteV2(roomIdHex, encSecretB64, relayUrl) {
  if (typeof roomIdHex !== 'string' || !ROOM_ID_HEX_RE.test(roomIdHex.trim().toLowerCase())) {
    throw new Error('Invalid roomIdHex: expected 32 lowercase hex characters');
  }
  decodeStrictBase64Url(encSecretB64, V2_TOKEN_BYTES, 'encSecretB64');
  const hostPart = formatRelayHostPart(relayUrl);
  if (!hostPart) return null;

  const roomB64 = Buffer.from(roomIdHex.trim().toLowerCase(), 'hex').toString('base64url');
  return `veon://v2/${roomB64}.${encSecretB64}@${hostPart}`;
}

/**
 * Derive the 32-byte AES-256-GCM encryption key from a v2 invite's roomId (32-hex) and 128-bit base64url secret.
 * @param {string} roomIdHex
 * @param {string} encSecretB64
 * @returns {{ roomId: string, encKey: Buffer }}
 */
export function deriveKeysFromV2Secret(roomIdHex, encSecretB64) {
  if (typeof roomIdHex !== 'string') {
    throw new Error('roomIdHex must be a 32-char hex string');
  }
  const roomId = roomIdHex.trim().toLowerCase();
  if (!ROOM_ID_HEX_RE.test(roomId)) {
    throw new Error('roomIdHex must be 32 lowercase hexadecimal characters');
  }

  const secretBytes = decodeStrictBase64Url(encSecretB64, V2_TOKEN_BYTES, 'encSecretB64');
  const encKey = Buffer.from(
    crypto.hkdfSync('sha256', secretBytes, Buffer.alloc(0), HKDF_V2_ENC_INFO, KEY_BYTES)
  );

  return { roomId, encKey };
}

/**
 * Generate a decoupled 128-bit `veon://v2/<roomB64>.<secretB64>@<relay>` invite.
 * `roomId` and `encSecret` are independent 128-bit random values (offline brute-force impossible).
 * @param {string | null | undefined} [relayUrl]
 * @returns {{ version: 2, roomId: string, encKey: Buffer, encSecretB64: string, inviteUri: string | null }}
 */
export function generateInviteV2(relayUrl) {
  const roomIdBytes = crypto.randomBytes(V2_TOKEN_BYTES);
  const encSecretBytes = crypto.randomBytes(V2_TOKEN_BYTES);
  const roomId = roomIdBytes.toString('hex');
  const encSecretB64 = encSecretBytes.toString('base64url');
  const { encKey } = deriveKeysFromV2Secret(roomId, encSecretB64);
  const inviteUri = formatInviteV2(roomId, encSecretB64, relayUrl);

  return {
    version: 2,
    roomId,
    encKey,
    encSecretB64,
    inviteUri,
  };
}

/**
 * Derive a deterministic Veon peer ID (`peer_<12-hex>`) from an SPKI DER base64 Ed25519 public key.
 * @param {string} publicKeyB64
 * @returns {string}
 */
export function derivePeerIdFromPublicKey(publicKeyB64) {
  if (typeof publicKeyB64 !== 'string' || !publicKeyB64.trim()) {
    throw new Error('publicKeyB64 must be a non-empty base64 string');
  }
  const spkiBytes = Buffer.from(publicKeyB64.trim(), 'base64');
  if (spkiBytes.length === 0) {
    throw new Error('publicKeyB64 decoded to empty bytes');
  }
  return `peer_${sha256Hex(spkiBytes).slice(0, 12)}`;
}

/**
 * Generate an Ed25519 keypair with SPKI DER base64 public key, PKCS8 PEM private key, and derived peerId.
 * @returns {{ publicKeyB64: string, privateKeyPem: string, peerId: string }}
 */
export function generateEd25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyB64 = Buffer.from(spkiDer).toString('base64');
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const peerId = derivePeerIdFromPublicKey(publicKeyB64);
  return { publicKeyB64, privateKeyPem, peerId };
}

/**
 * Sign a UTF-8 string or byte buffer with an Ed25519 PKCS8 PEM private key, returning a base64url signature.
 * @param {string | crypto.KeyObject} privateKeyPem
 * @param {string | Buffer | Uint8Array} messageBytesOrStr
 * @returns {string}
 */
export function signEd25519(privateKeyPem, messageBytesOrStr) {
  if (!privateKeyPem) {
    throw new Error('privateKeyPem is required');
  }
  const data = toBytes(messageBytesOrStr, 'message');
  return crypto.sign(null, data, privateKeyPem).toString('base64url');
}

/**
 * Verify a base64url Ed25519 signature against an SPKI DER base64 public key.
 * Returns `false` on any malformed key, invalid signature length, or mismatch.
 * @param {string} publicKeyB64
 * @param {string | Buffer | Uint8Array} messageBytesOrStr
 * @param {string} signatureB64Url
 * @returns {boolean}
 */
export function verifyEd25519(publicKeyB64, messageBytesOrStr, signatureB64Url) {
  if (
    typeof publicKeyB64 !== 'string' ||
    !publicKeyB64.trim() ||
    typeof signatureB64Url !== 'string' ||
    !B64URL_RE.test(signatureB64Url)
  ) {
    return false;
  }
  try {
    const data = toBytes(messageBytesOrStr, 'message');
    const sigBuf = Buffer.from(signatureB64Url, 'base64url');
    if (sigBuf.length !== 64) {
      return false;
    }
    const spkiDer = Buffer.from(publicKeyB64.trim(), 'base64');
    const keyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      return false;
    }
    return crypto.verify(null, data, keyObj, sigBuf);
  } catch {
    return false;
  }
}

/**
 * Build the canonical relay request signing string matching both Node relay and Cloudflare Worker.
 * @param {{ method: string, pathname: string, ts: string | number, body?: string | Buffer | Uint8Array }} params
 * @returns {string}
 */
export function canonicalRelaySignString({ method, pathname, ts, body = '' }) {
  if (typeof method !== 'string' || !method.trim()) {
    throw new Error('canonicalRelaySignString requires method');
  }
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) {
    throw new Error('canonicalRelaySignString requires pathname starting with "/"');
  }
  if (ts === undefined || ts === null || String(ts).trim() === '') {
    throw new Error('canonicalRelaySignString requires ts');
  }
  return `${method.trim().toUpperCase()}\n${pathname}\n${String(ts).trim()}\n${sha256Hex(body ?? '')}`;
}

/**
 * Build the deterministic signing string covering both message routing metadata and E2EE ciphertext.
 * @param {{ roomId: string, msgId: string, senderPeerId: string, kind: string, authority: string, ciphertextB64: string, ivB64: string, tagB64: string }} params
 * @returns {string}
 */
export function canonicalEnvelopeSignString({
  roomId,
  msgId,
  senderPeerId,
  kind,
  authority,
  ciphertextB64,
  ivB64,
  tagB64,
}) {
  const fields = { roomId, msgId, senderPeerId, kind, authority, ivB64, tagB64, ciphertextB64 };
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !value) {
      throw new Error(`canonicalEnvelopeSignString requires non-empty string "${name}"`);
    }
  }
  return [
    'veon:env:v1',
    roomId,
    msgId,
    senderPeerId,
    kind,
    authority,
    ivB64,
    tagB64,
    ciphertextB64,
  ].join('\n');
}

function canonicalizeValue(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  if (typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalizeValue(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Compute a deterministic SHA-256 hex digest over the canonical user-approved fields of a draft.
 * @param {Record<string, any>} draft
 * @returns {string}
 */
export function computeDraftHash(draft) {
  if (!draft || typeof draft !== 'object') {
    throw new Error('computeDraftHash requires a draft object');
  }
  const canonical = canonicalizeValue({
    channelId: draft.channelId ?? null,
    kind: draft.kind ?? null,
    authority: draft.authority ?? null,
    summary: draft.summary ?? '',
    body: draft.body ?? '',
    capsule: draft.capsule ?? null,
    refs: Array.isArray(draft.refs) ? draft.refs : [],
    replyTo: draft.replyTo ?? null,
    threadId: draft.threadId ?? null,
    supersedes: draft.supersedes ?? null,
  });
  return sha256Hex(`veon:draft:v1:${JSON.stringify(canonical)}`);
}

function hasLeadingZeroBits(digest, bits) {
  if (bits <= 0) return true;
  if (bits > digest.length * 8) return false;
  const fullBytes = Math.floor(bits / 8);
  const remBits = bits % 8;
  for (let i = 0; i < fullBytes; i += 1) {
    if (digest[i] !== 0) return false;
  }
  if (remBits > 0) {
    const mask = (0xff << (8 - remBits)) & 0xff;
    if ((digest[fullBytes] & mask) !== 0) return false;
  }
  return true;
}

/**
 * Verify a SHA-256 Proof-of-Work nonce for `POST /v1/rooms`.
 * @param {{ roomId: string, peerId: string, ts: string | number, nonce: string | number, bits?: number }} params
 * @returns {boolean}
 */
export function verifyPow({ roomId, peerId, ts, nonce, bits = 18 }) {
  if (!Number.isInteger(bits) || bits < 0 || bits > 256) return false;
  if (bits === 0) return true;
  if (
    typeof roomId !== 'string' ||
    !roomId ||
    typeof peerId !== 'string' ||
    !peerId ||
    ts === undefined ||
    ts === null ||
    nonce === undefined ||
    nonce === null ||
    String(nonce) === ''
  ) {
    return false;
  }
  const input = `veon:pow:v1:${roomId}:${peerId}:${String(ts)}:${String(nonce)}`;
  const digest = crypto.createHash('sha256').update(input, 'utf8').digest();
  return hasLeadingZeroBits(digest, bits);
}

/**
 * Solve a SHA-256 Proof-of-Work challenge for `POST /v1/rooms` (default 18 leading zero bits).
 * Returns `'0'` immediately when `bits <= 0`.
 * @param {{ roomId: string, peerId: string, ts: string | number, bits?: number }} params
 * @returns {string}
 */
export function solvePow({ roomId, peerId, ts, bits = 18 }) {
  if (!Number.isInteger(bits) || bits > 32) {
    throw new Error('solvePow bits must be an integer <= 32');
  }
  if (bits <= 0) return '0';
  if (typeof roomId !== 'string' || !roomId || typeof peerId !== 'string' || !peerId || ts === undefined || ts === null) {
    throw new Error('solvePow requires roomId, peerId, and ts');
  }

  const prefix = `veon:pow:v1:${roomId}:${peerId}:${String(ts)}:`;
  for (let counter = 0; counter < Number.MAX_SAFE_INTEGER; counter += 1) {
    const nonce = counter.toString(36);
    const digest = crypto.createHash('sha256').update(prefix + nonce, 'utf8').digest();
    if (hasLeadingZeroBits(digest, bits)) {
      return nonce;
    }
  }
  throw new Error('solvePow exhausted search space');
}

/**
 * Build the Authenticated Associated Data buffer binding ciphertext to its relay metadata.
 * @param {{ roomId: string, msgId: string, senderId: string }} meta
 * @returns {Buffer}
 */
function buildAad(meta) {
  if (!meta || typeof meta !== 'object') {
    throw new Error('Encryption metadata must be an object with roomId, msgId, and senderId');
  }
  const { roomId, msgId, senderId } = meta;
  if (typeof roomId !== 'string' || !roomId.trim()) {
    throw new Error('Encryption metadata requires a non-empty roomId');
  }
  if (typeof msgId !== 'string' || !msgId.trim()) {
    throw new Error('Encryption metadata requires a non-empty msgId');
  }
  if (typeof senderId !== 'string' || !senderId.trim()) {
    throw new Error('Encryption metadata requires a non-empty senderId');
  }
  return Buffer.from(`veon:v1:${roomId}:${msgId}:${senderId}`, 'utf8');
}

function assertEncKey(encKey) {
  if (!Buffer.isBuffer(encKey) || encKey.length !== KEY_BYTES) {
    throw new Error('Encryption key must be a 32-byte Buffer');
  }
}

/**
 * Encrypt a JSON-serializable payload with AES-256-GCM bound to roomId, msgId, and senderId via AAD.
 * @param {unknown} payloadObject
 * @param {Buffer} encKey
 * @param {{ roomId: string, msgId: string, senderId: string }} meta
 * @returns {{ v: 1, alg: 'aes-256-gcm', iv: string, tag: string, ciphertext: string }}
 */
export function encryptEnvelope(payloadObject, encKey, meta) {
  assertEncKey(encKey);
  const aad = buildAad(meta);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  cipher.setAAD(aad);

  const plaintext = Buffer.from(JSON.stringify(payloadObject), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

/**
 * Decrypt and authenticate an AES-256-GCM envelope using the derived room key and metadata AAD.
 * @param {{ v?: number, alg: string, iv: string, tag: string, ciphertext: string }} envelope
 * @param {Buffer} encKey
 * @param {{ roomId: string, msgId: string, senderId: string }} meta
 * @returns {any}
 */
export function decryptEnvelope(envelope, encKey, meta) {
  assertEncKey(encKey);
  const aad = buildAad(meta);

  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Decryption failed: envelope must be an object');
  }
  if (envelope.alg !== 'aes-256-gcm') {
    throw new Error(`Decryption failed: unsupported algorithm "${String(envelope.alg)}"`);
  }
  if (
    typeof envelope.iv !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.ciphertext !== 'string'
  ) {
    throw new Error('Decryption failed: envelope must include string iv, tag, and ciphertext');
  }

  try {
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64');

    if (iv.length !== IV_BYTES) {
      throw new Error(`invalid IV length (${iv.length})`);
    }
    if (tag.length !== TAG_BYTES) {
      throw new Error(`invalid authentication tag length (${tag.length})`);
    }

    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(decrypted);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Decryption failed: ${detail}`);
  }
}

/**
 * Generate a UUIDv4 identifier, optionally prefixed with `<prefix>_`.
 * @param {string} [prefix='']
 * @returns {string}
 */
export function generateId(prefix = '') {
  const id = crypto.randomUUID();
  return prefix ? `${prefix}_${id}` : id;
}

/**
 * Format a canonical pairing code and HTTP(S) relay URL into a self-contained v1 `veon://` invite URI.
 * Returns `null` when `relayUrl` is missing, a `file://` mailbox path, or not an HTTP(S) URL.
 * @param {string} pairingCode
 * @param {string | null | undefined} relayUrl
 * @returns {string | null}
 */
export function formatInviteCode(pairingCode, relayUrl) {
  const canonical = normalizePairingCode(pairingCode);
  const hostPart = formatRelayHostPart(relayUrl);
  if (!hostPart) return null;
  return `veon://${canonical}@${hostPart}`;
}

/**
 * Parse a v2 `veon://v2/<roomB64>.<secretB64>@<relay>` invite URI, v1 `veon://<code>@<relay>` URI,
 * `http(s)://...#<code>` URL, or plain pairing code.
 * @param {string} input
 * @returns {{ version: 2, roomId: string, encSecretB64: string, relayUrl: string, inviteUri: string, isInviteUri: true } | { pairingCode: string, relayUrl: string | null, isInviteUri: boolean }}
 */
export function parseInviteInput(input) {
  if (typeof input !== 'string') {
    throw new Error('Pairing code or invite URI must be a string');
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Pairing code or invite URI cannot be empty');
  }

  if (/^veon:\/\/v2\//i.test(trimmed)) {
    const rest = trimmed.slice('veon://v2/'.length);
    const atIndex = rest.indexOf('@');
    if (atIndex === -1) {
      throw new Error('Invalid v2 invite URI: expected veon://v2/<roomB64>.<secretB64>@<relay-host>');
    }
    const tokenPart = rest.slice(0, atIndex);
    const relayPart = rest.slice(atIndex + 1);
    const dotParts = tokenPart.split('.');
    if (dotParts.length !== 2 || !dotParts[0] || !dotParts[1]) {
      throw new Error('Invalid v2 invite URI: expected "<roomB64>.<secretB64>" before "@"');
    }

    const roomBytes = decodeStrictBase64Url(dotParts[0], V2_TOKEN_BYTES, 'v2 roomId');
    const encSecretB64 = dotParts[1];
    decodeStrictBase64Url(encSecretB64, V2_TOKEN_BYTES, 'v2 secret');

    const roomId = roomBytes.toString('hex');
    const relayUrl = parseRelayUrlPart(relayPart);
    const inviteUri = formatInviteV2(roomId, encSecretB64, relayUrl);

    return {
      version: 2,
      roomId,
      encSecretB64,
      relayUrl,
      inviteUri,
      isInviteUri: true,
    };
  }

  if (/^veon:\/\//i.test(trimmed)) {
    const rest = trimmed.slice('veon://'.length);
    const atIndex = rest.indexOf('@');
    if (atIndex === -1) {
      throw new Error('Invalid invite URI: expected veon://<pairing-code>@<relay-host>');
    }
    const codePart = rest.slice(0, atIndex);
    const relayPart = rest.slice(atIndex + 1);
    const canonical = normalizePairingCode(codePart);
    const relayUrl = parseRelayUrlPart(relayPart);
    return { pairingCode: canonical, relayUrl, isInviteUri: true };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    let url;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error(`Invalid invite URL: "${trimmed}"`);
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
      throw new Error(`Invalid invite URL: "${trimmed}"`);
    }
    if (!url.hash || url.hash === '#') {
      throw new Error('Invalid invite URL: missing pairing code in #hash fragment');
    }
    let rawHashCode;
    try {
      rawHashCode = decodeURIComponent(url.hash.slice(1));
    } catch {
      rawHashCode = url.hash.slice(1);
    }
    const canonical = normalizePairingCode(rawHashCode);
    const relayUrl = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
    return { pairingCode: canonical, relayUrl, isInviteUri: true };
  }

  return {
    pairingCode: normalizePairingCode(trimmed),
    relayUrl: null,
    isInviteUri: false,
  };
}
