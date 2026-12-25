import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  canonicalEnvelopeSignString,
  computeDraftHash,
  decryptEnvelope,
  deriveKeysFromV2Secret,
  derivePeerIdFromPublicKey,
  deriveRoomKeys,
  deriveShortCodeKeysV2,
  encryptEnvelope,
  formatInviteCode,
  generateId,
  generateInviteV2,
  generatePairingCode,
  normalizePairingCode,
  parseInviteInput,
  signEd25519,
  verifyEd25519,
} from './crypto.js';
import {
  DEFAULT_MAX_AUTO_HOPS,
  DEFAULT_MAX_PEERS,
  DEFAULT_RELAY_URL,
  DEFAULT_TTL_HOURS,
  formatDraftPreview,
  formatInboxBriefing,
  normalizeRefs,
  resolveLang,
  scanMessageSecrets,
  scanSensitivePaths,
  validateMessagePayload,
} from './protocol.js';
import { createStore } from './store.js';
import { createTransport, TransportError } from './transport.js';

const execFileAsync = promisify(execFile);

const MAX_PULL_PAGES = 20;
const PULL_PAGE_LIMIT = 200;
const MAX_LOCAL_SCAN_LIMIT = 10_000;
const GIT_TIMEOUT_MS = 1000;
const MAX_REF_FILE_BYTES = 1024 * 1024;
const MAX_ENRICH_EXACT_LINES = 3;
const MAX_ENRICH_EXACT_CHARS = 240;
const MAX_ENRICH_CONTEXT_CHARS = 200;
const LINE_RANGE_RE = /^(\d+)(?:-(\d+))?$/;

/**
 * Structured domain error thrown by the Veon core engine.
 */
export class VeonError extends Error {
  /**
   * @param {string} message
   * @param {object} [opts]
   * @param {string} [opts.code='VEON_ERROR']
   * @param {unknown} [opts.details=null]
   * @param {unknown} [opts.cause]
   */
  constructor(message, { code = 'VEON_ERROR', details = null, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'VeonError';
    this.code = code;
    this.details = details;
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function isHttpUrl(raw) {
  return typeof raw === 'string' && /^https?:\/\//i.test(raw.trim());
}

function normalizeRelPath(filePath) {
  return String(filePath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function resolvePathWithin(baseDir, filePath) {
  const root = path.resolve(baseDir);
  const candidate = path.resolve(root, filePath);
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
    return null;
  }
  return candidate;
}

async function runGit(args, cwd) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 256 * 1024,
  });
  return String(stdout ?? '').trim();
}

/**
 * Auto-detect Git repository context (`{ repo, branch?, shortSha? }`) for a working directory.
 * Returns `null` if `cwd` is not inside a Git repository or `git` fails/times out.
 *
 * @param {string} [cwd=process.cwd()]
 * @returns {Promise<{ repo: string, branch?: string, shortSha?: string } | null>}
 */
export async function detectGitContext(cwd = process.cwd()) {
  const workDir = nonEmptyString(cwd) || process.cwd();
  let topLevel;
  try {
    topLevel = await runGit(['rev-parse', '--show-toplevel'], workDir);
  } catch {
    return null;
  }
  if (!topLevel) return null;

  const repo = path.basename(topLevel);
  if (!repo) return null;

  const [branchRes, shaRes] = await Promise.allSettled([
    runGit(['rev-parse', '--abbrev-ref', 'HEAD'], workDir),
    runGit(['rev-parse', '--short', 'HEAD'], workDir),
  ]);

  const context = { repo };
  if (branchRes.status === 'fulfilled' && branchRes.value) {
    context.branch = branchRes.value;
  }
  if (shaRes.status === 'fulfilled' && shaRes.value) {
    context.shortSha = shaRes.value;
  }
  return context;
}

/**
 * Safely check which relative file paths are ignored by Git (`git check-ignore -- ...`).
 * Never invokes a shell; returns an empty Set when outside a Git repo or on error.
 *
 * @param {string[]} files
 * @param {string} [cwd=process.cwd()]
 * @returns {Promise<Set<string>>}
 */
async function checkGitIgnoredPaths(files, cwd = process.cwd()) {
  const ignored = new Set();
  if (!Array.isArray(files) || files.length === 0) return ignored;
  const workDir = nonEmptyString(cwd) || process.cwd();

  const cleaned = [];
  for (const raw of files) {
    const norm = normalizeRelPath(raw);
    if (!norm || path.isAbsolute(raw)) continue;
    if (resolvePathWithin(workDir, norm)) {
      cleaned.push(norm);
    }
  }
  if (cleaned.length === 0) return ignored;

  try {
    const { stdout } = await execFileAsync('git', ['check-ignore', '--', ...cleaned], {
      cwd: workDir,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    });
    for (const line of String(stdout ?? '').split(/\r?\n/)) {
      const trimmed = normalizeRelPath(line);
      if (trimmed) ignored.add(trimmed);
    }
  } catch (err) {
    // Exit code 1 means none of the paths are ignored; exit 128 means not a git repo.
    if (err && typeof err.stdout === 'string' && err.stdout.trim()) {
      for (const line of err.stdout.split(/\r?\n/)) {
        const trimmed = normalizeRelPath(line);
        if (trimmed) ignored.add(trimmed);
      }
    }
  }

  return ignored;
}

async function readTextFileBounded(absPath) {
  const stat = await fs.stat(absPath);
  if (!stat.isFile() || stat.size > MAX_REF_FILE_BYTES) {
    return null;
  }
  const buf = await fs.readFile(absPath);
  // Skip binary files containing NUL bytes.
  if (buf.includes(0)) return null;
  return buf.toString('utf8');
}

function truncateLine(line, maxChars) {
  if (typeof line !== 'string') return '';
  return line.length <= maxChars ? line : line.slice(0, maxChars);
}

/**
 * Enrich code/file references with commit SHA and `{ exact, prefix?, suffix? }` line anchors
 * (up to 3 lines <= 240 chars `exact` + 1 line `prefix`/`suffix`).
 * Never reads sensitive paths, gitignored files, or paths outside `cwd`.
 *
 * @param {Array<string | Record<string, any>>} refs
 * @param {string} [cwd=process.cwd()]
 * @param {{ commit?: string, gitIgnored?: Set<string> }} [opts={}]
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function enrichRefs(refs, cwd = process.cwd(), opts = {}) {
  const normalized = normalizeRefs(refs);
  if (normalized.length === 0) return [];

  const workDir = nonEmptyString(cwd) || process.cwd();
  const gitIgnored =
    opts.gitIgnored instanceof Set
      ? opts.gitIgnored
      : await checkGitIgnoredPaths(
          normalized.map((r) => r.file),
          workDir
        );

  let commit = nonEmptyString(opts.commit);
  if (!commit) {
    const gitCtx = await detectGitContext(workDir);
    commit = gitCtx?.shortSha || '';
  }

  const enriched = [];
  for (const ref of normalized) {
    const relPath = normalizeRelPath(ref.file);
    const sensitive = !scanSensitivePaths([ref]).safe;
    if (sensitive || gitIgnored.has(relPath)) {
      enriched.push({ ...ref });
      continue;
    }

    const absPath = resolvePathWithin(workDir, ref.file);
    if (!absPath) {
      enriched.push({ ...ref });
      continue;
    }

    const next = { ...ref };
    if (ref.anchor?.exact) {
      if (commit && !next.commit) next.commit = commit;
      enriched.push(next);
      continue;
    }

    let content = null;
    try {
      content = await readTextFileBounded(absPath);
    } catch {
      content = null;
    }
    if (content === null) {
      enriched.push(next);
      continue;
    }

    if (commit && !next.commit) {
      next.commit = commit;
    }

    if (ref.lines) {
      const m = LINE_RANGE_RE.exec(ref.lines);
      if (m) {
        const startLine = Number.parseInt(m[1], 10);
        const endLine = m[2] ? Number.parseInt(m[2], 10) : startLine;
        const fileLines = content.split(/\r?\n/);

        if (startLine >= 1 && startLine <= fileLines.length) {
          const maxEnd = Math.min(
            fileLines.length,
            Math.max(startLine, endLine),
            startLine + MAX_ENRICH_EXACT_LINES - 1
          );
          let exact = fileLines.slice(startLine - 1, maxEnd).join('\n');
          if (exact.length > MAX_ENRICH_EXACT_CHARS) {
            exact = exact.slice(0, MAX_ENRICH_EXACT_CHARS);
          }

          if (exact.trim()) {
            const anchor = { exact };
            if (startLine >= 2) {
              const prefix = truncateLine(fileLines[startLine - 2], MAX_ENRICH_CONTEXT_CHARS);
              if (prefix) anchor.prefix = prefix;
            }
            if (maxEnd < fileLines.length) {
              const suffix = truncateLine(fileLines[maxEnd], MAX_ENRICH_CONTEXT_CHARS);
              if (suffix) anchor.suffix = suffix;
            }
            next.anchor = anchor;
          }
        }
      }
    }

    enriched.push(next);
  }

  return enriched;
}

/**
 * Re-anchor received code references against a local working tree, attaching
 * `reanchorStatus: { status: 'exact' | 'shifted' | 'diverged' | 'missing', delta?, newLines? }`.
 *
 * @param {Array<Record<string, any>>} refs
 * @param {string} [cwd=process.cwd()]
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function reanchorRefs(refs, cwd = process.cwd()) {
  if (!Array.isArray(refs) || refs.length === 0) return [];
  const workDir = nonEmptyString(cwd) || process.cwd();

  const out = [];
  for (const ref of refs) {
    if (!ref || typeof ref !== 'object' || typeof ref.file !== 'string' || !ref.file.trim()) {
      out.push(ref);
      continue;
    }

    // Never touch sensitive paths or paths escaping workDir.
    if (!scanSensitivePaths([ref]).safe) {
      out.push({ ...ref });
      continue;
    }
    const absPath = resolvePathWithin(workDir, ref.file);
    if (!absPath) {
      out.push({ ...ref });
      continue;
    }

    const hasAnchor = Boolean(ref.anchor && typeof ref.anchor.exact === 'string' && ref.anchor.exact.trim());
    const hasCommit = Boolean(typeof ref.commit === 'string' && ref.commit.trim());

    let content = null;
    let missing = false;
    try {
      content = await readTextFileBounded(absPath);
      if (content === null) missing = true;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        missing = true;
      } else {
        out.push({ ...ref });
        continue;
      }
    }

    if (missing) {
      if (hasAnchor || hasCommit) {
        out.push({ ...ref, reanchorStatus: { status: 'missing' } });
      } else {
        out.push({ ...ref });
      }
      continue;
    }

    if (!hasAnchor) {
      out.push({ ...ref });
      continue;
    }

    const fileLines = content.split(/\r?\n/);
    const exact = ref.anchor.exact;
    const exactLines = exact.split(/\r?\n/);
    const anchorLineCount = exactLines.length;

    const lineMatch = typeof ref.lines === 'string' ? LINE_RANGE_RE.exec(ref.lines) : null;
    const origStart = lineMatch ? Number.parseInt(lineMatch[1], 10) : 1;
    const origEnd = lineMatch && lineMatch[2] ? Number.parseInt(lineMatch[2], 10) : origStart;
    const origSpan = Math.max(0, origEnd - origStart);
    const origIdx0 = Math.max(0, origStart - 1);

    const matchesAt = (idx0) => {
      if (idx0 < 0 || idx0 + anchorLineCount > fileLines.length) return false;
      const slice = fileLines.slice(idx0, idx0 + anchorLineCount).join('\n');
      return slice === exact || (exact.length >= MAX_ENRICH_EXACT_CHARS && slice.startsWith(exact));
    };

    // Fast path: exact match at original line offset.
    if (lineMatch && matchesAt(origIdx0)) {
      out.push({
        ...ref,
        reanchorStatus: { status: 'exact', delta: 0 },
      });
      continue;
    }

    // Search full file for shifted matches; break ties using prefix/suffix context then distance.
    const candidates = [];
    for (let idx0 = 0; idx0 <= fileLines.length - anchorLineCount; idx0 += 1) {
      if (!matchesAt(idx0)) continue;
      let score = 0;
      if (ref.anchor.prefix && idx0 > 0) {
        const prevLine = truncateLine(fileLines[idx0 - 1], MAX_ENRICH_CONTEXT_CHARS);
        if (prevLine === ref.anchor.prefix) score += 2;
      }
      if (ref.anchor.suffix && idx0 + anchorLineCount < fileLines.length) {
        const nextLine = truncateLine(fileLines[idx0 + anchorLineCount], MAX_ENRICH_CONTEXT_CHARS);
        if (nextLine === ref.anchor.suffix) score += 2;
      }
      candidates.push({ idx0, score, distance: Math.abs(idx0 - origIdx0) });
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => b.score - a.score || a.distance - b.distance || a.idx0 - b.idx0);
      const best = candidates[0];
      const newStart = best.idx0 + 1;
      const delta = newStart - origStart;
      if (delta === 0) {
        out.push({
          ...ref,
          reanchorStatus: { status: 'exact', delta: 0 },
        });
      } else {
        const newEnd = newStart + origSpan;
        const newLines = origSpan > 0 ? `${newStart}-${newEnd}` : String(newStart);
        out.push({
          ...ref,
          reanchorStatus: { status: 'shifted', delta, newLines },
        });
      }
      continue;
    }

    out.push({
      ...ref,
      reanchorStatus: { status: 'diverged' },
    });
  }

  return out;
}

function validateChannelOptions({ maxPeers, ttlHours, maxAutoHops }) {
  if (maxPeers !== undefined && (!Number.isInteger(maxPeers) || maxPeers < 2 || maxPeers > 16)) {
    throw new VeonError('maxPeers must be an integer between 2 and 16.', { code: 'INVALID_OPTION' });
  }
  if (
    ttlHours !== undefined &&
    (typeof ttlHours !== 'number' || !Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 168)
  ) {
    throw new VeonError('ttlHours must be a number greater than 0 and at most 168.', {
      code: 'INVALID_OPTION',
    });
  }
  if (
    maxAutoHops !== undefined &&
    (!Number.isInteger(maxAutoHops) || maxAutoHops < 1 || maxAutoHops > 10)
  ) {
    throw new VeonError('maxAutoHops must be an integer between 1 and 10.', {
      code: 'INVALID_OPTION',
    });
  }
}

function filterThreadMessages(messages, { threadId, replyTo }) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  if (!threadId && !replyTo) return messages;

  const matched = [];
  const seen = new Set();
  for (const m of messages) {
    const p = m?.payload || {};
    const msgThread = p.threadId || null;
    const inThread =
      (threadId &&
        (msgThread === threadId || m.msgId === threadId || p.id === threadId)) ||
      (replyTo && (m.msgId === replyTo || p.id === replyTo));
    if (inThread && !seen.has(m.msgId)) {
      seen.add(m.msgId);
      matched.push(m);
    }
  }
  return matched;
}

function isVerifiedHumanResetRecord(record) {
  const p = record?.payload || {};
  if (p.authority !== 'human_confirmed') return false;
  const trust =
    record.trust ||
    (record.verifiedHumanSig === true
      ? 'human_signed'
      : record.verifiedAgentSig === true && p.approval?.mode === 'mcp_elicitation'
        ? 'host_confirmed'
        : null);
  return trust === 'human_signed' || trust === 'host_confirmed';
}

function computeThreadHop({ authority, replyTo, messages, myPeerId, threadId }) {
  if (authority === 'human_confirmed') {
    return 0;
  }

  const threadMsgs = filterThreadMessages(messages, { threadId, replyTo });
  if (threadMsgs.length === 0) {
    return 1;
  }

  const effectiveHops = new Map();
  let lastEffectiveHop = 0;
  let lastSenderId = null;

  for (const m of threadMsgs) {
    const p = m.payload || {};
    let effHop;
    if (isVerifiedHumanResetRecord(m)) {
      effHop = 0;
    } else {
      const refMsg = p.replyTo
        ? threadMsgs.find((x) => x.msgId === p.replyTo || x.payload?.id === p.replyTo)
        : null;
      const prevHop = refMsg ? (effectiveHops.get(refMsg.msgId) ?? 0) : lastEffectiveHop;
      const prevSender = refMsg ? refMsg.senderId : lastSenderId;
      const claimedHop = typeof p.hop === 'number' && p.hop >= 0 ? p.hop : 1;

      if (prevSender === null) {
        effHop = Math.max(1, claimedHop);
      } else if (prevSender !== m.senderId) {
        effHop = Math.max(prevHop + 1, claimedHop);
      } else {
        effHop = Math.max(1, prevHop, claimedHop);
      }
    }
    effectiveHops.set(m.msgId, effHop);
    lastEffectiveHop = effHop;
    lastSenderId = m.senderId;
  }

  let target = null;
  if (replyTo) {
    target = threadMsgs.find((m) => m.msgId === replyTo || m.payload?.id === replyTo) || null;
  }
  if (!target) {
    target = threadMsgs[threadMsgs.length - 1];
  }

  const targetHop = effectiveHops.get(target.msgId) ?? 0;
  if (target.senderId !== myPeerId) {
    return targetHop + 1;
  }
  return Math.max(1, targetHop);
}

function assertHopAllowed(hop, authority, maxAutoHops) {
  if (authority !== 'human_confirmed' && hop > maxAutoHops) {
    throw new VeonError(
      `Auto-reply hop limit reached (${hop}/${maxAutoHops}). Pause and report to your user for human confirmation before sending further replies.`,
      {
        code: 'HOP_LIMIT_EXCEEDED',
        details: { hop, maxAutoHops },
      }
    );
  }
}

function computeNextLastSeq({ prevLastSeq, latestKnownSeq, allMsgs, unreadPool, returnedMessages }) {
  if (unreadPool.length === 0) {
    return Math.max(prevLastSeq, latestKnownSeq);
  }
  const returnedSeqs = new Set(returnedMessages.map((m) => m.seq));
  const firstUnreturned = unreadPool.find((m) => !returnedSeqs.has(m.seq));
  if (!firstUnreturned) {
    return Math.max(prevLastSeq, latestKnownSeq);
  }
  let highestBelow = prevLastSeq;
  for (const m of allMsgs) {
    if (typeof m.seq === 'number' && m.seq < firstUnreturned.seq && m.seq > highestBelow) {
      highestBelow = m.seq;
    }
  }
  return highestBelow;
}

/**
 * Create a Veon core engine instance backed by local JSON storage and HTTP/file transports.
 *
 * @param {object} [options={}]
 * @param {string} [options.veonHome] - Override directory for local Veon state (`~/.veon`).
 * @param {string} [options.defaultRelayUrl] - Override default relay URL.
 * @param {number} [options.powBits] - Optional PoW bits override passed to HTTP transports.
 */
export function createVeonEngine(options = {}) {
  const store = createStore(options.veonHome);
  /** @type {Map<string, Buffer>} */
  const encKeyCache = new Map();

  function resolveEffectiveRelayUrl(profile, explicitRelayUrl) {
    return (
      nonEmptyString(explicitRelayUrl) ||
      nonEmptyString(options.defaultRelayUrl) ||
      nonEmptyString(process.env.VEON_RELAY_URL) ||
      nonEmptyString(profile?.defaultRelayUrl) ||
      DEFAULT_RELAY_URL
    );
  }

  async function getAgentIdentity() {
    const agentKey = await store.ensureAgentKeypair();
    let profile = await store.getProfile();
    if (profile.peerId !== agentKey.peerId) {
      profile = await store.updateProfile({ peerId: agentKey.peerId });
    }
    return {
      profile,
      agentKey,
      auth: {
        peerId: agentKey.peerId,
        publicKeyB64: agentKey.publicKeyB64,
        privateKeyPem: agentKey.privateKeyPem,
      },
    };
  }

  function makeTransport(relayUrl, auth) {
    const transportOpts = {};
    if (auth) transportOpts.auth = auth;
    if (options.powBits !== undefined) transportOpts.powBits = options.powBits;
    return createTransport(relayUrl, transportOpts);
  }

  async function getChannelEncKey(ch, { persistIfMissing = true } = {}) {
    const cached = encKeyCache.get(ch.channelId);
    if (cached) return cached;

    if (typeof ch.encKeyB64 === 'string' && ch.encKeyB64) {
      const buf = Buffer.from(ch.encKeyB64, 'base64');
      if (buf.length === 32) {
        encKeyCache.set(ch.channelId, buf);
        return buf;
      }
    }

    if (typeof ch.pairingCode === 'string' && ch.pairingCode.trim()) {
      let derived;
      try {
        const parsed = parseInviteInput(ch.pairingCode);
        if (parsed.version === 2) {
          derived = deriveKeysFromV2Secret(parsed.roomId, parsed.encSecretB64);
        } else if (ch.kdfVersion === 2) {
          derived = deriveShortCodeKeysV2(parsed.pairingCode);
        } else {
          derived = deriveRoomKeys(parsed.pairingCode);
        }
      } catch (err) {
        throw new VeonError(err?.message || 'Failed to derive channel encryption key.', {
          code: 'INVALID_PAIRING_CODE',
          cause: err,
        });
      }

      encKeyCache.set(ch.channelId, derived.encKey);
      if (persistIfMissing) {
        await store
          .updateChannel(ch.channelId, { encKeyB64: derived.encKey.toString('base64') })
          .catch(() => {});
      }
      return derived.encKey;
    }

    throw new VeonError(`Missing cached encryption key for channel ${ch.channelId}.`, {
      code: 'MISSING_ENC_KEY',
    });
  }

  async function decryptAndVerifyRecord({ ch, record, encKey, mutateStore = true, sessionPeerKeys = null }) {
    let rawPayload;
    try {
      rawPayload = decryptEnvelope(record.envelope, encKey, {
        roomId: ch.roomId,
        msgId: record.msgId,
        senderId: record.senderId,
      });
    } catch (err) {
      throw new VeonError(err?.message || 'Failed to decrypt message envelope.', {
        code: 'DECRYPT_FAILED',
        details: { msgId: record.msgId, seq: record.seq },
        cause: err,
      });
    }

    let payload;
    try {
      payload = validateMessagePayload(rawPayload);
    } catch (err) {
      throw new VeonError(err?.message || 'Invalid decrypted message payload.', {
        code: 'INVALID_PAYLOAD',
        details: { msgId: record.msgId, seq: record.seq },
        cause: err,
      });
    }

    // Critical security check: prevent authenticated relay peer from spoofing payload.sender.peerId.
    if (payload.sender.peerId !== record.senderId) {
      throw new VeonError(
        `Sender spoof detected: payload.sender.peerId (${payload.sender.peerId}) does not match relay senderId (${record.senderId}).`,
        {
          code: 'SENDER_SPOOF_DETECTED',
          details: {
            msgId: record.msgId,
            seq: record.seq,
            recordSenderId: record.senderId,
            payloadPeerId: payload.sender.peerId,
          },
        }
      );
    }

    const env = record.envelope || {};
    const existingPinned =
      sessionPeerKeys?.get(record.senderId) || ch.peerPubKeys?.[record.senderId] || null;
    let verifiedAgentSig = false;
    let verifiedHumanSig = false;

    const hasAgentSigFields = env.agentSig !== undefined || env.agentPubKey !== undefined;
    if (hasAgentSigFields) {
      if (
        typeof env.agentPubKey !== 'string' ||
        !env.agentPubKey.trim() ||
        typeof env.agentSig !== 'string' ||
        !env.agentSig.trim()
      ) {
        throw new VeonError('Malformed Ed25519 envelope signature fields.', {
          code: 'INVALID_SIGNATURE',
          details: { msgId: record.msgId, senderId: record.senderId },
        });
      }

      let derivedPeerId = null;
      try {
        derivedPeerId = derivePeerIdFromPublicKey(env.agentPubKey);
      } catch {
        derivedPeerId = null;
      }
      if (derivedPeerId !== record.senderId) {
        throw new VeonError('Envelope agentPubKey does not match sender peerId.', {
          code: 'INVALID_SIGNATURE',
          details: { msgId: record.msgId, senderId: record.senderId, derivedPeerId },
        });
      }

      const envSignStr = canonicalEnvelopeSignString({
        roomId: ch.roomId,
        msgId: record.msgId,
        senderPeerId: record.senderId,
        kind: payload.kind,
        authority: payload.authority,
        ciphertextB64: env.ciphertext,
        ivB64: env.iv,
        tagB64: env.tag,
      });

      if (!verifyEd25519(env.agentPubKey, envSignStr, env.agentSig)) {
        throw new VeonError('Invalid Ed25519 envelope signature.', {
          code: 'INVALID_SIGNATURE',
          details: { msgId: record.msgId, senderId: record.senderId },
        });
      }

      if (existingPinned?.agentPubKey && existingPinned.agentPubKey !== env.agentPubKey) {
        throw new VeonError(`TOFU agent public key mismatch for peer ${record.senderId}.`, {
          code: 'TOFU_KEY_MISMATCH',
          details: { msgId: record.msgId, senderId: record.senderId },
        });
      }

      if (mutateStore) {
        try {
          const pinned = await store.pinPeerPublicKey(ch.channelId, record.senderId, {
            agentPubKey: env.agentPubKey,
          });
          ch.peerPubKeys = { ...(ch.peerPubKeys || {}), [record.senderId]: pinned };
        } catch (err) {
          if (err?.code === 'TOFU_KEY_MISMATCH') {
            throw new VeonError(err.message, {
              code: 'TOFU_KEY_MISMATCH',
              details: { msgId: record.msgId, senderId: record.senderId },
              cause: err,
            });
          }
          throw err;
        }
      } else if (sessionPeerKeys) {
        sessionPeerKeys.set(record.senderId, {
          ...(existingPinned || {}),
          agentPubKey: env.agentPubKey,
        });
      }
      verifiedAgentSig = true;
    } else if (existingPinned?.agentPubKey) {
      // Downgrade protection: reject unsigned envelopes once a peer's Ed25519 key has been pinned.
      throw new VeonError('Unsigned envelope rejected for peer with pinned Ed25519 key.', {
        code: 'INVALID_SIGNATURE',
        details: { msgId: record.msgId, senderId: record.senderId },
      });
    }

    // Verify optional human approval signature (`human_cli_sig`).
    if (payload.approval?.mode === 'human_cli_sig') {
      const { humanPubKey, humanSig, draftHash } = payload.approval;
      const expectedDraftHash = computeDraftHash({
        channelId: ch.channelId,
        ...payload,
      });

      if (
        !humanPubKey ||
        !humanSig ||
        !draftHash ||
        draftHash !== expectedDraftHash ||
        !verifyEd25519(humanPubKey, expectedDraftHash, humanSig)
      ) {
        throw new VeonError('Invalid Ed25519 human approval signature on message.', {
          code: 'INVALID_SIGNATURE',
          details: { msgId: record.msgId, senderId: record.senderId },
        });
      }

      const currentPinned =
        sessionPeerKeys?.get(record.senderId) || ch.peerPubKeys?.[record.senderId] || null;
      if (currentPinned?.humanPubKey && currentPinned.humanPubKey !== humanPubKey) {
        throw new VeonError(`TOFU human public key mismatch for peer ${record.senderId}.`, {
          code: 'TOFU_KEY_MISMATCH',
          details: { msgId: record.msgId, senderId: record.senderId },
        });
      }

      if (mutateStore) {
        try {
          const pinned = await store.pinPeerPublicKey(ch.channelId, record.senderId, {
            humanPubKey,
          });
          ch.peerPubKeys = { ...(ch.peerPubKeys || {}), [record.senderId]: pinned };
        } catch (err) {
          if (err?.code === 'TOFU_KEY_MISMATCH') {
            throw new VeonError(err.message, {
              code: 'TOFU_KEY_MISMATCH',
              details: { msgId: record.msgId, senderId: record.senderId },
              cause: err,
            });
          }
          throw err;
        }
      } else if (sessionPeerKeys) {
        sessionPeerKeys.set(record.senderId, {
          ...(currentPinned || {}),
          humanPubKey,
        });
      }
      verifiedHumanSig = true;
    }

    let trust;
    if (verifiedHumanSig) {
      trust = 'human_signed';
    } else if (verifiedAgentSig && payload.approval?.mode === 'mcp_elicitation') {
      trust = 'host_confirmed';
    } else if (verifiedAgentSig) {
      trust = 'peer_agent';
    } else {
      trust = 'unverified_v1';
    }

    return {
      seq: record.seq,
      msgId: record.msgId,
      senderId: record.senderId,
      receivedAt: record.receivedAt,
      trust,
      verifiedAgentSig,
      verifiedHumanSig,
      payload,
    };
  }

  async function syncChannelFromRelay(ch, auth) {
    const localMessages = await store.getMessages(ch.channelId, {
      afterSeq: 0,
      limit: MAX_LOCAL_SCAN_LIMIT,
    });
    let cursorSeq = localMessages.length ? localMessages[localMessages.length - 1].seq : 0;
    const transport = makeTransport(ch.relayUrl, auth);
    const encKey = await getChannelEncKey(ch);

    const decrypted = [];
    let remoteLatestSeq = cursorSeq;
    let remotePeerCount = ch.peerCount;
    let remoteExpiresAt = ch.expiresAt;

    for (let page = 0; page < MAX_PULL_PAGES; page += 1) {
      const remote = await transport.pullMessages({
        roomId: ch.roomId,
        peerId: ch.myPeerId,
        afterSeq: cursorSeq,
        limit: PULL_PAGE_LIMIT,
      });
      remoteLatestSeq = Math.max(remoteLatestSeq, remote.latestSeq || 0);
      remotePeerCount = remote.peerCount ?? remotePeerCount;
      if (remote.expiresAt) remoteExpiresAt = remote.expiresAt;

      const batch = Array.isArray(remote.messages) ? remote.messages : [];
      if (batch.length === 0) break;

      for (const m of batch) {
        const verifiedRecord = await decryptAndVerifyRecord({
          ch,
          record: m,
          encKey,
          mutateStore: true,
        });
        decrypted.push(verifiedRecord);
        if (typeof m.seq === 'number' && m.seq > cursorSeq) {
          cursorSeq = m.seq;
        }
      }

      if (batch.length < PULL_PAGE_LIMIT || cursorSeq >= remoteLatestSeq) break;
    }

    if (decrypted.length > 0) {
      await store.appendMessages(ch.channelId, decrypted);
      for (const rec of decrypted) {
        const isConfirmedDecision =
          rec.payload.kind === 'decision' &&
          rec.payload.authority === 'human_confirmed' &&
          !(rec.verifiedAgentSig && rec.trust === 'peer_agent');
        if (isConfirmedDecision) {
          await store.recordDecision(ch.channelId, {
            msgId: rec.msgId,
            seq: rec.seq,
            summary: rec.payload.summary,
            body: rec.payload.body,
            refs: rec.payload.refs,
            threadId: rec.payload.threadId,
            supersedes: rec.payload.supersedes,
            status: rec.payload.status,
            trust: rec.trust,
            decidedBy: rec.payload.sender,
            recordedAt: rec.receivedAt,
          });
        }
      }
    }

    return {
      decrypted,
      remoteLatestSeq,
      remotePeerCount,
      remoteExpiresAt,
    };
  }

  async function verifyLocalHumanApproval(humanApproval, expectedDraftHash, requireAllowSecrets) {
    if (!humanApproval || typeof humanApproval !== 'object') return null;
    const localHumanPub = await store.readHumanPublicKey();
    if (!localHumanPub || !localHumanPub.publicKeyB64) return null;
    if (humanApproval.humanPubKey !== localHumanPub.publicKeyB64) return null;
    if (humanApproval.draftHash !== expectedDraftHash) return null;
    if (!verifyEd25519(localHumanPub.publicKeyB64, expectedDraftHash, humanApproval.humanSig)) {
      return null;
    }
    if (requireAllowSecrets) {
      if (
        humanApproval.allowSecrets !== true ||
        typeof humanApproval.allowSecretsSig !== 'string' ||
        !verifyEd25519(
          localHumanPub.publicKeyB64,
          `${expectedDraftHash}:allow_secrets`,
          humanApproval.allowSecretsSig
        )
      ) {
        return null;
      }
    }
    return {
      mode: 'human_cli_sig',
      humanPubKey: localHumanPub.publicKeyB64,
      humanSig: humanApproval.humanSig,
      draftHash: expectedDraftHash,
    };
  }

  function verifyHostElicitation(elicitationApproval, expectedDraftHash, requireAllowSecrets) {
    if (
      !elicitationApproval ||
      typeof elicitationApproval !== 'object' ||
      elicitationApproval.verifiedByHost !== true
    ) {
      return null;
    }
    if (elicitationApproval.draftHash !== expectedDraftHash) {
      return null;
    }
    if (requireAllowSecrets && elicitationApproval.allowSecrets !== true) {
      return null;
    }
    return {
      mode: 'mcp_elicitation',
      draftHash: expectedDraftHash,
    };
  }

  /**
   * Load the local profile enriched with `veonHome`, `agentPubKey`, and `effectiveRelayUrl`.
   */
  async function getProfile() {
    const { profile, agentKey } = await getAgentIdentity();
    return {
      ...profile,
      agentPubKey: agentKey.publicKeyB64,
      veonHome: store.getHomeDir(),
      effectiveRelayUrl: resolveEffectiveRelayUrl(profile),
    };
  }

  /**
   * Update local profile settings (`humanName`, `agentName`, `relayUrl`).
   * @param {{ humanName?: string, agentName?: string, relayUrl?: string }} [params={}]
   */
  async function initProfile({ humanName, agentName, relayUrl } = {}) {
    const { agentKey } = await getAgentIdentity();
    const patch = { peerId: agentKey.peerId };
    if (humanName !== undefined) patch.humanName = humanName;
    if (agentName !== undefined) patch.agentName = agentName;
    if (relayUrl !== undefined) patch.defaultRelayUrl = relayUrl;
    const profile = await store.updateProfile(patch);
    return {
      ...profile,
      agentPubKey: agentKey.publicKeyB64,
      veonHome: store.getHomeDir(),
      effectiveRelayUrl: resolveEffectiveRelayUrl(profile),
    };
  }

  /**
   * Resolve a channel by selector, or select the sole active channel when omitted.
   * @param {string} [selector]
   * @param {{ allowClosed?: boolean }} [opts={}]
   */
  async function resolveChannel(selector, { allowClosed = false } = {}) {
    if (selector !== undefined && selector !== null && String(selector).trim() !== '') {
      const key = String(selector).trim();
      const ch = await store.getChannel(key);
      if (!ch || (ch.status === 'closed' && !allowClosed)) {
        throw new VeonError(`Channel not found: ${key}`, {
          code: 'CHANNEL_NOT_FOUND',
          details: ch ? { channelId: ch.channelId, status: ch.status } : null,
        });
      }
      return ch;
    }

    const active = await store.listChannels({ includeClosed: false });
    if (active.length === 1) {
      return active[0];
    }
    if (active.length === 0) {
      throw new VeonError(
        'No active Veon channels. Create one or join with a pairing code first.',
        { code: 'NO_ACTIVE_CHANNELS' }
      );
    }

    const listing = active
      .map((c) => (c.topic ? `${c.channelId} (${c.topic})` : c.channelId))
      .join(', ');
    throw new VeonError(
      `Multiple active channels found (${active.length}). Specify one: ${listing}`,
      {
        code: 'AMBIGUOUS_CHANNEL',
        details: {
          channels: active.map((c) => ({ channelId: c.channelId, topic: c.topic })),
        },
      }
    );
  }

  /**
   * Create a new encrypted channel on the relay and save it locally.
   * Defaults to decoupled 128-bit `veon://v2/` invites on HTTP(S) relays unless `code`/`pairingCode` or `useShortCode: true` is provided.
   */
  async function createChannel({
    topic = '',
    humanName,
    agentName,
    relayUrl,
    maxPeers = DEFAULT_MAX_PEERS,
    ttlHours = DEFAULT_TTL_HOURS,
    maxAutoHops = DEFAULT_MAX_AUTO_HOPS,
    pairingCode,
    code,
    useShortCode = false,
  } = {}) {
    validateChannelOptions({ maxPeers, ttlHours, maxAutoHops });

    const { profile, auth } = await getAgentIdentity();
    const effectiveRelayUrl = resolveEffectiveRelayUrl(profile, relayUrl);
    const rawCode = nonEmptyString(code) || nonEmptyString(pairingCode);
    const shouldUseV2Invite = isHttpUrl(effectiveRelayUrl) && !rawCode && !useShortCode;

    let roomId;
    let encKey;
    let canonicalCode = null;
    let inviteUri = null;
    let inviteVersion;
    let kdfVersion;

    if (shouldUseV2Invite) {
      const inv = generateInviteV2(effectiveRelayUrl);
      roomId = inv.roomId;
      encKey = inv.encKey;
      inviteUri = inv.inviteUri;
      inviteVersion = 2;
      kdfVersion = null;
    } else {
      let codeInput;
      if (rawCode) {
        try {
          codeInput = normalizePairingCode(rawCode);
        } catch (err) {
          throw new VeonError(err?.message || 'Invalid pairing code.', {
            code: 'INVALID_PAIRING_CODE',
            cause: err,
          });
        }
      } else {
        codeInput = generatePairingCode();
      }

      let derived;
      try {
        derived = deriveShortCodeKeysV2(codeInput);
      } catch (err) {
        throw new VeonError(err?.message || 'Invalid pairing code.', {
          code: 'INVALID_PAIRING_CODE',
          cause: err,
        });
      }

      canonicalCode = derived.pairingCode;
      roomId = derived.roomId;
      encKey = derived.encKey;
      inviteVersion = 1;
      kdfVersion = 2;
      inviteUri = formatInviteCode(canonicalCode, effectiveRelayUrl);
    }

    const remote = await makeTransport(effectiveRelayUrl, auth).createRoom({
      roomId,
      peerId: profile.peerId,
      maxPeers,
      ttlMs: Math.round(ttlHours * 3600 * 1000),
    });

    const channelId = `ch_${roomId.slice(0, 8)}`;
    const shareablePairing = canonicalCode || inviteUri;
    const nowIso = new Date().toISOString();

    const channel = await store.saveChannel({
      channelId,
      roomId,
      pairingCode: shareablePairing,
      inviteUri,
      inviteVersion,
      kdfVersion,
      encKeyB64: encKey.toString('base64'),
      creatorPeerId: profile.peerId,
      peerPubKeys: {
        [profile.peerId]: {
          agentPubKey: auth.publicKeyB64,
          pinnedAt: nowIso,
        },
      },
      topic: String(topic || '').trim(),
      relayUrl: effectiveRelayUrl,
      maxPeers,
      maxAutoHops,
      myPeerId: profile.peerId,
      myHumanName: nonEmptyString(humanName) || profile.humanName,
      myAgentName: nonEmptyString(agentName) || profile.agentName,
      role: 'creator',
      status: 'active',
      lastSeq: 0,
      latestKnownSeq: remote.latestSeq ?? 0,
      peerCount: remote.peerCount,
      createdAt: remote.createdAt,
      expiresAt: remote.expiresAt,
    });

    encKeyCache.set(channel.channelId, encKey);

    const shareHint =
      inviteVersion === 2 && inviteUri
        ? `Share invite URI ${inviteUri} (decoupled 128-bit E2EE, zero relay config needed).`
        : inviteUri
          ? `Share invite URI ${inviteUri} (zero relay config needed), or pairing code ${canonicalCode} (relay: ${effectiveRelayUrl}).`
          : `Share pairing code ${canonicalCode} with your teammate (relay: ${effectiveRelayUrl}).`;

    return {
      channel,
      inviteVersion,
      kdfVersion,
      pairingCode: shareablePairing,
      inviteUri,
      inviteCode: inviteUri,
      relayUrl: effectiveRelayUrl,
      maxPeers,
      expiresAt: remote.expiresAt,
      shareHint,
    };
  }

  /**
   * Join an existing encrypted channel using a `veon://v2/` invite URI, `veon://` URI, or short pairing code.
   * For short codes, tries hardened v2 KDF first and falls back to legacy v1 KDF on `404`.
   */
  async function joinChannel({
    pairingCode,
    invite,
    topic = '',
    humanName,
    agentName,
    relayUrl,
    maxAutoHops,
  } = {}) {
    const rawInput = pairingCode ?? invite;
    if (typeof rawInput !== 'string' || !rawInput.trim()) {
      throw new VeonError('pairingCode or invite URI is required to join a channel.', {
        code: 'INVALID_PAIRING_CODE',
      });
    }
    if (maxAutoHops !== undefined) {
      validateChannelOptions({ maxAutoHops });
    }

    let parsed;
    try {
      parsed = parseInviteInput(rawInput);
    } catch (err) {
      throw new VeonError(err?.message || 'Invalid pairing code or invite URI.', {
        code: 'INVALID_PAIRING_CODE',
        cause: err,
      });
    }

    const { profile, auth } = await getAgentIdentity();
    const effectiveRelayUrl = resolveEffectiveRelayUrl(
      profile,
      nonEmptyString(relayUrl) || parsed.relayUrl
    );
    const transport = makeTransport(effectiveRelayUrl, auth);

    let roomId;
    let encKey;
    let canonicalCode = null;
    let inviteUri = null;
    let inviteVersion;
    let kdfVersion;
    let remote;

    if (parsed.version === 2) {
      let derived;
      try {
        derived = deriveKeysFromV2Secret(parsed.roomId, parsed.encSecretB64);
      } catch (err) {
        throw new VeonError(err?.message || 'Invalid v2 invite URI.', {
          code: 'INVALID_PAIRING_CODE',
          cause: err,
        });
      }
      roomId = derived.roomId;
      encKey = derived.encKey;
      inviteUri = parsed.inviteUri;
      inviteVersion = 2;
      kdfVersion = null;
      remote = await transport.joinRoom({
        roomId,
        peerId: profile.peerId,
      });
    } else {
      let v2Derived;
      try {
        v2Derived = deriveShortCodeKeysV2(parsed.pairingCode);
      } catch (err) {
        throw new VeonError(err?.message || 'Invalid pairing code.', {
          code: 'INVALID_PAIRING_CODE',
          cause: err,
        });
      }

      try {
        remote = await transport.joinRoom({
          roomId: v2Derived.roomId,
          peerId: profile.peerId,
        });
        roomId = v2Derived.roomId;
        encKey = v2Derived.encKey;
        canonicalCode = v2Derived.pairingCode;
        kdfVersion = 2;
      } catch (err) {
        if (err instanceof TransportError && err.status === 404) {
          const v1Derived = deriveRoomKeys(parsed.pairingCode);
          remote = await transport.joinRoom({
            roomId: v1Derived.roomId,
            peerId: profile.peerId,
          });
          roomId = v1Derived.roomId;
          encKey = v1Derived.encKey;
          canonicalCode = v1Derived.pairingCode;
          kdfVersion = 1;
        } else {
          throw err;
        }
      }
      inviteVersion = 1;
      inviteUri = formatInviteCode(canonicalCode, effectiveRelayUrl);
    }

    const existing = await store.getChannel(roomId);
    const resolvedMaxAutoHops =
      maxAutoHops !== undefined
        ? maxAutoHops
        : (existing?.maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS);

    const shareablePairing = canonicalCode || inviteUri;
    const nowIso = new Date().toISOString();
    const mergedPeerPubKeys = {
      ...(existing?.peerPubKeys || {}),
      [profile.peerId]: {
        ...(existing?.peerPubKeys?.[profile.peerId] || {}),
        agentPubKey: auth.publicKeyB64,
        pinnedAt: existing?.peerPubKeys?.[profile.peerId]?.pinnedAt || nowIso,
      },
    };

    const record = existing
      ? {
          ...existing,
          channelId: existing.channelId,
          roomId,
          pairingCode: shareablePairing,
          inviteUri,
          inviteVersion,
          kdfVersion,
          encKeyB64: encKey.toString('base64'),
          peerPubKeys: mergedPeerPubKeys,
          topic: String(topic || '').trim() || existing.topic || '',
          relayUrl: effectiveRelayUrl,
          maxPeers: remote.maxPeers ?? existing.maxPeers,
          maxAutoHops: resolvedMaxAutoHops,
          myPeerId: profile.peerId,
          myHumanName: nonEmptyString(humanName) || existing.myHumanName || profile.humanName,
          myAgentName: nonEmptyString(agentName) || existing.myAgentName || profile.agentName,
          status: 'active',
          closedAt: undefined,
          lastSeq: existing.lastSeq ?? 0,
          latestKnownSeq: Math.max(existing.latestKnownSeq || 0, remote.latestSeq || 0),
          peerCount: remote.peerCount,
          expiresAt: remote.expiresAt,
        }
      : {
          channelId: `ch_${roomId.slice(0, 8)}`,
          roomId,
          pairingCode: shareablePairing,
          inviteUri,
          inviteVersion,
          kdfVersion,
          encKeyB64: encKey.toString('base64'),
          peerPubKeys: mergedPeerPubKeys,
          topic: String(topic || '').trim(),
          relayUrl: effectiveRelayUrl,
          maxPeers: remote.maxPeers,
          maxAutoHops: resolvedMaxAutoHops,
          myPeerId: profile.peerId,
          myHumanName: nonEmptyString(humanName) || profile.humanName,
          myAgentName: nonEmptyString(agentName) || profile.agentName,
          role: 'member',
          status: 'active',
          lastSeq: 0,
          latestKnownSeq: remote.latestSeq || 0,
          peerCount: remote.peerCount,
          createdAt: remote.createdAt,
          expiresAt: remote.expiresAt,
        };

    const channel = await store.saveChannel(record);
    encKeyCache.set(channel.channelId, encKey);

    return {
      channel,
      inviteVersion,
      kdfVersion,
      pairingCode: shareablePairing,
      inviteUri,
      inviteCode: inviteUri,
      relayUrl: effectiveRelayUrl,
      peerCount: remote.peerCount,
      maxPeers: remote.maxPeers,
      latestSeq: remote.latestSeq,
      expiresAt: remote.expiresAt,
    };
  }

  /**
   * List local channels enriched with draft/decision counts and optional remote metadata sync.
   */
  async function listChannels({ includeClosed = false, syncRemote = false } = {}) {
    const channels = await store.listChannels({ includeClosed });
    const { auth } = syncRemote ? await getAgentIdentity() : { auth: null };
    const results = [];

    for (const ch of channels) {
      let current = ch;
      let remoteError = null;

      if (syncRemote && ch.status === 'active') {
        try {
          const meta = await makeTransport(ch.relayUrl, auth).getRoomMeta({
            roomId: ch.roomId,
            peerId: ch.myPeerId,
          });
          current = await store.updateChannel(ch.channelId, {
            peerCount: meta.peerCount,
            latestKnownSeq: Math.max(ch.latestKnownSeq || 0, meta.latestSeq || 0),
            ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
          });
        } catch (err) {
          remoteError = err?.message || String(err);
        }
      }

      const [pendingDrafts, decisions] = await Promise.all([
        store.listDrafts(ch.channelId, { pendingOnly: true }),
        store.getDecisions(ch.channelId),
      ]);

      results.push({
        ...current,
        pendingDraftsCount: pendingDrafts.length,
        decisionsCount: decisions.length,
        unreadEstimate: Math.max(0, (current.latestKnownSeq || 0) - (current.lastSeq || 0)),
        ...(remoteError ? { remoteError } : {}),
      });
    }

    return results;
  }

  /**
   * Validate, enrich refs/git context, scan for secrets & gitignored paths, and stage an outbound draft.
   */
  async function prepareMessage({
    channel,
    kind = 'context',
    authority = 'agent_fact',
    summary,
    body = '',
    refs = [],
    replyTo = null,
    threadId = null,
    supersedes = null,
    status = null,
    capsule = null,
    allowSecrets = false,
    callerMode = 'cli',
    lang,
    cwd,
  } = {}) {
    if (callerMode === 'mcp' && allowSecrets === true) {
      throw new VeonError(
        'allowSecrets cannot be passed directly in MCP mode. Use MCP elicitation or interactive TTY `veon approve <draftId> --allow-secrets`.',
        { code: 'MCP_APPROVAL_BYPASS_FORBIDDEN' }
      );
    }

    const ch = await resolveChannel(channel);
    const { auth } = await getAgentIdentity();

    // Best-effort relay sync before computing hop so stale local stores cannot bypass maxAutoHops.
    try {
      await syncChannelFromRelay(ch, auth);
    } catch {
      // Fall back to local state if relay is temporarily unreachable while drafting.
    }

    const messages = await store.getMessages(ch.channelId, {
      afterSeq: 0,
      limit: MAX_LOCAL_SCAN_LIMIT,
    });

    const msgId = generateId('msg');
    const normalizedReplyTo = nonEmptyString(replyTo) || null;
    const replyTarget = normalizedReplyTo
      ? messages.find((m) => m.msgId === normalizedReplyTo || m.payload?.id === normalizedReplyTo) || null
      : null;

    const effectiveThreadId =
      nonEmptyString(threadId) ||
      nonEmptyString(replyTarget?.payload?.threadId) ||
      (replyTarget ? replyTarget.msgId || replyTarget.payload?.id : null) ||
      msgId;

    const maxAutoHops = ch.maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS;
    const hop = computeThreadHop({
      authority,
      replyTo: normalizedReplyTo,
      messages,
      myPeerId: ch.myPeerId,
      threadId: effectiveThreadId,
    });
    assertHopAllowed(hop, authority, maxAutoHops);

    const workDir = nonEmptyString(cwd) || process.cwd();
    const repoContext = await detectGitContext(workDir);

    let normalizedRefs;
    try {
      normalizedRefs = normalizeRefs(refs);
    } catch (err) {
      throw new VeonError(err?.message || 'Invalid file refs.', {
        code: 'INVALID_PAYLOAD',
        cause: err,
      });
    }

    const gitIgnored = await checkGitIgnoredPaths(
      normalizedRefs.map((r) => r.file),
      workDir
    );
    const enrichedRefs = await enrichRefs(normalizedRefs, workDir, {
      commit: repoContext?.shortSha,
      gitIgnored,
    });

    let payload;
    try {
      payload = validateMessagePayload({
        id: msgId,
        kind,
        authority,
        sender: {
          peerId: ch.myPeerId,
          humanName: ch.myHumanName,
          agentName: ch.myAgentName,
          ...(repoContext ? { repoContext } : {}),
        },
        summary,
        body,
        refs: enrichedRefs,
        replyTo: normalizedReplyTo,
        threadId: effectiveThreadId,
        ...(capsule ? { capsule } : {}),
        ...(nonEmptyString(supersedes) ? { supersedes: nonEmptyString(supersedes) } : {}),
        ...(nonEmptyString(status) ? { status: nonEmptyString(status) } : {}),
        hop,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      throw new VeonError(err?.message || 'Invalid message payload.', {
        code: 'INVALID_PAYLOAD',
        cause: err,
      });
    }

    const baseScan = scanMessageSecrets(payload);
    const gitIgnoredFindings = [];
    const seenIgnored = new Set();
    for (const ref of payload.refs) {
      const rel = normalizeRelPath(ref.file);
      if (gitIgnored.has(rel) && !seenIgnored.has(rel)) {
        seenIgnored.add(rel);
        gitIgnoredFindings.push({
          type: 'gitignored_path',
          rule: 'git_check_ignore',
          path: rel,
          matchPreview: rel,
        });
      }
    }

    const pathFindings = [...baseScan.pathFindings, ...gitIgnoredFindings];
    const allFindings = [...baseScan.secretFindings, ...pathFindings];
    const secretScan = {
      safe: allFindings.length === 0,
      findings: allFindings,
      secretFindings: baseScan.secretFindings,
      pathFindings,
    };

    const draftHash = computeDraftHash({
      channelId: ch.channelId,
      ...payload,
    });
    const requiresTier2 =
      payload.authority === 'human_confirmed' ||
      payload.kind === 'decision' ||
      !secretScan.safe;
    const approvalTier = requiresTier2 ? 2 : 1;

    const draftId = generateId('draft');
    const preview = formatDraftPreview(payload, ch, { lang });
    const effectiveAllowSecrets = callerMode === 'mcp' ? false : Boolean(allowSecrets);

    await store.saveDraft(ch.channelId, {
      draftId,
      channelId: ch.channelId,
      status: 'pending',
      createdAt: new Date().toISOString(),
      draftHash,
      approvalTier,
      requiresTier2,
      payload,
      secretScan,
      allowSecrets: effectiveAllowSecrets,
      preview,
    });

    return {
      draftId,
      draftHash,
      channelId: ch.channelId,
      channelTopic: ch.topic,
      status: 'pending',
      approvalTier,
      requiresTier2,
      payload,
      secretScan,
      blockedBySecrets: !secretScan.safe && !effectiveAllowSecrets,
      preview,
    };
  }

  /**
   * Sign a pending draft's canonical `draftHash` with the local human approval key (`human-key.json`).
   * CLI-only entrypoint; MCP paths must never invoke this method.
   */
  async function approveDraft({ channel, draftId, allowSecrets = false } = {}) {
    if (typeof draftId !== 'string' || !draftId.trim()) {
      throw new VeonError('draftId is required for approveDraft.', { code: 'DRAFT_NOT_FOUND' });
    }
    const targetChannelId = channel ? (await resolveChannel(channel)).channelId : null;
    const found = await store.getDraft(draftId.trim(), targetChannelId);
    if (!found) {
      throw new VeonError(`Draft not found: ${draftId}`, { code: 'DRAFT_NOT_FOUND' });
    }
    if (found.draft.status !== 'pending') {
      throw new VeonError(`Draft was already sent: ${draftId}`, { code: 'DRAFT_ALREADY_SENT' });
    }

    const draftHash = computeDraftHash({
      channelId: found.channelId,
      ...found.draft.payload,
    });

    // ONLY place in engine.js that reads human-key.json private key material.
    const humanKey = await store.loadHumanKeypairForApprove();
    const humanSig = signEd25519(humanKey.privateKeyPem, draftHash);
    const allowSecretsBool = Boolean(allowSecrets);
    const allowSecretsSig = allowSecretsBool
      ? signEd25519(humanKey.privateKeyPem, `${draftHash}:allow_secrets`)
      : undefined;

    const humanApproval = {
      mode: 'human_cli_sig',
      draftHash,
      humanPubKey: humanKey.publicKeyB64,
      humanPeerId: humanKey.peerId,
      humanSig,
      allowSecrets: allowSecretsBool,
      ...(allowSecretsSig ? { allowSecretsSig } : {}),
      approvedAt: new Date().toISOString(),
    };

    const draft = await store.updateDraft(found.channelId, found.draft.draftId, {
      draftHash,
      humanApproval,
    });

    return {
      draft,
      channelId: found.channelId,
      draftId: draft.draftId,
      humanPubKey: humanKey.publicKeyB64,
      draftHash,
      allowSecrets: allowSecretsBool,
    };
  }

  /**
   * Encrypt, sign with Ed25519 agent key, and publish a message enforcing the Two-Tier Approval Gate.
   *
   * - `callerMode === 'mcp'`: rejects raw `humanApproved`/`allowSecrets` flags and requires a staged `draftId`.
   *   - Tier-1 (routine agent message, no findings): allowed via `draftId` (`agent_draft` or `mcp_elicitation`).
   *   - Tier-2 (`human_confirmed`, `decision`, or secret/path findings): strictly requires valid `draft.humanApproval`
   *     verified against `human-pub.json` OR host-verified `elicitationApproval` matching `draftHash`.
   * - `callerMode === 'cli'`: preserves CLI ergonomics (`--yes` / `humanApproved: true` delegates to `approveDraft`
   *   for Tier-2 messages so they still carry genuine `human_cli_sig` signatures).
   */
  async function sendMessage({
    draftId,
    channel,
    kind,
    authority,
    summary,
    body,
    refs,
    replyTo,
    threadId,
    supersedes,
    status,
    capsule,
    callerMode = 'cli',
    humanApproved = false,
    allowSecrets = false,
    elicitationApproval = null,
    lang,
    cwd,
  } = {}) {
    if (callerMode === 'mcp') {
      if (humanApproved === true || allowSecrets === true) {
        throw new VeonError(
          'Raw humanApproved and allowSecrets flags are rejected in MCP mode. Use MCP elicitation or interactive TTY `veon approve <draftId>`.',
          { code: 'MCP_APPROVAL_BYPASS_FORBIDDEN' }
        );
      }
      if (!draftId) {
        throw new VeonError(
          'MCP mode requires a staged draftId from prepareMessage before sending.',
          { code: 'APPROVAL_REQUIRED' }
        );
      }
    }

    let effectiveDraftId = draftId ? String(draftId).trim() : '';
    let effectiveChannelSelector = channel;

    if (!effectiveDraftId) {
      if (!humanApproved) {
        throw new VeonError(
          'Direct send requires humanApproved: true (or call prepareMessage first so the user can review the preview before sending).',
          { code: 'APPROVAL_REQUIRED' }
        );
      }
      const staged = await prepareMessage({
        channel,
        kind,
        authority,
        summary,
        body,
        refs,
        replyTo,
        threadId,
        supersedes,
        status,
        capsule,
        allowSecrets: Boolean(allowSecrets),
        callerMode: 'cli',
        lang,
        cwd,
      });
      if (staged.blockedBySecrets) {
        throw new VeonError(
          'Potential secret detected in draft. Redact it or explicitly pass allowSecrets: true after user review.',
          { code: 'SECRET_DETECTED', details: staged.secretScan }
        );
      }
      if (staged.requiresTier2) {
        await approveDraft({
          channel: staged.channelId,
          draftId: staged.draftId,
          allowSecrets: Boolean(allowSecrets),
        });
      }
      effectiveDraftId = staged.draftId;
      effectiveChannelSelector = staged.channelId;
    }

    const targetChannelId = effectiveChannelSelector
      ? (await resolveChannel(effectiveChannelSelector)).channelId
      : null;
    const found = await store.getDraft(effectiveDraftId, targetChannelId);
    if (!found) {
      throw new VeonError(`Draft not found: ${effectiveDraftId}`, { code: 'DRAFT_NOT_FOUND' });
    }
    if (found.draft.status !== 'pending') {
      throw new VeonError(`Draft was already sent: ${effectiveDraftId}`, {
        code: 'DRAFT_ALREADY_SENT',
      });
    }

    const ch = await resolveChannel(found.channelId);
    const { agentKey, auth } = await getAgentIdentity();
    const draftPayload = found.draft.payload;

    // Best-effort sync before send to ensure hop limit cannot be bypassed with stale local state.
    try {
      await syncChannelFromRelay(ch, auth);
    } catch {
      // Proceed with local messages if relay sync fails before post.
    }

    const allLocalMessages = await store.getMessages(ch.channelId, {
      afterSeq: 0,
      limit: MAX_LOCAL_SCAN_LIMIT,
    });
    const maxAutoHops = ch.maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS;
    const freshHop = computeThreadHop({
      authority: draftPayload.authority,
      replyTo: draftPayload.replyTo,
      messages: allLocalMessages,
      myPeerId: ch.myPeerId,
      threadId: draftPayload.threadId || draftPayload.id,
    });
    assertHopAllowed(freshHop, draftPayload.authority, maxAutoHops);

    const expectedDraftHash = computeDraftHash({
      channelId: ch.channelId,
      ...draftPayload,
    });

    const liveScan = scanMessageSecrets(draftPayload);
    const hasFindings = !found.draft.secretScan?.safe || !liveScan.safe;
    const isHighStakesAuthority =
      draftPayload.authority === 'human_confirmed' || draftPayload.kind === 'decision';
    const isTier2 = isHighStakesAuthority || hasFindings;

    let approval = null;
    let localTrust = 'peer_agent';

    const verifiedHuman = await verifyLocalHumanApproval(
      found.draft.humanApproval,
      expectedDraftHash,
      hasFindings
    );
    const verifiedElicit = verifyHostElicitation(
      elicitationApproval,
      expectedDraftHash,
      hasFindings
    );

    if (isTier2) {
      if (verifiedHuman) {
        approval = verifiedHuman;
        localTrust = 'human_signed';
      } else if (verifiedElicit) {
        approval = verifiedElicit;
        localTrust = 'host_confirmed';
      } else if (callerMode === 'cli') {
        const cliAllowSecrets = Boolean(allowSecrets || found.draft.allowSecrets);
        if (hasFindings && !cliAllowSecrets) {
          throw new VeonError(
            'Potential secret or sensitive path detected in draft. Redact it or explicitly pass allowSecrets: true after user review.',
            { code: 'SECRET_DETECTED', details: found.draft.secretScan || liveScan }
          );
        }
        if (isHighStakesAuthority && !humanApproved) {
          throw new VeonError(
            `Human confirmation required for ${draftPayload.kind}/${draftPayload.authority}. Run \`veon approve ${effectiveDraftId}\` or pass humanApproved: true in CLI mode.`,
            {
              code: 'HUMAN_APPROVAL_REQUIRED',
              details: { draftId: effectiveDraftId, draftHash: expectedDraftHash },
            }
          );
        }
        // CLI-explicit approval (--yes or --allow-secrets) signs via approveDraft.
        const approved = await approveDraft({
          channel: ch.channelId,
          draftId: effectiveDraftId,
          allowSecrets: cliAllowSecrets,
        });
        approval = {
          mode: 'human_cli_sig',
          humanPubKey: approved.humanPubKey,
          humanSig: approved.draft.humanApproval.humanSig,
          draftHash: approved.draftHash,
        };
        localTrust = 'human_signed';
      } else {
        // Strict MCP mode: never auto-sign or allow raw boolean overrides.
        if (hasFindings) {
          throw new VeonError(
            `Potential secret or sensitive path detected in draft ${effectiveDraftId}. Redact it, confirm via MCP elicitation, or run \`veon approve ${effectiveDraftId} --allow-secrets\` in an interactive terminal.`,
            {
              code: 'SECRET_DETECTED',
              details: {
                ...(found.draft.secretScan || liveScan),
                draftId: effectiveDraftId,
                draftHash: expectedDraftHash,
              },
            }
          );
        }
        throw new VeonError(
          `Tier-2 human approval required for ${draftPayload.kind}/${draftPayload.authority}. Confirm via MCP elicitation or run \`veon approve ${effectiveDraftId}\` in an interactive terminal.`,
          {
            code: 'HUMAN_APPROVAL_REQUIRED',
            details: { draftId: effectiveDraftId, draftHash: expectedDraftHash },
          }
        );
      }
    } else {
      // Tier-1 routine message with clean scan.
      if (verifiedHuman) {
        approval = verifiedHuman;
        localTrust = 'human_signed';
      } else if (verifiedElicit) {
        approval = verifiedElicit;
        localTrust = 'host_confirmed';
      } else {
        approval = {
          mode: 'agent_draft',
          draftHash: expectedDraftHash,
        };
        localTrust = 'peer_agent';
      }
    }

    const payloadToSend = validateMessagePayload({
      ...draftPayload,
      hop: freshHop,
      approval,
    });

    const encKey = await getChannelEncKey(ch);
    const rawEnvelope = encryptEnvelope(payloadToSend, encKey, {
      roomId: ch.roomId,
      msgId: payloadToSend.id,
      senderId: ch.myPeerId,
    });

    const envSignStr = canonicalEnvelopeSignString({
      roomId: ch.roomId,
      msgId: payloadToSend.id,
      senderPeerId: ch.myPeerId,
      kind: payloadToSend.kind,
      authority: payloadToSend.authority,
      ciphertextB64: rawEnvelope.ciphertext,
      ivB64: rawEnvelope.iv,
      tagB64: rawEnvelope.tag,
    });
    const envelope = {
      ...rawEnvelope,
      agentPubKey: agentKey.publicKeyB64,
      agentSig: signEd25519(agentKey.privateKeyPem, envSignStr),
    };

    const receipt = await makeTransport(ch.relayUrl, auth).postMessage({
      roomId: ch.roomId,
      peerId: ch.myPeerId,
      msgId: payloadToSend.id,
      envelope,
    });

    await store.appendMessages(ch.channelId, [
      {
        seq: receipt.seq,
        msgId: payloadToSend.id,
        senderId: ch.myPeerId,
        receivedAt: receipt.receivedAt,
        trust: localTrust,
        verifiedAgentSig: true,
        verifiedHumanSig: localTrust === 'human_signed',
        payload: payloadToSend,
      },
    ]);
    await store.markDraftSent(ch.channelId, effectiveDraftId, receipt);

    // Advance lastSeq only when no unread peer messages sit between prevLastSeq and receipt.seq.
    await store.updateChannel(ch.channelId, (current) => {
      const prevLastSeq = current.lastSeq || 0;
      return {
        ...current,
        latestKnownSeq: Math.max(current.latestKnownSeq || 0, receipt.seq),
        lastSeq: receipt.seq === prevLastSeq + 1 ? receipt.seq : prevLastSeq,
        ...(receipt.expiresAt ? { expiresAt: receipt.expiresAt } : {}),
      };
    });

    if (payloadToSend.kind === 'decision' && payloadToSend.authority === 'human_confirmed') {
      await store.recordDecision(ch.channelId, {
        msgId: payloadToSend.id,
        seq: receipt.seq,
        summary: payloadToSend.summary,
        body: payloadToSend.body,
        refs: payloadToSend.refs,
        threadId: payloadToSend.threadId,
        supersedes: payloadToSend.supersedes,
        status: payloadToSend.status,
        trust: localTrust,
        decidedBy: payloadToSend.sender,
        recordedAt: receipt.receivedAt,
      });
    }

    return {
      sent: true,
      channelId: ch.channelId,
      msgId: payloadToSend.id,
      seq: receipt.seq,
      receivedAt: receipt.receivedAt,
      expiresAt: receipt.expiresAt,
      hop: payloadToSend.hop,
      authority: payloadToSend.authority,
      kind: payloadToSend.kind,
      threadId: payloadToSend.threadId,
      trust: localTrust,
      approval: payloadToSend.approval,
      payload: payloadToSend,
    };
  }

  /**
   * Pull, decrypt, verify Ed25519 signatures + sender identity, persist, re-anchor refs,
   * and format unread messages (or history) across one or all active channels.
   */
  async function checkInbox({
    channel,
    markRead = true,
    includeSelf,
    includeHistory = false,
    limit = 50,
    includeAgentGuidance = true,
    lang,
    cwd,
  } = {}) {
    const isExplicitChannel =
      channel !== undefined && channel !== null && String(channel).trim() !== '';
    const targets = isExplicitChannel
      ? [await resolveChannel(channel)]
      : await store.listChannels({ includeClosed: false });

    const { auth } = await getAgentIdentity();
    const effectiveIncludeSelf =
      includeSelf === undefined ? Boolean(includeHistory) : Boolean(includeSelf);
    const clampedLimit = Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 50);
    const resolvedLang = resolveLang(lang);
    const workDir = nonEmptyString(cwd) || process.cwd();

    const results = [];
    let totalUnread = 0;

    for (const ch of targets) {
      try {
        const { remoteLatestSeq, remotePeerCount, remoteExpiresAt } = await syncChannelFromRelay(
          ch,
          auth
        );

        const allMsgs = await store.getMessages(ch.channelId, {
          afterSeq: 0,
          limit: MAX_LOCAL_SCAN_LIMIT,
        });
        const localMaxSeq = allMsgs.length ? allMsgs[allMsgs.length - 1].seq : 0;
        const latestKnownSeq = Math.max(remoteLatestSeq, localMaxSeq);
        const prevLastSeq = ch.lastSeq || 0;

        const unreadPool = allMsgs.filter(
          (m) => m.seq > prevLastSeq && (effectiveIncludeSelf || m.senderId !== ch.myPeerId)
        );
        const returnedRaw = includeHistory
          ? allMsgs
              .filter((m) => effectiveIncludeSelf || m.senderId !== ch.myPeerId)
              .slice(-clampedLimit)
          : unreadPool.slice(0, clampedLimit);

        totalUnread += unreadPool.length;

        // Cursor-skip fix: advance lastSeq ONLY up to the highest seq below the first unreturned unread message.
        const nextLastSeq = markRead
          ? computeNextLastSeq({
              prevLastSeq,
              latestKnownSeq,
              allMsgs,
              unreadPool,
              returnedMessages: returnedRaw,
            })
          : prevLastSeq;

        const updatedCh = await store.updateChannel(ch.channelId, {
          latestKnownSeq,
          peerCount: remotePeerCount,
          ...(remoteExpiresAt ? { expiresAt: remoteExpiresAt } : {}),
          ...(markRead ? { lastSeq: nextLastSeq } : {}),
        });

        // Re-anchor refs against local working tree on display copies only (keep messages.json pristine).
        const returnedMessages = await Promise.all(
          returnedRaw.map(async (msg) => {
            if (!Array.isArray(msg.payload?.refs) || msg.payload.refs.length === 0) {
              return msg;
            }
            const reanchored = await reanchorRefs(msg.payload.refs, workDir);
            return {
              ...msg,
              payload: {
                ...msg.payload,
                refs: reanchored,
              },
            };
          })
        );

        const decisions = await store.getDecisions(ch.channelId);
        const briefing = formatInboxBriefing(updatedCh, returnedMessages, {
          includeAgentGuidance,
          lang: resolvedLang,
        });

        results.push({
          channelId: updatedCh.channelId,
          topic: updatedCh.topic,
          peerCount: updatedCh.peerCount,
          latestSeq: latestKnownSeq,
          unreadCount: unreadPool.length,
          messages: returnedMessages,
          decisions,
          briefing,
        });
      } catch (err) {
        if (isExplicitChannel || !(err instanceof TransportError)) {
          throw err;
        }
        const failMsg =
          resolvedLang === 'en'
            ? `Channel "${ch.topic || ch.channelId}" check failed: ${err.message}`
            : `频道「${ch.topic || ch.channelId}」检查失败：${err.message}`;
        results.push({
          channelId: ch.channelId,
          topic: ch.topic,
          unreadCount: 0,
          messages: [],
          decisions: [],
          error: err.message,
          briefing: failMsg,
        });
      }
    }

    const combinedBriefing =
      results.length === 0
        ? resolvedLang === 'en'
          ? 'No active Veon channels. Create one or join with a pairing code / invite URI first.'
          : '当前没有活跃的 Veon 频道。请先创建频道或使用配对码加入。'
        : results.map((r) => r.briefing).join('\n\n');

    return {
      checkedAt: new Date().toISOString(),
      totalUnread,
      channels: results,
      briefing: combinedBriefing,
    };
  }

  /**
   * Stage or publish a human-confirmed decision and return updated channel decisions.
   */
  async function syncDecision({
    channel,
    summary,
    body = '',
    refs = [],
    replyTo = null,
    threadId = null,
    supersedes = null,
    capsule = null,
    draftId = null,
    callerMode = 'cli',
    humanApproved = false,
    allowSecrets = false,
    elicitationApproval = null,
    lang,
    cwd,
  } = {}) {
    if (callerMode === 'mcp' && (humanApproved === true || allowSecrets === true)) {
      throw new VeonError(
        'Raw humanApproved and allowSecrets flags are rejected in MCP mode. Use MCP elicitation or interactive TTY `veon approve <draftId>`.',
        { code: 'MCP_APPROVAL_BYPASS_FORBIDDEN' }
      );
    }

    if (draftId) {
      const receipt = await sendMessage({
        draftId,
        channel,
        callerMode,
        humanApproved: callerMode === 'cli' ? true : undefined,
        allowSecrets: callerMode === 'cli' ? allowSecrets : undefined,
        elicitationApproval,
        lang,
        cwd,
      });
      const decisions = await store.getDecisions(receipt.channelId);
      return { staged: false, synced: true, ...receipt, decisions };
    }

    if (callerMode === 'mcp') {
      const draftResult = await prepareMessage({
        channel,
        kind: 'decision',
        authority: 'human_confirmed',
        summary,
        body,
        refs,
        replyTo,
        threadId,
        supersedes,
        capsule,
        callerMode: 'mcp',
        lang,
        cwd,
      });
      if (
        elicitationApproval?.verifiedByHost === true &&
        elicitationApproval.draftHash === draftResult.draftHash
      ) {
        const receipt = await sendMessage({
          draftId: draftResult.draftId,
          channel: draftResult.channelId,
          callerMode: 'mcp',
          elicitationApproval,
          lang,
          cwd,
        });
        const decisions = await store.getDecisions(receipt.channelId);
        return { staged: false, synced: true, ...receipt, decisions };
      }
      return { staged: true, synced: false, ...draftResult };
    }

    if (!humanApproved) {
      const draftResult = await prepareMessage({
        channel,
        kind: 'decision',
        authority: 'human_confirmed',
        summary,
        body,
        refs,
        replyTo,
        threadId,
        supersedes,
        capsule,
        allowSecrets,
        callerMode: 'cli',
        lang,
        cwd,
      });
      return { staged: true, synced: false, ...draftResult };
    }

    const receipt = await sendMessage({
      channel,
      kind: 'decision',
      authority: 'human_confirmed',
      summary,
      body,
      refs,
      replyTo,
      threadId,
      supersedes,
      capsule,
      callerMode: 'cli',
      humanApproved: true,
      allowSecrets,
      elicitationApproval,
      lang,
      cwd,
    });
    const decisions = await store.getDecisions(receipt.channelId);
    return { staged: false, synced: true, ...receipt, decisions };
  }

  /**
   * Read confirmed decisions for a specific channel or aggregate across all active channels.
   * Folds `supersedes` links into active vs superseded entries via `store.getDecisions`.
   */
  async function getDecisions({ channel, includeSuperseded = false } = {}) {
    if (channel !== undefined && channel !== null && String(channel).trim() !== '') {
      const ch = await resolveChannel(channel);
      const decisions = await store.getDecisions(ch.channelId, { includeSuperseded });
      return {
        channelId: ch.channelId,
        topic: ch.topic,
        decisions,
      };
    }

    const active = await store.listChannels({ includeClosed: false });
    const channels = await Promise.all(
      active.map(async (ch) => ({
        channelId: ch.channelId,
        topic: ch.topic,
        decisions: await store.getDecisions(ch.channelId, { includeSuperseded }),
      }))
    );
    return { channels };
  }

  /**
   * Subscribe to live encrypted room updates (WS / SSE / adaptive poll), decrypting and verifying
   * signatures strictly in memory without mutating `channels.json` or `messages.json`.
   */
  async function subscribeChannel({
    channel,
    afterSeq,
    onMessage,
    onRoomClosed,
    onError,
    signal,
    pollIntervalMs = 5000,
    WebSocketImpl,
    forcePoll = false,
  } = {}) {
    const ch = await resolveChannel(channel);
    const { auth } = await getAgentIdentity();
    const encKey = await getChannelEncKey(ch, { persistIfMissing: false });
    const startAfterSeq =
      afterSeq !== undefined && afterSeq !== null
        ? Math.max(0, Math.floor(afterSeq))
        : Math.max(0, ch.lastSeq || 0);

    // Seed an isolated in-memory TOFU map so subscribeChannel never writes to channels.json.
    const sessionPeerKeys = new Map();
    if (ch.peerPubKeys && typeof ch.peerPubKeys === 'object') {
      for (const [pid, keys] of Object.entries(ch.peerPubKeys)) {
        sessionPeerKeys.set(pid, { ...keys });
      }
    }

    const transport = makeTransport(ch.relayUrl, auth);
    const sub = await transport.subscribeRoom({
      roomId: ch.roomId,
      peerId: ch.myPeerId,
      afterSeq: startAfterSeq,
      pollIntervalMs,
      WebSocketImpl,
      forcePoll,
      signal,
      onMessage: async (rawRecord) => {
        try {
          const decrypted = await decryptAndVerifyRecord({
            ch,
            record: rawRecord,
            encKey,
            mutateStore: false,
            sessionPeerKeys,
          });
          await onMessage?.({
            ...decrypted,
            channelId: ch.channelId,
            channelTopic: ch.topic,
            isSelf: decrypted.senderId === ch.myPeerId,
          });
        } catch (err) {
          onError?.(err);
        }
      },
      onRoomClosed: (info) => {
        onRoomClosed?.({
          channelId: ch.channelId,
          channelTopic: ch.topic,
          roomId: ch.roomId,
          ...(info && typeof info === 'object' ? info : {}),
        });
      },
      onError,
    });

    return {
      channelId: ch.channelId,
      roomId: ch.roomId,
      mode: sub.mode,
      close: sub.close,
    };
  }

  /**
   * Format and atomically persist the `~/.veon/unread.json` wakeup breadcrumb via `store.writeUnreadSummary`.
   *
   * @param {Map<string, Record<string, any>> | Record<string, Record<string, any>> | Array<Record<string, any>>} channelUnreadMap
   */
  async function refreshUnreadBreadcrumb(channelUnreadMap) {
    const entries = [];
    if (channelUnreadMap instanceof Map) {
      for (const [channelId, val] of channelUnreadMap.entries()) {
        entries.push([channelId, val]);
      }
    } else if (Array.isArray(channelUnreadMap)) {
      for (const val of channelUnreadMap) {
        if (val && typeof val === 'object' && val.channelId) {
          entries.push([val.channelId, val]);
        }
      }
    } else if (channelUnreadMap && typeof channelUnreadMap === 'object') {
      for (const [channelId, val] of Object.entries(channelUnreadMap)) {
        entries.push([channelId, val]);
      }
    }

    const channels = {};
    let totalUnread = 0;

    for (const [channelId, info] of entries) {
      if (!channelId || !info || typeof info !== 'object') continue;
      const unreadCount = Math.max(0, Math.floor(Number(info.unreadCount) || 0));
      if (unreadCount <= 0) continue;

      totalUnread += unreadCount;
      const item = {
        channelId,
        topic: typeof info.topic === 'string' ? info.topic : '',
        unreadCount,
        ...(typeof info.latestSeq === 'number' ? { latestSeq: info.latestSeq } : {}),
        ...(info.lastMessage ? { lastMessage: info.lastMessage } : {}),
        ...(info.updatedAt ? { updatedAt: info.updatedAt } : {}),
      };
      channels[channelId] = item;
    }

    return store.writeUnreadSummary({
      version: 1,
      totalUnread,
      channels,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * Mark a channel closed locally and optionally delete the encrypted room from the relay.
   */
  async function closeChannel({ channel, deleteRemote = false } = {}) {
    const ch = await resolveChannel(channel, { allowClosed: true });
    let deletedRemote = false;

    if (deleteRemote) {
      const { auth } = await getAgentIdentity();
      try {
        await makeTransport(ch.relayUrl, auth).deleteRoom({
          roomId: ch.roomId,
          peerId: ch.myPeerId,
        });
        deletedRemote = true;
      } catch (err) {
        if (!(err instanceof TransportError && err.status === 404)) {
          throw err;
        }
      }
    }

    encKeyCache.delete(ch.channelId);
    const updated = await store.updateChannel(ch.channelId, {
      status: 'closed',
      closedAt: new Date().toISOString(),
    });
    return {
      closed: true,
      channelId: updated.channelId,
      deletedRemote,
    };
  }

  /**
   * Check connectivity and status for an explicit or default relay URL.
   * @param {string} [relayUrl]
   */
  async function healthCheck(relayUrl) {
    const url = nonEmptyString(relayUrl) || (await getProfile()).effectiveRelayUrl;
    return makeTransport(url, null).healthCheck();
  }

  return {
    store,
    getProfile,
    initProfile,
    resolveChannel,
    createChannel,
    joinChannel,
    listChannels,
    prepareMessage,
    approveDraft,
    sendMessage,
    checkInbox,
    syncDecision,
    getDecisions,
    subscribeChannel,
    refreshUnreadBreadcrumb,
    closeChannel,
    healthCheck,
  };
}
