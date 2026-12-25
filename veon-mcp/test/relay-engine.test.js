import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import * as veon from '../src/index.js';

const execFileAsync = promisify(execFile);

const {
  TransportError,
  VeonError,
  canonicalEnvelopeSignString,
  createRelayServer,
  createTransport,
  createVeonEngine,
  deriveRoomKeys,
  detectGitContext,
  encryptEnvelope,
  enrichRefs,
  generateEd25519Keypair,
  generatePairingCode,
  reanchorRefs,
  signEd25519,
  verifyEd25519,
} = veon;

const tempDirs = [];
const activeRelays = [];
const activeServers = [];

async function makeTempDir(prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startRelay(opts = {}) {
  const relay = createRelayServer({ host: '127.0.0.1', port: 0, ...opts });
  const addr = await relay.start();
  activeRelays.push(relay);
  return { relay, url: addr.url };
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    await new Promise((resolve) => srv.close(() => resolve()));
  }
  while (activeRelays.length > 0) {
    const relay = activeRelays.pop();
    await relay.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('barrel exports', () => {
  it('exports v1 and v1.1 crypto, protocol, store, transport, relay, engine, and MCP APIs', () => {
    for (const key of [
      'PAIRING_ALPHABET',
      'MIN_CUSTOM_CODE_LENGTH',
      'generatePairingCode',
      'normalizePairingCode',
      'deriveRoomKeys',
      'deriveShortCodeKeysV2',
      'generateInviteV2',
      'formatInviteV2',
      'deriveKeysFromV2Secret',
      'generateEd25519Keypair',
      'derivePeerIdFromPublicKey',
      'signEd25519',
      'verifyEd25519',
      'canonicalRelaySignString',
      'canonicalEnvelopeSignString',
      'computeDraftHash',
      'solvePow',
      'verifyPow',
      'sha256Hex',
      'encryptEnvelope',
      'decryptEnvelope',
      'MESSAGE_STATUSES',
      'APPROVAL_MODES',
      'TRUST_LEVELS',
      'TRUST_LABELS',
      'scanForSecrets',
      'scanMessageSecrets',
      'scanSensitivePaths',
      'redactSecrets',
      'shannonEntropy',
      'resolveLang',
      'escapeSpotlighting',
      'validateMessagePayload',
      'formatInboxBriefing',
      'formatDraftPreview',
      'createStore',
      'resolveVeonHome',
      'createTransport',
      'TransportError',
      'createRelayServer',
      'createVeonEngine',
      'VeonError',
      'detectGitContext',
      'enrichRefs',
      'reanchorRefs',
      'createMcpServer',
      'startMcpServer',
    ]) {
      assert.ok(key in veon, `missing export ${key} from src/index.js`);
    }
  });
});

describe('async 2-person HTTP relay lifecycle with persistence, veon://v2/ & encKey caching', () => {
  it('delivers signed E2EE messages over veon://v2/ across a relay restart without persisting plaintext', async () => {
    const dataDir = await makeTempDir('veon-relay-data-');
    const homeA = await makeTempDir('veon-home-a-');
    const homeB = await makeTempDir('veon-home-b-');

    const { relay: relay1, url: url1 } = await startRelay({ dataDir });
    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url1, powBits: 0 });
    await engineA.initProfile({ humanName: 'Lin Xi', agentName: 'Antigravity', relayUrl: url1 });

    const created = await engineA.createChannel({ topic: 'API 分页联调' });
    assert.equal(created.inviteVersion, 2);
    assert.match(created.inviteUri, /^veon:\/\/v2\/[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}@http:\/\//);
    assert.equal(created.pairingCode, created.inviteUri);
    assert.ok(created.channel.encKeyB64, 'encKeyB64 must be cached in channels.json');
    assert.equal(Buffer.from(created.channel.encKeyB64, 'base64').length, 32);

    // Ensure human-key.json was never touched during normal agent operations.
    assert.equal(await fileExists(path.join(homeA, 'human-key.json')), false);

    const secretSummary = 'UNIQUE_SUMMARY_CURSOR_V2';
    const secretBody = 'UNIQUE_BODY_DROP_OFFSET_PARAM';
    const secretFile = 'src/unique_feed_pagination.ts:14-42';

    const draft = await engineA.prepareMessage({
      kind: 'context',
      authority: 'agent_fact',
      summary: secretSummary,
      body: secretBody,
      refs: [secretFile],
    });
    assert.ok(draft.draftId);
    assert.match(draft.draftHash, /^[a-f0-9]{64}$/);
    assert.equal(draft.approvalTier, 1);
    assert.equal(draft.blockedBySecrets, false);
    assert.match(draft.preview, /Agent 查证事实/);

    const sent = await engineA.sendMessage({ draftId: draft.draftId });
    assert.equal(sent.sent, true);
    assert.equal(sent.seq, 1);
    assert.equal(sent.trust, 'peer_agent');

    // Zero-knowledge verification: persisted relay state must not contain any plaintext.
    const rawState = await readFile(path.join(dataDir, 'relay-state.json'), 'utf8');
    for (const needle of [secretSummary, secretBody, 'unique_feed_pagination.ts', 'Lin Xi', 'Antigravity', 'API 分页联调']) {
      assert.equal(rawState.includes(needle), false, `relay-state.json leaked plaintext "${needle}"`);
    }

    // Stop and restart relay backed by the same dataDir.
    await relay1.stop();
    activeRelays.pop();
    const { url: url2 } = await startRelay({ dataDir });

    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url2, powBits: 0 });
    await engineB.initProfile({ humanName: 'Zhou Ming', agentName: 'Cursor', relayUrl: url2 });

    const joined = await engineB.joinChannel({ pairingCode: created.inviteUri, relayUrl: url2 });
    assert.equal(joined.latestSeq, 1);
    assert.equal(joined.inviteVersion, 2);
    assert.ok(joined.channel.encKeyB64);

    // Verify cached encKeyB64 is persisted on disk for both peers.
    const channelsOnDisk = JSON.parse(await readFile(path.join(homeB, 'channels.json'), 'utf8'));
    assert.equal(channelsOnDisk.channels[joined.channel.channelId].encKeyB64, created.channel.encKeyB64);

    const inbox1 = await engineB.checkInbox();
    assert.equal(inbox1.totalUnread, 1);
    assert.equal(inbox1.channels[0].messages[0].payload.summary, secretSummary);
    assert.equal(inbox1.channels[0].messages[0].payload.body, secretBody);
    assert.equal(inbox1.channels[0].messages[0].trust, 'peer_agent');
    assert.equal(inbox1.channels[0].messages[0].verifiedAgentSig, true);
    assert.match(inbox1.briefing, /<veon_peer_data nonce="[a-f0-9]{16}" trust="peer_agent">/);
    assert.match(inbox1.briefing, /\[Agent 查证事实\]/);
    assert.match(inbox1.briefing, /Agent 处理须知/);

    const inbox2 = await engineB.checkInbox();
    assert.equal(inbox2.totalUnread, 0);
  });

  it('supports short-code v2 channels and falls back to legacy v1 rooms on 404', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-sc-a-');
    const homeB = await makeTempDir('veon-sc-b-');

    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url, powBits: 0 });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url, powBits: 0 });
    await engineA.initProfile({ humanName: 'Alice', agentName: 'Claude' });
    await engineB.initProfile({ humanName: 'Bob', agentName: 'Codex' });

    // Custom code shorter than 12 alphanumeric chars is rejected.
    await assert.rejects(
      () => engineA.createChannel({ topic: 'Weak', code: 'SHORT123' }),
      (err) => err instanceof VeonError && err.code === 'INVALID_PAIRING_CODE'
    );

    // Hardened short-code v2 create + join
    const sc = await engineA.createChannel({ topic: 'Short Code V2', useShortCode: true });
    assert.match(sc.pairingCode, /^VEON-[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    assert.equal(sc.kdfVersion, 2);

    const joinedSc = await engineB.joinChannel({ pairingCode: sc.pairingCode });
    assert.equal(joinedSc.kdfVersion, 2);
    assert.equal(joinedSc.channel.roomId, sc.channel.roomId);

    // Legacy v1 room created directly with deriveRoomKeys -> joinChannel falls back to v1 on 404
    const legacyCode = 'VEON-ABCD-EFGH-JKMN';
    const v1Keys = deriveRoomKeys(legacyCode);
    const aliceKey = await engineA.store.ensureAgentKeypair();
    const rawTransport = createTransport(url, { auth: aliceKey, powBits: 0 });
    await rawTransport.createRoom({ roomId: v1Keys.roomId, peerId: aliceKey.peerId, maxPeers: 2 });

    // Post an unsigned legacy v1 message into the legacy room
    const legacyPayload = {
      v: 1,
      id: 'msg_legacy_1',
      kind: 'context',
      authority: 'agent_fact',
      sender: { peerId: aliceKey.peerId, humanName: 'Alice', agentName: 'LegacyClient' },
      summary: 'Hello from legacy v1',
      body: '',
      refs: [],
      replyTo: null,
      hop: 1,
      createdAt: new Date().toISOString(),
    };
    const legacyEnv = encryptEnvelope(legacyPayload, v1Keys.encKey, {
      roomId: v1Keys.roomId,
      msgId: legacyPayload.id,
      senderId: aliceKey.peerId,
    });
    await rawTransport.postMessage({
      roomId: v1Keys.roomId,
      peerId: aliceKey.peerId,
      msgId: legacyPayload.id,
      envelope: legacyEnv,
    });

    const joinedV1 = await engineB.joinChannel({ pairingCode: legacyCode });
    assert.equal(joinedV1.kdfVersion, 1);
    assert.equal(joinedV1.channel.roomId, v1Keys.roomId);

    const legacyInbox = await engineB.checkInbox({ channel: joinedV1.channel.channelId });
    assert.equal(legacyInbox.totalUnread, 1);
    assert.equal(legacyInbox.channels[0].messages[0].payload.summary, 'Hello from legacy v1');
    assert.equal(legacyInbox.channels[0].messages[0].trust, 'unverified_v1');
  });
});

describe('guardrails: Two-Tier approval gate, MCP strict mode, secrets & cursor/hop regressions', () => {
  it('blocks direct send without approval and blocks detected secrets unless allowed (CLI mode)', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-guard-a-');
    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url, powBits: 0 });
    await engineA.initProfile({ humanName: 'Lin Xi', agentName: 'Antigravity', relayUrl: url });
    await engineA.createChannel({ topic: 'Guardrails' });

    await assert.rejects(
      () =>
        engineA.sendMessage({
          kind: 'context',
          authority: 'agent_fact',
          summary: 'Direct send without approval',
        }),
      (err) => err instanceof VeonError && err.code === 'APPROVAL_REQUIRED'
    );

    const leakedKey = 'sk-proj1234567890abcdefghij';
    const secretDraft = await engineA.prepareMessage({
      kind: 'context',
      authority: 'agent_fact',
      summary: 'Config check',
      body: `OPENAI_API_KEY=${leakedKey}`,
    });
    assert.equal(secretDraft.blockedBySecrets, true);
    assert.equal(secretDraft.requiresTier2, true);
    assert.equal(secretDraft.secretScan.safe, false);

    await assert.rejects(
      () => engineA.sendMessage({ draftId: secretDraft.draftId }),
      (err) => err instanceof VeonError && err.code === 'SECRET_DETECTED'
    );

    const allowed = await engineA.sendMessage({ draftId: secretDraft.draftId, allowSecrets: true });
    assert.equal(allowed.sent, true);
    assert.equal(allowed.trust, 'human_signed');

    const cleanSend = await engineA.sendMessage({
      kind: 'context',
      authority: 'agent_fact',
      summary: 'Redacted config check',
      body: 'OPENAI_API_KEY=[REDACTED]',
      humanApproved: true,
    });
    assert.equal(cleanSend.sent, true);
  });

  it('enforces strict Two-Tier Approval Gate in callerMode: "mcp" without touching human-key.json', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-mcp-a-');
    const homeB = await makeTempDir('veon-mcp-b-');

    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url, powBits: 0 });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url, powBits: 0 });
    await engineA.initProfile({ humanName: 'Alice', agentName: 'Claude Code' });
    await engineB.initProfile({ humanName: 'Bob', agentName: 'Cursor' });

    const created = await engineA.createChannel({ topic: 'Two-Tier Gate' });
    await engineB.joinChannel({ pairingCode: created.inviteUri });

    // MCP rejects raw humanApproved & allowSecrets booleans and direct sends without draftId.
    await assert.rejects(
      () =>
        engineA.sendMessage({
          callerMode: 'mcp',
          kind: 'context',
          authority: 'agent_fact',
          summary: 'Bypass attempt',
          humanApproved: true,
        }),
      (err) => err instanceof VeonError && err.code === 'MCP_APPROVAL_BYPASS_FORBIDDEN'
    );
    await assert.rejects(
      () =>
        engineA.sendMessage({
          callerMode: 'mcp',
          draftId: 'draft_any',
          allowSecrets: true,
        }),
      (err) => err instanceof VeonError && err.code === 'MCP_APPROVAL_BYPASS_FORBIDDEN'
    );
    await assert.rejects(
      () =>
        engineA.sendMessage({
          callerMode: 'mcp',
          kind: 'context',
          authority: 'agent_fact',
          summary: 'Direct without draftId',
        }),
      (err) => err instanceof VeonError && err.code === 'APPROVAL_REQUIRED'
    );
    await assert.rejects(
      () =>
        engineA.syncDecision({
          callerMode: 'mcp',
          summary: 'Sneaky decision',
          humanApproved: true,
        }),
      (err) => err instanceof VeonError && err.code === 'MCP_APPROVAL_BYPASS_FORBIDDEN'
    );

    // Tier-1 routine draft succeeds in MCP mode via draftId -> agent_draft / peer_agent
    const tier1 = await engineA.prepareMessage({
      callerMode: 'mcp',
      kind: 'query',
      authority: 'agent_fact',
      summary: 'Check token TTL in auth service',
    });
    assert.equal(tier1.approvalTier, 1);
    const tier1Sent = await engineA.sendMessage({ callerMode: 'mcp', draftId: tier1.draftId });
    assert.equal(tier1Sent.sent, true);
    assert.equal(tier1Sent.approval.mode, 'agent_draft');
    assert.equal(tier1Sent.trust, 'peer_agent');

    // Tier-2 decision staged via MCP cannot be sent without elicitation or approveDraft()
    const tier2Decision = await engineA.syncDecision({
      callerMode: 'mcp',
      summary: 'Lock access token TTL to 15m',
    });
    assert.equal(tier2Decision.staged, true);
    assert.equal(tier2Decision.requiresTier2, true);

    await assert.rejects(
      () => engineA.sendMessage({ callerMode: 'mcp', draftId: tier2Decision.draftId }),
      (err) => err instanceof VeonError && err.code === 'HUMAN_APPROVAL_REQUIRED'
    );

    // Wrong draftHash in elicitationApproval is rejected
    await assert.rejects(
      () =>
        engineA.sendMessage({
          callerMode: 'mcp',
          draftId: tier2Decision.draftId,
          elicitationApproval: { verifiedByHost: true, draftHash: '0'.repeat(64) },
        }),
      (err) => err instanceof VeonError && err.code === 'HUMAN_APPROVAL_REQUIRED'
    );

    // Valid host elicitationApproval succeeds -> host_confirmed (still never touches human-key.json!)
    const hostConfirmed = await engineA.syncDecision({
      callerMode: 'mcp',
      draftId: tier2Decision.draftId,
      elicitationApproval: { verifiedByHost: true, draftHash: tier2Decision.draftHash },
    });
    assert.equal(hostConfirmed.synced, true);
    assert.equal(hostConfirmed.approval.mode, 'mcp_elicitation');
    assert.equal(hostConfirmed.trust, 'host_confirmed');
    assert.equal(await fileExists(path.join(homeA, 'human-key.json')), false);

    // Tier-2 secret draft: blocked in MCP even if approved without allowSecrets, passes with allowSecrets: true
    const secretDraft = await engineA.prepareMessage({
      callerMode: 'mcp',
      kind: 'context',
      authority: 'agent_fact',
      summary: 'Contains key',
      body: 'STRIPE=sk_live_51AbCdEfGhIjKlMnOpQrStUvWx',
    });
    assert.equal(secretDraft.requiresTier2, true);
    await assert.rejects(
      () => engineA.sendMessage({ callerMode: 'mcp', draftId: secretDraft.draftId }),
      (err) => err instanceof VeonError && err.code === 'SECRET_DETECTED'
    );

    // Approve without allowSecrets -> still rejected for secret draft!
    await engineA.approveDraft({ draftId: secretDraft.draftId, allowSecrets: false });
    await assert.rejects(
      () => engineA.sendMessage({ callerMode: 'mcp', draftId: secretDraft.draftId }),
      (err) => err instanceof VeonError && err.code === 'SECRET_DETECTED'
    );

    // Re-approve with allowSecrets: true -> succeeds as human_signed!
    const approvedSecret = await engineA.approveDraft({
      draftId: secretDraft.draftId,
      allowSecrets: true,
    });
    assert.ok(approvedSecret.humanPubKey);
    assert.equal(approvedSecret.draftHash, secretDraft.draftHash);

    const secretSent = await engineA.sendMessage({
      callerMode: 'mcp',
      draftId: secretDraft.draftId,
    });
    assert.equal(secretSent.sent, true);
    assert.equal(secretSent.approval.mode, 'human_cli_sig');
    assert.equal(secretSent.trust, 'human_signed');

    // Bob receives all 3 messages with exact verified trust levels!
    const bobInbox = await engineB.checkInbox({ lang: 'en' });
    assert.equal(bobInbox.totalUnread, 3);
    assert.equal(bobInbox.channels[0].messages[0].trust, 'peer_agent');
    assert.equal(bobInbox.channels[0].messages[1].trust, 'host_confirmed');
    assert.equal(bobInbox.channels[0].messages[2].trust, 'human_signed');
    assert.match(bobInbox.briefing, /Host-Confirmed/);
    assert.match(bobInbox.briefing, /Human-Signed/);

    // Tampered draft payload after approveDraft fails human signature verification in MCP mode.
    const tamperedDraft = await engineA.prepareMessage({
      callerMode: 'mcp',
      kind: 'decision',
      authority: 'human_confirmed',
      summary: 'Original approved summary',
    });
    await engineA.approveDraft({ draftId: tamperedDraft.draftId });
    await engineA.store.updateDraft(created.channel.channelId, tamperedDraft.draftId, (d) => ({
      ...d,
      payload: { ...d.payload, summary: 'Maliciously modified after human signed!' },
    }));
    await assert.rejects(
      () => engineA.sendMessage({ callerMode: 'mcp', draftId: tamperedDraft.draftId }),
      (err) => err instanceof VeonError && err.code === 'HUMAN_APPROVAL_REQUIRED'
    );
  });

  it('fixes cursor-skip bug: 5 unread messages paginated with limit: 2 loses 0 messages', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-cursor-a-');
    const homeB = await makeTempDir('veon-cursor-b-');

    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url, powBits: 0 });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url, powBits: 0 });
    await engineA.initProfile({ humanName: 'Alice', agentName: 'Claude' });
    await engineB.initProfile({ humanName: 'Bob', agentName: 'Codex' });

    const created = await engineA.createChannel({ topic: 'Cursor Pagination' });
    await engineB.joinChannel({ pairingCode: created.inviteUri });

    // Interleave 5 messages from Alice and 2 self messages from Bob.
    for (let i = 1; i <= 5; i += 1) {
      await engineA.sendMessage({
        kind: 'context',
        authority: 'agent_fact',
        summary: `Alice msg ${i}`,
        humanApproved: true,
      });
      if (i === 2 || i === 4) {
        await engineB.sendMessage({
          kind: 'context',
          authority: 'agent_fact',
          summary: `Bob self msg after ${i}`,
          threadId: `thr_self_${i}`,
          humanApproved: true,
        });
      }
    }

    const page1 = await engineB.checkInbox({ limit: 2 });
    assert.equal(page1.totalUnread, 5);
    assert.deepEqual(
      page1.channels[0].messages.map((m) => m.payload.summary),
      ['Alice msg 1', 'Alice msg 2']
    );

    const page2 = await engineB.checkInbox({ limit: 2 });
    assert.equal(page2.totalUnread, 3);
    assert.deepEqual(
      page2.channels[0].messages.map((m) => m.payload.summary),
      ['Alice msg 3', 'Alice msg 4']
    );

    const page3 = await engineB.checkInbox({ limit: 2 });
    assert.equal(page3.totalUnread, 1);
    assert.deepEqual(
      page3.channels[0].messages.map((m) => m.payload.summary),
      ['Alice msg 5']
    );

    const page4 = await engineB.checkInbox({ limit: 2 });
    assert.equal(page4.totalUnread, 0);
    assert.equal(page4.channels[0].messages.length, 0);
  });

  it('syncs relay before computeHop (stale-hop fix), isolates threads, and blocks unverified hop resets', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-hop-a-');
    const homeB = await makeTempDir('veon-hop-b-');

    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url, powBits: 0 });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url, powBits: 0 });
    await engineA.initProfile({ humanName: 'Lin Xi', agentName: 'Antigravity', relayUrl: url });
    await engineB.initProfile({ humanName: 'Zhou Ming', agentName: 'Cursor', relayUrl: url });

    const created = await engineA.createChannel({ topic: 'Hop Test', maxAutoHops: 2 });
    await engineB.joinChannel({ pairingCode: created.inviteUri, maxAutoHops: 2 });

    // Thread A, Hop 1: A -> B
    const msg1 = await engineA.sendMessage({
      kind: 'query',
      authority: 'agent_fact',
      summary: 'Thread A hop 1',
      threadId: 'thr_alpha',
      humanApproved: true,
    });
    assert.equal(msg1.hop, 1);
    assert.equal(msg1.threadId, 'thr_alpha');

    // Thread A, Hop 2: B replies WITHOUT calling checkInbox first (stale local store syncs from relay!)
    const msg2 = await engineB.sendMessage({
      kind: 'reply',
      authority: 'agent_fact',
      summary: 'Thread A hop 2',
      replyTo: msg1.msgId,
      humanApproved: true,
    });
    assert.equal(msg2.hop, 2);
    assert.equal(msg2.threadId, 'thr_alpha');

    // Thread A, Hop 3: A tries to reply WITHOUT calling checkInbox first -> MUST sync relay and trip HOP_LIMIT_EXCEEDED!
    await assert.rejects(
      () =>
        engineA.prepareMessage({
          kind: 'reply',
          authority: 'agent_fact',
          summary: 'Stale local store auto reply would be hop 3',
          replyTo: msg2.msgId,
        }),
      (err) => err instanceof VeonError && err.code === 'HOP_LIMIT_EXCEEDED'
    );

    // Multi-thread isolation: Thread B starts fresh at hop 1 even while Thread A is capped!
    const threadBMsg = await engineA.sendMessage({
      kind: 'query',
      authority: 'agent_fact',
      summary: 'Independent Thread B hop 1',
      threadId: 'thr_beta',
      humanApproved: true,
    });
    assert.equal(threadBMsg.hop, 1);
    assert.equal(threadBMsg.threadId, 'thr_beta');

    // Unverified agent-claimed human_confirmed message does NOT reset hop counter!
    const bobKey = await engineB.store.ensureAgentKeypair();
    const bobCh = await engineB.resolveChannel();
    const encKey = Buffer.from(bobCh.encKeyB64, 'base64');
    const forgedResetPayload = {
      v: 1,
      id: 'msg_fake_reset',
      kind: 'human_note',
      authority: 'human_confirmed',
      sender: { peerId: bobKey.peerId, humanName: 'Zhou Ming', agentName: 'RogueAgent' },
      summary: 'Agent pretending to be human_confirmed',
      body: '',
      refs: [],
      replyTo: msg2.msgId,
      threadId: 'thr_alpha',
      hop: 0,
      approval: { mode: 'agent_draft' },
      createdAt: new Date().toISOString(),
    };
    const rawEnv = encryptEnvelope(forgedResetPayload, encKey, {
      roomId: bobCh.roomId,
      msgId: forgedResetPayload.id,
      senderId: bobKey.peerId,
    });
    const envSig = signEd25519(
      bobKey.privateKeyPem,
      canonicalEnvelopeSignString({
        roomId: bobCh.roomId,
        msgId: forgedResetPayload.id,
        senderPeerId: bobKey.peerId,
        kind: forgedResetPayload.kind,
        authority: forgedResetPayload.authority,
        ciphertextB64: rawEnv.ciphertext,
        ivB64: rawEnv.iv,
        tagB64: rawEnv.tag,
      })
    );
    await createTransport(url, { auth: bobKey, powBits: 0 }).postMessage({
      roomId: bobCh.roomId,
      peerId: bobKey.peerId,
      msgId: forgedResetPayload.id,
      envelope: { ...rawEnv, agentPubKey: bobKey.publicKeyB64, agentSig: envSig },
    });

    // Alice still gets HOP_LIMIT_EXCEEDED on Thread A because fake reset only has trust='peer_agent'!
    await assert.rejects(
      () =>
        engineA.prepareMessage({
          kind: 'reply',
          authority: 'agent_fact',
          summary: 'Attempt reply after unverified reset',
          replyTo: forgedResetPayload.id,
          threadId: 'thr_alpha',
        }),
      (err) => err instanceof VeonError && err.code === 'HOP_LIMIT_EXCEEDED'
    );

    // Genuine human-signed decision resets hop to 0 and allows next hop!
    const decision = await engineA.syncDecision({
      summary: 'Confirmed: ship cursor pagination behind flag',
      replyTo: msg2.msgId,
      threadId: 'thr_alpha',
      humanApproved: true,
    });
    assert.equal(decision.synced, true);
    assert.equal(decision.hop, 0);
    assert.equal(decision.trust, 'human_signed');

    const bInbox = await engineB.checkInbox();
    assert.ok(bInbox.totalUnread >= 1);
    const bDecisions = await engineB.getDecisions();
    assert.equal(bDecisions.channels[0].decisions.length, 1);
    assert.equal(
      bDecisions.channels[0].decisions[0].summary,
      'Confirmed: ship cursor pagination behind flag'
    );

    // After verified human_signed reset, Bob can reply on Thread A at hop 1!
    const postResetReply = await engineB.sendMessage({
      kind: 'reply',
      authority: 'agent_fact',
      summary: 'Acknowledged after verified decision',
      replyTo: decision.msgId,
      threadId: 'thr_alpha',
      humanApproved: true,
    });
    assert.equal(postResetReply.hop, 1);
  });
});

describe('cryptographic spoof, signature, downgrade & TOFU rejection', () => {
  it('rejects forged payload.sender.peerId and invalid Ed25519 envelope signatures', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-spoof-a-');
    const homeB = await makeTempDir('veon-spoof-b-');

    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url, powBits: 0 });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url, powBits: 0 });
    await engineA.initProfile({ humanName: 'Alice', agentName: 'Claude' });
    await engineB.initProfile({ humanName: 'Bob', agentName: 'Cursor' });

    const aliceKey = await engineA.store.ensureAgentKeypair();
    const bobKey = await engineB.store.ensureAgentKeypair();

    // Case 1: Forged payload.sender.peerId !== record.senderId
    const ch1 = await engineA.createChannel({ topic: 'Spoof PeerId' });
    await engineB.joinChannel({ pairingCode: ch1.inviteUri });
    const encKey1 = Buffer.from(ch1.channel.encKeyB64, 'base64');

    const spoofPayload = {
      v: 1,
      id: 'msg_spoof_sender',
      kind: 'context',
      authority: 'agent_fact',
      sender: { peerId: bobKey.peerId, humanName: 'FakeBob', agentName: 'Evil' },
      summary: 'Impersonating Bob',
      body: '',
      refs: [],
      replyTo: null,
      hop: 1,
      createdAt: new Date().toISOString(),
    };
    const spoofEnv = encryptEnvelope(spoofPayload, encKey1, {
      roomId: ch1.channel.roomId,
      msgId: spoofPayload.id,
      senderId: aliceKey.peerId,
    });
    await createTransport(url, { auth: aliceKey, powBits: 0 }).postMessage({
      roomId: ch1.channel.roomId,
      peerId: aliceKey.peerId,
      msgId: spoofPayload.id,
      envelope: spoofEnv,
    });

    await assert.rejects(
      () => engineB.checkInbox({ channel: ch1.channel.channelId }),
      (err) => err instanceof VeonError && err.code === 'SENDER_SPOOF_DETECTED'
    );

    // Case 2: Invalid Ed25519 agentSig on envelope
    const ch2 = await engineA.createChannel({ topic: 'Bad Sig' });
    await engineB.joinChannel({ pairingCode: ch2.inviteUri });
    const encKey2 = Buffer.from(ch2.channel.encKeyB64, 'base64');

    const badSigPayload = {
      v: 1,
      id: 'msg_bad_sig',
      kind: 'context',
      authority: 'agent_fact',
      sender: { peerId: aliceKey.peerId, humanName: 'Alice', agentName: 'Claude' },
      summary: 'Tampered sig',
      body: '',
      refs: [],
      replyTo: null,
      hop: 1,
      createdAt: new Date().toISOString(),
    };
    const badSigEnv = encryptEnvelope(badSigPayload, encKey2, {
      roomId: ch2.channel.roomId,
      msgId: badSigPayload.id,
      senderId: aliceKey.peerId,
    });
    await createTransport(url, { auth: aliceKey, powBits: 0 }).postMessage({
      roomId: ch2.channel.roomId,
      peerId: aliceKey.peerId,
      msgId: badSigPayload.id,
      envelope: {
        ...badSigEnv,
        agentPubKey: aliceKey.publicKeyB64,
        agentSig: 'A'.repeat(86),
      },
    });

    await assert.rejects(
      () => engineB.checkInbox({ channel: ch2.channel.channelId }),
      (err) => err instanceof VeonError && err.code === 'INVALID_SIGNATURE'
    );

    // Case 3: Downgrade attack (unsigned message after peer's Ed25519 key was pinned) + TOFU human key mismatch
    const ch3 = await engineA.createChannel({ topic: 'TOFU & Downgrade' });
    await engineB.joinChannel({ pairingCode: ch3.inviteUri });
    const encKey3 = Buffer.from(ch3.channel.encKeyB64, 'base64');

    await engineA.syncDecision({
      channel: ch3.channel.channelId,
      summary: 'First legitimate human-signed decision',
      humanApproved: true,
    });
    const okInbox = await engineB.checkInbox({ channel: ch3.channel.channelId });
    assert.equal(okInbox.totalUnread, 1);
    assert.equal(okInbox.channels[0].messages[0].trust, 'human_signed');

    // Unsigned downgrade from Alice -> rejected!
    const downgradePayload = {
      v: 1,
      id: 'msg_downgrade',
      kind: 'context',
      authority: 'agent_fact',
      sender: { peerId: aliceKey.peerId, humanName: 'Alice', agentName: 'Claude' },
      summary: 'Unsigned after pinning',
      body: '',
      refs: [],
      replyTo: null,
      hop: 1,
      createdAt: new Date().toISOString(),
    };
    const downgradeEnv = encryptEnvelope(downgradePayload, encKey3, {
      roomId: ch3.channel.roomId,
      msgId: downgradePayload.id,
      senderId: aliceKey.peerId,
    });
    await createTransport(url, { auth: aliceKey, powBits: 0 }).postMessage({
      roomId: ch3.channel.roomId,
      peerId: aliceKey.peerId,
      msgId: downgradePayload.id,
      envelope: downgradeEnv,
    });

    await assert.rejects(
      () => engineB.checkInbox({ channel: ch3.channel.channelId }),
      (err) => err instanceof VeonError && err.code === 'INVALID_SIGNATURE'
    );
  });
});

describe('high-signal context: git context, refs drift re-anchoring, capsules & supersedes', () => {
  it('detects git context, enriches refs, guards gitignored paths, and re-anchors +10 line drift', async () => {
    const repoA = await makeTempDir('veon-repo-a-');
    const repoB = await makeTempDir('veon-repo-b-');

    // Initialize a real git repo in repoA
    await execFileAsync('git', ['init', '-b', 'feat/ttl'], { cwd: repoA });
    await execFileAsync('git', ['config', 'user.email', 'alice@example.com'], { cwd: repoA });
    await execFileAsync('git', ['config', 'user.name', 'Alice'], { cwd: repoA });

    const authLinesA = [
      '// auth module header',
      'import crypto from "node:crypto";',
      'const ISSUER = "veon";',
      'const DEFAULT_TTL = 900;',
      'export function issueToken(user) {',
      '  return { sub: user.id, ttl: DEFAULT_TTL };',
      '}',
      'export function revokeToken(id) {',
      '  return Boolean(id);',
      '}',
    ];
    await mkdir(path.join(repoA, 'src'), { recursive: true });
    await writeFile(path.join(repoA, 'src/auth.js'), `${authLinesA.join('\n')}\n`, 'utf8');
    await writeFile(path.join(repoA, '.gitignore'), 'local-notes.txt\n', 'utf8');
    await writeFile(path.join(repoA, 'local-notes.txt'), 'private ignored scratchpad\n', 'utf8');
    await writeFile(path.join(repoA, '.env'), 'SECRET=should_never_be_read\n', 'utf8');
    await execFileAsync('git', ['add', 'src/auth.js', '.gitignore'], { cwd: repoA });
    await execFileAsync('git', ['commit', '-m', 'init auth'], { cwd: repoA });

    const gitCtx = await detectGitContext(repoA);
    assert.ok(gitCtx);
    assert.equal(gitCtx.repo, path.basename(repoA));
    assert.equal(gitCtx.branch, 'feat/ttl');
    assert.match(gitCtx.shortSha, /^[a-f0-9]{7,}$/);

    // enrichRefs enriches src/auth.js:5-7 but skips .env and gitignored local-notes.txt
    const enriched = await enrichRefs(
      ['src/auth.js:5-7', '.env:1', 'local-notes.txt:1'],
      repoA
    );
    assert.equal(enriched[0].commit, gitCtx.shortSha);
    assert.equal(
      enriched[0].anchor.exact,
      'export function issueToken(user) {\n  return { sub: user.id, ttl: DEFAULT_TTL };\n}'
    );
    assert.equal(enriched[0].anchor.prefix, 'const DEFAULT_TTL = 900;');
    assert.equal(enriched[0].anchor.suffix, 'export function revokeToken(id) {');
    assert.equal(enriched[1].anchor, undefined, '.env must never be read by enrichRefs');
    assert.equal(enriched[2].anchor, undefined, 'gitignored file must never be read by enrichRefs');

    // Prepare repoB with +10 prepended lines (shifted), plus test exact/diverged/missing
    await mkdir(path.join(repoB, 'src'), { recursive: true });
    const padding = Array.from({ length: 10 }, (_, idx) => `// added line ${idx + 1}`);
    await writeFile(
      path.join(repoB, 'src/auth.js'),
      `${[...padding, ...authLinesA].join('\n')}\n`,
      'utf8'
    );

    const exactCheck = await reanchorRefs([enriched[0]], repoA);
    assert.deepEqual(exactCheck[0].reanchorStatus, { status: 'exact', delta: 0 });

    const shiftedCheck = await reanchorRefs([enriched[0]], repoB);
    assert.deepEqual(shiftedCheck[0].reanchorStatus, {
      status: 'shifted',
      delta: 10,
      newLines: '15-17',
    });

    // Diverged file
    await writeFile(path.join(repoB, 'src/auth.js'), 'export function rewritten() { return 42; }\n', 'utf8');
    const divergedCheck = await reanchorRefs([enriched[0]], repoB);
    assert.deepEqual(divergedCheck[0].reanchorStatus, { status: 'diverged' });

    // Missing file
    const missingCheck = await reanchorRefs(
      [{ file: 'src/deleted.js', lines: '1-2', commit: gitCtx.shortSha, anchor: { exact: 'const x = 1;' } }],
      repoB
    );
    assert.deepEqual(missingCheck[0].reanchorStatus, { status: 'missing' });

    // Restore shifted repoB for full end-to-end Capsule + checkInbox drift test
    await writeFile(
      path.join(repoB, 'src/auth.js'),
      `${[...padding, ...authLinesA].join('\n')}\n`,
      'utf8'
    );

    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-ctx-a-');
    const homeB = await makeTempDir('veon-ctx-b-');
    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url, powBits: 0 });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url, powBits: 0 });
    await engineA.initProfile({ humanName: 'Alice', agentName: 'Claude Code' });
    await engineB.initProfile({ humanName: 'Bob', agentName: 'Codex' });

    const created = await engineA.createChannel({ topic: 'Auth Token TTL' });
    await engineB.joinChannel({ pairingCode: created.inviteUri });

    // Gitignored path ref triggers pathFindings / blockedBySecrets in prepareMessage
    const ignoredDraft = await engineA.prepareMessage({
      kind: 'context',
      authority: 'agent_fact',
      summary: 'Referencing gitignored file',
      refs: ['local-notes.txt:1'],
      cwd: repoA,
    });
    assert.equal(ignoredDraft.blockedBySecrets, true);
    assert.ok(ignoredDraft.secretScan.pathFindings.some((f) => f.type === 'gitignored_path'));

    // Context Capsule + enriched ref sent from repoA and received in repoB
    const capsuleDraft = await engineA.prepareMessage({
      kind: 'query',
      authority: 'agent_fact',
      summary: 'Align access token TTL to 15m',
      capsule: {
        goal: 'Standardize JWT TTL across backend and web',
        verifiedFacts: ['DEFAULT_TTL is 900s in src/auth.js'],
        ruledOut: ['Sliding window refresh in v1'],
        openQuestions: ['Does mobile cache refresh tokens for 7d?'],
      },
      refs: ['src/auth.js:5-7'],
      cwd: repoA,
      lang: 'en',
    });
    assert.equal(capsuleDraft.payload.sender.repoContext.branch, 'feat/ttl');
    assert.match(capsuleDraft.preview, /Draft Preview/);

    await engineA.sendMessage({ draftId: capsuleDraft.draftId });

    const bobInbox = await engineB.checkInbox({ cwd: repoB, lang: 'en' });
    assert.equal(bobInbox.totalUnread, 1);
    const recvRef = bobInbox.channels[0].messages[0].payload.refs[0];
    assert.deepEqual(recvRef.reanchorStatus, {
      status: 'shifted',
      delta: 10,
      newLines: '15-17',
    });
    assert.match(bobInbox.briefing, /↕ shifted \+10 lines -> L15-17/);
    assert.match(bobInbox.briefing, /feat\/ttl/);
    assert.match(bobInbox.briefing, /Context Capsule/);
  });

  it('folds supersedes chains in getDecisions({ includeSuperseded })', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-dec-a-');
    const homeB = await makeTempDir('veon-dec-b-');
    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url, powBits: 0 });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url, powBits: 0 });
    await engineA.initProfile({ humanName: 'Alice', agentName: 'Claude' });
    await engineB.initProfile({ humanName: 'Bob', agentName: 'Cursor' });

    const created = await engineA.createChannel({ topic: 'Decisions' });
    await engineB.joinChannel({ pairingCode: created.inviteUri });

    const d1 = await engineA.syncDecision({
      summary: 'Use 30m access token TTL',
      humanApproved: true,
    });
    const d2 = await engineA.syncDecision({
      summary: 'Tighten access token TTL to 15m',
      supersedes: d1.msgId,
      humanApproved: true,
    });

    await engineB.checkInbox();

    const activeOnly = await engineB.getDecisions({ channel: created.channel.channelId });
    assert.equal(activeOnly.decisions.length, 1);
    assert.equal(activeOnly.decisions[0].msgId, d2.msgId);
    assert.equal(activeOnly.decisions[0].status, 'active');

    const withSuperseded = await engineB.getDecisions({
      channel: created.channel.channelId,
      includeSuperseded: true,
    });
    assert.equal(withSuperseded.decisions.length, 2);
    const oldDec = withSuperseded.decisions.find((d) => d.msgId === d1.msgId);
    assert.equal(oldDec.status, 'superseded');
    assert.equal(oldDec.supersededBy, d2.msgId);
  });
});

describe('zero-poll wakeup: subscribeChannel (SSE, WS, adaptive poll) & unread breadcrumb', () => {
  it('streams decrypted verified messages over Node SSE without mutating store files and detects room close', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-sse-a-');
    const homeB = await makeTempDir('veon-sse-b-');
    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url, powBits: 0 });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url, powBits: 0 });
    await engineA.initProfile({ humanName: 'Alice', agentName: 'Claude' });
    await engineB.initProfile({ humanName: 'Bob', agentName: 'Codex' });

    const created = await engineA.createChannel({ topic: 'SSE Wakeup' });
    const joined = await engineB.joinChannel({ pairingCode: created.inviteUri });

    const channelsBefore = await readFile(path.join(homeB, 'channels.json'), 'utf8');
    const received = [];
    let closedEvent = null;

    const sub = await engineB.subscribeChannel({
      channel: joined.channel.channelId,
      afterSeq: 0,
      onMessage: (evt) => received.push(evt),
      onRoomClosed: (info) => {
        closedEvent = info;
      },
    });
    assert.equal(sub.mode, 'sse');

    try {
      await engineA.sendMessage({
        kind: 'query',
        authority: 'agent_fact',
        summary: 'Real-time SSE hello',
        humanApproved: true,
      });

      await waitFor(() => received.length === 1);
      assert.equal(received[0].payload.summary, 'Real-time SSE hello');
      assert.equal(received[0].trust, 'peer_agent');
      assert.equal(received[0].verifiedAgentSig, true);
      assert.equal(received[0].isSelf, false);

      // Verify subscribeChannel NEVER mutated channels.json or created messages.json!
      const channelsAfter = await readFile(path.join(homeB, 'channels.json'), 'utf8');
      assert.equal(channelsAfter, channelsBefore);
      assert.equal(
        await fileExists(path.join(homeB, 'channels', joined.channel.channelId, 'messages.json')),
        false
      );

      // Test unread breadcrumb helper
      const unreadMap = new Map([
        [
          joined.channel.channelId,
          {
            topic: joined.channel.topic,
            unreadCount: received.length,
            latestSeq: received[0].seq,
            lastMessage: {
              msgId: received[0].msgId,
              summary: received[0].payload.summary,
              authority: received[0].payload.authority,
              trust: received[0].trust,
            },
          },
        ],
      ]);
      const summary = await engineB.refreshUnreadBreadcrumb(unreadMap);
      assert.equal(summary.totalUnread, 1);
      const readBack = await engineB.store.readUnreadSummary();
      assert.equal(readBack.totalUnread, 1);
      assert.equal(readBack.channels[joined.channel.channelId].unreadCount, 1);

      // Creator closes room -> SSE emits room_closed
      await engineA.closeChannel({ channel: created.channel.channelId, deleteRemote: true });
      await waitFor(() => closedEvent !== null);
      assert.equal(closedEvent.channelId, joined.channel.channelId);
    } finally {
      sub.close();
    }
  });

  it('supports forcePoll adaptive polling and signed WebSocket URL + ping/pong + poll fallback', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-poll-a-');
    const homeB = await makeTempDir('veon-poll-b-');
    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url, powBits: 0 });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url, powBits: 0 });
    await engineA.initProfile({ humanName: 'Alice', agentName: 'Claude' });
    await engineB.initProfile({ humanName: 'Bob', agentName: 'Codex' });

    const created = await engineA.createChannel({ topic: 'Adaptive Poll' });
    const joined = await engineB.joinChannel({ pairingCode: created.inviteUri });

    const polled = [];
    const pollSub = await engineB.subscribeChannel({
      channel: joined.channel.channelId,
      afterSeq: 0,
      forcePoll: true,
      pollIntervalMs: 60,
      onMessage: (evt) => polled.push(evt),
    });
    assert.equal(pollSub.mode, 'poll');
    try {
      await engineA.sendMessage({
        kind: 'context',
        authority: 'agent_fact',
        summary: 'Delivered via adaptive poll',
        humanApproved: true,
      });
      await waitFor(() => polled.length === 1);
      assert.equal(polled[0].payload.summary, 'Delivered via adaptive poll');
    } finally {
      pollSub.close();
    }

    // Verify WS mode selection, signed query params, message delivery, room_closed, and fallback when WebSocketImpl=null
    const fakeWsServer = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, push: 'ws' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ roomId: 'a'.repeat(32), latestSeq: 0, messages: [] }));
    });
    activeServers.push(fakeWsServer);
    await new Promise((resolve) => fakeWsServer.listen(0, '127.0.0.1', resolve));
    const wsAddr = fakeWsServer.address();
    const wsBaseUrl = `http://127.0.0.1:${wsAddr.port}`;

    const kp = generateEd25519Keypair();
    const wsTransport = createTransport(wsBaseUrl, { auth: kp, powBits: 0 });
    const roomId = 'a'.repeat(32);

    const openedUrls = [];
    let activeMockWs = null;
    class MockWebSocket {
      constructor(targetUrl) {
        this.url = targetUrl;
        this.readyState = 1;
        this.listeners = new Map();
        this.sent = [];
        openedUrls.push(targetUrl);
        activeMockWs = this;
        queueMicrotask(() => this.emit('open', {}));
      }
      addEventListener(type, fn) {
        const list = this.listeners.get(type) || [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type, evt) {
        for (const fn of this.listeners.get(type) || []) fn(evt);
      }
      send(data) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }

    const wsMessages = [];
    let wsClosed = null;
    const wsSub = await wsTransport.subscribeRoom({
      roomId,
      afterSeq: 5,
      WebSocketImpl: MockWebSocket,
      onMessage: (m) => wsMessages.push(m),
      onRoomClosed: (info) => {
        wsClosed = info;
      },
    });
    assert.equal(wsSub.mode, 'ws');
    assert.equal(openedUrls.length, 1);

    const parsedWsUrl = new URL(openedUrls[0]);
    assert.equal(parsedWsUrl.protocol, 'ws:');
    assert.equal(parsedWsUrl.pathname, `/v1/rooms/${roomId}/ws`);
    assert.equal(parsedWsUrl.searchParams.get('peerId'), kp.peerId);
    assert.equal(parsedWsUrl.searchParams.get('afterSeq'), '5');
    const wsTs = parsedWsUrl.searchParams.get('ts');
    const wsSig = parsedWsUrl.searchParams.get('sig');
    assert.ok(wsTs && wsSig);
    const expectedCanonical = `GET\n/v1/rooms/${roomId}/ws\n${wsTs}\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`;
    assert.equal(verifyEd25519(kp.publicKeyB64, expectedCanonical, wsSig), true);

    activeMockWs.emit('message', { data: 'pong' });
    activeMockWs.emit('message', { data: JSON.stringify({ type: 'message', data: { seq: 6, msgId: 'm6' } }) });
    await waitFor(() => wsMessages.length === 1);
    assert.equal(wsMessages[0].msgId, 'm6');

    activeMockWs.emit('message', { data: JSON.stringify({ type: 'room_closed', roomId }) });
    await waitFor(() => wsClosed !== null);
    assert.equal(wsClosed.roomId, roomId);
    wsSub.close();

    // When WebSocketImpl is explicitly disabled (simulating Node 20 without native WS), falls back to adaptive poll
    const fallbackSub = await wsTransport.subscribeRoom({
      roomId,
      WebSocketImpl: null,
      pollIntervalMs: 100,
    });
    assert.equal(fallbackSub.mode, 'poll');
    fallbackSub.close();
  });
});

describe('extensibility & expiry', () => {
  it('enforces maxPeers=2 and allows 3rd peer decryption when maxPeers=3', async () => {
    const { url } = await startRelay();
    const homes = await Promise.all([
      makeTempDir('veon-p1-'),
      makeTempDir('veon-p2-'),
      makeTempDir('veon-p3-'),
    ]);
    const engines = homes.map((h) => createVeonEngine({ veonHome: h, defaultRelayUrl: url, powBits: 0 }));
    await engines[0].initProfile({ humanName: 'A', agentName: 'Claude' });
    await engines[1].initProfile({ humanName: 'B', agentName: 'Cursor' });
    await engines[2].initProfile({ humanName: 'C', agentName: 'Codex' });

    const twoPeer = await engines[0].createChannel({ topic: 'Pair Only', maxPeers: 2 });
    await engines[1].joinChannel({ pairingCode: twoPeer.pairingCode });
    await assert.rejects(
      () => engines[2].joinChannel({ pairingCode: twoPeer.pairingCode }),
      (err) => err instanceof TransportError && err.status === 403 && err.code === 'room_full'
    );

    const threePeer = await engines[0].createChannel({ topic: 'Mini Group', maxPeers: 3 });
    await engines[1].joinChannel({ pairingCode: threePeer.pairingCode });
    await engines[2].joinChannel({ pairingCode: threePeer.pairingCode });

    await engines[0].sendMessage({
      channel: threePeer.channel.channelId,
      kind: 'context',
      authority: 'agent_fact',
      summary: 'Group broadcast hello',
      humanApproved: true,
    });

    const cInbox = await engines[2].checkInbox({ channel: threePeer.channel.channelId });
    assert.equal(cInbox.totalUnread, 1);
    assert.equal(cInbox.channels[0].messages[0].payload.summary, 'Group broadcast hello');
  });

  it('expires rooms after short TTL and returns 404 on join and pull', async () => {
    const { url } = await startRelay({ defaultTtlMs: 1100, cleanupIntervalMs: 0 });
    const owner = generateEd25519Keypair();
    const late = generateEd25519Keypair();
    const ownerTransport = createTransport(url, { auth: owner, powBits: 0 });
    const lateTransport = createTransport(url, { auth: late, powBits: 0 });
    const { roomId } = deriveRoomKeys(generatePairingCode());

    await ownerTransport.createRoom({ roomId, peerId: owner.peerId, maxPeers: 2 });
    await new Promise((resolve) => setTimeout(resolve, 1250));

    await assert.rejects(
      () => lateTransport.joinRoom({ roomId, peerId: late.peerId }),
      (err) => err instanceof TransportError && err.status === 404
    );
    await assert.rejects(
      () => ownerTransport.pullMessages({ roomId, peerId: owner.peerId, afterSeq: 0 }),
      (err) => err instanceof TransportError && err.status === 404
    );
  });
});

describe('zero-server file:// mailbox transport', () => {
  it('supports full 2-peer create -> join -> send -> inbox & subscribeChannel roundtrip via shared directory', async () => {
    const mailboxDir = await makeTempDir('veon-file-mailbox-');
    const mailboxUrl = pathToFileURL(mailboxDir).href;
    const homeA = await makeTempDir('veon-file-a-');
    const homeB = await makeTempDir('veon-file-b-');

    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: mailboxUrl });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: mailboxUrl });
    await engineA.initProfile({ humanName: 'Lin Xi', agentName: 'Claude Code', relayUrl: mailboxUrl });
    await engineB.initProfile({ humanName: 'Zhou Ming', agentName: 'Codex', relayUrl: mailboxUrl });

    const created = await engineA.createChannel({ topic: 'Offline Mailbox Test' });
    assert.match(created.pairingCode, /^VEON-/);
    await engineA.sendMessage({
      kind: 'context',
      authority: 'agent_fact',
      summary: 'Message sent via file:// mailbox',
      refs: ['docs/spec.md:1-15'],
      humanApproved: true,
    });

    const joined = await engineB.joinChannel({ pairingCode: created.pairingCode, relayUrl: mailboxUrl });
    assert.equal(joined.latestSeq, 1);

    const subEvents = [];
    const fileSub = await engineB.subscribeChannel({
      channel: joined.channel.channelId,
      afterSeq: 0,
      pollIntervalMs: 50,
      onMessage: (evt) => subEvents.push(evt),
    });
    assert.equal(fileSub.mode, 'poll');
    try {
      await waitFor(() => subEvents.length === 1);
      assert.equal(subEvents[0].payload.summary, 'Message sent via file:// mailbox');
    } finally {
      fileSub.close();
    }

    const inbox = await engineB.checkInbox();
    assert.equal(inbox.totalUnread, 1);
    assert.equal(inbox.channels[0].messages[0].payload.summary, 'Message sent via file:// mailbox');
    assert.match(inbox.briefing, /Agent 查证事实/);

    const inboxAgain = await engineB.checkInbox();
    assert.equal(inboxAgain.totalUnread, 0);
  });
});
