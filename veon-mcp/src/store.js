import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateEd25519Keypair } from './crypto.js';
import { DEFAULT_RELAY_URL } from './protocol.js';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;
const PROFILE_ALLOWED_FIELDS = ['humanName', 'agentName', 'defaultRelayUrl', 'peerId'];
const MAX_DRAFTS_PER_CHANNEL = 100;

/**
 * Resolve the Veon home directory.
 * Priority: overrideHome -> process.env.VEON_HOME -> ~/.veon.
 *
 * @param {string} [overrideHome]
 * @returns {string} Absolute path to the Veon state directory.
 */
export function resolveVeonHome(overrideHome) {
  const candidate =
    (overrideHome && String(overrideHome).trim()) ||
    (process.env.VEON_HOME && process.env.VEON_HOME.trim()) ||
    path.join(os.homedir(), '.veon');
  return path.resolve(candidate);
}

/**
 * Validate that an identifier is safe to use as a single path segment.
 *
 * @param {string} id
 * @param {string} [label='channelId']
 * @returns {string}
 */
function assertSafeId(id, label = 'channelId') {
  if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid ${label}: must match /^[a-zA-Z0-9_-]+$/`);
  }
  return id;
}

function safeOsUsername() {
  try {
    return os.userInfo().username || '';
  } catch {
    return '';
  }
}

async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
}

async function readJson(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return fallback;
    }
    throw err;
  }
}

async function writeJsonAtomic(filePath, value) {
  await ensureDir(path.dirname(filePath));
  const suffix = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.tmp.${process.pid}.${suffix}`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  await fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function writeJsonCreateOnly(filePath, value) {
  await ensureDir(path.dirname(filePath));
  const suffix = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.tmp.${process.pid}.${suffix}`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  await fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    await fs.link(tmpPath, filePath);
    await fs.unlink(tmpPath).catch(() => {});
    return true;
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    if (err && err.code === 'EEXIST') {
      return false;
    }
    // Fallback for filesystems that disallow hard links.
    try {
      await fs.writeFile(filePath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return true;
    } catch (wxErr) {
      if (wxErr && wxErr.code === 'EEXIST') return false;
      throw wxErr;
    }
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isValidKeypairRecord(rec) {
  return (
    rec &&
    typeof rec === 'object' &&
    typeof rec.publicKeyB64 === 'string' &&
    rec.publicKeyB64.length > 0 &&
    typeof rec.privateKeyPem === 'string' &&
    rec.privateKeyPem.length > 0 &&
    typeof rec.peerId === 'string' &&
    rec.peerId.length > 0
  );
}

function normalizeChannelRecord(rec) {
  if (!rec || typeof rec !== 'object') return rec;
  const inviteVersion = rec.inviteVersion === 2 ? 2 : 1;
  const kdfVersion =
    rec.kdfVersion !== undefined
      ? rec.kdfVersion
      : inviteVersion === 2
        ? null
        : 1;
  const peerPubKeys =
    rec.peerPubKeys && typeof rec.peerPubKeys === 'object' && !Array.isArray(rec.peerPubKeys)
      ? rec.peerPubKeys
      : {};

  return {
    ...rec,
    inviteVersion,
    kdfVersion,
    peerPubKeys,
  };
}

function compareDescByUpdatedAt(a, b) {
  const ta = Date.parse(a?.updatedAt || '') || 0;
  const tb = Date.parse(b?.updatedAt || '') || 0;
  if (tb !== ta) return tb - ta;
  return String(b?.updatedAt || '').localeCompare(String(a?.updatedAt || ''));
}

function compareAscBySeq(a, b) {
  const sa = typeof a?.seq === 'number' ? a.seq : Number.POSITIVE_INFINITY;
  const sb = typeof b?.seq === 'number' ? b.seq : Number.POSITIVE_INFINITY;
  if (sa !== sb) return sa - sb;
  return 0;
}

function compareDecisions(a, b) {
  const seqDiff = compareAscBySeq(a, b);
  if (seqDiff !== 0) return seqDiff;
  const ta = Date.parse(a?.recordedAt || '') || 0;
  const tb = Date.parse(b?.recordedAt || '') || 0;
  if (ta !== tb) return ta - tb;
  return String(a?.recordedAt || '').localeCompare(String(b?.recordedAt || ''));
}

function pickPreferredChannel(matches) {
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  const active = matches.filter((c) => c.status !== 'closed');
  const pool = active.length > 0 ? active : matches;
  return [...pool].sort(compareDescByUpdatedAt)[0];
}

/**
 * Create a local JSON-backed Veon state store.
 *
 * @param {string} [overrideHome]
 */
export function createStore(overrideHome) {
  const homeDir = resolveVeonHome(overrideHome);
  const profilePath = path.join(homeDir, 'profile.json');
  const channelsIndexPath = path.join(homeDir, 'channels.json');
  const agentKeyPath = path.join(homeDir, 'agent-key.json');
  const humanKeyPath = path.join(homeDir, 'human-key.json');
  const humanPubPath = path.join(homeDir, 'human-pub.json');
  const unreadPath = path.join(homeDir, 'unread.json');
  const watcherLockPath = path.join(homeDir, 'watcher.lock');

  const getChannelDir = (channelId) => path.join(homeDir, 'channels', assertSafeId(channelId));
  const getMessagesPath = (channelId) => path.join(getChannelDir(channelId), 'messages.json');
  const getDraftsPath = (channelId) => path.join(getChannelDir(channelId), 'drafts.json');
  const getDecisionsPath = (channelId) => path.join(getChannelDir(channelId), 'decisions.json');

  async function readChannelsMap() {
    const data = await readJson(channelsIndexPath, { channels: {} });
    if (data && typeof data.channels === 'object' && data.channels !== null && !Array.isArray(data.channels)) {
      const normalized = {};
      for (const [id, rec] of Object.entries(data.channels)) {
        if (rec && typeof rec === 'object') {
          normalized[id] = normalizeChannelRecord(rec);
        }
      }
      return normalized;
    }
    return {};
  }

  async function writeChannelsMap(channels) {
    await writeJsonAtomic(channelsIndexPath, { channels });
  }

  async function readArrayFile(filePath) {
    const data = await readJson(filePath, []);
    return Array.isArray(data) ? data : [];
  }

  async function ensureKeypairAt(keyPath, pubPath = null) {
    const existing = await readJson(keyPath, null);
    if (isValidKeypairRecord(existing)) {
      if (pubPath) {
        const existingPub = await readJson(pubPath, null);
        if (!existingPub || existingPub.publicKeyB64 !== existing.publicKeyB64) {
          await writeJsonAtomic(pubPath, {
            version: existing.version ?? 1,
            alg: existing.alg || 'ed25519',
            peerId: existing.peerId,
            publicKeyB64: existing.publicKeyB64,
            createdAt: existing.createdAt || new Date().toISOString(),
          });
        }
      }
      return existing;
    }

    const generated = generateEd25519Keypair();
    const createdAt = new Date().toISOString();
    const record = {
      version: 1,
      alg: 'ed25519',
      peerId: generated.peerId,
      publicKeyB64: generated.publicKeyB64,
      privateKeyPem: generated.privateKeyPem,
      createdAt,
    };

    const created = await writeJsonCreateOnly(keyPath, record);
    const finalRecord = created ? record : await readJson(keyPath, record);
    if (pubPath) {
      await writeJsonAtomic(pubPath, {
        version: finalRecord.version ?? 1,
        alg: finalRecord.alg || 'ed25519',
        peerId: finalRecord.peerId,
        publicKeyB64: finalRecord.publicKeyB64,
        createdAt: finalRecord.createdAt || createdAt,
      });
    }
    return finalRecord;
  }

  return {
    /**
     * Return the resolved absolute Veon home directory.
     * @returns {string}
     */
    getHomeDir() {
      return homeDir;
    },

    /**
     * Load or generate the local Ed25519 agent keypair (`~/.veon/agent-key.json`, `0600`).
     * @returns {Promise<{ version: number, alg: string, peerId: string, publicKeyB64: string, privateKeyPem: string, createdAt: string }>}
     */
    async ensureAgentKeypair() {
      return ensureKeypairAt(agentKeyPath);
    },

    /**
     * Load or generate the local Ed25519 human approval keypair (`~/.veon/human-key.json`, `0600`),
     * mirroring public metadata into `~/.veon/human-pub.json` so MCP verification never opens private key material.
     * @returns {Promise<{ version: number, alg: string, peerId: string, publicKeyB64: string, privateKeyPem: string, createdAt: string }>}
     */
    async ensureHumanKeypair() {
      return ensureKeypairAt(humanKeyPath, humanPubPath);
    },

    /**
     * Explicit CLI-only entrypoint for loading the human approval keypair inside `veon approve`.
     * MCP paths must NEVER call this method; call `readHumanPublicKey()` instead.
     * @returns {Promise<{ version: number, alg: string, peerId: string, publicKeyB64: string, privateKeyPem: string, createdAt: string }>}
     */
    async loadHumanKeypairForApprove() {
      return ensureKeypairAt(humanKeyPath, humanPubPath);
    },

    /**
     * Read ONLY the human public key (`~/.veon/human-pub.json`) without ever touching `human-key.json`.
     * Returns `null` if no human key has been initialized yet.
     * @returns {Promise<{ version: number, alg: string, peerId: string, publicKeyB64: string, createdAt: string } | null>}
     */
    async readHumanPublicKey() {
      const pub = await readJson(humanPubPath, null);
      if (pub && typeof pub === 'object' && typeof pub.publicKeyB64 === 'string' && pub.publicKeyB64) {
        return {
          version: pub.version ?? 1,
          alg: pub.alg || 'ed25519',
          peerId: pub.peerId,
          publicKeyB64: pub.publicKeyB64,
          createdAt: pub.createdAt,
        };
      }
      return null;
    },

    /**
     * Load the local user/agent profile, creating and persisting a default if missing.
     * Fresh profiles derive `peerId` from `ensureAgentKeypair()` for Ed25519 relay authentication.
     * @returns {Promise<object>}
     */
    async getProfile() {
      const existing = await readJson(profilePath, null);
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        return existing;
      }
      const agentKey = await this.ensureAgentKeypair();
      const nowIso = new Date().toISOString();
      const profile = {
        peerId: agentKey.peerId,
        humanName: process.env.VEON_NAME || safeOsUsername() || 'User',
        agentName: process.env.VEON_AGENT || 'Agent',
        defaultRelayUrl: process.env.VEON_RELAY_URL || DEFAULT_RELAY_URL,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await writeJsonAtomic(profilePath, profile);
      return profile;
    },

    /**
     * Merge allowed fields onto the persisted profile and return the updated object.
     * @param {object} [patch={}]
     * @returns {Promise<object>}
     */
    async updateProfile(patch = {}) {
      const current = await this.getProfile();
      const next = { ...current };
      if (patch && typeof patch === 'object') {
        for (const field of PROFILE_ALLOWED_FIELDS) {
          if (Object.hasOwn(patch, field) && patch[field] !== undefined) {
            next[field] = patch[field];
          }
        }
      }
      next.updatedAt = new Date().toISOString();
      await writeJsonAtomic(profilePath, next);
      return next;
    },

    /**
     * List stored channels sorted by updatedAt descending.
     * @param {{ includeClosed?: boolean }} [options]
     * @returns {Promise<object[]>}
     */
    async listChannels({ includeClosed = false } = {}) {
      const channels = await readChannelsMap();
      return Object.values(channels)
        .filter((c) => c && typeof c === 'object' && (includeClosed || c.status !== 'closed'))
        .sort(compareDescByUpdatedAt);
    },

    /**
     * Resolve a channel by exact id, roomId, pairingCode, inviteUri, topic, or unique id prefix (>=3 chars).
     * Prefers active channels over closed ones when ambiguous.
     *
     * @param {string} selector
     * @returns {Promise<object|null>}
     */
    async getChannel(selector) {
      if (typeof selector !== 'string') return null;
      const raw = selector.trim();
      if (!raw) return null;

      const all = Object.values(await readChannelsMap()).filter((c) => c && typeof c === 'object');
      if (all.length === 0) return null;

      // 1. Exact channelId
      const byId = all.filter((c) => c.channelId === raw);
      if (byId.length > 0) return pickPreferredChannel(byId);

      // 2. Exact roomId
      const byRoomId = all.filter((c) => typeof c.roomId === 'string' && c.roomId === raw);
      if (byRoomId.length > 0) return pickPreferredChannel(byRoomId);

      // 3. Exact inviteUri
      const byInviteUri = all.filter((c) => typeof c.inviteUri === 'string' && c.inviteUri === raw);
      if (byInviteUri.length > 0) return pickPreferredChannel(byInviteUri);

      // 4. Exact case-insensitive pairingCode (with and without hyphens)
      const lower = raw.toLowerCase();
      const stripped = lower.replace(/-/g, '');
      const byPairingCode = all.filter((c) => {
        if (typeof c.pairingCode !== 'string') return false;
        const codeLower = c.pairingCode.toLowerCase();
        if (codeLower === lower) return true;
        return stripped.length > 0 && codeLower.replace(/-/g, '') === stripped;
      });
      if (byPairingCode.length > 0) return pickPreferredChannel(byPairingCode);

      // 5. Exact case-insensitive topic
      const byTopic = all.filter((c) => typeof c.topic === 'string' && c.topic.toLowerCase() === lower);
      if (byTopic.length > 0) return pickPreferredChannel(byTopic);

      // 6. Unique prefix match on channelId (min 3 chars)
      if (raw.length >= 3) {
        const byPrefix = all.filter((c) => typeof c.channelId === 'string' && c.channelId.startsWith(raw));
        if (byPrefix.length === 1) return byPrefix[0];
        if (byPrefix.length > 1) {
          const activePrefix = byPrefix.filter((c) => c.status !== 'closed');
          if (activePrefix.length === 1) return activePrefix[0];
        }
      }

      return null;
    },

    /**
     * Create or overwrite a channel record in channels.json and ensure its data directory exists.
     * Supports v1.1 metadata (`encKeyB64`, `inviteVersion`, `inviteUri`, `kdfVersion`, `creatorPeerId`, `peerPubKeys`).
     * @param {object} channelRecord
     * @returns {Promise<object>}
     */
    async saveChannel(channelRecord) {
      if (!channelRecord || typeof channelRecord !== 'object') {
        throw new Error('channelRecord must be an object');
      }
      const channelId = assertSafeId(channelRecord.channelId);
      const channels = await readChannelsMap();
      const existing = channels[channelId];
      const nowIso = new Date().toISOString();
      const record = normalizeChannelRecord({
        ...channelRecord,
        channelId,
        createdAt: channelRecord.createdAt || existing?.createdAt || nowIso,
        updatedAt: nowIso,
      });
      await ensureDir(getChannelDir(channelId));
      channels[channelId] = record;
      await writeChannelsMap(channels);
      return record;
    },

    /**
     * Update an existing channel by merging a patch object or applying an updater function.
     * @param {string} channelId
     * @param {object | ((existing: object) => object)} patchOrFn
     * @returns {Promise<object>}
     */
    async updateChannel(channelId, patchOrFn) {
      const safeId = assertSafeId(channelId);
      const channels = await readChannelsMap();
      const existing = channels[safeId];
      if (!existing) {
        throw new Error(`Channel not found: ${safeId}`);
      }
      const nextRaw =
        typeof patchOrFn === 'function'
          ? patchOrFn({ ...existing })
          : { ...existing, ...(patchOrFn && typeof patchOrFn === 'object' ? patchOrFn : {}) };
      if (!nextRaw || typeof nextRaw !== 'object') {
        throw new Error(`Channel updater must return an object for ${safeId}`);
      }
      const updated = normalizeChannelRecord({
        ...nextRaw,
        channelId: safeId,
        createdAt: nextRaw.createdAt || existing.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      channels[safeId] = updated;
      await writeChannelsMap(channels);
      return updated;
    },

    /**
     * Pin (Trust-On-First-Use) a peer's agent and/or human public key on a channel.
     * Throws an Error with `code = 'TOFU_KEY_MISMATCH'` if a different key is already pinned.
     * @param {string} channelId
     * @param {string} peerId
     * @param {{ agentPubKey?: string, humanPubKey?: string }} keys
     * @returns {Promise<{ agentPubKey?: string, humanPubKey?: string, pinnedAt: string }>}
     */
    async pinPeerPublicKey(channelId, peerId, { agentPubKey, humanPubKey } = {}) {
      if (typeof peerId !== 'string' || !peerId.trim()) {
        throw new Error('peerId must be a non-empty string');
      }
      const pid = peerId.trim();
      let pinnedEntry = null;
      await this.updateChannel(channelId, (existing) => {
        const peerPubKeys = { ...(existing.peerPubKeys || {}) };
        const current = peerPubKeys[pid] || {};
        if (agentPubKey && current.agentPubKey && current.agentPubKey !== agentPubKey) {
          const err = new Error(`TOFU agent public key mismatch for peer ${pid}`);
          err.code = 'TOFU_KEY_MISMATCH';
          throw err;
        }
        if (humanPubKey && current.humanPubKey && current.humanPubKey !== humanPubKey) {
          const err = new Error(`TOFU human public key mismatch for peer ${pid}`);
          err.code = 'TOFU_KEY_MISMATCH';
          throw err;
        }
        pinnedEntry = {
          ...current,
          ...(agentPubKey ? { agentPubKey } : {}),
          ...(humanPubKey ? { humanPubKey } : {}),
          pinnedAt: current.pinnedAt || new Date().toISOString(),
        };
        peerPubKeys[pid] = pinnedEntry;
        return { ...existing, peerPubKeys };
      });
      return pinnedEntry;
    },

    /**
     * Delete a channel record and recursively remove its data directory.
     * @param {string} channelId
     * @returns {Promise<boolean>} True if the channel existed in channels.json.
     */
    async deleteChannel(channelId) {
      const safeId = assertSafeId(channelId);
      const channels = await readChannelsMap();
      const existed = Object.hasOwn(channels, safeId);
      if (existed) {
        delete channels[safeId];
        await writeChannelsMap(channels);
      }
      await fs.rm(getChannelDir(safeId), { recursive: true, force: true });
      return existed;
    },

    /**
     * Read the atomic unread summary written by the active RoomWatcher (`~/.veon/unread.json`).
     * @returns {Promise<{ version: number, updatedAt: string | null, totalUnread: number, channels: Record<string, any> }>}
     */
    async readUnreadSummary() {
      const data = await readJson(unreadPath, null);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        return {
          version: data.version ?? 1,
          updatedAt: data.updatedAt ?? null,
          totalUnread: typeof data.totalUnread === 'number' ? data.totalUnread : 0,
          channels: data.channels && typeof data.channels === 'object' ? data.channels : {},
          ...data,
        };
      }
      return { version: 1, updatedAt: null, totalUnread: 0, channels: {} };
    },

    /**
     * Atomically write `~/.veon/unread.json` (`0600`, temp file + rename).
     * @param {Record<string, any>} data
     * @returns {Promise<Record<string, any>>}
     */
    async writeUnreadSummary(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('unread summary must be an object');
      }
      const next = {
        version: data.version ?? 1,
        totalUnread: typeof data.totalUnread === 'number' ? data.totalUnread : 0,
        channels: data.channels && typeof data.channels === 'object' ? data.channels : {},
        ...data,
        updatedAt: data.updatedAt ?? new Date().toISOString(),
      };
      await writeJsonAtomic(unreadPath, next);
      return next;
    },

    /**
     * Acquire the single-writer RoomWatcher PID lock (`~/.veon/watcher.lock`) using exclusive creation
     * (`wx`) with automatic stale-lock recovery via `process.kill(pid, 0)`.
     * @param {{ pid?: number, meta?: Record<string, any> }} [options]
     * @returns {Promise<{ acquired: boolean, lockPath: string, pid?: number, ownerPid?: number | null }>}
     */
    async acquireWatcherLock({ pid = process.pid, meta = {} } = {}) {
      await ensureDir(homeDir);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        let fh;
        try {
          fh = await fs.open(watcherLockPath, 'wx', 0o600);
          const payload = `${JSON.stringify({ pid, startedAt: new Date().toISOString(), ...meta }, null, 2)}\n`;
          await fh.writeFile(payload, 'utf8');
          await fh.close();
          return { acquired: true, lockPath: watcherLockPath, pid };
        } catch (err) {
          if (fh) await fh.close().catch(() => {});
          if (!err || err.code !== 'EEXIST') {
            throw err;
          }

          let raw;
          try {
            raw = await fs.readFile(watcherLockPath, 'utf8');
          } catch (readErr) {
            if (readErr && readErr.code === 'ENOENT') continue;
            throw readErr;
          }

          let existingPid = null;
          try {
            const parsed = JSON.parse(raw);
            if (Number.isInteger(parsed?.pid)) existingPid = parsed.pid;
          } catch {
            existingPid = null;
          }

          if (existingPid !== null && isProcessAlive(existingPid)) {
            return { acquired: false, lockPath: watcherLockPath, ownerPid: existingPid };
          }

          // Stale or corrupt lockfile: clean up and retry exclusive open.
          await fs.unlink(watcherLockPath).catch(() => {});
        }
      }
      return { acquired: false, lockPath: watcherLockPath, ownerPid: null };
    },

    /**
     * Inspect current watcher lock state without modifying it.
     * @returns {Promise<{ pid: number | null, alive: boolean, startedAt?: string } | null>}
     */
    async readWatcherLock() {
      const parsed = await readJson(watcherLockPath, null);
      if (!parsed || typeof parsed !== 'object') return null;
      const pid = Number.isInteger(parsed.pid) ? parsed.pid : null;
      return {
        ...parsed,
        pid,
        alive: pid !== null && isProcessAlive(pid),
      };
    },

    /**
     * Release the RoomWatcher PID lock if owned by `pid` (or when `force: true`).
     * @param {{ pid?: number, force?: boolean }} [options]
     * @returns {Promise<boolean>} True if the lockfile was removed.
     */
    async releaseWatcherLock({ pid = process.pid, force = false } = {}) {
      if (!force) {
        let parsed;
        try {
          parsed = JSON.parse(await fs.readFile(watcherLockPath, 'utf8'));
        } catch (err) {
          if (err && err.code === 'ENOENT') return false;
          // Corrupt lockfile can be removed cleanly.
          parsed = null;
        }
        if (parsed && Number.isInteger(parsed.pid) && parsed.pid !== pid) {
          return false;
        }
      }
      try {
        await fs.unlink(watcherLockPath);
        return true;
      } catch (err) {
        if (err && err.code === 'ENOENT') return false;
        throw err;
      }
    },

    /**
     * Append decrypted message records, deduplicating by msgId (and seq if present).
     * @param {string} channelId
     * @param {object[]} records
     * @returns {Promise<{ added: object[], total: number }>}
     */
    async appendMessages(channelId, records) {
      const filePath = getMessagesPath(channelId);
      const existing = await readArrayFile(filePath);
      const seenMsgIds = new Set();
      const seenSeqs = new Set();

      for (const msg of existing) {
        if (msg?.msgId != null) seenMsgIds.add(msg.msgId);
        if (typeof msg?.seq === 'number') seenSeqs.add(msg.seq);
      }

      const incoming = Array.isArray(records) ? records : [];
      const added = [];
      for (const rec of incoming) {
        if (!rec || typeof rec !== 'object') continue;
        if (rec.msgId != null && seenMsgIds.has(rec.msgId)) continue;
        if (typeof rec.seq === 'number' && seenSeqs.has(rec.seq)) continue;
        if (rec.msgId != null) seenMsgIds.add(rec.msgId);
        if (typeof rec.seq === 'number') seenSeqs.add(rec.seq);
        added.push(rec);
      }

      if (added.length === 0) {
        return { added: [], total: existing.length };
      }

      added.sort(compareAscBySeq);
      const merged = [...existing, ...added].sort(compareAscBySeq);
      await writeJsonAtomic(filePath, merged);
      return { added, total: merged.length };
    },

    /**
     * Read messages for a channel with seq > afterSeq, sorted ascending by seq.
     * @param {string} channelId
     * @param {{ afterSeq?: number, limit?: number }} [options]
     * @returns {Promise<object[]>}
     */
    async getMessages(channelId, { afterSeq = 0, limit = 200 } = {}) {
      const existing = await readArrayFile(getMessagesPath(channelId));
      const minSeq = Number.isFinite(afterSeq) ? afterSeq : 0;
      const maxItems = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 200;
      if (maxItems === 0) return [];
      return existing
        .filter((m) => typeof m?.seq === 'number' && m.seq > minSeq)
        .sort(compareAscBySeq)
        .slice(0, maxItems);
    },

    /**
     * Save or update a draft record in a channel's drafts.json (capped at 100 drafts).
     * @param {string} channelId
     * @param {object} draftRecord
     * @returns {Promise<object>}
     */
    async saveDraft(channelId, draftRecord) {
      if (!draftRecord || typeof draftRecord !== 'object' || !draftRecord.draftId) {
        throw new Error('draftRecord must be an object with a draftId');
      }
      const filePath = getDraftsPath(channelId);
      const drafts = await readArrayFile(filePath);
      const idx = drafts.findIndex((d) => d?.draftId === draftRecord.draftId);
      const saved = idx >= 0 ? { ...drafts[idx], ...draftRecord } : { ...draftRecord };
      if (idx >= 0) {
        drafts[idx] = saved;
      } else {
        drafts.push(saved);
      }

      // Evict oldest non-pending drafts first so pending drafts aren't dropped prematurely.
      while (drafts.length > MAX_DRAFTS_PER_CHANNEL) {
        const nonPendingIdx = drafts.findIndex((d) => d?.status !== 'pending');
        drafts.splice(nonPendingIdx >= 0 ? nonPendingIdx : 0, 1);
      }

      await writeJsonAtomic(filePath, drafts);
      return saved;
    },

    /**
     * Patch an existing draft in a channel (e.g. attaching CLI humanKey approval signature).
     * @param {string} channelId
     * @param {string} draftId
     * @param {object | ((existing: object) => object)} patchOrFn
     * @returns {Promise<object>}
     */
    async updateDraft(channelId, draftId, patchOrFn) {
      const safeId = assertSafeId(channelId);
      const filePath = getDraftsPath(safeId);
      const drafts = await readArrayFile(filePath);
      const idx = drafts.findIndex((d) => d?.draftId === draftId);
      if (idx === -1) {
        throw new Error(`Draft not found: ${draftId} in channel ${safeId}`);
      }
      const existing = drafts[idx];
      const nextRaw =
        typeof patchOrFn === 'function'
          ? patchOrFn({ ...existing })
          : { ...existing, ...(patchOrFn && typeof patchOrFn === 'object' ? patchOrFn : {}) };
      if (!nextRaw || typeof nextRaw !== 'object') {
        throw new Error(`Draft updater must return an object for ${draftId}`);
      }
      const updated = {
        ...nextRaw,
        draftId: existing.draftId,
        updatedAt: new Date().toISOString(),
      };
      drafts[idx] = updated;
      await writeJsonAtomic(filePath, drafts);
      return updated;
    },

    /**
     * Look up a draft by id in a specific channel or across all channels.
     * @param {string} draftId
     * @param {string|null} [channelId=null]
     * @returns {Promise<{ channelId: string, draft: object } | null>}
     */
    async getDraft(draftId, channelId = null) {
      if (!draftId) return null;
      if (channelId !== null && channelId !== undefined) {
        const safeId = assertSafeId(channelId);
        const drafts = await readArrayFile(getDraftsPath(safeId));
        const draft = drafts.find((d) => d?.draftId === draftId);
        return draft ? { channelId: safeId, draft } : null;
      }

      const channels = await readChannelsMap();
      for (const chId of Object.keys(channels)) {
        if (!SAFE_ID_RE.test(chId)) continue;
        const drafts = await readArrayFile(getDraftsPath(chId));
        const draft = drafts.find((d) => d?.draftId === draftId);
        if (draft) return { channelId: chId, draft };
      }
      return null;
    },

    /**
     * Mark a draft as sent and attach its delivery receipt.
     * @param {string} channelId
     * @param {string} draftId
     * @param {object} receipt
     * @returns {Promise<object>}
     */
    async markDraftSent(channelId, draftId, receipt) {
      const safeId = assertSafeId(channelId);
      const filePath = getDraftsPath(safeId);
      const drafts = await readArrayFile(filePath);
      const idx = drafts.findIndex((d) => d?.draftId === draftId);
      if (idx === -1) {
        throw new Error(`Draft not found: ${draftId} in channel ${safeId}`);
      }
      const updated = {
        ...drafts[idx],
        status: 'sent',
        sentAt: new Date().toISOString(),
        receipt,
      };
      drafts[idx] = updated;
      await writeJsonAtomic(filePath, drafts);
      return updated;
    },

    /**
     * List drafts for a channel, optionally filtering to pending drafts only.
     * @param {string} channelId
     * @param {{ pendingOnly?: boolean }} [options]
     * @returns {Promise<object[]>}
     */
    async listDrafts(channelId, { pendingOnly = true } = {}) {
      const drafts = await readArrayFile(getDraftsPath(channelId));
      return pendingOnly ? drafts.filter((d) => d?.status === 'pending') : drafts;
    },

    /**
     * Record a confirmed decision, deduplicating by msgId, and return all decisions for the channel.
     * @param {string} channelId
     * @param {object} decisionRecord
     * @returns {Promise<object[]>}
     */
    async recordDecision(channelId, decisionRecord) {
      if (!decisionRecord || typeof decisionRecord !== 'object') {
        throw new Error('decisionRecord must be an object');
      }
      const filePath = getDecisionsPath(channelId);
      const decisions = await readArrayFile(filePath);
      const exists =
        decisionRecord.msgId != null && decisions.some((d) => d?.msgId === decisionRecord.msgId);
      if (!exists) {
        decisions.push({ ...decisionRecord });
        decisions.sort(compareDecisions);
        await writeJsonAtomic(filePath, decisions);
      }
      return decisions;
    },

    /**
     * Return decisions for a channel, computing active vs superseded state from `supersedes` links.
     * By default (`includeSuperseded: false`) only active decisions are returned.
     * @param {string} channelId
     * @param {{ includeSuperseded?: boolean }} [options]
     * @returns {Promise<object[]>}
     */
    async getDecisions(channelId, { includeSuperseded = false } = {}) {
      const decisions = await readArrayFile(getDecisionsPath(channelId));
      const supersededBy = new Map();
      for (const d of decisions) {
        const target = d?.supersedes || d?.payload?.supersedes;
        if (typeof target === 'string' && target.trim() && d?.msgId) {
          supersededBy.set(target.trim(), d.msgId);
        }
      }

      const annotated = decisions.map((d) => {
        const replacer = d?.msgId ? supersededBy.get(d.msgId) : undefined;
        if (replacer) {
          return { ...d, status: 'superseded', supersededBy: replacer };
        }
        return { ...d, status: d?.status === 'superseded' ? 'superseded' : 'active' };
      });

      return includeSuperseded ? annotated : annotated.filter((d) => d.status !== 'superseded');
    },
  };
}
