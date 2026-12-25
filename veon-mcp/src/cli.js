import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createVeonEngine, detectGitContext, VeonError } from './engine.js';
import { sendOsNotification, startMcpServer } from './mcp-server.js';
import {
  AUTHORITY_LABELS,
  AUTHORITY_LEVELS,
  DEFAULT_MAX_AUTO_HOPS,
  DEFAULT_MAX_PEERS,
  DEFAULT_RELAY_URL,
  DEFAULT_TTL_HOURS,
  MESSAGE_KINDS,
  MESSAGE_STATUSES,
  TRUST_LABELS,
  formatDraftPreview,
  resolveLang,
} from './protocol.js';
import { createRelayServer } from './relay-server.js';
import { resolveVeonHome } from './store.js';

const PACKAGE_VERSION = '0.1.0';
const BIN_PATH = fileURLToPath(new URL('../bin/veon.js', import.meta.url));
const VALID_SETUP_CLIENTS = new Set(['all', 'claude', 'cursor', 'codex', 'antigravity']);
const VALID_HOOK_CLIENTS = new Set(['claude', 'codex', 'cursor', 'generic']);
const VALID_CLAUDE_HOOK_EVENTS = new Set(['UserPromptSubmit', 'SessionStart']);

const HELP_TEXT = `veon-mcp ${PACKAGE_VERSION} — Async E2EE Pairing Bridge for Humans & AI Agents (v1.1)

Quick 2-person async workflow / 两人异步协作速览:
  1. One-command pair:                 veon pair --topic "Auth refactor"
  2. Teammate joins with invite URI:   veon join veon://v2/...
  3. Send structured Context Capsule:  veon send --summary "Check TTL" --goal "Align 15m TTL" --ref src/auth.js:12-40
  4. Teammate checks inbox anytime:    veon inbox
  5. Approve Tier-2 draft (TTY only):  veon approve <draftId>
  6. Sync a human-confirmed decision:  veon decisions --sync --summary "Keep 15m TTL" --yes

Commands:
  pair       One-command pairing: auto-detect git repo/branch, create v2 invite, copy to clipboard
               [--topic <text>] [--short-code] [--max-peers ${DEFAULT_MAX_PEERS}] [--ttl-hours ${DEFAULT_TTL_HOURS}]
               [--max-hops ${DEFAULT_MAX_AUTO_HOPS}] [--name <human>] [--agent <agent>] [--relay <url>]
               [--watch] [--notify] [--interval 10] [--lang en|zh|auto] [--json]
  init       Initialize or update local profile (~/.veon/profile.json)
               [--name <human>] [--agent <agent>] [--relay <url>] [--json]
  relay      Start the zero-knowledge E2EE async relay server
               [--host 127.0.0.1] [--port 8787] [--data-dir <dir>]
               [--ttl-hours 24] [--rate-limit 240]
  create     Create an encrypted channel (defaults to decoupled veon://v2/... on HTTP/S)
               [--topic <text>] [--short-code] [--name <human>] [--agent <agent>] [--relay <url>]
               [--max-peers ${DEFAULT_MAX_PEERS}] [--ttl-hours ${DEFAULT_TTL_HOURS}] [--max-hops ${DEFAULT_MAX_AUTO_HOPS}]
               [--code <customCode>] [--lang en|zh|auto] [--json]
  join       Join an existing channel using a veon://v2/... URI, veon:// URI, or short code
               <invite-uri-or-code> [--topic <text>] [--name <human>] [--agent <agent>]
               [--relay <url>] [--max-hops <n>] [--lang en|zh|auto] [--json]
  channels   List local/synced channels (alias: ls)
               [--all] [--no-sync] [--json]
  send       Stage and send an E2EE message (supports Context Capsule, threadId, supersedes)
               [channel] --summary <text> [--body <text>]
               [--kind ${MESSAGE_KINDS.join('|')}]
               [--authority ${AUTHORITY_LEVELS.join('|')}]
               [--status ${MESSAGE_STATUSES.join('|')}]
               [--goal <text>] [--fact <text>]... [--ruled-out <text>]... [--question <text>]...
               [--ref <file:lines>]... [--reply-to <msgId>] [--thread <threadId>] [--supersedes <msgId>]
               [--draft <draftId>] [--yes] [--allow-secrets] [--lang en|zh|auto] [--json]
  approve    Interactively review and cryptographically sign a Tier-2 draft (strictly TTY-only)
               <draftId> [--channel <id>] [--allow-secrets] [--lang en|zh|auto] [--json]
  inbox      Read incoming peer messages (marks read unless --peek)
               [channel] [--history] [--peek] [--include-self] [--limit 50]
               [--lang en|zh|auto] [--json]
  decisions  List synced decisions or record a human-confirmed decision
               [channel] [--all] [--sync --summary <text> [--body <text>] [--ref <file:lines>]...
               [--goal <text>] [--fact <text>]... [--ruled-out <text>]... [--question <text>]...
               [--reply-to <msgId>] [--thread <threadId>] [--supersedes <msgId>]
               [--draft <draftId>] [--yes] [--allow-secrets]] [--lang en|zh|auto] [--json]
  watch      Subscribe to live encrypted channel updates (WS/SSE/poll), refresh unread.json
               [channel] [--interval 10] [--notify] [--lang en|zh|auto] [--json]
  hook-context
             Pure local read (<5ms, zero network) of ~/.veon/unread.json for agent hooks
               [--client claude|codex|cursor|generic] [--event UserPromptSubmit|SessionStart]
               [--lang en|zh|auto] [--json]
  close      Close a channel locally (and optionally delete remote room)
               <channel> [--delete-remote] [--json]
  status     Show profile, VEON_HOME, channels, and relay health (alias: doctor)
               [--relay <url>] [--json]
  setup      Print MCP (& optional hook) config snippets for Claude Code / Cursor / Codex / Antigravity
               [--client all|claude|cursor|codex|antigravity] [--with-hooks]
               [--relay <url>] [--name <human>] [--agent <agent>]
  mcp        Start the MCP stdio server (strictly JSON-RPC on stdout; diagnostics on stderr)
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

function buildCapsuleFromFlags(values) {
  const capsule = {};
  if (typeof values.goal === 'string' && values.goal.trim()) {
    capsule.goal = values.goal.trim();
  }
  if (Array.isArray(values.fact) && values.fact.length > 0) {
    const facts = values.fact.map((s) => s.trim()).filter(Boolean);
    if (facts.length > 0) capsule.verifiedFacts = facts;
  }
  if (Array.isArray(values['ruled-out']) && values['ruled-out'].length > 0) {
    const ruledOut = values['ruled-out'].map((s) => s.trim()).filter(Boolean);
    if (ruledOut.length > 0) capsule.ruledOut = ruledOut;
  }
  if (Array.isArray(values.question) && values.question.length > 0) {
    const questions = values.question.map((s) => s.trim()).filter(Boolean);
    if (questions.length > 0) capsule.openQuestions = questions;
  }
  return Object.keys(capsule).length > 0 ? capsule : undefined;
}

function formatRepoContextShort(gitCtx) {
  if (!gitCtx || !gitCtx.repo) return '';
  if (gitCtx.branch && gitCtx.shortSha) return `${gitCtx.repo}@${gitCtx.branch} (${gitCtx.shortSha})`;
  if (gitCtx.branch) return `${gitCtx.repo}@${gitCtx.branch}`;
  if (gitCtx.shortSha) return `${gitCtx.repo}@${gitCtx.shortSha}`;
  return gitCtx.repo;
}

function runClipboardTool(cmd, args, text) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    let child;
    try {
      child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    } catch {
      finish(false);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill error.
      }
      finish(false);
    }, 500);
    timer.unref?.();

    child.on('error', () => {
      clearTimeout(timer);
      finish(false);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      finish(code === 0);
    });

    try {
      child.stdin.on('error', () => {});
      child.stdin.end(String(text));
    } catch {
      clearTimeout(timer);
      finish(false);
    }
  });
}

async function copyToClipboard(text) {
  if (!text || process.env.VEON_NO_CLIPBOARD === '1') {
    return false;
  }
  if (process.platform === 'darwin') {
    return runClipboardTool('pbcopy', [], text);
  }
  if (process.platform === 'win32') {
    return runClipboardTool('clip', [], text);
  }
  if (process.platform === 'linux') {
    if (await runClipboardTool('wl-copy', [], text)) return true;
    if (await runClipboardTool('xclip', ['-selection', 'clipboard'], text)) return true;
    if (await runClipboardTool('xsel', ['--clipboard', '--input'], text)) return true;
  }
  return false;
}

function formatChannelLine(ch) {
  const id = ch.channelId || ch.id || '-';
  const topic = ch.topic || '(untitled)';
  const status = ch.status || 'active';
  const peers = `${ch.peerCount ?? '?'}/${ch.maxPeers ?? DEFAULT_MAX_PEERS}`;
  const unread = ch.unreadEstimate ?? ch.unread ?? ch.unreadCount ?? 0;
  const decisions = ch.decisionsCount ?? ch.decisions ?? ch.decisionCount ?? 0;
  const expires = ch.expiresAt || '-';
  const code = ch.inviteUri || ch.pairingCode || '-';
  return [
    `${id}  [${status}]  ${topic}`,
    `  invite:    ${code}`,
    `  peers:     ${peers}  unread: ${unread}  decisions: ${decisions}`,
    `  expiresAt: ${expires}`,
  ].join('\n');
}

function formatDecisionEntry(item, lang = 'zh') {
  const p = item?.payload || item || {};
  const seq = item?.seq !== undefined ? `#${item.seq}` : '';
  const ts = item?.recordedAt || item?.receivedAt || p.createdAt || '';
  const by = item?.decidedBy?.humanName || p.sender?.humanName || item?.humanName || item?.senderId || 'confirmed';
  const summary = item?.summary ?? p.summary ?? '';
  const body = item?.body ?? p.body ?? '';
  const trustLabel = item?.trust ? TRUST_LABELS[item.trust]?.[lang] || item.trust : '';
  const statusBadge =
    item?.status === 'superseded'
      ? ` [superseded${item.supersededBy ? ` -> ${item.supersededBy}` : ''}]`
      : '';
  const trustBadge = trustLabel ? ` [${trustLabel}]` : '';
  const header = [seq, item?.msgId || '', ts, by].filter(Boolean).join(' · ');
  const lines = [`- ${header ? `[${header}] ` : ''}${summary}${statusBadge}${trustBadge}`];
  if (item?.supersedes || p.supersedes) {
    lines.push(`  supersedes: ${item?.supersedes || p.supersedes}`);
  }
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

function waitForShutdownSignal(signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve('ABORT');
      return;
    }
    const cleanup = () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
      signal?.removeEventListener('abort', onAbort);
    };
    const onSigInt = () => {
      cleanup();
      resolve('SIGINT');
    };
    const onSigTerm = () => {
      cleanup();
      resolve('SIGTERM');
    };
    const onAbort = () => {
      cleanup();
      resolve('ABORT');
    };
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
    signal?.addEventListener('abort', onAbort, { once: true });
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
      lines.push('Detected potential secrets or sensitive paths (masked):');
      for (const f of findings) {
        const label = f.rule ? `${f.type}:${f.rule}` : f.type;
        lines.push(`  - ${label}: ${f.matchPreview}`);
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

function buildHookSnippets({ client }) {
  const want = (name) => client === 'all' || client === name;
  const sections = [];

  if (want('claude')) {
    const claudePromptCmd = `node ${JSON.stringify(BIN_PATH)} hook-context --client claude --event UserPromptSubmit`;
    const claudeSessionCmd = `node ${JSON.stringify(BIN_PATH)} hook-context --client claude --event SessionStart`;
    const claudeHooks = {
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [{ type: 'command', command: claudePromptCmd }],
          },
        ],
        SessionStart: [
          {
            hooks: [{ type: 'command', command: claudeSessionCmd }],
          },
        ],
      },
    };
    sections.push(
      [
        '### Claude Code Hooks (~/.claude/settings.json)',
        JSON.stringify(claudeHooks, null, 2),
      ].join('\n')
    );
  }

  if (want('codex')) {
    const codexCmd = `node ${JSON.stringify(BIN_PATH)} hook-context --client codex`;
    const codexHooks = {
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [{ type: 'command', command: codexCmd }],
          },
        ],
        SessionStart: [
          {
            hooks: [{ type: 'command', command: codexCmd }],
          },
        ],
      },
    };
    sections.push(
      [
        '### Codex Hooks (~/.codex/hooks.json)',
        JSON.stringify(codexHooks, null, 2),
      ].join('\n')
    );
  }

  if (want('cursor')) {
    const cursorCmd = `node ${JSON.stringify(BIN_PATH)} hook-context --client cursor`;
    const cursorHooks = {
      version: 1,
      hooks: {
        sessionStart: [{ command: cursorCmd }],
      },
    };
    sections.push(
      [
        '### Cursor Hooks (~/.cursor/hooks.json or .cursor/hooks.json)',
        JSON.stringify(cursorHooks, null, 2),
      ].join('\n')
    );
  }

  if (want('antigravity')) {
    sections.push(
      [
        '### Antigravity Wakeup',
        'Antigravity natively receives MCP `notifications/resources/updated` on subscribed resources (`veon://channels`, `veon://channels/{id}/inbox`).',
        `Optional generic hook command: node ${JSON.stringify(BIN_PATH)} hook-context --client generic`,
      ].join('\n')
    );
  }

  return sections.join('\n\n');
}

function buildSetupBlocks({ client, relayUrl, humanName, agentName, withHooks = false }) {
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

  if (withHooks) {
    const hookBlocks = buildHookSnippets({ client });
    if (hookBlocks) {
      sections.push(['## Zero-Poll Wakeup Hooks (`veon hook-context`)', hookBlocks].join('\n\n'));
    }
  }

  return sections.join('\n\n');
}

function getEngine(ctx) {
  return ctx.io.engine || createVeonEngine({ veonHome: ctx.veonHome });
}

async function reconcileUnreadAfterInboxRead(engine, checkedChannels) {
  if (!Array.isArray(checkedChannels) || checkedChannels.length === 0) return;
  try {
    const current = await engine.store.readUnreadSummary();
    const nextMap = { ...(current.channels || {}) };
    let changed = false;
    for (const entry of checkedChannels) {
      if (!entry || !entry.channelId || entry.error) continue;
      const remaining = Math.max(
        0,
        (Number(entry.unreadCount) || 0) - (Array.isArray(entry.messages) ? entry.messages.length : 0)
      );
      if (remaining <= 0) {
        if (Object.hasOwn(nextMap, entry.channelId)) {
          delete nextMap[entry.channelId];
          changed = true;
        }
      } else if (nextMap[entry.channelId]) {
        nextMap[entry.channelId] = {
          ...nextMap[entry.channelId],
          unreadCount: remaining,
          updatedAt: new Date().toISOString(),
        };
        changed = true;
      }
    }
    if (changed) {
      await engine.refreshUnreadBreadcrumb(nextMap);
    }
  } catch {
    // Breadcrumb cleanup is best-effort.
  }
}

async function runLiveWatch({
  engine,
  channel,
  intervalSec,
  notify,
  json,
  lang,
  ctx,
}) {
  const resolvedLang = resolveLang(lang);
  const isEn = resolvedLang === 'en';
  const pollIntervalMs = Math.max(500, Math.round(intervalSec * 1000));

  const targets = channel
    ? [await engine.resolveChannel(channel)]
    : await engine.listChannels({ includeClosed: false, syncRemote: false });

  if (targets.length === 0) {
    ctx.out(
      isEn
        ? 'No active channels to watch. Create one with `veon pair` or join with `veon join`.\n'
        : '暂无可监听的活跃频道。请先运行 `veon pair` 或 `veon join`。\n'
    );
    return 0;
  }

  const lock = await engine.store.acquireWatcherLock({ meta: { role: 'cli-watch' } }).catch(() => ({
    acquired: false,
  }));
  const holdsLock = Boolean(lock?.acquired);

  const seen = new Set();
  const unreadMap = new Map();
  const subs = [];
  let breadcrumbChain = Promise.resolve();

  const existingSummary = await engine.store.readUnreadSummary().catch(() => null);
  if (existingSummary?.channels && typeof existingSummary.channels === 'object') {
    for (const [chId, entry] of Object.entries(existingSummary.channels)) {
      if (entry && typeof entry === 'object' && Number(entry.unreadCount) > 0) {
        unreadMap.set(chId, { ...entry, channelId: chId });
      }
    }
  }

  const updateBreadcrumb = () => {
    breadcrumbChain = breadcrumbChain
      .then(() => engine.refreshUnreadBreadcrumb(unreadMap))
      .catch(() => {});
    return breadcrumbChain;
  };

  try {
    for (const ch of targets) {
      const sub = await engine.subscribeChannel({
        channel: ch.channelId,
        afterSeq: ch.lastSeq || 0,
        pollIntervalMs,
        signal: ctx.signal,
        onMessage: async (msg) => {
          const key = msg?.msgId || msg?.payload?.id || `${msg.channelId}:${msg?.seq}`;
          if (!key || seen.has(key)) return;
          seen.add(key);
          if (msg.isSelf) return;

          const p = msg.payload || {};
          const sender = p.sender?.humanName || msg.senderId || 'peer';
          const topic = msg.channelTopic || ch.topic || msg.channelId;
          const summary = p.summary || '(no summary)';
          const ts = msg.receivedAt || new Date().toISOString();

          const prev = unreadMap.get(msg.channelId) || {
            channelId: msg.channelId,
            topic,
            unreadCount: 0,
            latestSeq: 0,
          };
          unreadMap.set(msg.channelId, {
            channelId: msg.channelId,
            topic,
            unreadCount: (Number(prev.unreadCount) || 0) + 1,
            latestSeq: Math.max(Number(prev.latestSeq) || 0, Number(msg.seq) || 0),
            lastMessage: {
              seq: msg.seq,
              msgId: msg.msgId,
              kind: p.kind,
              authority: p.authority,
              trust: msg.trust,
              summary,
              sender: p.sender,
              receivedAt: ts,
            },
            updatedAt: new Date().toISOString(),
          });
          await updateBreadcrumb();

          if (json) {
            ctx.out(
              `${JSON.stringify({
                timestamp: ts,
                channelId: msg.channelId,
                topic,
                msgId: msg.msgId || p.id || null,
                seq: msg.seq ?? null,
                sender,
                kind: p.kind || null,
                authority: p.authority || null,
                trust: msg.trust || null,
                summary,
              })}\n`
            );
          } else {
            const authLabel = AUTHORITY_LABELS[p.authority]?.[resolvedLang] || p.authority || 'unknown';
            ctx.out(`[${ts}] [${topic}] #${msg.seq ?? '?'} ${sender} [${authLabel}]: ${summary}\n`);
          }

          if (notify) {
            sendOsNotification(`Veon · ${topic}`, `${sender}: ${summary}`);
          }
        },
        onRoomClosed: ({ channelId, channelTopic }) => {
          unreadMap.delete(channelId);
          updateBreadcrumb();
          if (!json) {
            ctx.out(
              isEn
                ? `[watch] Channel closed: ${channelTopic || channelId}\n`
                : `[watch] 频道已关闭：${channelTopic || channelId}\n`
            );
          }
        },
        onError: (err) => {
          const message = err instanceof Error ? err.message : String(err);
          ctx.err(`[watch] subscription error (${ch.channelId}): ${message}\n`);
        },
      });
      subs.push(sub);
    }

    if (!json) {
      const modes = [...new Set(subs.map((s) => s.mode))].join('/');
      const scope = channel ? `channel "${channel}"` : `${subs.length} channel(s)`;
      ctx.out(
        isEn
          ? `Watching ${scope} via ${modes} (unread.json live sync). Press Ctrl+C to stop.\n`
          : `正在通过 ${modes} 监听 ${scope}（实时更新 unread.json）。按 Ctrl+C 停止。\n`
      );
    }

    await waitForShutdownSignal(ctx.signal);
  } finally {
    for (const sub of subs) {
      try {
        sub.close?.();
      } catch {
        // Ignore teardown errors.
      }
    }
    await breadcrumbChain.catch(() => {});
    if (holdsLock) {
      await engine.store.releaseWatcherLock().catch(() => {});
    }
  }

  if (!json) {
    ctx.out(isEn ? '\nWatch stopped.\n' : '\n已停止监听。\n');
  }
  return 0;
}

async function cmdInit(args, ctx) {
  const { values } = parseStrictArgs(args, {
    name: { type: 'string' },
    agent: { type: 'string' },
    relay: { type: 'string' },
    json: { type: 'boolean', default: false },
  });
  const engine = getEngine(ctx);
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
      `  Home:      ${resolveVeonHome(ctx.veonHome)}`,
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
    : path.join(resolveVeonHome(ctx.veonHome), 'relay-data');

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

  const signal = await waitForShutdownSignal(ctx.signal);
  ctx.out(`\nReceived ${signal}, shutting down relay...\n`);
  await relay.stop();
  return 0;
}

async function cmdPair(args, ctx) {
  const { values } = parseStrictArgs(args, {
    topic: { type: 'string' },
    'short-code': { type: 'boolean', default: false },
    'max-peers': { type: 'string' },
    'ttl-hours': { type: 'string' },
    'max-hops': { type: 'string' },
    name: { type: 'string' },
    agent: { type: 'string' },
    relay: { type: 'string' },
    watch: { type: 'boolean', default: false },
    notify: { type: 'boolean', default: false },
    interval: { type: 'string', default: '10' },
    lang: { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  const maxPeers = parseNumberOption(values['max-peers'], 'max-peers', { min: 2, max: 16, integer: true });
  const ttlHours = parseNumberOption(values['ttl-hours'], 'ttl-hours', { min: 0.001, max: 168 });
  const maxAutoHops = parseNumberOption(values['max-hops'], 'max-hops', { min: 1, max: 10, integer: true });
  const intervalSec = parseNumberOption(values.interval, 'interval', { min: 1 });
  const resolvedLang = resolveLang(values.lang);
  const isEn = resolvedLang === 'en';

  const gitContext = await detectGitContext(ctx.cwd);
  const autoTopic =
    values.topic !== undefined
      ? values.topic
      : gitContext
        ? gitContext.branch
          ? `${gitContext.repo}@${gitContext.branch}`
          : gitContext.repo
        : '';

  const engine = getEngine(ctx);
  const res = await engine.createChannel({
    topic: autoTopic,
    humanName: values.name,
    agentName: values.agent,
    relayUrl: values.relay,
    maxPeers,
    ttlHours,
    maxAutoHops,
    useShortCode: values['short-code'],
  });

  const ch = mergeChannelResult(res);
  const relayUrl = ch.relayUrl || values.relay || DEFAULT_RELAY_URL;
  const inviteToken = res.inviteUri || res.pairingCode;
  const copiedToClipboard = await copyToClipboard(inviteToken);
  const joinCommand =
    res.inviteUri
      ? `veon join ${res.inviteUri}`
      : relayUrl && relayUrl !== DEFAULT_RELAY_URL
        ? `veon join ${res.pairingCode} --relay ${relayUrl}`
        : `veon join ${res.pairingCode}`;

  if (values.json) {
    ctx.out(
      formatJson({
        ...res,
        gitContext,
        copiedToClipboard,
        joinCommand,
      })
    );
  } else {
    const lines = [
      isEn ? 'Veon E2EE channel ready for pairing' : 'Veon E2EE 配对频道已就绪',
      '',
      ...(res.inviteVersion === 2 && res.inviteUri
        ? [`  Invite URI:   ${res.inviteUri}`]
        : [
            `  Pairing Code: ${res.pairingCode}`,
            ...(res.inviteUri && res.inviteUri !== res.pairingCode
              ? [`  Invite URI:   ${res.inviteUri}`]
              : []),
          ]),
      `  Channel ID:   ${ch.channelId || '-'}`,
      `  Topic:        ${ch.topic || '(untitled)'}`,
      ...(gitContext ? [`  Git Context:  ${formatRepoContextShort(gitContext)}`] : []),
      `  Relay URL:    ${relayUrl}`,
      `  Max Peers:    ${ch.maxPeers ?? maxPeers ?? DEFAULT_MAX_PEERS}`,
      `  Max AutoHops: ${ch.maxAutoHops ?? maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS}`,
      `  Expires At:   ${ch.expiresAt || '-'}`,
      ...(copiedToClipboard
        ? [isEn ? '  Clipboard:    copied invite to clipboard' : '  剪贴板：      已自动复制邀请串']
        : []),
      '',
      isEn ? 'Teammate join command:' : '发给队友直接加入：',
      `  ${joinCommand}`,
    ];
    ctx.out(`${lines.join('\n')}\n`);
  }

  if (values.watch) {
    return await runLiveWatch({
      engine,
      channel: ch.channelId,
      intervalSec,
      notify: values.notify,
      json: values.json,
      lang: values.lang,
      ctx,
    });
  }

  return 0;
}

async function cmdCreate(args, ctx) {
  const { values } = parseStrictArgs(args, {
    topic: { type: 'string' },
    'short-code': { type: 'boolean', default: false },
    name: { type: 'string' },
    agent: { type: 'string' },
    relay: { type: 'string' },
    'max-peers': { type: 'string' },
    'ttl-hours': { type: 'string' },
    'max-hops': { type: 'string' },
    code: { type: 'string' },
    lang: { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  const maxPeers = parseNumberOption(values['max-peers'], 'max-peers', { min: 2, max: 16, integer: true });
  const ttlHours = parseNumberOption(values['ttl-hours'], 'ttl-hours', { min: 0.001, max: 168 });
  const maxAutoHops = parseNumberOption(values['max-hops'], 'max-hops', { min: 1, max: 10, integer: true });
  const isEn = resolveLang(values.lang) === 'en';

  const engine = getEngine(ctx);
  const res = await engine.createChannel({
    topic: values.topic,
    humanName: values.name,
    agentName: values.agent,
    relayUrl: values.relay,
    maxPeers,
    ttlHours,
    maxAutoHops,
    pairingCode: values.code,
    useShortCode: values['short-code'],
  });

  if (values.json) {
    ctx.out(formatJson(res));
    return 0;
  }

  const ch = mergeChannelResult(res);
  const relayUrl = ch.relayUrl || values.relay || DEFAULT_RELAY_URL;
  const inviteCode = res.inviteUri || res.inviteCode || null;
  const joinCmd = inviteCode
    ? `veon join ${inviteCode}`
    : (relayUrl && relayUrl !== DEFAULT_RELAY_URL
        ? `veon join ${ch.pairingCode} --relay ${relayUrl}`
        : `veon join ${ch.pairingCode}`);

  const lines = [
    isEn ? 'Channel created' : 'Channel created / 频道已创建',
    '',
    ...(res.inviteVersion === 2 && inviteCode
      ? [`  Invite URI:   ${inviteCode}`]
      : [
          `  Pairing Code: ${ch.pairingCode}`,
          ...(inviteCode && inviteCode !== ch.pairingCode ? [`  Invite URI:   ${inviteCode}`] : []),
        ]),
    `  Channel ID:   ${ch.channelId || '-'}`,
    `  Topic:        ${ch.topic || '(untitled)'}`,
    `  Relay URL:    ${relayUrl}`,
    `  Max Peers:    ${ch.maxPeers ?? maxPeers ?? DEFAULT_MAX_PEERS}`,
    `  Max AutoHops: ${ch.maxAutoHops ?? maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS}`,
    `  Expires At:   ${ch.expiresAt || '-'}`,
  ];
  lines.push(
    '',
    isEn ? 'Share with your teammate:' : 'Share with your teammate / 发给队友加入:',
    `  ${joinCmd}`
  );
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
    lang: { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  const pairingCode = positionals[0];
  if (!pairingCode) {
    throw new Error('Missing pairing code or invite URI. Usage: veon join <invite-uri-or-code>');
  }

  const maxAutoHops = parseNumberOption(values['max-hops'], 'max-hops', { min: 1, max: 10, integer: true });
  const isEn = resolveLang(values.lang) === 'en';
  const engine = getEngine(ctx);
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
    isEn ? 'Joined channel' : 'Joined channel / 已加入频道',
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

  const engine = getEngine(ctx);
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
    ctx.out('暂无频道。运行 veon pair / veon create 或 veon join <invite-uri> 开始。\n');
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
    status: { type: 'string' },
    ref: { type: 'string', multiple: true },
    'reply-to': { type: 'string' },
    thread: { type: 'string' },
    supersedes: { type: 'string' },
    goal: { type: 'string' },
    fact: { type: 'string', multiple: true },
    'ruled-out': { type: 'string', multiple: true },
    question: { type: 'string', multiple: true },
    draft: { type: 'string' },
    yes: { type: 'boolean', short: 'y', default: false },
    'allow-secrets': { type: 'boolean', default: false },
    lang: { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  const channel = positionals[0];
  const engine = getEngine(ctx);
  const resolvedLang = resolveLang(values.lang);
  const isEn = resolvedLang === 'en';
  const capsule = buildCapsuleFromFlags(values);

  if (values.draft) {
    const receipt = await engine.sendMessage({
      draftId: values.draft,
      channel,
      callerMode: 'cli',
      humanApproved: true,
      allowSecrets: values['allow-secrets'],
      lang: values.lang,
      cwd: ctx.cwd,
    });
    if (values.json) {
      ctx.out(formatJson(receipt));
      return 0;
    }
    const seq = receipt?.seq ?? receipt?.message?.seq ?? '?';
    ctx.out(
      isEn
        ? `Encrypted & sent (seq #${seq}). Your teammate can check anytime.\n`
        : `已加密发送 (seq #${seq})，队友随时可收。\n`
    );
    return 0;
  }

  if (!values.summary) {
    throw new Error('Missing --summary <text> (or pass --draft <draftId> to send a staged draft).');
  }

  const draft = await engine.prepareMessage({
    channel,
    kind: values.kind,
    authority: values.authority,
    status: values.status,
    summary: values.summary,
    body: values.body,
    capsule,
    refs: values.ref,
    replyTo: values['reply-to'],
    threadId: values.thread,
    supersedes: values.supersedes,
    allowSecrets: values['allow-secrets'],
    callerMode: 'cli',
    lang: values.lang,
    cwd: ctx.cwd,
  });
  const draftId = draft?.draftId || draft?.id;

  let shouldSend = values.yes;
  if (!shouldSend) {
    if (!values.json && draft?.preview) {
      ctx.out(`${draft.preview}\n\n`);
    }
    if (ctx.isTTY) {
      const promptOutput = values.json ? ctx.io.stderr : ctx.io.stdout;
      shouldSend = await promptConfirm(isEn ? 'Confirm send? [y/N] ' : '确认发送？[y/N] ', {
        stdin: ctx.io.stdin,
        output: promptOutput,
      });
    } else {
      if (values.json) {
        ctx.out(formatJson({ staged: true, sent: false, draftId, draft }));
      } else {
        ctx.out(
          isEn
            ? `Draft staged (${draftId}). Non-interactive sessions will not auto-send.\n` +
                `Review and send with: veon send --draft ${draftId}\n` +
                'Or pass --yes to send immediately.\n'
            : `草稿已暂存 (${draftId})。非交互环境下不会自动发送。\n` +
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
      ctx.out(
        isEn
          ? `Draft staged as ${draftId}. Run \`veon send --draft ${draftId}\` when ready.\n`
          : `已暂存草稿 ${draftId}，确认后可运行 veon send --draft ${draftId} 发送\n`
      );
    }
    return 0;
  }

  const receipt = await engine.sendMessage({
    draftId,
    channel,
    callerMode: 'cli',
    humanApproved: true,
    allowSecrets: values['allow-secrets'],
    lang: values.lang,
    cwd: ctx.cwd,
  });

  if (values.json) {
    ctx.out(formatJson(receipt));
    return 0;
  }

  const seq = receipt?.seq ?? receipt?.message?.seq ?? '?';
  ctx.out(
    isEn
      ? `Encrypted & sent (seq #${seq}). Your teammate can check anytime.\n`
      : `已加密发送 (seq #${seq})，队友随时可收。\n`
  );
  return 0;
}

async function cmdApprove(args, ctx) {
  const { values, positionals } = parseStrictArgs(args, {
    channel: { type: 'string' },
    'allow-secrets': { type: 'boolean', default: false },
    lang: { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  // Strict security rule (#15 Footgun #8): block non-TTY / piped confirmation so
  // shell-capable agents cannot forge humanKey signatures via `echo y | veon approve`.
  if (!ctx.isTTY) {
    throw new VeonError(
      'veon approve requires an interactive TTY terminal (stdin & stdout must be TTYs). Piped or non-interactive approval is forbidden.',
      { code: 'TTY_REQUIRED' }
    );
  }

  const draftId = positionals[0];
  if (!draftId) {
    throw new Error('Missing draftId. Usage: veon approve <draftId> [--channel <id>] [--allow-secrets]');
  }

  const resolvedLang = resolveLang(values.lang);
  const isEn = resolvedLang === 'en';
  const engine = getEngine(ctx);

  const targetChannelId = values.channel ? (await engine.resolveChannel(values.channel)).channelId : null;
  const found = await engine.store.getDraft(draftId.trim(), targetChannelId);
  if (!found) {
    throw new VeonError(`Draft not found: ${draftId}`, { code: 'DRAFT_NOT_FOUND' });
  }
  if (found.draft.status !== 'pending') {
    throw new VeonError(`Draft was already sent: ${draftId}`, { code: 'DRAFT_ALREADY_SENT' });
  }

  const ch = await engine.resolveChannel(found.channelId);
  const preview = formatDraftPreview(found.draft.payload, ch, { lang: resolvedLang });
  const findings = Array.isArray(found.draft.secretScan?.findings) ? found.draft.secretScan.findings : [];
  const promptStream = values.json ? ctx.io.stderr : ctx.io.stdout;

  const previewLines = [
    preview,
    '',
    `Draft ID:   ${found.draft.draftId}`,
    `Draft Hash: ${found.draft.draftHash || '(computed on sign)'}`,
    `Tier:       Tier-${found.draft.approvalTier ?? (found.draft.requiresTier2 ? 2 : 1)}`,
  ];
  if (findings.length > 0) {
    previewLines.push(
      '',
      isEn
        ? '⚠️ Secret / sensitive-path scan findings:'
        : '⚠️ 敏感信息 / 敏感路径扫描命中：'
    );
    for (const f of findings) {
      const label = f.rule ? `${f.type}:${f.rule}` : f.type;
      previewLines.push(`  - ${label}: ${f.matchPreview}`);
    }
    if (!values['allow-secrets']) {
      previewLines.push(
        isEn
          ? 'Note: `--allow-secrets` was NOT passed; sending this draft will remain blocked until secrets are redacted or `--allow-secrets` is approved.'
          : '提示：未传入 `--allow-secrets`，即使签名草稿，发送时仍会被敏感拦截；若确认误报请加 `--allow-secrets`。'
      );
    }
  }
  promptStream.write(`${previewLines.join('\n')}\n\n`);

  const question = values['allow-secrets']
    ? isEn
      ? 'Approve, sign with human key, and OVERRIDE secret/path warning? [y/N] '
      : '确认使用人类密钥签名批准并覆盖敏感警告？[y/N] '
    : isEn
      ? 'Approve and sign this draft with your human key? [y/N] '
      : '确认使用人类密钥签名批准此草稿？[y/N] ';

  const confirmed = await promptConfirm(question, {
    stdin: ctx.io.stdin,
    output: promptStream,
  });

  if (!confirmed) {
    if (values.json) {
      ctx.out(formatJson({ approved: false, cancelled: true, draftId: found.draft.draftId }));
    } else {
      ctx.out(isEn ? `Approval cancelled for ${found.draft.draftId}.\n` : `已取消批准草稿 ${found.draft.draftId}。\n`);
    }
    return 1;
  }

  const approved = await engine.approveDraft({
    channel: found.channelId,
    draftId: found.draft.draftId,
    allowSecrets: values['allow-secrets'],
  });

  if (values.json) {
    ctx.out(
      formatJson({
        approved: true,
        channelId: approved.channelId,
        draftId: approved.draftId,
        draftHash: approved.draftHash,
        humanPubKey: approved.humanPubKey,
        allowSecrets: approved.allowSecrets,
      })
    );
    return 0;
  }

  ctx.out(
    isEn
      ? `Draft ${approved.draftId} signed with your human key (hash: ${approved.draftHash.slice(0, 16)}...).\n` +
          `You can now tell your agent to send it (\`veon_send_message\` / \`veon_sync_decision\`) or run: veon send --draft ${approved.draftId}\n`
      : `草稿 ${approved.draftId} 已通过人类密钥签名批准（hash: ${approved.draftHash.slice(0, 16)}...）。\n` +
          `现在可让 Agent 发送（\`veon_send_message\` / \`veon_sync_decision\`）或运行：veon send --draft ${approved.draftId}\n`
  );
  return 0;
}

async function cmdInbox(args, ctx) {
  const { values, positionals } = parseStrictArgs(args, {
    history: { type: 'boolean', default: false },
    peek: { type: 'boolean', default: false },
    'include-self': { type: 'boolean', default: false },
    limit: { type: 'string', default: '50' },
    lang: { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  const limit = parseNumberOption(values.limit, 'limit', { min: 1, max: 500, integer: true });
  const resolvedLang = resolveLang(values.lang);
  const isEn = resolvedLang === 'en';
  const engine = getEngine(ctx);
  const res = await engine.checkInbox({
    channel: positionals[0],
    markRead: !values.peek,
    includeHistory: values.history,
    includeSelf: values['include-self'],
    limit,
    includeAgentGuidance: false,
    lang: values.lang,
    cwd: ctx.cwd,
  });

  if (!values.peek) {
    await reconcileUnreadAfterInboxRead(engine, res.channels);
  }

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
    ctx.out(blocks.length > 0 ? `${blocks.join('\n\n')}\n` : isEn ? 'No unread messages.\n' : '暂无新消息。\n');
    return 0;
  }

  const items = extractInboxItems(res);
  if (items.length === 0) {
    ctx.out(isEn ? 'No unread messages.\n' : '暂无新消息。\n');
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
    all: { type: 'boolean', default: false },
    sync: { type: 'boolean', default: false },
    summary: { type: 'string' },
    body: { type: 'string' },
    ref: { type: 'string', multiple: true },
    'reply-to': { type: 'string' },
    thread: { type: 'string' },
    supersedes: { type: 'string' },
    goal: { type: 'string' },
    fact: { type: 'string', multiple: true },
    'ruled-out': { type: 'string', multiple: true },
    question: { type: 'string', multiple: true },
    draft: { type: 'string' },
    yes: { type: 'boolean', short: 'y', default: false },
    'allow-secrets': { type: 'boolean', default: false },
    lang: { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  const channel = positionals[0];
  const engine = getEngine(ctx);
  const resolvedLang = resolveLang(values.lang);
  const isEn = resolvedLang === 'en';
  const capsule = buildCapsuleFromFlags(values);

  if (values.sync) {
    if (values.draft) {
      const receipt = await engine.syncDecision({
        channel,
        draftId: values.draft,
        callerMode: 'cli',
        humanApproved: true,
        allowSecrets: values['allow-secrets'],
        lang: values.lang,
        cwd: ctx.cwd,
      });
      if (values.json) {
        ctx.out(formatJson(receipt));
        return 0;
      }
      const seq = receipt?.seq ?? receipt?.message?.seq ?? '?';
      ctx.out(isEn ? `Decision synced (seq #${seq}).\n` : `决定已同步 (seq #${seq})。\n`);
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
        capsule,
        refs: values.ref,
        replyTo: values['reply-to'],
        threadId: values.thread,
        supersedes: values.supersedes,
        allowSecrets: values['allow-secrets'],
        callerMode: 'cli',
        lang: values.lang,
        cwd: ctx.cwd,
      });
      const draftId = draft?.draftId || draft?.id;
      if (!values.json && draft?.preview) {
        ctx.out(`${draft.preview}\n\n`);
      }
      if (!ctx.isTTY) {
        if (values.json) {
          ctx.out(formatJson({ staged: true, synced: false, draftId, draft }));
        } else {
          ctx.out(
            isEn
              ? `Decision draft staged (${draftId}). Confirm with: veon decisions --sync --draft ${draftId}\n`
              : `决定草稿已暂存 (${draftId})。确认后可运行: veon decisions --sync --draft ${draftId}\n`
          );
        }
        return 0;
      }
      const promptOutput = values.json ? ctx.io.stderr : ctx.io.stdout;
      const ok = await promptConfirm(
        isEn ? 'Confirm syncing this decision? [y/N] ' : '确认同步此决定？[y/N] ',
        {
          stdin: ctx.io.stdin,
          output: promptOutput,
        }
      );
      if (!ok) {
        if (values.json) {
          ctx.out(formatJson({ staged: true, synced: false, draftId, draft }));
        } else {
          ctx.out(
            isEn
              ? `Draft staged as ${draftId}. Run \`veon decisions --sync --draft ${draftId}\` when ready.\n`
              : `已暂存草稿 ${draftId}，确认后可运行 veon decisions --sync --draft ${draftId}\n`
          );
        }
        return 0;
      }
      const receipt = await engine.syncDecision({
        channel,
        draftId,
        callerMode: 'cli',
        humanApproved: true,
        allowSecrets: values['allow-secrets'],
        lang: values.lang,
        cwd: ctx.cwd,
      });
      if (values.json) {
        ctx.out(formatJson(receipt));
        return 0;
      }
      const seq = receipt?.seq ?? receipt?.message?.seq ?? '?';
      ctx.out(isEn ? `Decision synced (seq #${seq}).\n` : `决定已同步 (seq #${seq})。\n`);
      return 0;
    }

    const receipt = await engine.syncDecision({
      channel,
      summary: values.summary,
      body: values.body,
      capsule,
      refs: values.ref,
      replyTo: values['reply-to'],
      threadId: values.thread,
      supersedes: values.supersedes,
      callerMode: 'cli',
      humanApproved: true,
      allowSecrets: values['allow-secrets'],
      lang: values.lang,
      cwd: ctx.cwd,
    });
    if (values.json) {
      ctx.out(formatJson(receipt));
      return 0;
    }
    const seq = receipt?.seq ?? receipt?.message?.seq ?? '?';
    ctx.out(isEn ? `Decision synced (seq #${seq}).\n` : `决定已同步 (seq #${seq})。\n`);
    return 0;
  }

  const res = await engine.getDecisions({
    channel,
    includeSuperseded: values.all,
  });
  if (values.json) {
    ctx.out(formatJson(res));
    return 0;
  }

  if (Array.isArray(res?.channels)) {
    const sections = res.channels
      .filter((ch) => Array.isArray(ch.decisions) && ch.decisions.length > 0)
      .map((ch) => {
        const label = ch.topic || ch.channelId;
        return `### ${label} (${ch.channelId})\n${ch.decisions.map((d) => formatDecisionEntry(d, resolvedLang)).join('\n')}`;
      });
    ctx.out(
      sections.length > 0
        ? `${sections.join('\n\n')}\n`
        : isEn
          ? 'No confirmed decisions recorded yet.\n'
          : '暂无已确认的决定记录。\n'
    );
    return 0;
  }

  const decisions = Array.isArray(res) ? res : (res?.decisions || []);
  if (decisions.length === 0) {
    ctx.out(isEn ? 'No confirmed decisions recorded yet.\n' : '暂无已确认的决定记录。\n');
    return 0;
  }

  ctx.out(`${decisions.map((d) => formatDecisionEntry(d, resolvedLang)).join('\n')}\n`);
  return 0;
}

async function cmdWatch(args, ctx) {
  const { values, positionals } = parseStrictArgs(args, {
    interval: { type: 'string', default: '10' },
    notify: { type: 'boolean', default: false },
    lang: { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  const intervalSec = parseNumberOption(values.interval, 'interval', { min: 1 });
  const channel = positionals[0];
  const engine = getEngine(ctx);

  return await runLiveWatch({
    engine,
    channel,
    intervalSec,
    notify: values.notify,
    json: values.json,
    lang: values.lang,
    ctx,
  });
}

function formatHookReminder(summary, lang) {
  const isEn = lang === 'en';
  const channelEntries = Object.values(summary.channels || {}).filter(
    (c) => c && typeof c === 'object' && Number(c.unreadCount) > 0
  );
  const totalUnread = Math.max(
    Number(summary.totalUnread) || 0,
    channelEntries.reduce((acc, c) => acc + (Number(c.unreadCount) || 0), 0)
  );
  if (totalUnread <= 0 || channelEntries.length === 0) {
    return '';
  }

  if (channelEntries.length === 1) {
    const ch = channelEntries[0];
    const last = ch.lastMessage || {};
    const authBadge = last.authority ? AUTHORITY_LABELS[last.authority]?.[lang] || last.authority : '';
    const senderObj = last.sender || {};
    const repoCtx = senderObj.repoContext;
    const repoTag =
      repoCtx && repoCtx.repo
        ? ` (${repoCtx.branch ? `${repoCtx.repo}@${repoCtx.branch}` : repoCtx.repo})`
        : '';
    const senderText = senderObj.humanName
      ? senderObj.agentName
        ? isEn
          ? `${senderObj.humanName}'s ${senderObj.agentName}${repoTag}`
          : `${senderObj.humanName} 的 ${senderObj.agentName}${repoTag}`
        : `${senderObj.humanName}${repoTag}`
      : isEn
        ? 'teammate'
        : '队友';
    const topicLabel = ch.topic || ch.channelId;

    if (isEn) {
      const authPart = authBadge ? ` [${authBadge}]` : '';
      return `[Veon] ${totalUnread} unread${authPart} from ${senderText} in "${topicLabel}" — call veon_check_inbox.`;
    }
    const authPart = authBadge ? ` [${authBadge}]` : '';
    return `[Veon] 频道「${topicLabel}」有 ${totalUnread} 条来自 ${senderText} 的未读消息${authPart} — 请调用 veon_check_inbox。`;
  }

  const parts = channelEntries.map((c) => `${c.topic || c.channelId}: ${c.unreadCount}`);
  if (isEn) {
    return `[Veon] ${totalUnread} unread messages across ${channelEntries.length} channels (${parts.join('; ')}) — call veon_check_inbox.`;
  }
  return `[Veon] 共 ${totalUnread} 条未读消息分布在 ${channelEntries.length} 个频道（${parts.join('；')}）— 请调用 veon_check_inbox。`;
}

async function cmdHookContext(args, ctx) {
  const { values } = parseStrictArgs(args, {
    client: { type: 'string', default: 'generic' },
    event: { type: 'string', default: 'UserPromptSubmit' },
    lang: { type: 'string' },
    json: { type: 'boolean', default: false },
  });

  const client = values.client.toLowerCase();
  if (!VALID_HOOK_CLIENTS.has(client)) {
    throw new Error(`Invalid --client "${values.client}". Expected: ${[...VALID_HOOK_CLIENTS].join(', ')}`);
  }

  const hookEventName = values.event;
  if (!VALID_CLAUDE_HOOK_EVENTS.has(hookEventName)) {
    throw new Error(
      `Invalid --event "${values.event}". Expected: ${[...VALID_CLAUDE_HOOK_EVENTS].join(', ')}`
    );
  }

  // Pure local read of ~/.veon/unread.json — zero network calls, zero engine init (<5ms).
  const unreadPath = path.join(resolveVeonHome(ctx.veonHome), 'unread.json');
  let raw;
  try {
    raw = await fs.readFile(unreadPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return 0;
    }
    return 0;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 0;
  }

  if (!parsed || typeof parsed !== 'object' || Number(parsed.totalUnread) <= 0) {
    return 0;
  }

  const resolvedLang = values.lang
    ? resolveLang(values.lang)
    : process.env.VEON_LANG
      ? resolveLang(process.env.VEON_LANG)
      : 'en';
  const reminder = formatHookReminder(parsed, resolvedLang);
  if (!reminder) {
    return 0;
  }

  if (client === 'claude') {
    ctx.out(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName,
          additionalContext: reminder,
        },
      })}\n`
    );
    return 0;
  }

  if (client === 'cursor') {
    ctx.out(`${JSON.stringify({ additional_context: reminder })}\n`);
    return 0;
  }

  if (values.json) {
    ctx.out(
      `${JSON.stringify({
        totalUnread: parsed.totalUnread,
        additionalContext: reminder,
        unread: parsed,
      })}\n`
    );
    return 0;
  }

  ctx.out(`${reminder}\n`);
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

  const engine = getEngine(ctx);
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

  const engine = getEngine(ctx);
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
    veonHome: resolveVeonHome(ctx.veonHome),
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
    ? `OK (${relayUrl}${relayHealth?.push ? `, push: ${relayHealth.push}` : ''})`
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
    'with-hooks': { type: 'boolean', default: false },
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
    ...(values['with-hooks'] ? ['Hooks:  enabled (`veon hook-context`)'] : []),
    '',
  ].join('\n');

  ctx.out(`${header}\n${buildSetupBlocks({
    client,
    relayUrl: values.relay,
    humanName: values.name,
    agentName: values.agent,
    withHooks: values['with-hooks'],
  })}\n`);
  return 0;
}

async function cmdMcp(ctx) {
  const server = startMcpServer({
    input: ctx.io.stdin,
    output: ctx.io.stdout,
    err: ctx.io.stderr,
    engine: ctx.io.engine,
    veonHome: ctx.veonHome,
    cwd: ctx.cwd,
  });

  const onSignal = () => {
    server.close().catch(() => {});
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  ctx.signal?.addEventListener('abort', onSignal, { once: true });

  try {
    await server.closed;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    ctx.signal?.removeEventListener('abort', onSignal);
  }
  return 0;
}

/**
 * Run the Veon CLI command dispatcher.
 * @param {string[]} argv - CLI arguments excluding node executable and script path.
 * @param {{
 *   stdout?: NodeJS.WritableStream,
 *   stderr?: NodeJS.WritableStream,
 *   stdin?: NodeJS.ReadableStream,
 *   isTTY?: boolean,
 *   engine?: object,
 *   veonHome?: string,
 *   cwd?: string,
 *   signal?: AbortSignal,
 * }} [io={}]
 * @returns {Promise<number>} Process exit code.
 */
export async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const stdin = io.stdin || process.stdin;
  const isTTY =
    io.isTTY !== undefined
      ? Boolean(io.isTTY)
      : Boolean(stdin?.isTTY && stdout?.isTTY);

  const ctx = {
    io: { stdout, stderr, stdin, engine: io.engine },
    isTTY,
    veonHome: io.veonHome,
    cwd: io.cwd,
    signal: io.signal,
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
      case 'pair':
        return await cmdPair(rest, ctx);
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
      case 'approve':
        return await cmdApprove(rest, ctx);
      case 'inbox':
        return await cmdInbox(rest, ctx);
      case 'decisions':
        return await cmdDecisions(rest, ctx);
      case 'watch':
        return await cmdWatch(rest, ctx);
      case 'hook-context':
        return await cmdHookContext(rest, ctx);
      case 'close':
        return await cmdClose(rest, ctx);
      case 'status':
      case 'doctor':
        return await cmdStatus(rest, ctx);
      case 'setup':
        return await cmdSetup(rest, ctx);
      case 'mcp':
        return await cmdMcp(ctx);
      default:
        ctx.err(`Unknown command: "${command}"\n\nRun "veon --help" for usage.\n`);
        return 1;
    }
  } catch (err) {
    ctx.err(formatError(err));
    return 1;
  }
}
