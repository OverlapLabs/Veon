import test from 'node:test';
import assert from 'node:assert/strict';
import { button, workspace } from './workspace.mjs';

async function installGrok(page, available) {
  await page.evaluate((available) => {
    const id = '01923f95-0ffc-7763-93c6-c63e19a449f8';
    const sessions = ['gui', 'cli'].map((surface) => ({
      surface, adapter_kind: 'grok_build', capability_mode: 'active', preview: '',
      title: surface === 'gui' ? '窗口讨论' : '终端讨论',
      workspace_path: surface === 'gui' ? null : '/work/Server',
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
    window.__TAURI_INTERNALS__ = {
      async invoke(command, args) {
        if (command === 'discover_local_sessions') return sessions;
        if (command === 'get_adapter_cli_statuses') return [{
          adapter_kind: 'grok_build', cli_name: 'grok', available,
          resolved_path: available ? '/usr/bin/grok' : null,
        }];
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
  }, available);
}

test('Grok Build window needs an explicit workspace and starts a separate discussion', async t => {
  const {login} = await workspace(t);
  const page = await login('zhou');
  await installGrok(page, true);
  await button(page, '接入 Agent').first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('tab', {name: /Grok Build/}).click();
  await dialog.getByText('窗口讨论', {exact: true}).click();
  await dialog.getByText(/新开只读讨论/).waitFor();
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

test('Grok CLI is required for turns but optional for window MCP registration', async t => {
  const {login} = await workspace(t);
  const page = await login('lin');
  await installGrok(page, false);
  await button(page, '接入 Agent').first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('终端讨论', {exact: true}).click();
  await dialog.getByText('需要 grok CLI').waitFor();
  await button(dialog, '核对与编辑').click();
  const mode = dialog.getByLabel(/接入方式/);
  assert.equal(await mode.inputValue(), 'fork_new_session');
  await mode.selectOption('continue_in_place');
  assert.ok(await dialog.locator('button[type="submit"]').isDisabled());
  await button(dialog, '取消').click();
  await button(page, '设置').click();
  await page.getByRole('button', {name: /本地 Agent/}).click();
  const host = page.locator('.mcp-reg-row').filter({hasText: 'Agents Window'});
  await host.getByText(/与 Cursor 共用/).waitFor();
  await button(host, '一键配置').click();
  await button(host, '已配置').waitFor();
  assert.deepEqual(await page.evaluate(() => window.registrations), ['grok_build']);
  await button(page.locator('.mcp-reg-row').filter({hasText: 'config.toml'}), '一键配置').waitFor();
});
