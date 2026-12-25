import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import * as veon from '../src/index.js';

const {
  TransportError,
  VeonError,
  createRelayServer,
  createTransport,
  createVeonEngine,
  deriveRoomKeys,
  generatePairingCode,
} = veon;

const tempDirs = [];
const activeRelays = [];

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

afterEach(async () => {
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
  it('exports core crypto, protocol, store, transport, relay, engine, and MCP APIs', () => {
    for (const key of [
      'PAIRING_ALPHABET',
      'generatePairingCode',
      'normalizePairingCode',
      'deriveRoomKeys',
      'encryptEnvelope',
      'decryptEnvelope',
      'scanForSecrets',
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
      'createMcpServer',
      'startMcpServer',
    ]) {
      assert.ok(key in veon, `missing export ${key} from src/index.js`);
    }
  });
});

describe('async 2-person HTTP relay lifecycle with persistence', () => {
  it('delivers E2EE messages across a relay restart without persisting plaintext', async () => {
    const dataDir = await makeTempDir('veon-relay-data-');
    const homeA = await makeTempDir('veon-home-a-');
    const homeB = await makeTempDir('veon-home-b-');

    const { relay: relay1, url: url1 } = await startRelay({ dataDir });
    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url1 });
    await engineA.initProfile({ humanName: 'Lin Xi', agentName: 'Antigravity', relayUrl: url1 });

    const created = await engineA.createChannel({ topic: 'API 分页联调' });
    assert.match(created.pairingCode, /^VEON-/);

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
    assert.equal(draft.blockedBySecrets, false);
    assert.match(draft.preview, /Agent 查证事实/);

    const sent = await engineA.sendMessage({ draftId: draft.draftId });
    assert.equal(sent.sent, true);
    assert.equal(sent.seq, 1);

    // Zero-knowledge verification: persisted relay state must not contain any plaintext.
    const rawState = await readFile(path.join(dataDir, 'relay-state.json'), 'utf8');
    for (const needle of [secretSummary, secretBody, 'unique_feed_pagination.ts', 'Lin Xi', 'Antigravity', 'API 分页联调']) {
      assert.equal(rawState.includes(needle), false, `relay-state.json leaked plaintext "${needle}"`);
    }

    // Stop and restart relay backed by the same dataDir.
    await relay1.stop();
    activeRelays.pop();
    const { url: url2 } = await startRelay({ dataDir });

    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url2 });
    await engineB.initProfile({ humanName: 'Zhou Ming', agentName: 'Cursor', relayUrl: url2 });

    const joined = await engineB.joinChannel({ pairingCode: created.pairingCode, relayUrl: url2 });
    assert.equal(joined.latestSeq, 1);

    const inbox1 = await engineB.checkInbox();
    assert.equal(inbox1.totalUnread, 1);
    assert.equal(inbox1.channels[0].messages[0].payload.summary, secretSummary);
    assert.equal(inbox1.channels[0].messages[0].payload.body, secretBody);
    assert.match(inbox1.briefing, /\[Agent 查证事实\]/);
    assert.match(inbox1.briefing, /Agent 处理须知/);

    const inbox2 = await engineB.checkInbox();
    assert.equal(inbox2.totalUnread, 0);
  });
});

describe('guardrails: approval, secret scan, and hop circuit breaker', () => {
  it('blocks direct send without approval and blocks detected secrets unless allowed', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-guard-a-');
    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url });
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
    assert.equal(secretDraft.secretScan.safe, false);

    await assert.rejects(
      () => engineA.sendMessage({ draftId: secretDraft.draftId }),
      (err) => err instanceof VeonError && err.code === 'SECRET_DETECTED'
    );

    const allowed = await engineA.sendMessage({ draftId: secretDraft.draftId, allowSecrets: true });
    assert.equal(allowed.sent, true);

    const cleanSend = await engineA.sendMessage({
      kind: 'context',
      authority: 'agent_fact',
      summary: 'Redacted config check',
      body: 'OPENAI_API_KEY=[REDACTED]',
      humanApproved: true,
    });
    assert.equal(cleanSend.sent, true);
  });

  it('enforces maxAutoHops circuit breaker while allowing human_confirmed decisions (hop=0)', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-hop-a-');
    const homeB = await makeTempDir('veon-hop-b-');

    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: url });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: url });
    await engineA.initProfile({ humanName: 'Lin Xi', agentName: 'Antigravity', relayUrl: url });
    await engineB.initProfile({ humanName: 'Zhou Ming', agentName: 'Cursor', relayUrl: url });

    const created = await engineA.createChannel({ topic: 'Hop Test', maxAutoHops: 2 });
    await engineB.joinChannel({ pairingCode: created.pairingCode, maxAutoHops: 2 });

    // Hop 1: A -> B
    const msg1 = await engineA.sendMessage({
      kind: 'query',
      authority: 'agent_fact',
      summary: 'Question at hop 1',
      humanApproved: true,
    });
    assert.equal(msg1.hop, 1);

    // Hop 2: B pulls & replies -> A
    const bInbox1 = await engineB.checkInbox();
    assert.equal(bInbox1.totalUnread, 1);
    const msg2 = await engineB.sendMessage({
      kind: 'reply',
      authority: 'agent_fact',
      summary: 'Reply at hop 2',
      replyTo: msg1.msgId,
      humanApproved: true,
    });
    assert.equal(msg2.hop, 2);

    // Hop 3: A pulls & tries auto-reply -> blocked
    const aInbox = await engineA.checkInbox();
    assert.equal(aInbox.totalUnread, 1);
    await assert.rejects(
      () =>
        engineA.prepareMessage({
          kind: 'reply',
          authority: 'agent_fact',
          summary: 'Auto reply would be hop 3',
          replyTo: msg2.msgId,
        }),
      (err) => err instanceof VeonError && err.code === 'HOP_LIMIT_EXCEEDED'
    );

    // Human-confirmed decision resets hop to 0 and succeeds
    const decision = await engineA.syncDecision({
      summary: 'Confirmed: ship cursor pagination behind flag',
      replyTo: msg2.msgId,
      humanApproved: true,
    });
    assert.equal(decision.synced, true);
    assert.equal(decision.hop, 0);

    const bInbox2 = await engineB.checkInbox();
    assert.equal(bInbox2.totalUnread, 1);
    const bDecisions = await engineB.getDecisions();
    assert.equal(bDecisions.channels[0].decisions.length, 1);
    assert.equal(bDecisions.channels[0].decisions[0].summary, 'Confirmed: ship cursor pagination behind flag');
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
    const engines = homes.map((h) => createVeonEngine({ veonHome: h, defaultRelayUrl: url }));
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
    const transport = createTransport(url);
    const { roomId } = deriveRoomKeys(generatePairingCode());

    await transport.createRoom({ roomId, peerId: 'peer_owner', maxPeers: 2 });
    await new Promise((resolve) => setTimeout(resolve, 1250));

    await assert.rejects(
      () => transport.joinRoom({ roomId, peerId: 'peer_late' }),
      (err) => err instanceof TransportError && err.status === 404
    );
    await assert.rejects(
      () => transport.pullMessages({ roomId, peerId: 'peer_owner', afterSeq: 0 }),
      (err) => err instanceof TransportError && err.status === 404
    );
  });
});

describe('zero-server file:// mailbox transport', () => {
  it('supports full 2-peer create -> join -> send -> inbox roundtrip via shared directory', async () => {
    const mailboxDir = await makeTempDir('veon-file-mailbox-');
    const mailboxUrl = pathToFileURL(mailboxDir).href;
    const homeA = await makeTempDir('veon-file-a-');
    const homeB = await makeTempDir('veon-file-b-');

    const engineA = createVeonEngine({ veonHome: homeA, defaultRelayUrl: mailboxUrl });
    const engineB = createVeonEngine({ veonHome: homeB, defaultRelayUrl: mailboxUrl });
    await engineA.initProfile({ humanName: 'Lin Xi', agentName: 'Claude Code', relayUrl: mailboxUrl });
    await engineB.initProfile({ humanName: 'Zhou Ming', agentName: 'Codex', relayUrl: mailboxUrl });

    const created = await engineA.createChannel({ topic: 'Offline Mailbox Test' });
    await engineA.sendMessage({
      kind: 'context',
      authority: 'agent_fact',
      summary: 'Message sent via file:// mailbox',
      refs: ['docs/spec.md:1-15'],
      humanApproved: true,
    });

    const joined = await engineB.joinChannel({ pairingCode: created.pairingCode, relayUrl: mailboxUrl });
    assert.equal(joined.latestSeq, 1);

    const inbox = await engineB.checkInbox();
    assert.equal(inbox.totalUnread, 1);
    assert.equal(inbox.channels[0].messages[0].payload.summary, 'Message sent via file:// mailbox');
    assert.match(inbox.briefing, /Agent 查证事实/);

    const inboxAgain = await engineB.checkInbox();
    assert.equal(inboxAgain.totalUnread, 0);
  });
});
