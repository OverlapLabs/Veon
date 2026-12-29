import test from 'node:test';
import assert from 'node:assert/strict';
import { button, workspace } from './workspace.mjs';

async function installGrok(page, options = {}) {
  await page.evaluate(({ cli = false, environment = false, installed = true, empty = false, windowPath = null,
    browser = true, saved = false, expired = false }) => {
    let temporary = false;
    const sdk = () => ({ installed, authorized: temporary || environment || (saved && !expired),
      browser_available: browser, browser_connected: saved,
      source: temporary ? 'session' : environment ? 'environment' : saved && !expired ? 'browser' : null });
    window.browserLogins = 0;
    window.cancellations = 0;
    window.logouts = 0;
    const id = '01923f95-0ffc-7763-93c6-c63e19a449f8';
    const sessions = ['gui', 'cli'].map((surface) => ({
      surface, adapter_kind: 'grok_build', capability_mode: 'active', preview: '',
      title: surface === 'gui' ? '窗口讨论' : '终端讨论',
      workspace_path: surface === 'gui' ? windowPath : '/work/Server',
      session_id: surface === 'gui' ? 'window-' + id : id,
      updated_at: new Date().toISOString(),
      recommended_attach_mode: 'fork_new_session',
      supported_attach_modes: surface === 'gui' ? ['fork_new_session'] : ['fork_new_session', 'continue_in_place'],
    }));
    const clients = [
      {client: 'grok_build', label: 'Grok Build · Agents Window', config_path: '~/.cursor/mcp.json'},
      {client: 'grok_cli', label: 'Grok Build · CLI', config_path: '~/.grok/config.toml'},
    ];
    window.registrations = [];
    window.scans = 0;
    window.reads = 0;
    window.__TAURI_INTERNALS__ = {
      async invoke(command, args) {
        if (command === 'discover_local_sessions') {
          window.scans++;
          return empty ? [] : sessions;
        }
        if (command === 'get_grok_sdk_status') {
          if (window.failStatus) throw new Error('Unable to read SDK status');
          return sdk();
        }
        if (command === 'login_grok_build') {
          window.browserLogins++;
          return new Promise((resolve, reject) => {
            window.finishLogin = success => {
              if (!success) return reject(new Error('Private details: fake-account@example.invalid'));
              saved = true;
              expired = false;
              resolve(sdk());
            };
          });
        }
        if (command === 'cancel_grok_login') {
          window.cancellations++;
          window.finishLogin(false);
          return;
        }
        if (command === 'logout_grok_build') {
          window.logouts++;
          saved = false;
          return sdk();
        }
        if (command === 'set_grok_sdk_key') {
          if (args.apiKey !== null && args.apiKey !== 'fake-test-key') throw new Error('Rejected ' + args.apiKey);
          temporary = args.apiKey !== null;
          return sdk();
        }
        if (command === 'get_adapter_cli_statuses') {
          window.reads++;
          return [{
            adapter_kind: 'grok_build', cli_name: 'grok', available: cli || (installed && sdk().authorized),
            resolved_path: cli ? '/usr/bin/grok' : null,
          }];
        }
        if (command === 'list_people') return {people: []};
        if (command === 'list_contact_aliases') return {};
        if (command === 'get_mcp_registration_statuses') return clients;
        if (command === 'register_mcp_client_config') {
          window.registrations.push(args.client);
          return {...clients.find(item => item.client === args.client), registered: true};
        }
        if (command === 'extract_l0_draft') return {
          goal: '核对分页', summary: '旧版如何处理空串', redactions: [], files: [], findings: [],
        };
        if (command === 'mount_local_session') {
          window.mount = args.args;
          return { participant: {...args.args, id: 'local', kind: 'agent', status: 'live'},
            context: {...args.args, participant_id: 'local', version: 1} };
        }
        if (command === 'check_room_context_staleness') return {};
        throw new Error('Unexpected desktop command ' + command);
      },
    };
  }, options);
}

test('Grok Build window needs an explicit workspace and starts a separate discussion', async t => {
  const {login} = await workspace(t);
  const page = await login('zhou');
  await installGrok(page, {cli: true});
  await button(page, '接入 Agent').first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('tab', {name: /Grok Build/}).click();
  await dialog.getByText('窗口讨论', {exact: true}).click();
  await dialog.getByText(/新开只读讨论/).waitFor();
  await dialog.getByText('可直接使用', {exact:true}).waitFor();
  assert.equal(await button(dialog, '登录 Grok Build').count(), 0);
  const submit = dialog.locator('button[type="submit"]');
  assert.ok(await submit.isDisabled());
  assert.equal(await button(dialog, '总结后预览').count(), 0);
  await dialog.getByLabel('Grok Build 本地工作区路径').fill('/work/Window');
  await submit.click();
  await dialog.waitFor({state: 'hidden'});
  const mount = await page.evaluate(() => window.mount);
  assert.equal(mount.adapter_kind, 'grok_build');
  assert.equal(mount.attach_mode, 'fork_new_session');
  assert.equal(mount.workspace_root, '/work/Window');
  assert.match(mount.local_session_ref, /^window-/);
  assert.deepEqual(mount.files, []);
});

test('existing terminal conversations can still continue with a local Grok CLI', async t => {
  const {login} = await workspace(t);
  const page = await login('lin');
  await installGrok(page, {cli: true});
  await button(page, '接入 Agent').first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('终端讨论', {exact: true}).click();
  await button(dialog, '核对与编辑').click();
  const mode = dialog.getByLabel(/接入方式/);
  assert.equal(await mode.inputValue(), 'fork_new_session');
  await mode.selectOption('continue_in_place');
  await dialog.locator('button[type="submit"]').click();
  await dialog.waitFor({state: 'hidden'});
  const mount = await page.evaluate(() => window.mount);
  assert.equal(mount.attach_mode, 'continue_in_place');
  assert.equal(mount.local_session_ref, '01923f95-0ffc-7763-93c6-c63e19a449f8');
});

test('SDK authorization refreshes both catalogs, preserves the window selection, and never exposes the key', async t => {
  const {login} = await workspace(t);
  const page = await login('zhou');
  await installGrok(page);
  const leaked = [];
  page.on('console', message => { if (message.text().includes('fake-test-key')) leaked.push('console'); });
  page.on('request', request => {
    if ((request.url() + request.postData()).includes('fake-test-key')) leaked.push('request');
  });
  await button(page, '接入 Agent').first().click();
  const dialog = page.getByRole('dialog');
  const terminal = dialog.getByRole('button', {name: /终端讨论/});
  await terminal.waitFor();
  assert.ok(await terminal.isDisabled());
  await dialog.getByText('窗口讨论', {exact: true}).click();
  await dialog.getByText('高级', {exact:true}).click();
  const field = dialog.getByLabel('Grok 用户 API Key');
  const submit = dialog.locator('button[type="submit"]');
  await dialog.getByLabel('Grok Build 本地工作区路径').fill('/work/Window');
  await dialog.getByLabel('群内 @ 名称').fill('我选的窗口');
  assert.ok(await submit.isDisabled());
  assert.equal(await field.getAttribute('type'), 'password');
  assert.equal(await field.getAttribute('autocomplete'), 'off');
  await field.fill('fake-test-key-invalid');
  await field.press('Enter');
  await dialog.getByText(/授权失败/).waitFor();
  assert.equal(await field.inputValue(), '');
  assert.ok(!(await dialog.textContent()).includes('fake-test-key'));
  assert.equal(await page.evaluate(() => window.mount), undefined);
  const before = await page.evaluate(() => [window.scans, window.reads]);
  await field.fill('  fake-test-key  ');
  await button(dialog, '临时授权').click();
  await dialog.getByText('已配置 · 本次运行').waitFor();
  await page.waitForFunction(([scans, reads]) => window.scans > scans && window.reads > reads, before);
  await dialog.locator('button[type="submit"]:enabled').waitFor();
  assert.ok(await terminal.isDisabled());
  assert.equal(await dialog.getByLabel('群内 @ 名称').inputValue(), '我选的窗口');
  assert.equal(await dialog.getByLabel('Grok Build 本地工作区路径').inputValue(), '/work/Window');
  await button(dialog, '清除临时授权').click();
  await dialog.locator('button[type="submit"]:disabled').waitFor();
  await field.fill('fake-test-key');
  await field.press('Enter');
  await submit.click();
  await dialog.waitFor({state: 'hidden'});
  assert.match(await page.evaluate(() => window.mount.local_session_ref), /^window-/);
  assert.equal(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, window.mount])
    .includes('fake-test-key')), false);
  assert.deepEqual(leaked, []);
});

test('a new SDK discussion needs no history or CLI and never resumes another conversation', async t => {
  const {login} = await workspace(t);
  const page = await login('lin');
  await installGrok(page, {environment: true, empty: true});
  await button(page, '接入 Agent').first().click();
  const dialog = page.getByRole('dialog');
  await button(dialog, '新建 Grok Build 讨论').click();
  await dialog.getByText('可直接使用', {exact:true}).waitFor();
  assert.equal(await button(dialog, '登录 Grok Build').count(), 0);
  assert.equal(await dialog.locator('#mName').inputValue(), 'Grok Build');
  assert.ok(await button(dialog, '确认接入').isEnabled());
  await dialog.getByText(/本地工作区与分享内容/).click();
  await dialog.locator('#mWorkspace').fill('/work/Window');
  await button(dialog, '确认接入').click();
  await dialog.waitFor({state: 'hidden'});
  const mount = await page.evaluate(() => window.mount);
  assert.equal(mount.adapter_kind, 'grok_build');
  assert.equal(mount.local_session_ref, null);
  assert.equal(mount.attach_mode, 'fork_new_session');
  assert.equal(mount.workspace_root, '/work/Window');
  assert.equal(mount.role_tag, 'Window');
  assert.deepEqual(mount.files, []);
});

test('SDK-only dispatch hides terminal sessions and still supports a window with a workspace', async t => {
  const {login} = await workspace(t);
  const page = await login('lin');
  await installGrok(page, {environment: true, windowPath: '/work/Window'});
  await button(page, '找人聊聊').click();
  const dialog = page.getByRole('dialog', {name: '发起群聊'});
  await dialog.waitFor();
  const picker = dialog.getByLabel('带上会话');
  if (!await picker.isVisible()) await dialog.getByRole('button', {name: /更多选项/}).click();
  await picker.locator('option').filter({hasText:'窗口讨论'}).waitFor({state:'attached'});
  assert.equal(await picker.locator('option').filter({hasText:'终端讨论'}).count(), 0);
});

test('a failed SDK check can be retried, and missing runtime never prompts for a key', async t => {
  const {login} = await workspace(t);
  const page = await login('zhou');
  await installGrok(page, {installed: false});
  await page.evaluate(() => { window.failStatus = true; });
  await button(page, '接入 Agent').first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('窗口讨论', {exact: true}).click();
  await dialog.getByText('检测失败', {exact:true}).waitFor();
  await page.evaluate(() => { window.failStatus = false; });
  await button(dialog, '重新检测').click();
  await dialog.getByText('缺少运行时', {exact:true}).waitFor();
  assert.equal(await dialog.getByLabel('Grok 用户 API Key').count(), 0);
  await dialog.getByLabel('Grok Build 本地工作区路径').fill('/work/Window');
  assert.ok(await dialog.locator('button[type="submit"]').isDisabled());
});

test('SDK settings allow an environment override while leaving MCP and CLI independent', async t => {
  const {login} = await workspace(t);
  const page = await login('lin');
  await installGrok(page, {environment: true});
  await button(page, '接入 Agent').first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('窗口讨论', {exact: true}).waitFor();
  await button(dialog, '取消').click();
  await button(page, '设置').click();
  await page.getByRole('button', {name: /本地 Agent/}).click();
  const panel = page.getByRole('region', {name:'Grok Build 连接'});
  await panel.getByText('可直接使用', {exact:true}).waitFor();
  assert.ok(await panel.getByLabel('grok CLI 路径').isHidden());
  await panel.getByText('高级', {exact:true}).click();
  await panel.getByText('已配置 · 环境变量').waitFor();
  assert.equal(await button(panel, '清除临时授权').count(), 0);
  await button(panel, '更换密钥').click();
  await panel.getByText('https://grok.com/dashboard/api-keys').waitFor();
  await panel.getByLabel('Grok 用户 API Key').fill('fake-test-key');
  await button(panel, '临时授权').click();
  await panel.getByText('已配置 · 本次运行').waitFor();
  await button(panel, '清除临时授权').click();
  await panel.getByText('已配置 · 环境变量').waitFor();
  await panel.getByLabel('grok CLI 路径').waitFor();
  const host = page.locator('.mcp-reg-row').filter({hasText: 'Agents Window'});
  await host.getByText(/与 Cursor 共用/).waitFor();
  await button(host, '一键配置').click();
  await button(host, '已配置').waitFor();
  assert.deepEqual(await page.evaluate(() => window.registrations), ['grok_build']);
  await button(page.locator('.mcp-reg-row').filter({hasText: 'config.toml'}), '一键配置').waitFor();
});

async function openSettings(page) {
  await button(page, '设置').click();
  await page.getByRole('button', {name: /本地 Agent/}).click();
  return page.getByRole('region', {name: 'Grok Build 连接'});
}

test('browser login needs one approval and a fresh Grok discussion defaults to group context only', async t => {
  const {login} = await workspace(t);
  const page = await login('zhou');
  await installGrok(page, {empty: true});
  await button(page, '接入 Agent').first().click();
  const dialog = page.getByRole('dialog');
  await button(dialog, '新建 Grok Build 讨论').click();
  const connect = button(dialog, '登录 Grok Build');
  await connect.waitFor();
  assert.ok(await dialog.getByLabel('Grok 用户 API Key').isHidden());
  assert.ok(await dialog.getByLabel('grok CLI 路径').isHidden());
  assert.ok(await button(dialog, '确认接入').isDisabled());
  assert.ok(await dialog.locator('#mWorkspace').isHidden());
  assert.equal(await dialog.locator('#mWorkspace').inputValue(), '');
  assert.equal(await dialog.locator('#mGoal').inputValue(), '分页讨论');
  await connect.evaluate(el => { el.click(); el.click(); });
  await dialog.getByText('等待浏览器授权').waitFor();
  assert.equal(await page.evaluate(() => window.browserLogins), 1);
  await page.evaluate(() => window.finishLogin(true));
  await dialog.getByText('账户已连接').waitFor();
  await button(dialog, '确认接入').click();
  await dialog.waitFor({state: 'hidden'});
  const mount = await page.evaluate(() => window.mount);
  assert.equal(mount.adapter_kind, 'grok_build');
  assert.equal(mount.local_session_ref, null);
  assert.equal(mount.workspace_root, '');
  assert.equal(mount.role_tag, null);
  assert.equal(mount.branch_name, null);
  assert.deepEqual(mount.files, []);
  assert.deepEqual(mount.dirty_files, []);
  const panel = await openSettings(page);
  await panel.getByText('账户已连接').waitFor();
  await button(panel, '退出登录').click();
  await button(panel, '登录 Grok Build').waitFor();
  assert.equal(await page.evaluate(() => window.logouts), 1);
});

test('pending login can be cancelled, retried after provider errors, and stopped on picker close', async t => {
  const {login} = await workspace(t);
  const page = await login('lin');
  await installGrok(page);
  await button(page, '接入 Agent').first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('窗口讨论', {exact: true}).click();
  const connect = button(dialog, '登录 Grok Build');
  await connect.click();
  await button(dialog, '取消登录').click();
  await connect.waitFor();
  assert.equal(await dialog.getByRole('alert').count(), 0);
  await connect.click();
  await button(dialog, '取消登录').waitFor();
  await page.evaluate(() => window.finishLogin(false));
  await dialog.getByRole('alert').filter({hasText: /登录未完成/}).waitFor();
  assert.ok(!(await dialog.textContent()).includes('@example.invalid'));
  await connect.click();
  await button(dialog, '取消登录').waitFor();
  await button(dialog, '取消').click();
  await page.waitForFunction(() => window.cancellations === 2);
  assert.equal(await page.evaluate(() => window.browserLogins), 3);
});

test('saved accounts can sign in again, and logging out does not clear environment access', async t => {
  const {login} = await workspace(t);
  const page = await login('lin');
  await installGrok(page, {saved: true, expired: true});
  const panel = await openSettings(page);
  await panel.getByText('登录已失效').waitFor();
  await button(panel, '重新登录').click();
  await button(panel, '取消登录').waitFor();
  await page.evaluate(() => window.finishLogin(true));
  await panel.getByText('账户已连接').waitFor();
  assert.equal(await page.evaluate(() => window.browserLogins), 1);
  await button(page, '返回群聊').click();
  await installGrok(page, {environment: true, saved: true});
  const reopened = await openSettings(page);
  await reopened.getByText(/当前优先使用环境密钥/).waitFor();
  await button(reopened, '退出登录').click();
  await reopened.getByText('可直接使用', {exact:true}).waitFor();
  assert.equal(await page.evaluate(() => window.browserLogins), 0);
});

test('missing browser component keeps manual authorization available under advanced options', async t => {
  const {login} = await workspace(t);
  const page = await login('zhou');
  await installGrok(page, {browser:false});
  const panel = await openSettings(page);
  await panel.getByText('缺少登录组件').waitFor();
  assert.equal(await button(panel, '登录 Grok Build').count(), 0);
  await panel.getByText('高级', {exact:true}).click();
  await panel.getByLabel('Grok 用户 API Key').waitFor();
});

test('switching to Grok and removing a workspace clears previously entered file sharing', async t => {
  const {login} = await workspace(t);
  const page = await login('lin');
  await installGrok(page, {saved: true});
  await button(page, '接入 Agent').first().click();
  const dialog = page.getByRole('dialog');
  await button(dialog, '手动添加').click();
  await dialog.locator('#mWorkspace').fill('/work/Other');
  await dialog.locator('#mAdapter').selectOption('grok_build');
  await dialog.getByText('账户已连接').waitFor();
  await dialog.getByText(/本地工作区与分享内容/).click();
  assert.equal(await dialog.locator('#mWorkspace').inputValue(), '');
  await dialog.locator('#mWorkspace').fill('/work/Project');
  await dialog.locator('#mBranch').fill('private');
  await dialog.locator('#mFiles').fill('file.rs');
  await dialog.locator('#mWorkspace').fill(' ');
  assert.ok(await dialog.locator('#mBranch').isHidden());
  await button(dialog, '确认接入').click();
  await dialog.waitFor({state: 'hidden'});
  const mount = await page.evaluate(() => window.mount);
  assert.equal(mount.workspace_root, '');
  assert.equal(mount.branch_name, null);
  assert.equal(mount.role_tag, null);
  assert.deepEqual(mount.files, []);
});
