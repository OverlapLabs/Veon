import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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

  const getChannelDir = (channelId) => path.join(homeDir, 'channels', assertSafeId(channelId));
  const getMessagesPath = (channelId) => path.join(getChannelDir(channelId), 'messages.json');
  const getDraftsPath = (channelId) => path.join(getChannelDir(channelId), 'drafts.json');
  const getDecisionsPath = (channelId) => path.join(getChannelDir(channelId), 'decisions.json');

  async function readChannelsMap() {
    const data = await readJson(channelsIndexPath, { channels: {} });
    if (data && typeof data.channels === 'object' && data.channels !== null && !Array.isArray(data.channels)) {
      return data.channels;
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

  return {
    /**
     * Return the resolved absolute Veon home directory.
     * @returns {string}
     */
    getHomeDir() {
      return homeDir;
    },

    /**
     * Load the local user/agent profile, creating and persisting a default if missing.
     * @returns {Promise<object>}
     */
    async getProfile() {
      const existing = await readJson(profilePath, null);
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        return existing;
      }
      const nowIso = new Date().toISOString();
      const profile = {
        peerId: `peer_${crypto.randomUUID().slice(0, 12)}`,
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
     * Resolve a channel by exact id, roomId, pairingCode, topic, or unique id prefix (>=3 chars).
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

      // 3. Exact case-insensitive pairingCode (with and without hyphens)
      const lower = raw.toLowerCase();
      const stripped = lower.replace(/-/g, '');
      const byPairingCode = all.filter((c) => {
        if (typeof c.pairingCode !== 'string') return false;
        const codeLower = c.pairingCode.toLowerCase();
        if (codeLower === lower) return true;
        return stripped.length > 0 && codeLower.replace(/-/g, '') === stripped;
      });
      if (byPairingCode.length > 0) return pickPreferredChannel(byPairingCode);

      // 4. Exact case-insensitive topic
      const byTopic = all.filter((c) => typeof c.topic === 'string' && c.topic.toLowerCase() === lower);
      if (byTopic.length > 0) return pickPreferredChannel(byTopic);

      // 5. Unique prefix match on channelId (min 3 chars)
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
      const record = {
        ...channelRecord,
        channelId,
        createdAt: channelRecord.createdAt || existing?.createdAt || nowIso,
        updatedAt: nowIso,
      };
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
      const updated = {
        ...nextRaw,
        channelId: safeId,
        createdAt: nextRaw.createdAt || existing.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      channels[safeId] = updated;
      await writeChannelsMap(channels);
      return updated;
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
     * Return all recorded decisions for a channel.
     * @param {string} channelId
     * @returns {Promise<object[]>}
     */
    async getDecisions(channelId) {
      return readArrayFile(getDecisionsPath(channelId));
    },
  };
}
