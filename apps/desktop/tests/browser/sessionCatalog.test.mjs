import assert from 'node:assert/strict';
import test from 'node:test';
import { button, workspace } from './workspace.mjs';

// Only emulate the local desktop commands. The browser test has no access to personal sessions.
async function installCatalog(page) {
  await page.evaluate(() => {
    const sessions = Array.from({ length: 125 }, (_, index) => ({
      adapter_kind: index < 124 ? 'codex' : 'claude_code',
      session_id: 'local-' + index,
      workspace_path: index < 123 ? '/work/Server' : '/work/Client',
      title: index < 20 ? '[Veon Group Alignment] internal' : 'Design ' + index,
      name: index < 123 ? '服务端联调 ' + index : index === 123 ? '分页契约' : '分页原型',
      preview: '',
      surface: 'cli',
      updated_at: new Date(Date.UTC(2026, 10, 1) - index * 60000).toISOString(),
      supported_attach_modes: ['continue_in_place', 'fork_new_session'],
      recommended_attach_mode: 'fork_new_session',
    }));
    window.catalogSelections = [];
    window.__TAURI_INTERNALS__ = {
      async invoke(command, args) {
        if (command === 'discover_local_sessions') return sessions.slice(0, args.limit ?? sessions.length);
        if (command === 'get_adapter_cli_statuses') return [];
        if (command === 'extract_l0_draft') {
          window.catalogSelections.push(args);
          return { findings: [], redactions: [], files: [], contracts: [], assumptions: [] };
        }
        throw new Error('Unexpected local command ' + command);
      },
    };
  });
}

test('desktop scans past recent and internal sessions and selects the original older thread', async (t) => {
  const { login } = await workspace(t);
  const page = await login('lin');
  await installCatalog(page);
  await button(page, '接入 Agent').first().click();
  const picker = page.getByRole('dialog');
  await picker.getByRole('tab', { name: /Codex/ }).waitFor();
  assert.equal(await picker.locator('.agent-seg.active .seg-count').textContent(), '105');
  await picker.getByLabel('搜索项目或会话').fill('分页');
  assert.equal(await picker.locator('.tree-session-row').count(), 2);
  await picker.getByText('分页契约', { exact: true }).click();
  assert.equal(await picker.getByLabel('群内 @ 名称').inputValue(), '分页契约');
  assert.deepEqual(await page.evaluate(() => window.catalogSelections), [
    { adapterKind: 'codex', sessionId: 'local-123' },
  ]);
});
