import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  PAIRING_ALPHABET,
  decryptEnvelope,
  deriveRoomKeys,
  encryptEnvelope,
  formatInviteCode,
  generateId,
  generatePairingCode,
  normalizePairingCode,
  parseInviteInput,
} from '../src/crypto.js';
import { createVeonEngine } from '../src/engine.js';
import { createRelayServer } from '../src/relay-server.js';
import {
  formatDraftPreview,
  formatInboxBriefing,
  normalizeRefs,
  scanForSecrets,
  validateMessagePayload,
} from '../src/protocol.js';

describe('crypto: pairing codes & key derivation', () => {
  it('generates well-formed, unambiguous, unique VEON-XXXX-XXXX-XXXX codes', () => {
    const pattern = new RegExp(
      `^VEON-[${PAIRING_ALPHABET}]{4}-[${PAIRING_ALPHABET}]{4}-[${PAIRING_ALPHABET}]{4}$`
    );
    const seen = new Set();

    for (let i = 0; i < 60; i += 1) {
      const code = generatePairingCode();
      assert.match(code, pattern);
      const body = code.slice(5).replace(/-/g, '');
      assert.doesNotMatch(body, /[0O1IL]/);
      seen.add(code);
    }

    assert.equal(seen.size, 60);
  });

  it('normalizes equivalent pairing code formats (case, hyphens, underscores, whitespace)', () => {
    const canonical = 'VEON-AB23-CD45-EF67';
    assert.equal(normalizePairingCode('  veon-ab23-cd45-ef67  '), canonical);
    assert.equal(normalizePairingCode('veon_ab23 cd45_ef67'), canonical);
    assert.equal(normalizePairingCode('ab23cd45ef67'), canonical);
    assert.equal(normalizePairingCode('  AB23-CD45 EF67 '), canonical);
  });

  it('rejects invalid or too-short pairing codes', () => {
    assert.throws(() => normalizePairingCode(/** @type {any} */ (12345)), /string/i);
    assert.throws(() => normalizePairingCode(''), /empty/i);
    assert.throws(() => normalizePairingCode('   '), /empty/i);
    assert.throws(() => normalizePairingCode('VEON-AB!@-CD34'), /alphanumeric/i);
    assert.throws(() => normalizePairingCode('ABC123'), /at least 8/i);
    assert.throws(() => normalizePairingCode('VEON-12'), /at least 8/i);
  });

  it('derives deterministic, separated roomId and encKey from pairing codes', () => {
    const a = deriveRoomKeys('VEON-AB23-CD45-EF67');
    const b = deriveRoomKeys('  veon_ab23 cd45 ef67 ');
    const c = deriveRoomKeys('VEON-ZZ99-YY88-XX77');

    assert.equal(a.pairingCode, 'VEON-AB23-CD45-EF67');
    assert.equal(a.pairingCode, b.pairingCode);
    assert.equal(a.roomId, b.roomId);
    assert.ok(a.encKey.equals(b.encKey));

    assert.match(a.roomId, /^[a-f0-9]{32}$/);
    assert.ok(Buffer.isBuffer(a.encKey));
    assert.equal(a.encKey.length, 32);
    assert.notEqual(a.roomId, a.encKey.toString('hex'));

    assert.notEqual(a.roomId, c.roomId);
    assert.equal(a.encKey.equals(c.encKey), false);
  });

  it('generates prefixed UUIDv4 identifiers', () => {
    const id = generateId('msg');
    assert.match(id, /^msg_[0-9a-f-]{36}$/i);
  });
});

describe('crypto: AES-256-GCM envelope encryption', () => {
  const { roomId, encKey } = deriveRoomKeys('VEON-2345-6789-ABCD');
  const meta = { roomId, msgId: 'msg_test_001', senderId: 'peer_lin' };
  const sample = {
    v: 1,
    kind: 'context',
    summary: 'API 分页参数统一为 cursor + limit',
    body: '已核对 api/feed.ts，默认返回 20 条。',
    refs: [{ file: 'api/feed.ts', lines: '10-20' }],
  };

  it('roundtrips UTF-8 JSON payloads and uses a fresh random IV each call', () => {
    const env1 = encryptEnvelope(sample, encKey, meta);
    const env2 = encryptEnvelope(sample, encKey, meta);

    assert.equal(env1.v, 1);
    assert.equal(env1.alg, 'aes-256-gcm');
    assert.notEqual(env1.iv, env2.iv);
    assert.notEqual(env1.ciphertext, env2.ciphertext);

    assert.deepEqual(decryptEnvelope(env1, encKey, meta), sample);
    assert.deepEqual(decryptEnvelope(env2, encKey, meta), sample);
  });

  it('fails decryption with wrong key, tampered ciphertext, tampered tag, or tampered AAD', () => {
    const env = encryptEnvelope(sample, encKey, meta);
    const wrongKey = crypto.randomBytes(32);

    assert.throws(() => decryptEnvelope(env, wrongKey, meta), /Decryption failed/);

    const ctBuf = Buffer.from(env.ciphertext, 'base64');
    ctBuf[0] ^= 0xff;
    assert.throws(
      () => decryptEnvelope({ ...env, ciphertext: ctBuf.toString('base64') }, encKey, meta),
      /Decryption failed/
    );

    const tagBuf = Buffer.from(env.tag, 'base64');
    tagBuf[tagBuf.length - 1] ^= 0x01;
    assert.throws(
      () => decryptEnvelope({ ...env, tag: tagBuf.toString('base64') }, encKey, meta),
      /Decryption failed/
    );

    assert.throws(
      () => decryptEnvelope(env, encKey, { ...meta, roomId: 'f'.repeat(32) }),
      /Decryption failed/
    );
    assert.throws(
      () => decryptEnvelope(env, encKey, { ...meta, msgId: 'msg_other' }),
      /Decryption failed/
    );
    assert.throws(
      () => decryptEnvelope(env, encKey, { ...meta, senderId: 'peer_zhou' }),
      /Decryption failed/
    );
  });
});

describe('protocol: secret scanning', () => {
  it('detects and masks sensitive tokens without leaking raw secrets', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
      'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkxpbiJ9.' +
      'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const cases = [
      { expectedType: 'api_key_sk', secret: 'sk-proj1234567890abcdefghij' },
      { expectedType: 'anthropic_key', secret: 'sk-ant-api03-1234567890abcdef' },
      { expectedType: 'github_token', secret: 'ghp_1234567890abcdefghij123456' },
      { expectedType: 'aws_access_key', secret: 'AKIAIOSFODNN7EXAMPLE' },
      { expectedType: 'pem_private_key', secret: '-----BEGIN RSA PRIVATE KEY-----' },
      { expectedType: 'jwt', secret: jwt },
      { expectedType: 'bearer_token', secret: 'Bearer abcdef1234567890ghijklMNOP' },
      { expectedType: 'db_url_with_password', secret: 'postgres://admin:supersecretpw@' },
      { expectedType: 'env_secret', secret: 'API_KEY=my_super_secret_value_99' },
    ];

    for (const { expectedType, secret } of cases) {
      const result = scanForSecrets(`please check config: ${secret}`);
      assert.equal(result.safe, false, `expected secret to be flagged for ${expectedType}`);
      assert.ok(result.findings.length >= 1, `expected findings for ${expectedType}`);
      assert.ok(
        result.findings.some((f) => f.type === expectedType),
        `expected type ${expectedType}, got ${JSON.stringify(result.findings)}`
      );
      for (const finding of result.findings) {
        assert.ok(finding.matchPreview.includes('****'), 'matchPreview must be masked');
        assert.equal(
          finding.matchPreview.includes(secret),
          false,
          `matchPreview leaked raw secret for ${expectedType}`
        );
      }
    }

    const objScan = scanForSecrets({
      summary: 'normal summary',
      body: 'looks fine',
      refs: [{ file: 'src/env.js', note: 'sk-ant-api03-1234567890abcdef' }],
    });
    assert.equal(objScan.safe, false);
    assert.equal(objScan.findings[0].type, 'anthropic_key');
  });

  it('returns safe for normal engineering summaries, file paths, and code snippets', () => {
    const clean = scanForSecrets({
      summary: 'Unified cursor pagination response shape for /v1/feed',
      body: [
        'Use `{ items, nextCursor, hasMore }` instead of offset/total.',
        'Example: `const res = await fetchFeed({ cursor, limit: 20 });`',
      ].join('\n'),
      refs: ['api/feed.ts:10-20', { file: 'src/components/FeedList.tsx', lines: '45-88', note: 'infinite scroll' }],
    });
    assert.deepEqual(clean, { safe: true, findings: [] });
  });
});

describe('protocol: payload validation & refs normalization', () => {
  it('normalizes string and object refs and validates complete payloads', () => {
    assert.deepEqual(normalizeRefs(undefined), []);
    assert.deepEqual(normalizeRefs(null), []);
    assert.deepEqual(normalizeRefs(['api/feed.ts:10-20', 'README.md', { file: 'src/a.js', lines: '5', note: 'entry' }]), [
      { file: 'api/feed.ts', lines: '10-20' },
      { file: 'README.md' },
      { file: 'src/a.js', lines: '5', note: 'entry' },
    ]);

    const payload = validateMessagePayload({
      kind: 'query',
      authority: 'agent_fact',
      sender: { peerId: 'peer_a', humanName: 'Lin Xi', agentName: 'Antigravity' },
      summary: '  Confirm cursor TTL window  ',
      body: 'Currently set to 15m.',
      refs: ['api/feed.ts:10-20'],
    });

    assert.equal(payload.v, 1);
    assert.match(payload.id, /^msg_/);
    assert.equal(payload.summary, 'Confirm cursor TTL window');
    assert.equal(payload.hop, 0);
    assert.equal(payload.replyTo, null);
    assert.deepEqual(payload.refs, [{ file: 'api/feed.ts', lines: '10-20' }]);
    assert.ok(!Number.isNaN(Date.parse(payload.createdAt)));
  });

  it('rejects invalid kind, authority, empty summary, or missing sender fields', () => {
    const validSender = { peerId: 'peer_a', humanName: 'Lin', agentName: 'Cursor' };
    assert.throws(
      () => validateMessagePayload({ kind: 'bogus', authority: 'agent_fact', sender: validSender, summary: 'ok' }),
      /Invalid message kind/
    );
    assert.throws(
      () => validateMessagePayload({ kind: 'context', authority: 'unknown', sender: validSender, summary: 'ok' }),
      /Invalid authority level/
    );
    assert.throws(
      () => validateMessagePayload({ kind: 'context', authority: 'agent_fact', sender: validSender, summary: '   ' }),
      /cannot be empty/
    );
    assert.throws(
      () =>
        validateMessagePayload({
          kind: 'context',
          authority: 'agent_fact',
          sender: { peerId: 'peer_a', humanName: '', agentName: 'Cursor' },
          summary: 'ok',
        }),
      /requires non-empty/
    );
    assert.throws(() => normalizeRefs([':10-20']), /non-empty file path/);
  });
});

describe('protocol: briefing & draft formatting', () => {
  it('renders authority labels, sender distinction, and optional agent guidance', () => {
    const channelMeta = { channelId: 'ch_demo', topic: 'API 分页联调', maxAutoHops: 2 };
    const emptyBriefing = formatInboxBriefing(channelMeta, []);
    assert.match(emptyBriefing, /暂无未读消息/);

    const messages = [
      {
        seq: 1,
        msgId: 'msg_1',
        senderId: 'peer_lin',
        receivedAt: '2026-12-24T01:00:00.000Z',
        payload: {
          id: 'msg_1',
          kind: 'decision',
          authority: 'human_confirmed',
          sender: { peerId: 'peer_lin', humanName: '林夕', agentName: 'Antigravity' },
          summary: '确认采用 cursor 分页',
          body: '保留旧接口两周过渡。',
          refs: [{ file: 'api/feed.ts', lines: '10-20' }],
          hop: 0,
        },
      },
      {
        seq: 2,
        msgId: 'msg_2',
        senderId: 'peer_zhou',
        receivedAt: '2026-12-24T01:05:00.000Z',
        payload: {
          id: 'msg_2',
          kind: 'reply',
          authority: 'agent_fact',
          sender: { peerId: 'peer_zhou', humanName: '周明', agentName: 'Cursor' },
          summary: '前端已封装 useInfiniteFeed',
          hop: 1,
        },
      },
      {
        seq: 3,
        msgId: 'msg_3',
        senderId: 'peer_zhou',
        receivedAt: '2026-12-24T01:06:00.000Z',
        payload: {
          id: 'msg_3',
          kind: 'context',
          authority: 'agent_proposal',
          sender: { peerId: 'peer_zhou', humanName: '周明', agentName: 'Cursor' },
          summary: '建议增加 total 缓存字段',
          hop: 1,
        },
      },
    ];

    const withGuidance = formatInboxBriefing(channelMeta, messages, { includeAgentGuidance: true });
    assert.match(withGuidance, /人类已拍板/);
    assert.match(withGuidance, /Agent 查证事实/);
    assert.match(withGuidance, /Agent 建议·未拍板/);
    assert.match(withGuidance, /林夕（本人确认）/);
    assert.match(withGuidance, /周明 的 Cursor/);
    assert.match(withGuidance, /Agent 处理须知/);
    assert.match(withGuidance, /只做只读排查/);

    const withoutGuidance = formatInboxBriefing(channelMeta, messages, { includeAgentGuidance: false });
    assert.match(withoutGuidance, /人类已拍板/);
    assert.doesNotMatch(withoutGuidance, /Agent 处理须知/);
  });

  it('formats draft preview with authority badge and masked secret warning', () => {
    const rawSecret = 'sk-proj9876543210abcdefghij';
    const preview = formatDraftPreview(
      {
        kind: 'context',
        authority: 'agent_proposal',
        summary: 'Draft with accidental key',
        body: `TOKEN=${rawSecret}`,
        refs: ['src/client.js:12-30'],
        hop: 1,
      },
      { topic: 'Auth 联调', maxAutoHops: 2 }
    );

    assert.match(preview, /Agent 建议·未拍板/);
    assert.match(preview, /检测到疑似敏感信息/);
    const warningSection = preview.slice(preview.indexOf('检测到疑似敏感信息'));
    assert.match(warningSection, /\*\*\*\*/);
    assert.equal(warningSection.includes(rawSecret), false);
  });
});

describe('crypto: invite URI formatting & parsing', () => {
  it('formats HTTPS, subpath, HTTP, and returns null for file:// or empty relay URLs', () => {
    const raw = '4k7m9p2x3q8r';
    const canonical = 'VEON-4K7M-9P2X-3Q8R';

    assert.equal(
      formatInviteCode(raw, 'https://relay.example.com'),
      `veon://${canonical}@relay.example.com`
    );
    assert.equal(
      formatInviteCode(canonical, 'https://relay.example.com/'),
      `veon://${canonical}@relay.example.com`
    );
    assert.equal(
      formatInviteCode(canonical, 'https://example.com/veon/'),
      `veon://${canonical}@example.com/veon`
    );
    assert.equal(
      formatInviteCode(canonical, 'https://relay.example.com:8443'),
      `veon://${canonical}@relay.example.com:8443`
    );
    assert.equal(
      formatInviteCode(canonical, 'http://1.2.3.4:8787'),
      `veon://${canonical}@http://1.2.3.4:8787`
    );
    assert.equal(
      formatInviteCode(canonical, 'http://127.0.0.1:8787/veon/'),
      `veon://${canonical}@http://127.0.0.1:8787/veon`
    );
    assert.equal(formatInviteCode(canonical, 'file:///tmp/veon-mailbox'), null);
    assert.equal(formatInviteCode(canonical, ''), null);
    assert.equal(formatInviteCode(canonical, null), null);
    assert.equal(formatInviteCode(canonical, 'ftp://relay.example.com'), null);
  });

  it('parses plain codes, veon:// URIs, HTTP(S) hash URLs, and rejects invalid inputs', () => {
    const canonical = 'VEON-4K7M-9P2X-3Q8R';

    assert.deepEqual(parseInviteInput('4k7m9p2x3q8r'), {
      pairingCode: canonical,
      relayUrl: null,
      isInviteUri: false,
    });
    assert.deepEqual(parseInviteInput(`  ${canonical}  `), {
      pairingCode: canonical,
      relayUrl: null,
      isInviteUri: false,
    });
    assert.deepEqual(parseInviteInput('veon://4k7m9p2x3q8r@relay.example.com'), {
      pairingCode: canonical,
      relayUrl: 'https://relay.example.com',
      isInviteUri: true,
    });
    assert.deepEqual(parseInviteInput('VEON://VEON-4K7M-9P2X-3Q8R@example.com/veon/'), {
      pairingCode: canonical,
      relayUrl: 'https://example.com/veon',
      isInviteUri: true,
    });
    assert.deepEqual(parseInviteInput(`veon://${canonical}@http://127.0.0.1:8787/`), {
      pairingCode: canonical,
      relayUrl: 'http://127.0.0.1:8787',
      isInviteUri: true,
    });
    assert.deepEqual(parseInviteInput(`https://relay.example.com/veon/#${canonical}`), {
      pairingCode: canonical,
      relayUrl: 'https://relay.example.com/veon',
      isInviteUri: true,
    });
    assert.deepEqual(parseInviteInput('http://127.0.0.1:8787#4k7m9p2x3q8r'), {
      pairingCode: canonical,
      relayUrl: 'http://127.0.0.1:8787',
      isInviteUri: true,
    });

    assert.throws(() => parseInviteInput(/** @type {any} */ (42)), /string/i);
    assert.throws(() => parseInviteInput('   '), /empty/i);
    assert.throws(() => parseInviteInput('veon://VEON-4K7M-9P2X-3Q8R'), /@/i);
    assert.throws(() => parseInviteInput('veon://VEON-4K7M-9P2X-3Q8R@'), /missing relay host/i);
    assert.throws(() => parseInviteInput('veon://VEON-4K7M-9P2X-3Q8R@ftp://host'), /http/i);
    assert.throws(() => parseInviteInput('veon://VEON-4K7M-9P2X-3Q8R@http://'), /malformed|invalid/i);
    assert.throws(() => parseInviteInput('https://relay.example.com'), /#hash/i);
    assert.throws(() => parseInviteInput('https://relay.example.com#'), /#hash/i);
  });

  it('allows joinChannel to auto-extract relayUrl from an invite URI', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'veon-invite-test-'));
    const relay = createRelayServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(tmpRoot, 'relay'),
    });
    const addr = await relay.start();

    try {
      const alice = createVeonEngine({
        veonHome: path.join(tmpRoot, 'alice'),
        defaultRelayUrl: addr.url,
      });
      const bob = createVeonEngine({
        veonHome: path.join(tmpRoot, 'bob'),
        defaultRelayUrl: 'http://127.0.0.1:1', // intentionally unreachable to prove invite URI wins
      });

      const created = await alice.createChannel({ topic: 'Invite URI smoke test' });
      assert.equal(created.inviteCode, `veon://${created.pairingCode}@http://127.0.0.1:${addr.port}`);
      assert.match(created.shareHint, new RegExp(created.inviteCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

      const joined = await bob.joinChannel({ pairingCode: created.inviteCode });
      assert.equal(joined.pairingCode, created.pairingCode);
      assert.equal(joined.relayUrl, addr.url);
      assert.equal(joined.inviteCode, created.inviteCode);
      assert.equal(joined.peerCount, 2);
      assert.equal(joined.channel.roomId, created.channel.roomId);

      await assert.rejects(
        () => bob.joinChannel({ pairingCode: 'veon://VEON-4K7M-9P2X-3Q8R@ftp://bad' }),
        (err) => err && err.code === 'INVALID_PAIRING_CODE'
      );
    } finally {
      await relay.stop();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
