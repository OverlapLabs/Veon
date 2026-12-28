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

test('search reveals folded sessions and offers results from other tools without losing the selection', async (t) => {
  const { login } = await workspace(t);
  const page = await login('zhou');
  await installCatalog(page);
  await button(page, '接入 Agent').first().click();
  const picker = page.getByRole('dialog');
  const search = picker.getByLabel('搜索项目或会话');
  const codex = picker.getByRole('tab', { name: /Codex/ });
  await codex.click();
  const client = picker.locator('.tree-project-row').filter({ hasText: 'Client' });
  await client.click();
  assert.equal(await client.getAttribute('aria-expanded'), 'false');
  await search.fill('分页');
  await picker.getByText('分页契约', { exact: true }).click();
  await search.press('Enter');
  assert.equal(await picker.getByLabel('群内 @ 名称').inputValue(), '分页契约');
  await search.fill('分页原型');
  assert.equal(await codex.getAttribute('aria-selected'), 'true');
  assert.equal(await codex.locator('.seg-count').textContent(), '0');
  await button(picker, '查看全部 1 个结果').click();
  await picker.getByText('分页原型', { exact: true }).waitFor();
  await search.fill('不存在的项目');
  await button(picker, '清空搜索').click();
  await codex.click();
  assert.equal(await client.getAttribute('aria-expanded'), 'false');
  await search.fill('契约');
  await search.press('Escape');
  assert.equal(await search.inputValue(), '');
  assert.equal(await picker.getByLabel('群内 @ 名称').inputValue(), '分页契约');
  assert.equal(await client.getAttribute('aria-expanded'), 'false');
});

test('the mention shortcut keeps the search when browsing beyond four suggestions', async (t) => {
  const { login } = await workspace(t);
  const page = await login('lin');
  await installCatalog(page);
  await button(page, '接入 Agent').first().click();
  const picker = page.getByRole('dialog');
  await picker.getByRole('tab', { name: /Codex/ }).waitFor();
  await button(picker, '取消').click();
  const message = page.getByLabel('群聊消息', { exact: true });
  await message.fill('@分页契约');
  await page.locator('.mention-opt-name').filter({ hasText: '分页契约' }).waitFor();
  await message.fill('@服务端');
  await page.locator('.mention-opt-name').filter({ hasText: '服务端联调' }).nth(3).waitFor();
  assert.equal(await page.locator('.invite-pill-mini').count(), 4);
  await button(page, '更多 Agent 会话...').click();
  assert.equal(await picker.getByLabel('搜索项目或会话').inputValue(), '服务端');
  assert.equal(await picker.locator('.agent-seg.active .seg-count').textContent(), '103');
  await picker.getByText('服务端联调 122', { exact: true }).click();
  assert.equal(await picker.getByLabel('群内 @ 名称').inputValue(), '服务端联调 122');
  await button(picker, '取消').click();
  assert.equal(await message.inputValue(), '@服务端');
});
