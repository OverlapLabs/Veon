import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer as createViteServer, preview } from 'vite';

const root = fileURLToPath(new URL('../../', import.meta.url));
const names = { lin: '林夕', zhou: '周明', chen: '陈晨' };
const cargo = JSON.parse(execFileSync('cargo', ['metadata', '--no-deps', '--format-version=1'], { cwd: root }));
const binary = join(cargo.target_directory, 'debug', process.platform === 'win32' ? 'veon-server.exe' : 'veon-server');

export const button = (scope, name) => scope.getByRole('button', { name, exact: true });

async function startServer(t, allowDirectoryLookup) {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = '127.0.0.1:' + socket.address().port;
  await new Promise((resolve) => socket.close(resolve));

  // Never connect to a configured database or reuse an existing Veon workspace.
  const server = spawn(binary, [], {
    cwd: root, stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env, RUST_LOG: 'error', DATABASE_URL: '', VEON_AUTH_MODE: 'dev', VEON_BIND_ADDR: address,
      VEON_ALLOW_DIRECTORY_LOOKUP: String(allowDirectoryLookup),
    },
  });
  await once(server, 'spawn');
  const exit = once(server, 'exit');
  t.after(async () => {
    server.kill();
    await exit;
  });

  const url = 'http://' + address;
  for (let i = 0; i < 150; i++) {
    assert.equal(server.exitCode, null, 'Test server stopped before login');
    if (await fetch(url + '/healthz').then((r) => r.ok).catch(() => false)) return url;
    await wait(50);
  }
  throw new Error('Test server did not become ready');
}

export async function workspace(t, { beforeLogin, allowDirectoryLookup = true } = {}) {
  const apiUrl = await startServer(t, allowDirectoryLookup);
  // Let IPC tests replace the local desktop event source before mounting the signed-in workspace.
  const web = beforeLogin ? await (await createViteServer({
    root, envFile: false, server: { port: 0, host: '127.0.0.1', strictPort: false, hmr: false },
  })).listen() : await preview({
    root, configFile: false, envFile: false, preview: { port: 0, host: '127.0.0.1', strictPort: true },
  });
  t.after(() => web.close());
  const browser = await chromium.launch(process.env.VEON_TEST_CHROME
    ? { executablePath: process.env.VEON_TEST_CHROME } : { channel: 'chrome' });
  const errors = [];
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  async function api(user, path, body) {
    const response = await fetch(apiUrl + '/api/v1' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer dev:' + user + ':' + encodeURIComponent(names[user]),
        'Content-Type': 'application/json',
      },
      body: body && JSON.stringify(body),
    });
    assert.ok(response.ok, path + ' returned HTTP ' + response.status);
    return response.json();
  }

  async function connect(page, user) {
    await page.locator('#serverUrl').fill(apiUrl);
    await page.locator('#devHandle').fill(user);
    await page.locator('#displayName').fill(names[user]);
    await button(page, '进入 Veon').click();
    await page.locator('.room-list-scroll[aria-busy="false"]').waitFor();
  }

  async function login(user, room) {
    const dark = user === 'zhou';
    const page = await browser.newPage({
      viewport: dark ? { width: 974, height: 764 } : { width: 1360, height: 884 },
    });
    page.setDefaultTimeout(10000);
    page.on('pageerror', (err) => errors.push(err.message));
    await page.addInitScript(() => {
      window.WebSocket = class extends WebSocket {
        send(data) {
          const event = JSON.parse(data);
          if (event.type === 'hello') window.testDeviceId = event.payload.device_id;
          super.send(data);
        }
        constructor(...args) {
          super(...args);
          window.disconnectTestClient = () => this.close();
        }
      };
    });
    await page.goto('http://127.0.0.1:' + web.httpServer.address().port);
    if (beforeLogin) await beforeLogin(page, { apiUrl, user });
    await connect(page, user);
    const theme = page.getByTitle(dark ? '切换深色主题' : '切换浅色主题', { exact: true });
    if (await theme.count()) await theme.click();
    if (!room) return page;
    await page.locator('#room-item-' + room.id).click();
    await page.locator('.room-header h2').filter({ hasText: room.title }).waitFor();
    return page;
  }

  async function reconnect(page, user) {
    await page.evaluate(() => window.disconnectTestClient());
    await page.locator('#devHandle').waitFor();
    assert.equal(await page.locator('dialog, .workspace-shell, #decContent').count(), 0);
    await connect(page, user);
  }

  const { room } = await api('lin', '/rooms', { title: '分页讨论' });
  const path = '/rooms/' + room.id;
  const { invite_token } = await api('lin', path + '/invites', {});
  await api('zhou', '/rooms/join', { invite_token });
  return { api, apiUrl, login: (user, target = room) => login(user, target), reconnect, path, snapshot: () => api('lin', path) };
}
