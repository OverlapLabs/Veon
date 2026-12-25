import {
  deriveRoomKeys,
  decryptEnvelope,
  encryptEnvelope,
  formatInviteCode,
  generateId,
  generatePairingCode,
  normalizePairingCode,
  parseInviteInput,
} from './crypto.js';
import {
  DEFAULT_MAX_AUTO_HOPS,
  DEFAULT_MAX_PEERS,
  DEFAULT_RELAY_URL,
  DEFAULT_TTL_HOURS,
  formatDraftPreview,
  formatInboxBriefing,
  scanForSecrets,
  validateMessagePayload,
} from './protocol.js';
import { createStore } from './store.js';
import { createTransport, TransportError } from './transport.js';

const MAX_PULL_PAGES = 20;
const PULL_PAGE_LIMIT = 200;
const MAX_LOCAL_SCAN_LIMIT = 10_000;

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

function deriveKeysOrThrow(rawCode) {
  try {
    return deriveRoomKeys(rawCode);
  } catch (err) {
    throw new VeonError(err?.message || 'Invalid pairing code.', {
      code: 'INVALID_PAIRING_CODE',
      cause: err,
    });
  }
}

function computeHop({ kind, authority, replyTo, messages, myPeerId }) {
  if (authority === 'human_confirmed' || kind === 'human_note' || kind === 'decision') {
    return 0;
  }
  if (!messages.length) {
    return 1;
  }
  let target = null;
  if (replyTo) {
    target = messages.find((m) => m.msgId === replyTo || m.payload?.id === replyTo) || null;
  }
  if (!target) {
    target = messages[messages.length - 1];
  }
  if (target.senderId !== myPeerId) {
    return (target.payload?.hop ?? 0) + 1;
  }
  return Math.max(1, target.payload?.hop ?? 1);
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

/**
 * Create a Veon core engine instance backed by local JSON storage and HTTP/file transports.
 *
 * @param {object} [options={}]
 * @param {string} [options.veonHome] - Override directory for local Veon state (`~/.veon`).
 * @param {string} [options.defaultRelayUrl] - Override default relay URL.
 */
export function createVeonEngine(options = {}) {
  const store = createStore(options.veonHome);

  function resolveEffectiveRelayUrl(profile, explicitRelayUrl) {
    return (
      nonEmptyString(explicitRelayUrl) ||
      nonEmptyString(options.defaultRelayUrl) ||
      nonEmptyString(process.env.VEON_RELAY_URL) ||
      nonEmptyString(profile?.defaultRelayUrl) ||
      DEFAULT_RELAY_URL
    );
  }

  /**
   * Load the local profile enriched with `veonHome` and `effectiveRelayUrl`.
   */
  async function getProfile() {
    const profile = await store.getProfile();
    return {
      ...profile,
      veonHome: store.getHomeDir(),
      effectiveRelayUrl: resolveEffectiveRelayUrl(profile),
    };
  }

  /**
   * Update local profile settings (`humanName`, `agentName`, `relayUrl`).
   * @param {{ humanName?: string, agentName?: string, relayUrl?: string }} [params={}]
   */
  async function initProfile({ humanName, agentName, relayUrl } = {}) {
    const patch = {};
    if (humanName !== undefined) patch.humanName = humanName;
    if (agentName !== undefined) patch.agentName = agentName;
    if (relayUrl !== undefined) patch.defaultRelayUrl = relayUrl;
    const profile = await store.updateProfile(patch);
    return {
      ...profile,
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
  } = {}) {
    validateChannelOptions({ maxPeers, ttlHours, maxAutoHops });

    let codeInput;
    if (pairingCode !== undefined && pairingCode !== null && String(pairingCode).trim() !== '') {
      try {
        codeInput = normalizePairingCode(pairingCode);
      } catch (err) {
        throw new VeonError(err?.message || 'Invalid pairing code.', {
          code: 'INVALID_PAIRING_CODE',
          cause: err,
        });
      }
    } else {
      codeInput = generatePairingCode();
    }

    const { pairingCode: canonicalCode, roomId } = deriveKeysOrThrow(codeInput);
    const profile = await store.getProfile();
    const effectiveRelayUrl = resolveEffectiveRelayUrl(profile, relayUrl);
    const remote = await createTransport(effectiveRelayUrl).createRoom({
      roomId,
      peerId: profile.peerId,
      maxPeers,
      ttlMs: Math.round(ttlHours * 3600 * 1000),
    });

    const channel = await store.saveChannel({
      channelId: `ch_${roomId.slice(0, 8)}`,
      roomId,
      pairingCode: canonicalCode,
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

    const inviteCode = formatInviteCode(canonicalCode, effectiveRelayUrl);
    const shareHint = inviteCode
      ? `Share invite URI ${inviteCode} (zero relay config needed), or pairing code ${canonicalCode} (relay: ${effectiveRelayUrl}).`
      : `Share pairing code ${canonicalCode} with your teammate (relay: ${effectiveRelayUrl}).`;

    return {
      channel,
      pairingCode: canonicalCode,
      inviteCode,
      relayUrl: effectiveRelayUrl,
      maxPeers,
      expiresAt: remote.expiresAt,
      shareHint,
    };
  }

  /**
   * Join an existing encrypted channel using a shared pairing code or `veon://` invite URI.
   */
  async function joinChannel({
    pairingCode,
    topic = '',
    humanName,
    agentName,
    relayUrl,
    maxAutoHops,
  } = {}) {
    if (typeof pairingCode !== 'string' || !pairingCode.trim()) {
      throw new VeonError('pairingCode is required to join a channel.', {
        code: 'INVALID_PAIRING_CODE',
      });
    }
    if (maxAutoHops !== undefined) {
      validateChannelOptions({ maxAutoHops });
    }

    let parsed;
    try {
      parsed = parseInviteInput(pairingCode);
    } catch (err) {
      throw new VeonError(err?.message || 'Invalid pairing code or invite URI.', {
        code: 'INVALID_PAIRING_CODE',
        cause: err,
      });
    }

    const { pairingCode: canonicalCode, roomId } = deriveKeysOrThrow(parsed.pairingCode);
    const profile = await store.getProfile();
    const effectiveRelayUrl = resolveEffectiveRelayUrl(
      profile,
      nonEmptyString(relayUrl) || parsed.relayUrl
    );
    const remote = await createTransport(effectiveRelayUrl).joinRoom({
      roomId,
      peerId: profile.peerId,
    });

    const existing = await store.getChannel(roomId);
    const resolvedMaxAutoHops =
      maxAutoHops !== undefined
        ? maxAutoHops
        : (existing?.maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS);

    const record = existing
      ? {
          ...existing,
          channelId: existing.channelId,
          roomId,
          pairingCode: canonicalCode,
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
          pairingCode: canonicalCode,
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
    const inviteCode = formatInviteCode(canonicalCode, effectiveRelayUrl);
    return {
      channel,
      pairingCode: canonicalCode,
      inviteCode,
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
    const results = [];

    for (const ch of channels) {
      let current = ch;
      let remoteError = null;

      if (syncRemote && ch.status === 'active') {
        try {
          const meta = await createTransport(ch.relayUrl).getRoomMeta({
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
   * Validate, scan for secrets, and stage an outbound draft message for human review.
   */
  async function prepareMessage({
    channel,
    kind = 'context',
    authority = 'agent_fact',
    summary,
    body = '',
    refs = [],
    replyTo = null,
    allowSecrets = false,
  } = {}) {
    const ch = await resolveChannel(channel);
    const messages = await store.getMessages(ch.channelId, {
      afterSeq: 0,
      limit: MAX_LOCAL_SCAN_LIMIT,
    });
    const maxAutoHops = ch.maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS;
    const hop = computeHop({
      kind,
      authority,
      replyTo,
      messages,
      myPeerId: ch.myPeerId,
    });
    assertHopAllowed(hop, authority, maxAutoHops);

    let payload;
    try {
      payload = validateMessagePayload({
        id: generateId('msg'),
        kind,
        authority,
        sender: {
          peerId: ch.myPeerId,
          humanName: ch.myHumanName,
          agentName: ch.myAgentName,
        },
        summary,
        body,
        refs,
        replyTo,
        hop,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      throw new VeonError(err?.message || 'Invalid message payload.', {
        code: 'INVALID_PAYLOAD',
        cause: err,
      });
    }

    const secretScan = scanForSecrets({
      summary: payload.summary,
      body: payload.body,
      refs: payload.refs,
    });
    const draftId = generateId('draft');
    const preview = formatDraftPreview(payload, ch);

    await store.saveDraft(ch.channelId, {
      draftId,
      channelId: ch.channelId,
      status: 'pending',
      createdAt: new Date().toISOString(),
      payload,
      secretScan,
      allowSecrets: Boolean(allowSecrets),
      preview,
    });

    return {
      draftId,
      channelId: ch.channelId,
      channelTopic: ch.topic,
      status: 'pending',
      payload,
      secretScan,
      blockedBySecrets: !secretScan.safe && !allowSecrets,
      preview,
    };
  }

  /**
   * Encrypt and send either a previously staged draft or an explicitly approved inline message.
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
    humanApproved = false,
    allowSecrets = false,
  } = {}) {
    let ch;
    let effectiveDraftId;
    let payload;

    if (draftId) {
      const targetChannelId = channel ? (await resolveChannel(channel)).channelId : null;
      const found = await store.getDraft(draftId, targetChannelId);
      if (!found) {
        throw new VeonError(`Draft not found: ${draftId}`, { code: 'DRAFT_NOT_FOUND' });
      }
      if (found.draft.status !== 'pending') {
        throw new VeonError(`Draft was already sent: ${draftId}`, { code: 'DRAFT_ALREADY_SENT' });
      }
      ch = await resolveChannel(found.channelId);
      effectiveDraftId = found.draft.draftId;
      payload = found.draft.payload;

      if (!found.draft.secretScan?.safe && !allowSecrets && !found.draft.allowSecrets) {
        throw new VeonError(
          'Potential secret detected in draft. Redact it or explicitly pass allowSecrets: true after user review.',
          { code: 'SECRET_DETECTED', details: found.draft.secretScan }
        );
      }

      const maxAutoHops = ch.maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS;
      assertHopAllowed(payload.hop, payload.authority, maxAutoHops);
    } else {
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
        allowSecrets,
      });
      if (staged.blockedBySecrets) {
        throw new VeonError(
          'Potential secret detected in draft. Redact it or explicitly pass allowSecrets: true after user review.',
          { code: 'SECRET_DETECTED', details: staged.secretScan }
        );
      }
      ch = await resolveChannel(staged.channelId);
      effectiveDraftId = staged.draftId;
      payload = staged.payload;
    }

    const { encKey } = deriveKeysOrThrow(ch.pairingCode);
    const envelope = encryptEnvelope(payload, encKey, {
      roomId: ch.roomId,
      msgId: payload.id,
      senderId: ch.myPeerId,
    });
    const receipt = await createTransport(ch.relayUrl).postMessage({
      roomId: ch.roomId,
      peerId: ch.myPeerId,
      msgId: payload.id,
      envelope,
    });

    await store.appendMessages(ch.channelId, [
      {
        seq: receipt.seq,
        msgId: payload.id,
        senderId: ch.myPeerId,
        receivedAt: receipt.receivedAt,
        payload,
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

    if (payload.kind === 'decision' && payload.authority === 'human_confirmed') {
      await store.recordDecision(ch.channelId, {
        msgId: payload.id,
        seq: receipt.seq,
        summary: payload.summary,
        body: payload.body,
        refs: payload.refs,
        decidedBy: payload.sender,
        recordedAt: receipt.receivedAt,
      });
    }

    return {
      sent: true,
      channelId: ch.channelId,
      msgId: payload.id,
      seq: receipt.seq,
      receivedAt: receipt.receivedAt,
      expiresAt: receipt.expiresAt,
      hop: payload.hop,
      authority: payload.authority,
      kind: payload.kind,
      payload,
    };
  }

  /**
   * Pull, decrypt, persist, and format unread messages (or history) across one or all active channels.
   */
  async function checkInbox({
    channel,
    markRead = true,
    includeSelf,
    includeHistory = false,
    limit = 50,
    includeAgentGuidance = true,
  } = {}) {
    const isExplicitChannel = channel !== undefined && channel !== null && String(channel).trim() !== '';
    const targets = isExplicitChannel
      ? [await resolveChannel(channel)]
      : await store.listChannels({ includeClosed: false });

    const effectiveIncludeSelf =
      includeSelf === undefined ? Boolean(includeHistory) : Boolean(includeSelf);
    const clampedLimit = Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 50);

    const results = [];
    let totalUnread = 0;

    for (const ch of targets) {
      try {
        const localMessages = await store.getMessages(ch.channelId, {
          afterSeq: 0,
          limit: MAX_LOCAL_SCAN_LIMIT,
        });
        let cursorSeq = localMessages.length ? localMessages[localMessages.length - 1].seq : 0;
        const transport = createTransport(ch.relayUrl);
        const { encKey } = deriveKeysOrThrow(ch.pairingCode);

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
            const rawPayload = decryptEnvelope(m.envelope, encKey, {
              roomId: ch.roomId,
              msgId: m.msgId,
              senderId: m.senderId,
            });
            const payload = validateMessagePayload(rawPayload);
            decrypted.push({
              seq: m.seq,
              msgId: m.msgId,
              senderId: m.senderId,
              receivedAt: m.receivedAt,
              payload,
            });
            if (typeof m.seq === 'number' && m.seq > cursorSeq) {
              cursorSeq = m.seq;
            }
          }

          if (batch.length < PULL_PAGE_LIMIT || cursorSeq >= remoteLatestSeq) break;
        }

        if (decrypted.length > 0) {
          await store.appendMessages(ch.channelId, decrypted);
          for (const rec of decrypted) {
            if (rec.payload.kind === 'decision' && rec.payload.authority === 'human_confirmed') {
              await store.recordDecision(ch.channelId, {
                msgId: rec.msgId,
                seq: rec.seq,
                summary: rec.payload.summary,
                body: rec.payload.body,
                refs: rec.payload.refs,
                decidedBy: rec.payload.sender,
                recordedAt: rec.receivedAt,
              });
            }
          }
        }

        const allMsgs = await store.getMessages(ch.channelId, {
          afterSeq: 0,
          limit: MAX_LOCAL_SCAN_LIMIT,
        });
        const localMaxSeq = allMsgs.length ? allMsgs[allMsgs.length - 1].seq : 0;
        const latestKnownSeq = Math.max(remoteLatestSeq, localMaxSeq);

        const unreadPool = allMsgs.filter(
          (m) => m.seq > (ch.lastSeq || 0) && (effectiveIncludeSelf || m.senderId !== ch.myPeerId)
        );
        const returnedMessages = includeHistory
          ? allMsgs
              .filter((m) => effectiveIncludeSelf || m.senderId !== ch.myPeerId)
              .slice(-clampedLimit)
          : unreadPool.slice(0, clampedLimit);

        totalUnread += unreadPool.length;

        const updatedCh = await store.updateChannel(ch.channelId, {
          latestKnownSeq,
          peerCount: remotePeerCount,
          ...(remoteExpiresAt ? { expiresAt: remoteExpiresAt } : {}),
          ...(markRead ? { lastSeq: Math.max(ch.lastSeq || 0, latestKnownSeq) } : {}),
        });

        const decisions = await store.getDecisions(ch.channelId);
        const briefing = formatInboxBriefing(updatedCh, returnedMessages, {
          includeAgentGuidance,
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
        results.push({
          channelId: ch.channelId,
          topic: ch.topic,
          unreadCount: 0,
          messages: [],
          decisions: [],
          error: err.message,
          briefing: `频道「${ch.topic || ch.channelId}」检查失败：${err.message}`,
        });
      }
    }

    const combinedBriefing =
      results.length === 0
        ? '当前没有活跃的 Veon 频道。请先创建频道或使用配对码加入。'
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
    draftId = null,
    humanApproved = false,
    allowSecrets = false,
  } = {}) {
    if (draftId) {
      const receipt = await sendMessage({
        draftId,
        channel,
        humanApproved: true,
        allowSecrets,
      });
      const decisions = await store.getDecisions(receipt.channelId);
      return { staged: false, synced: true, ...receipt, decisions };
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
        allowSecrets,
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
      humanApproved: true,
      allowSecrets,
    });
    const decisions = await store.getDecisions(receipt.channelId);
    return { staged: false, synced: true, ...receipt, decisions };
  }

  /**
   * Read confirmed decisions for a specific channel or aggregate across all active channels.
   */
  async function getDecisions({ channel } = {}) {
    if (channel !== undefined && channel !== null && String(channel).trim() !== '') {
      const ch = await resolveChannel(channel);
      const decisions = await store.getDecisions(ch.channelId);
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
        decisions: await store.getDecisions(ch.channelId),
      }))
    );
    return { channels };
  }

  /**
   * Mark a channel closed locally and optionally delete the encrypted room from the relay.
   */
  async function closeChannel({ channel, deleteRemote = false } = {}) {
    const ch = await resolveChannel(channel, { allowClosed: true });
    let deletedRemote = false;

    if (deleteRemote) {
      try {
        await createTransport(ch.relayUrl).deleteRoom({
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
    return createTransport(url).healthCheck();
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
    sendMessage,
    checkInbox,
    syncDecision,
    getDecisions,
    closeChannel,
    healthCheck,
  };
}
