import { execFile } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createVeonEngine, VeonError } from './engine.js';
import { startMcpServer } from './mcp-server.js';
import {
  AUTHORITY_LEVELS,
  DEFAULT_MAX_AUTO_HOPS,
  DEFAULT_MAX_PEERS,
  DEFAULT_RELAY_URL,
  DEFAULT_TTL_HOURS,
  MESSAGE_KINDS,
} from './protocol.js';
import { createRelayServer } from './relay-server.js';
import { resolveVeonHome } from './store.js';

const PACKAGE_VERSION = '0.1.0';
const BIN_PATH = fileURLToPath(new URL('../bin/veon.js', import.meta.url));
const VALID_SETUP_CLIENTS = new Set(['all', 'claude', 'cursor', 'codex', 'antigravity']);

const HELP_TEXT = `veon-mcp ${PACKAGE_VERSION} — Async E2EE Pairing Bridge for Humans & AI Agents

Quick 2-person async workflow / 两人异步协作速览:
  1. Start relay (or use shared URL):  veon relay
  2. Alice creates a channel:          veon create --topic "Auth refactor"
  3. Bob joins with pairing code:      veon join VEON-XXXX-XXXX-XXXX
  4. Send structured E2EE context:     veon send --summary "Need token TTL check" --ref src/auth.js:12-40
  5. Teammate checks inbox anytime:    veon inbox
  6. Sync a human-confirmed decision:  veon decisions --sync --summary "Keep 15m TTL" --yes

Commands:
  init       Initialize or update local profile (~/.veon/profile.json)
               [--name <human>] [--agent <agent>] [--relay <url>] [--json]
  relay      Start the zero-knowledge E2EE async relay server
               [--host 127.0.0.1] [--port 8787] [--data-dir <dir>]
               [--ttl-hours 24] [--rate-limit 240]
  create     Create an encrypted channel and print its Pairing Code
               [--topic <text>] [--name <human>] [--agent <agent>] [--relay <url>]
               [--max-peers ${DEFAULT_MAX_PEERS}] [--ttl-hours ${DEFAULT_TTL_HOURS}] [--max-hops ${DEFAULT_MAX_AUTO_HOPS}]
               [--code <customCode>] [--json]
  join       Join an existing channel using a pairing code or invite URI
               <pairing-code-or-invite-uri> [--topic <text>] [--name <human>] [--agent <agent>]
               [--relay <url>] [--max-hops <n>] [--json]
  channels   List local/synced channels (alias: ls)
               [--all] [--no-sync] [--json]
  send       Stage and send an E2EE message (requires confirmation unless --yes)
               [channel] --summary <text> [--body <text>]
               [--kind ${MESSAGE_KINDS.join('|')}]
               [--authority ${AUTHORITY_LEVELS.join('|')}]
               [--ref <file:lines>]... [--reply-to <msgId>]
               [--draft <draftId>] [--yes] [--allow-secrets] [--json]
  inbox      Read incoming peer messages (marks read unless --peek)
               [channel] [--history] [--peek] [--include-self] [--limit 50] [--json]
  decisions  List synced decisions or record a human-confirmed decision
               [channel] [--sync --summary <text> [--body <text>] [--ref <file:lines>]...
               [--reply-to <msgId>] [--draft <draftId>] [--yes] [--allow-secrets]] [--json]
  watch      Poll inbox without consuming unread cursor (optional macOS notify)
               [channel] [--interval 10] [--notify] [--json]
  close      Close a channel locally (and optionally delete remote room)
               <channel> [--delete-remote] [--json]
  status     Show profile, VEON_HOME, channels, and relay health (alias: doctor)
               [--relay <url>] [--json]
  setup      Print MCP config snippets for Claude Code / Cursor / Codex / Antigravity
               [--client all|claude|cursor|codex|antigravity] [--relay <url>]
               [--name <human>] [--agent <agent>]
  mcp        Start the MCP stdio server (no banner/logs on stdout)
  help       Show this help message
  --version  Print version
`;

function parseStrictArgs(args, options) {
  return parseArgs({
    args,
    options,
    allowPositionals: true,
    strict: true,
  });
}

function parseNumberOption(raw, name, { min, max, integer = false } = {}) {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || (integer && !Number.isInteger(num))) {
    throw new Error(`Invalid --${name}: expected a valid ${integer ? 'integer' : 'number'}.`);
  }
  if (min !== undefined && num < min) {
    throw new Error(`Invalid --${name}: must be >= ${min}.`);
  }
  if (max !== undefined && num > max) {
    throw new Error(`Invalid --${name}: must be <= ${max}.`);
  }
  return num;
}

function formatJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function mergeChannelResult(res) {
  if (!res || typeof res !== 'object') return {};
  return res.channel && typeof res.channel === 'object' ? { ...res.channel, ...res } : res;
}

function formatChannelLine(ch) {
  const id = ch.channelId || ch.id || '-';
  const topic = ch.topic || '(untitled)';
  const status = ch.status || 'active';
  const peers = `${ch.peerCount ?? '?'}/${ch.maxPeers ?? DEFAULT_MAX_PEERS}`;
  const unread = ch.unreadEstimate ?? ch.unread ?? ch.unreadCount ?? 0;
  const decisions = ch.decisionsCount ?? ch.decisions ?? ch.decisionCount ?? 0;
  const expires = ch.expiresAt || '-';
  const code = ch.pairingCode || '-';
  return [
    `${id}  [${status}]  ${topic}`,
    `  pairingCode: ${code}  peers: ${peers}  unread: ${unread}  decisions: ${decisions}`,
    `  expiresAt:   ${expires}`,
  ].join('\n');
}

function formatDecisionEntry(item) {
  const p = item?.payload || item || {};
  const seq = item?.seq !== undefined ? `#${item.seq}` : '';
  const ts = item?.recordedAt || item?.receivedAt || p.createdAt || '';
  const by = p.sender?.humanName || item?.humanName || item?.senderId || 'confirmed';
  const summary = item?.summary ?? p.summary ?? '';
  const body = item?.body ?? p.body ?? '';
  const header = [seq, ts, by].filter(Boolean).join(' · ');
  const lines = [`- ${header ? `[${header}] ` : ''}${summary}`];
  if (body && body.trim()) {
    lines.push(`  ${body.trim().replace(/\n/g, '\n  ')}`);
  }
  return lines.join('\n');
}

function extractInboxItems(result) {
  if (!result) return [];
  if (Array.isArray(result)) {
    return result.flatMap((entry) => extractInboxItems(entry));
  }
  if (Array.isArray(result.results)) {
    return result.results.flatMap((entry) => extractInboxItems(entry));
  }
  if (Array.isArray(result.channels)) {
    return result.channels.flatMap((entry) => extractInboxItems(entry));
  }
  const ch = result.channel || {};
  const channelId = result.channelId || ch.channelId || ch.id || '';
  const topic = result.topic || ch.topic || channelId || 'channel';
  if (Array.isArray(result.messages)) {
    return result.messages.map((msg) => ({ channelId, topic, msg }));
  }
  return [];
}

function notifyMac(title, body) {
  if (process.platform !== 'darwin') return;
  // Pass title/body via argv to avoid AppleScript string interpolation/injection.
  const script = [
    'on run argv',
    '  display notification (item 2 of argv) with title (item 1 of argv)',
    'end run',
  ].join('\n');
  execFile('osascript', ['-e', script, String(title), String(body)], () => {});
}

function waitForShutdownSignal() {
  return new Promise((resolve) => {
    const onSignal = (sig) => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      resolve(sig);
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  });
}

async function promptConfirm(promptText, { stdin, output }) {
  const rl = readline.createInterface({ input: stdin, output });
  try {
    const answer = await rl.question(promptText);
    const normalized = answer.trim().toLowerCase();
    return normalized === 'y' || normalized === 'yes';
  } finally {
    rl.close();
  }
}

function formatError(err) {
  const lines = [];
  if (err instanceof VeonError) {
    lines.push(`Error [${err.code || 'veon_error'}]: ${err.message}`);
    const findings = err.details?.findings || err.details?.secretScan?.findings;
    if (Array.isArray(findings) && findings.length > 0) {
      lines.push('Detected potential secrets (masked):');
      for (const f of findings) {
        lines.push(`  - ${f.type}: ${f.matchPreview}`);
      }
      lines.push('Pass --allow-secrets only if you intentionally reviewed and approved sending this.');
    }
  } else {
    const message = err instanceof Error ? err.message : String(err);
    lines.push(`Error: ${message}`);
  }
  if (process.env.VEON_DEBUG === '1' && err instanceof Error && err.stack) {
    lines.push(err.stack);
  }
  return `${lines.join('\n')}\n`;
}

function buildSetupBlocks({ client, relayUrl, humanName, agentName }) {
  const env = {};
  if (relayUrl) env.VEON_RELAY_URL = relayUrl;
  if (humanName) env.VEON_NAME = humanName;
  if (agentName) env.VEON_AGENT = agentName;
  const hasEnv = Object.keys(env).length > 0;

  const jsonServer = {
    command: 'node',
    args: [BIN_PATH, 'mcp'],
    ...(hasEnv ? { env } : {}),
  };
  const mcpJson = JSON.stringify({ mcpServers: { veon: jsonServer } }, null, 2);

  const envFlags = Object.entries(env)
    .map(([k, v]) => `-e ${k}=${JSON.stringify(v)}`)
    .join(' ');
  const claudeAddCmd = `claude mcp add veon${envFlags ? ` ${envFlags}` : ''} -- node ${JSON.stringify(BIN_PATH)} mcp`;

  const tomlLines = [
    '[mcp_servers.veon]',
    'command = "node"',
    `args = [${JSON.stringify(BIN_PATH)}, "mcp"]`,
  ];
  if (hasEnv) {
    tomlLines.push('', '[mcp_servers.veon.env]');
    for (const [k, v] of Object.entries(env)) {
      tomlLines.push(`${k} = ${JSON.stringify(v)}`);
    }
  }

  const sections = [];
  const want = (name) => client === 'all' || client === name;

  if (want('claude')) {
    sections.push(
      [
        '## Claude Code',
        'Option A — CLI:',
        `  ${claudeAddCmd}`,
        '',
        'Option B — .mcp.json:',
        mcpJson,
      ].join('\n')
    );
  }

  if (want('cursor')) {
    sections.push(['## Cursor (~/.cursor/mcp.json)', mcpJson].join('\n'));
  }

  if (want('codex')) {
    sections.push(['## Codex (~/.codex/config.toml)', tomlLines.join('\n')].join('\n'));
  }

  if (want('antigravity')) {
    sections.push(['## Antigravity (mcp_config.json)', mcpJson].join('\n'));
  }

  return sections.join('\n\n');
}

function getEngine(io) {
  return io.engine || createVeonEngine();
}

async function cmdInit(args, ctx) {
  const { values } = parseStrictArgs(args, {
    name: { type: 'string' },
    agent: { type: 'string' },
    relay: { type: 'string' },
    json: { type: 'boolean', default: false },
  });
  const engine = getEngine(ctx.io);
  const input = {};
  if (values.name !== undefined) input.humanName = values.name;
  if (values.agent !== undefined) input.agentName = values.agent;
  if (values.relay !== undefined) input.relayUrl = values.relay;

  const profile = Object.keys(input).length > 0
    ? await engine.initProfile(input)
    : await engine.getProfile();

  if (values.json) {
    ctx.out(formatJson(profile));
    return 0;
  }

  ctx.out(
    [
      'Veon profile:',
      `  Home:      ${resolveVeonHome()}`,
      `  Peer ID:   ${profile.peerId || '-'}`,
      `  Human:     ${profile.humanName || '-'}`,
      `  Agent:     ${profile.agentName || '-'}`,
      `  Relay URL: ${profile.effectiveRelayUrl || profile.defaultRelayUrl || profile.relayUrl || DEFAULT_RELAY_URL}`,
    ].join('\n') + '\n'
  );
  return 0;
}

async function cmdRelay(args, ctx) {
  const { values } = parseStrictArgs(args, {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '8787' },
    'data-dir': { type: 'string' },
    'ttl-hours': { type: 'string', default: String(DEFAULT_TTL_HOURS) },
    'rate-limit': { type: 'string', default: '240' },
  });

  const port = parseNumberOption(values.port, 'port', { min: 0, max: 65535, integer: true });
  const ttlHours = parseNumberOption(values['ttl-hours'], 'ttl-hours', { min: 0.001 });
  const rateLimitPerMinute = parseNumberOption(values['rate-limit'], 'rate-limit', { min: 0, integer: true });
  const dataDir = values['data-dir']
    ? path.resolve(values['data-dir'])
    : path.join(resolveVeonHome(), 'relay-data');

  const relay = createRelayServer({
    host: values.host,
    port,
    dataDir,
    defaultTtlMs: Math.round(ttlHours * 3600_000),
    rateLimitPerMinute,
  });

  const addr = await relay.start();
  ctx.out(
    [
      `Veon E2EE Async Relay listening on ${addr.url}`,
      `  Data dir:     ${dataDir}`,
      `  Default TTL:  ${ttlHours}h`,
      `  Rate limit:   ${rateLimitPerMinute}/min`,
      '  Zero-knowledge mode: relay only stores opaque AES-256-GCM ciphertext.',
      '  Press Ctrl+C to stop.',
    ].join('\n') + '\n'
  );

  const signal = await waitForShutdownSignal();
  ctx.out(`\nReceived ${signal}, shutting down relay...\n`);
  await relay.stop();
  return 0;
}

async function cmdCreate(args, ctx) {
  const { values } = parseStrictArgs(args, {
    topic: { type: 'string' },
    name: { type: 'string' },
    agent: { type: 'string' },
    relay: { type: 'string' },
    'max-peers': { type: 'string' },
    'ttl-hours': { type: 'string' },
    'max-hops': { type: 'string' },
    code: { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  const maxPeers = parseNumberOption(values['max-peers'], 'max-peers', { min: 2, max: 16, integer: true });
  const ttlHours = parseNumberOption(values['ttl-hours'], 'ttl-hours', { min: 0.001, max: 168 });
  const maxAutoHops = parseNumberOption(values['max-hops'], 'max-hops', { min: 1, max: 10, integer: true });

  const engine = getEngine(ctx.io);
  const res = await engine.createChannel({
    topic: values.topic,
    humanName: values.name,
    agentName: values.agent,
    relayUrl: values.relay,
    maxPeers,
    ttlHours,
    maxAutoHops,
    pairingCode: values.code,
  });

  if (values.json) {
    ctx.out(formatJson(res));
    return 0;
  }

  const ch = mergeChannelResult(res);
  const relayUrl = ch.relayUrl || values.relay || DEFAULT_RELAY_URL;
  const inviteCode = res.inviteCode || null;
  const joinCmd = inviteCode
    ? `veon join ${inviteCode}`
    : (relayUrl && relayUrl !== DEFAULT_RELAY_URL
        ? `veon join ${ch.pairingCode} --relay ${relayUrl}`
        : `veon join ${ch.pairingCode}`);

  const lines = [
    'Channel created / 频道已创建',
    '',
    `  Pairing Code: ${ch.pairingCode}`,
    ...(inviteCode ? [`  Invite URI:   ${inviteCode}`] : []),
    `  Channel ID:   ${ch.channelId || '-'}`,
    `  Topic:        ${ch.topic || '(untitled)'}`,
    `  Relay URL:    ${relayUrl}`,
    `  Max Peers:    ${ch.maxPeers ?? maxPeers ?? DEFAULT_MAX_PEERS}`,
    `  Max AutoHops: ${ch.maxAutoHops ?? maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS}`,
    `  Expires At:   ${ch.expiresAt || '-'}`,
  ];
  if (inviteCode) {
    lines.push('', `  一键邀请串（含中继地址）: ${inviteCode}`);
  }
  lines.push('', 'Share with your teammate / 发给队友加入:', `  ${joinCmd}`);
  ctx.out(`${lines.join('\n')}\n`);
  return 0;
}

async function cmdJoin(args, ctx) {
  const { values, positionals } = parseStrictArgs(args, {
    topic: { type: 'string' },
    name: { type: 'string' },
    agent: { type: 'string' },
    relay: { type: 'string' },
    'max-hops': { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  const pairingCode = positionals[0];
  if (!pairingCode) {
    throw new Error('Missing pairing code. Usage: veon join <pairing-code-or-invite-uri>');
  }

  const maxAutoHops = parseNumberOption(values['max-hops'], 'max-hops', { min: 1, max: 10, integer: true });
  const engine = getEngine(ctx.io);
  const res = await engine.joinChannel({
    pairingCode,
    topic: values.topic,
    humanName: values.name,
    agentName: values.agent,
    relayUrl: values.relay,
    maxAutoHops,
  });

  if (values.json) {
    ctx.out(formatJson(res));
    return 0;
  }

  const ch = mergeChannelResult(res);
  const latestSeq = ch.latestSeq ?? ch.remote?.latestSeq ?? 0;
  const lines = [
    'Joined channel / 已加入频道',
    `  Channel ID: ${ch.channelId || '-'}`,
    `  Topic:      ${ch.topic || '(untitled)'}`,
    `  Relay URL:  ${ch.relayUrl || values.relay || DEFAULT_RELAY_URL}`,
    `  Peers:      ${ch.peerCount ?? '?'}/${ch.maxPeers ?? DEFAULT_MAX_PEERS}`,
    `  Expires At: ${ch.expiresAt || '-'}`,
  ];
  if (latestSeq > 0) {
    lines.push('', `Messages waiting (latest seq #${latestSeq}). Run: veon inbox ${ch.channelId || ''}`.trimEnd());
  } else {
    lines.push('', 'No messages yet. You can check anytime with: veon inbox');
  }
  ctx.out(`${lines.join('\n')}\n`);
  return 0;
}

async function cmdChannels(args, ctx) {
  const { values } = parseStrictArgs(args, {
    all: { type: 'boolean', default: false },
    'no-sync': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
  });

  const engine = getEngine(ctx.io);
  const res = await engine.listChannels({
    includeClosed: values.all,
    syncRemote: !values['no-sync'],
  });
  const channels = Array.isArray(res) ? res : (res?.channels || []);

  if (values.json) {
    ctx.out(formatJson(channels));
    return 0;
  }

  if (channels.length === 0) {
    ctx.out('暂无频道。运行 veon create 或 veon join <pairing-code> 开始。\n');
    return 0;
  }

  ctx.out(`${channels.map(formatChannelLine).join('\n\n')}\n`);
  return 0;
}

async function cmdSend(args, ctx) {
  const { values, positionals } = parseStrictArgs(args, {
    summary: { type: 'string' },
    body: { type: 'string' },
    kind: { type: 'string' },
    authority: { type: 'string' },
    ref: { type: 'string', multiple: true },
    'reply-to': { type: 'string' },
    draft: { type: 'string' },
    yes: { type: 'boolean', short: 'y', default: false },
    'allow-secrets': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
  });

  const channel = positionals[0];
  const engine = getEngine(ctx.io);

  if (values.draft) {
    const receipt = await engine.sendMessage({
      draftId: values.draft,
      channel,
      humanApproved: true,
      allowSecrets: values['allow-secrets'],
    });
    if (values.json) {
      ctx.out(formatJson(receipt));
      return 0;
    }
    const seq = receipt?.seq ?? receipt?.message?.seq ?? '?';
    ctx.out(`已加密发送 (seq #${seq})，队友随时可收。\n`);
    return 0;
  }

  if (!values.summary) {
    throw new Error('Missing --summary <text> (or pass --draft <draftId> to send a staged draft).');
  }

  const draft = await engine.prepareMessage({
    channel,
    kind: values.kind,
    authority: values.authority,
    summary: values.summary,
    body: values.body,
    refs: values.ref,
    replyTo: values['reply-to'],
    allowSecrets: values['allow-secrets'],
  });
  const draftId = draft?.draftId || draft?.id;

  let shouldSend = values.yes;
  if (!shouldSend) {
    if (!values.json && draft?.preview) {
      ctx.out(`${draft.preview}\n\n`);
    }
    if (ctx.isTTY) {
      const promptOutput = values.json ? ctx.io.stderr : ctx.io.stdout;
      shouldSend = await promptConfirm('确认发送？[y/N] ', {
        stdin: ctx.io.stdin,
        output: promptOutput,
      });
    } else {
      if (values.json) {
        ctx.out(formatJson({ staged: true, sent: false, draftId, draft }));
      } else {
        ctx.out(
          `草稿已暂存 (${draftId})。非交互环境下不会自动发送。\n` +
            `请确认后运行: veon send --draft ${draftId}\n` +
            '或在下次直接附带 --yes 参数。\n'
        );
      }
      return 0;
    }
  }

  if (!shouldSend) {
    if (values.json) {
      ctx.out(formatJson({ staged: true, sent: false, draftId, draft }));
    } else {
      ctx.out(`已暂存草稿 ${draftId}，确认后可运行 veon send --draft ${draftId} 发送\n`);
    }
    return 0;
  }

  const receipt = await engine.sendMessage({
    draftId,
    channel,
    humanApproved: true,
    allowSecrets: values['allow-secrets'],
  });

  if (values.json) {
    ctx.out(formatJson(receipt));
    return 0;
  }

  const seq = receipt?.seq ?? receipt?.message?.seq ?? '?';
  ctx.out(`已加密发送 (seq #${seq})，队友随时可收。\n`);
  return 0;
}

async function cmdInbox(args, ctx) {
  const { values, positionals } = parseStrictArgs(args, {
    history: { type: 'boolean', default: false },
    peek: { type: 'boolean', default: false },
    'include-self': { type: 'boolean', default: false },
    limit: { type: 'string', default: '50' },
    json: { type: 'boolean', default: false },
  });

  const limit = parseNumberOption(values.limit, 'limit', { min: 1, max: 500, integer: true });
  const engine = getEngine(ctx.io);
  const res = await engine.checkInbox({
    channel: positionals[0],
    markRead: !values.peek,
    includeHistory: values.history,
    includeSelf: values['include-self'],
    limit,
    includeAgentGuidance: false,
  });

  if (values.json) {
    ctx.out(formatJson(res));
    return 0;
  }

  if (typeof res?.briefing === 'string' && res.briefing.trim()) {
    ctx.out(`${res.briefing.trimEnd()}\n`);
    return 0;
  }

  if (Array.isArray(res?.results)) {
    const blocks = res.results
      .map((r) => (typeof r?.briefing === 'string' ? r.briefing.trim() : ''))
      .filter(Boolean);
    ctx.out(blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '暂无新消息。\n');
    return 0;
  }

  const items = extractInboxItems(res);
  if (items.length === 0) {
    ctx.out('暂无新消息。\n');
    return 0;
  }

  const lines = items.map(({ topic, msg }) => {
    const p = msg?.payload || {};
    const who = p.sender?.humanName || msg?.senderId || 'peer';
    return `#${msg?.seq ?? '?'} [${topic}] ${who}: ${p.summary || ''}`;
  });
  ctx.out(`${lines.join('\n')}\n`);
  return 0;
}

async function cmdDecisions(args, ctx) {
  const { values, positionals } = parseStrictArgs(args, {
    sync: { type: 'boolean', default: false },
    summary: { type: 'string' },
    body: { type: 'string' },
    ref: { type: 'string', multiple: true },
    'reply-to': { type: 'string' },
    draft: { type: 'string' },
    yes: { type: 'boolean', short: 'y', default: false },
    'allow-secrets': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
  });

  const channel = positionals[0];
  const engine = getEngine(ctx.io);

  if (values.sync) {
    if (values.draft) {
      const receipt = await engine.syncDecision({
        channel,
        draftId: values.draft,
        humanApproved: true,
        allowSecrets: values['allow-secrets'],
      });
      if (values.json) {
        ctx.out(formatJson(receipt));
        return 0;
      }
      const seq = receipt?.seq ?? receipt?.message?.seq ?? '?';
      ctx.out(`决定已同步 (seq #${seq})。\n`);
      return 0;
    }

    if (!values.summary) {
      throw new Error('Missing --summary <text> for --sync (or pass --draft <draftId>).');
    }

    if (!values.yes) {
      const draft = await engine.prepareMessage({
        channel,
        kind: 'decision',
        authority: 'human_confirmed',
        summary: values.summary,
        body: values.body,
        refs: values.ref,
        replyTo: values['reply-to'],
        allowSecrets: values['allow-secrets'],
      });
      const draftId = draft?.draftId || draft?.id;
      if (!values.json && draft?.preview) {
        ctx.out(`${draft.preview}\n\n`);
      }
      if (!ctx.isTTY) {
        if (values.json) {
          ctx.out(formatJson({ staged: true, synced: false, draftId, draft }));
        } else {
          ctx.out(`决定草稿已暂存 (${draftId})。确认后可运行: veon decisions --sync --draft ${draftId}\n`);
        }
        return 0;
      }
      const promptOutput = values.json ? ctx.io.stderr : ctx.io.stdout;
      const ok = await promptConfirm('确认同步此决定？[y/N] ', {
        stdin: ctx.io.stdin,
        output: promptOutput,
      });
      if (!ok) {
        if (values.json) {
          ctx.out(formatJson({ staged: true, synced: false, draftId, draft }));
        } else {
          ctx.out(`已暂存草稿 ${draftId}，确认后可运行 veon decisions --sync --draft ${draftId}\n`);
        }
        return 0;
      }
      const receipt = await engine.syncDecision({
        channel,
        draftId,
        humanApproved: true,
        allowSecrets: values['allow-secrets'],
      });
      if (values.json) {
        ctx.out(formatJson(receipt));
        return 0;
      }
      const seq = receipt?.seq ?? receipt?.message?.seq ?? '?';
      ctx.out(`决定已同步 (seq #${seq})。\n`);
      return 0;
    }

    const receipt = await engine.syncDecision({
      channel,
      summary: values.summary,
      body: values.body,
      refs: values.ref,
      replyTo: values['reply-to'],
      humanApproved: true,
      allowSecrets: values['allow-secrets'],
    });
    if (values.json) {
      ctx.out(formatJson(receipt));
      return 0;
    }
    const seq = receipt?.seq ?? receipt?.message?.seq ?? '?';
    ctx.out(`决定已同步 (seq #${seq})。\n`);
    return 0;
  }

  const res = await engine.getDecisions({ channel });
  if (values.json) {
    ctx.out(formatJson(res));
    return 0;
  }

  if (Array.isArray(res?.channels)) {
    const sections = res.channels
      .filter((ch) => Array.isArray(ch.decisions) && ch.decisions.length > 0)
      .map((ch) => {
        const label = ch.topic || ch.channelId;
        return `### ${label} (${ch.channelId})\n${ch.decisions.map(formatDecisionEntry).join('\n')}`;
      });
    ctx.out(sections.length > 0 ? `${sections.join('\n\n')}\n` : '暂无已确认的决定记录。\n');
    return 0;
  }

  const decisions = Array.isArray(res) ? res : (res?.decisions || []);
  if (decisions.length === 0) {
    ctx.out('暂无已确认的决定记录。\n');
    return 0;
  }

  ctx.out(`${decisions.map(formatDecisionEntry).join('\n')}\n`);
  return 0;
}

async function cmdWatch(args, ctx) {
  const { values, positionals } = parseStrictArgs(args, {
    interval: { type: 'string', default: '10' },
    notify: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
  });

  const intervalSec = parseNumberOption(values.interval, 'interval', { min: 1 });
  const channel = positionals[0];
  const engine = getEngine(ctx.io);
  const seen = new Set();

  if (!values.json) {
    const scope = channel ? `channel "${channel}"` : 'all channels';
    ctx.out(`Watching ${scope} every ${intervalSec}s (markRead=false). Press Ctrl+C to stop.\n`);
  }

  const pollOnce = async () => {
    try {
      const res = await engine.checkInbox({
        channel,
        markRead: false,
        includeAgentGuidance: false,
      });
      const items = extractInboxItems(res);
      for (const { channelId, topic, msg } of items) {
        const key = msg?.msgId || msg?.payload?.id || `${channelId}:${msg?.seq}`;
        if (!key || seen.has(key)) continue;
        seen.add(key);

        const p = msg?.payload || {};
        const sender = p.sender?.humanName || msg?.senderId || 'peer';
        const summary = p.summary || '(no summary)';
        const ts = new Date().toISOString();

        if (values.json) {
          ctx.out(
            `${JSON.stringify({
              timestamp: ts,
              channelId,
              topic,
              msgId: msg?.msgId || p.id || null,
              seq: msg?.seq ?? null,
              sender,
              kind: p.kind || null,
              authority: p.authority || null,
              summary,
            })}\n`
          );
        } else {
          ctx.out(`[${ts}] [${topic}] #${msg?.seq ?? '?'} ${sender} (${p.authority || 'unknown'}): ${summary}\n`);
        }

        if (values.notify) {
          notifyMac(`Veon · ${topic}`, `${sender}: ${summary}`);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.err(`[watch] poll failed: ${message}\n`);
    }
  };

  await pollOnce();
  const timer = setInterval(() => {
    pollOnce().catch(() => {});
  }, Math.round(intervalSec * 1000));

  try {
    await waitForShutdownSignal();
  } finally {
    clearInterval(timer);
  }
  if (!values.json) {
    ctx.out('\nWatch stopped.\n');
  }
  return 0;
}

async function cmdClose(args, ctx) {
  const { values, positionals } = parseStrictArgs(args, {
    'delete-remote': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
  });

  const channel = positionals[0];
  if (!channel) {
    throw new Error('Missing channel identifier. Usage: veon close <channel> [--delete-remote]');
  }

  const engine = getEngine(ctx.io);
  const res = await engine.closeChannel({
    channel,
    deleteRemote: values['delete-remote'],
  });

  if (values.json) {
    ctx.out(formatJson(res));
    return 0;
  }

  ctx.out(
    `频道已关闭: ${res?.channelId || channel}` +
      (values['delete-remote'] ? ' (已请求删除远端房间)\n' : '\n')
  );
  return 0;
}

async function cmdStatus(args, ctx) {
  const { values } = parseStrictArgs(args, {
    relay: { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  const engine = getEngine(ctx.io);
  const profile = await engine.getProfile();
  const channelsRes = await engine.listChannels({ includeClosed: true, syncRemote: false });
  const channels = Array.isArray(channelsRes) ? channelsRes : (channelsRes?.channels || []);
  const activeCount = channels.filter((c) => c.status !== 'closed').length;
  const relayUrl = values.relay || profile?.effectiveRelayUrl || profile?.defaultRelayUrl || profile?.relayUrl || DEFAULT_RELAY_URL;

  let relayHealth;
  try {
    relayHealth = await engine.healthCheck(relayUrl);
  } catch (err) {
    relayHealth = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const report = {
    veonHome: resolveVeonHome(),
    profile,
    channels: {
      total: channels.length,
      active: activeCount,
    },
    relay: {
      url: relayUrl,
      ...relayHealth,
    },
  };

  if (values.json) {
    ctx.out(formatJson(report));
    return 0;
  }

  const healthy = Boolean(relayHealth?.ok ?? relayHealth?.status === 'ok');
  const relayLine = healthy
    ? `OK (${relayUrl})`
    : `UNREACHABLE (${relayUrl})${relayHealth?.error ? ` — ${relayHealth.error}` : ''}`;

  ctx.out(
    [
      'Veon Status:',
      `  VEON_HOME: ${report.veonHome}`,
      `  Human:     ${profile?.humanName || '-'}`,
      `  Agent:     ${profile?.agentName || '-'}`,
      `  Peer ID:   ${profile?.peerId || '-'}`,
      `  Channels:  ${activeCount} active / ${channels.length} total`,
      `  Relay:     ${relayLine}`,
      ...(healthy ? [] : ['  Hint:      Start a local relay with `veon relay` or pass `--relay <url>`.']),
    ].join('\n') + '\n'
  );
  return 0;
}

async function cmdSetup(args, ctx) {
  const { values } = parseStrictArgs(args, {
    client: { type: 'string', default: 'all' },
    relay: { type: 'string' },
    name: { type: 'string' },
    agent: { type: 'string' },
  });

  const client = values.client.toLowerCase();
  if (!VALID_SETUP_CLIENTS.has(client)) {
    throw new Error(`Invalid --client "${values.client}". Expected: ${[...VALID_SETUP_CLIENTS].join(', ')}`);
  }

  const header = [
    'Veon MCP Setup Snippets',
    `Binary: ${BIN_PATH}`,
    ...(values.relay ? [`Relay:  ${values.relay}`] : [`Relay:  ${DEFAULT_RELAY_URL} (default)`]),
    '',
  ].join('\n');

  ctx.out(`${header}\n${buildSetupBlocks({
    client,
    relayUrl: values.relay,
    humanName: values.name,
    agentName: values.agent,
  })}\n`);
  return 0;
}

/**
 * Run the Veon CLI command dispatcher.
 * @param {string[]} argv - CLI arguments excluding node executable and script path.
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream, stdin?: NodeJS.ReadableStream, isTTY?: boolean, engine?: object }} [io={}]
 * @returns {Promise<number>} Process exit code.
 */
export async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const stdin = io.stdin || process.stdin;
  const isTTY = io.isTTY !== undefined ? Boolean(io.isTTY) : Boolean(stdin?.isTTY);

  const ctx = {
    io: { stdout, stderr, stdin, engine: io.engine },
    isTTY,
    out: (text) => stdout.write(text),
    err: (text) => stderr.write(text),
  };

  const args = Array.isArray(argv) ? argv : [];
  const [command, ...rest] = args;

  try {
    if (!command || command === 'help' || command === '--help' || command === '-h') {
      ctx.out(HELP_TEXT);
      return 0;
    }

    if (command === '--version' || command === '-v' || command === 'version') {
      ctx.out(`veon-mcp ${PACKAGE_VERSION}\n`);
      return 0;
    }

    if (rest.includes('--help') || rest.includes('-h')) {
      ctx.out(HELP_TEXT);
      return 0;
    }

    switch (command) {
      case 'init':
        return await cmdInit(rest, ctx);
      case 'relay':
        return await cmdRelay(rest, ctx);
      case 'create':
        return await cmdCreate(rest, ctx);
      case 'join':
        return await cmdJoin(rest, ctx);
      case 'channels':
      case 'ls':
        return await cmdChannels(rest, ctx);
      case 'send':
        return await cmdSend(rest, ctx);
      case 'inbox':
        return await cmdInbox(rest, ctx);
      case 'decisions':
        return await cmdDecisions(rest, ctx);
      case 'watch':
        return await cmdWatch(rest, ctx);
      case 'close':
        return await cmdClose(rest, ctx);
      case 'status':
      case 'doctor':
        return await cmdStatus(rest, ctx);
      case 'setup':
        return await cmdSetup(rest, ctx);
      case 'mcp':
        await startMcpServer();
        return 0;
      default:
        ctx.err(`Unknown command: "${command}"\n\nRun "veon --help" for usage.\n`);
        return 1;
    }
  } catch (err) {
    ctx.err(formatError(err));
    return 1;
  }
}
