import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';

import { createRelayServer } from '../src/relay-server.js';

const BIN_PATH = fileURLToPath(new URL('../bin/veon.js', import.meta.url));
const tempDirs = [];
const activeRelays = [];
const activeClients = [];

async function makeTempDir(prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startRelay() {
  const relay = createRelayServer({ host: '127.0.0.1', port: 0 });
  const addr = await relay.start();
  activeRelays.push(relay);
  return { relay, url: addr.url };
}

class McpStdioClient {
  constructor(env) {
    this.child = spawn(process.execPath, [BIN_PATH, 'mcp'], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.messages = [];
    this.nonJsonLines = [];
    this.stderr = '';

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });

    this.rl = readline.createInterface({ input: this.child.stdout });
    this.rl.on('line', (line) => {
      if (!line.trim()) return;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.nonJsonLines.push(line);
        return;
      }
      this.messages.push(parsed);
      if (parsed.id !== undefined && this.pending.has(parsed.id)) {
        const entry = this.pending.get(parsed.id);
        this.pending.delete(parsed.id);
        clearTimeout(entry.timer);
        entry.resolve(parsed);
      }
    });

    this.child.on('exit', (code, signal) => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`MCP process exited early (code=${code}, signal=${signal}). stderr=${this.stderr}`));
      }
      this.pending.clear();
    });

    activeClients.push(this);
  }

  notify(method, params) {
    const msg = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  request(method, params, timeoutMs = 8000) {
    const id = this.nextId++;
    const msg = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}. stderr=${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(msg)}\n`);
    });
  }

  async close() {
    this.rl.close();
    if (this.child.exitCode !== null || this.child.killed) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL');
        resolve();
      }, 2000);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      this.child.stdin.end();
    });
  }
}

function runCliProc(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

afterEach(async () => {
  while (activeClients.length > 0) {
    await activeClients.pop().close();
  }
  while (activeRelays.length > 0) {
    await activeRelays.pop().stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop(), { recursive: true, force: true }).catch(() => {});
  }
});

describe('MCP stdio server E2E', () => {
  it('completes full 2-peer MCP workflow with strict JSON-RPC stdout framing', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-mcp-a-');
    const homeB = await makeTempDir('veon-mcp-b-');

    const clientA = new McpStdioClient({ VEON_HOME: homeA, VEON_RELAY_URL: url });
    const clientB = new McpStdioClient({ VEON_HOME: homeB, VEON_RELAY_URL: url });

    // Handshake, ping, tools/list, prompts/list, prompts/get
    const initA = await clientA.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client-a', version: '1.0.0' },
    });
    assert.equal(initA.result.protocolVersion, '2025-03-26');
    assert.equal(initA.result.serverInfo.name, 'veon-mcp');

    const countBeforeNotify = clientA.messages.length;
    clientA.notify('notifications/initialized');
    const pingA = await clientA.request('ping');
    assert.deepEqual(pingA.result, {});
    // Only the ping response should arrive after notifications/initialized.
    assert.equal(clientA.messages.length, countBeforeNotify + 1);

    const toolsRes = await clientA.request('tools/list');
    assert.equal(toolsRes.result.tools.length, 8);
    assert.deepEqual(
      toolsRes.result.tools.map((t) => t.name).sort(),
      [
        'veon_check_inbox',
        'veon_close_channel',
        'veon_create_channel',
        'veon_join_channel',
        'veon_list_channels',
        'veon_prepare_message',
        'veon_send_message',
        'veon_sync_decision',
      ]
    );

    const promptsRes = await clientA.request('prompts/list');
    assert.equal(promptsRes.result.prompts.length, 2);
    const reportPrompt = await clientA.request('prompts/get', {
      name: 'veon_report_inbox',
      arguments: { channel: 'ch_demo' },
    });
    assert.match(reportPrompt.result.messages[0].content.text, /veon_check_inbox/);
    const sharePrompt = await clientA.request('prompts/get', {
      name: 'veon_share_summary',
      arguments: { goal: 'Confirm API pagination' },
    });
    assert.match(sharePrompt.result.messages[0].content.text, /veon_prepare_message/);

    // Initialize B
    const initB = await clientB.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client-b', version: '1.0.0' },
    });
    assert.equal(initB.result.protocolVersion, '2025-03-26');
    clientB.notify('notifications/initialized');

    // A creates channel -> stages message -> sends message
    const createRes = await clientA.request('tools/call', {
      name: 'veon_create_channel',
      arguments: { topic: 'MCP E2E', humanName: 'Lin Xi', agentName: 'Antigravity' },
    });
    assert.equal(createRes.result.isError, undefined);
    const pairingCode = createRes.result.structuredContent.pairingCode;
    const channelIdA = createRes.result.structuredContent.channel.channelId;
    assert.match(pairingCode, /^VEON-/);

    const prepRes = await clientA.request('tools/call', {
      name: 'veon_prepare_message',
      arguments: {
        kind: 'context',
        authority: 'agent_fact',
        summary: 'Backend switched to cursor pagination',
        refs: ['api/feed.ts:10-20'],
      },
    });
    const draftId = prepRes.result.structuredContent.draftId;
    assert.ok(draftId);

    const sendRes = await clientA.request('tools/call', {
      name: 'veon_send_message',
      arguments: { draftId },
    });
    assert.equal(sendRes.result.structuredContent.sent, true);

    // B joins -> checks inbox -> stages & syncs decision
    const joinRes = await clientB.request('tools/call', {
      name: 'veon_join_channel',
      arguments: { pairingCode, humanName: 'Zhou Ming', agentName: 'Cursor' },
    });
    assert.equal(joinRes.result.structuredContent.latestSeq, 1);

    const bInbox = await clientB.request('tools/call', {
      name: 'veon_check_inbox',
      arguments: {},
    });
    const bText = bInbox.result.content[0].text;
    assert.match(bText, /Backend switched to cursor pagination/);
    assert.match(bText, /Agent 查证事实/);
    assert.match(bText, /Agent 处理须知/);

    const decDraft = await clientB.request('tools/call', {
      name: 'veon_sync_decision',
      arguments: { summary: 'Both sides adopt cursor pagination v2' },
    });
    assert.equal(decDraft.result.structuredContent.staged, true);
    const decDraftId = decDraft.result.structuredContent.draftId;

    const decSent = await clientB.request('tools/call', {
      name: 'veon_sync_decision',
      arguments: { draftId: decDraftId },
    });
    assert.equal(decSent.result.structuredContent.synced, true);

    // A checks inbox -> sees synced decision -> lists channels -> closes channel
    const aInbox = await clientA.request('tools/call', {
      name: 'veon_check_inbox',
      arguments: {},
    });
    const aText = aInbox.result.content[0].text;
    assert.match(aText, /Both sides adopt cursor pagination v2/);
    assert.match(aText, /人类已拍板/);

    const listRes = await clientA.request('tools/call', {
      name: 'veon_list_channels',
      arguments: {},
    });
    assert.equal(listRes.result.structuredContent.count, 1);
    assert.match(listRes.result.content[0].text, /unread: 0/);
    assert.match(listRes.result.content[0].text, /decisions: 1/);

    const closeRes = await clientA.request('tools/call', {
      name: 'veon_close_channel',
      arguments: { channel: channelIdA, deleteRemote: true },
    });
    assert.equal(closeRes.result.structuredContent.closed, true);
    assert.equal(closeRes.result.structuredContent.deletedRemote, true);

    // Error path: nonexistent pairing code returns MCP isError: true
    const errRes = await clientB.request('tools/call', {
      name: 'veon_join_channel',
      arguments: { pairingCode: 'VEON-9999-8888-7777' },
    });
    assert.equal(errRes.result.isError, true);

    assert.deepEqual(clientA.nonJsonLines, [], `stdout A had non-JSON noise: ${clientA.nonJsonLines}`);
    assert.deepEqual(clientB.nonJsonLines, [], `stdout B had non-JSON noise: ${clientB.nonJsonLines}`);
  });
});

describe('CLI E2E', () => {
  it('runs init, status, create, join, staged/sent send, peek/read inbox, decisions, channels, setup, and close', async () => {
    const { url } = await startRelay();
    const homeA = await makeTempDir('veon-cli-a-');
    const homeB = await makeTempDir('veon-cli-b-');
    const envA = { VEON_HOME: homeA, VEON_RELAY_URL: url };
    const envB = { VEON_HOME: homeB, VEON_RELAY_URL: url };

    const initA = await runCliProc(['init', '--name', 'Lin Xi', '--agent', 'Antigravity', '--relay', url, '--json'], envA);
    assert.equal(initA.code, 0, initA.stderr);
    assert.equal(JSON.parse(initA.stdout).humanName, 'Lin Xi');

    const statusA = await runCliProc(['status', '--json'], envA);
    assert.equal(statusA.code, 0, statusA.stderr);
    assert.equal(JSON.parse(statusA.stdout).relay.ok, true);

    const createA = await runCliProc(['create', '--topic', 'CLI E2E', '--json'], envA);
    assert.equal(createA.code, 0, createA.stderr);
    const created = JSON.parse(createA.stdout);
    const pairingCode = created.pairingCode;
    const channelId = created.channel.channelId;

    const initB = await runCliProc(['init', '--name', 'Zhou Ming', '--agent', 'Cursor', '--relay', url, '--json'], envB);
    assert.equal(initB.code, 0, initB.stderr);
    const joinB = await runCliProc(['join', pairingCode, '--json'], envB);
    assert.equal(joinB.code, 0, joinB.stderr);

    // Non-TTY send stages draft without sending
    const stagedA = await runCliProc(['send', '--summary', 'Check token TTL', '--ref', 'src/auth.js:12-40', '--json'], envA);
    assert.equal(stagedA.code, 0, stagedA.stderr);
    const staged = JSON.parse(stagedA.stdout);
    assert.equal(staged.staged, true);
    assert.equal(staged.sent, false);
    assert.ok(staged.draftId);

    const sentA = await runCliProc(['send', '--draft', staged.draftId, '--json'], envA);
    assert.equal(sentA.code, 0, sentA.stderr);
    assert.equal(JSON.parse(sentA.stdout).sent, true);

    // Peek preserves unread
    const peekB = await runCliProc(['inbox', '--peek', '--json'], envB);
    assert.equal(peekB.code, 0, peekB.stderr);
    assert.equal(JSON.parse(peekB.stdout).totalUnread, 1);

    // Read marks consumed
    const readB = await runCliProc(['inbox', '--json'], envB);
    assert.equal(readB.code, 0, readB.stderr);
    const inboxData = JSON.parse(readB.stdout);
    assert.equal(inboxData.totalUnread, 1);
    assert.equal(inboxData.channels[0].messages[0].payload.summary, 'Check token TTL');

    const readBAgain = await runCliProc(['inbox', '--json'], envB);
    assert.equal(readBAgain.code, 0, readBAgain.stderr);
    assert.equal(JSON.parse(readBAgain.stdout).totalUnread, 0);

    // Sync decision & list decisions
    const syncDec = await runCliProc(['decisions', '--sync', '--summary', 'Keep 15m TTL', '--yes', '--json'], envB);
    assert.equal(syncDec.code, 0, syncDec.stderr);
    assert.equal(JSON.parse(syncDec.stdout).synced, true);

    const listDec = await runCliProc(['decisions', '--json'], envB);
    assert.equal(listDec.code, 0, listDec.stderr);
    assert.equal(JSON.parse(listDec.stdout).channels[0].decisions[0].summary, 'Keep 15m TTL');

    // Channels listing
    const channelsA = await runCliProc(['channels', '--json'], envA);
    assert.equal(channelsA.code, 0, channelsA.stderr);
    assert.equal(JSON.parse(channelsA.stdout).length, 1);

    // Setup snippets
    const setupOut = await runCliProc(['setup', '--client', 'all', '--relay', url], envA);
    assert.equal(setupOut.code, 0, setupOut.stderr);
    assert.match(setupOut.stdout, /Claude Code/);
    assert.match(setupOut.stdout, /Cursor/);
    assert.match(setupOut.stdout, /Codex/);
    assert.match(setupOut.stdout, /Antigravity/);

    // Close & delete remote
    const closeA = await runCliProc(['close', channelId, '--delete-remote', '--json'], envA);
    assert.equal(closeA.code, 0, closeA.stderr);
    const closed = JSON.parse(closeA.stdout);
    assert.equal(closed.closed, true);
    assert.equal(closed.deletedRemote, true);
  });
});
