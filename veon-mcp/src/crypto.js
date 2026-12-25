import crypto from 'node:crypto';

/**
 * Unambiguous 31-character alphabet (omits 0, O, 1, I, L) for human-friendly pairing codes.
 */
export const PAIRING_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

const SCRYPT_SALT = 'veon:v1:kdf-salt';
const SCRYPT_OPTIONS = Object.freeze({ N: 16384, r: 8, p: 1 });
const HKDF_ROOM_INFO = Buffer.from('veon:v1:room-id', 'utf8');
const HKDF_ENC_INFO = Buffer.from('veon:v1:e2ee-key', 'utf8');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const PAIRING_CODE_BODY_LENGTH = 12;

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
 * @param {string} raw
 * @returns {string}
 */
export function normalizePairingCode(raw) {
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

  if (compact.length < 8) {
    throw new Error('Pairing code must contain at least 8 alphanumeric characters');
  }

  if (compact.startsWith('VEON') && compact.length === 4 + PAIRING_CODE_BODY_LENGTH) {
    const body = compact.slice(4);
    return `VEON-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
  }

  if (!compact.startsWith('VEON') && compact.length === PAIRING_CODE_BODY_LENGTH) {
    return `VEON-${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}`;
  }

  const hyphenated = trimmed.replace(/[\s_-]+/g, '-').replace(/^-+|-+$/g, '');
  return hyphenated.startsWith('VEON-') ? hyphenated : `VEON-${hyphenated}`;
}

/**
 * Derive the relay room identifier and AES-256-GCM encryption key from a pairing code.
 * @param {string} pairingCode
 * @returns {{ pairingCode: string, roomId: string, encKey: Buffer }}
 */
export function deriveRoomKeys(pairingCode) {
  const canonical = normalizePairingCode(pairingCode);
  const masterKey = crypto.scryptSync(canonical, SCRYPT_SALT, KEY_BYTES, SCRYPT_OPTIONS);
  const roomId = Buffer.from(
    crypto.hkdfSync('sha256', masterKey, Buffer.alloc(0), HKDF_ROOM_INFO, 16)
  ).toString('hex');
  const encKey = Buffer.from(
    crypto.hkdfSync('sha256', masterKey, Buffer.alloc(0), HKDF_ENC_INFO, KEY_BYTES)
  );

  return { pairingCode: canonical, roomId, encKey };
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
 * Format a canonical pairing code and HTTP(S) relay URL into a self-contained `veon://` invite URI.
 * Returns `null` when `relayUrl` is missing, a `file://` mailbox path, or not an HTTP(S) URL.
 * @param {string} pairingCode
 * @param {string | null | undefined} relayUrl
 * @returns {string | null}
 */
export function formatInviteCode(pairingCode, relayUrl) {
  const canonical = normalizePairingCode(pairingCode);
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
    return `veon://${canonical}@${url.host}${cleanedPath}`;
  }
  return `veon://${canonical}@http://${url.host}${cleanedPath}`;
}

/**
 * Parse a pairing code, `veon://<code>@<relay>` invite URI, or `http(s)://...#<code>` URL.
 * @param {string} input
 * @returns {{ pairingCode: string, relayUrl: string | null, isInviteUri: boolean }}
 */
export function parseInviteInput(input) {
  if (typeof input !== 'string') {
    throw new Error('Pairing code or invite URI must be a string');
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Pairing code or invite URI cannot be empty');
  }

  if (/^veon:\/\//i.test(trimmed)) {
    const rest = trimmed.slice('veon://'.length);
    const atIndex = rest.indexOf('@');
    if (atIndex === -1) {
      throw new Error('Invalid invite URI: expected veon://<pairing-code>@<relay-host>');
    }
    const codePart = rest.slice(0, atIndex);
    const relayPart = rest.slice(atIndex + 1).trim();
    if (!relayPart) {
      throw new Error('Invalid invite URI: missing relay host after "@"');
    }

    const canonical = normalizePairingCode(codePart);
    const hasExplicitScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(relayPart);
    if (hasExplicitScheme && !/^https?:\/\//i.test(relayPart)) {
      throw new Error('Invalid invite URI: relay URL must use http:// or https://');
    }
    if (!hasExplicitScheme && relayPart.startsWith('/')) {
      throw new Error('Invalid invite URI: relay host cannot start with "/"');
    }

    let url;
    try {
      url = new URL(hasExplicitScheme ? relayPart : `https://${relayPart}`);
    } catch {
      throw new Error(`Invalid invite URI: malformed relay URL "${relayPart}"`);
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
      throw new Error(`Invalid invite URI: invalid relay URL "${relayPart}"`);
    }

    const relayUrl = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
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
