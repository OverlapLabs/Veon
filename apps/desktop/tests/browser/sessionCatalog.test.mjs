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
        if (command === 'create_room' && window.createTestRoom) return window.createTestRoom(args.request);
        if (command === 'subscribe_room') return;
        if (command === 'check_room_context_staleness') return {};
        if (command === 'extract_l0_draft') {
          window.catalogSelections.push(args);
          return { findings: [], redactions: [], files: [], contracts: [], assumptions: [] };
        }
        throw new Error('Unexpected local command ' + command);
      },
    };
  });
}

test('a new issue opens its own optional picker without selecting or mounting a session', async (t) => {
  const { login, api, path } = await workspace(t);
  const page = await login('lin');
  await page.exposeFunction('createTestRoom', (request) => api('lin', '/rooms', request));
  await installCatalog(page);
  await button(page, '更多群聊操作').click();
  await page.getByRole('menuitem', {name:'为新问题建群'}).click();
  await page.locator('#roomTitle').fill('登录失效');
  const pick = page.getByLabel('建群后选择本地 Agent 会话');
  assert.equal(await pick.isChecked(), false);
  await pick.check();
  await button(page, '创建').click();
  const picker = page.getByRole('dialog', {name:'接入 Agent · 登录失效'});
  await picker.getByRole('tab', {name:/Codex/}).waitFor();
  assert.deepEqual(await page.evaluate(() => window.catalogSelections), []);
  await picker.getByLabel('搜索项目或会话').fill('分页');
  await picker.getByText('分页契约', {exact:true}).click();
  await picker.getByLabel('群内 @ 名称').waitFor();
  await button(picker, '取消').click();
  await picker.waitFor({state:'hidden'});
  const target = (await api('lin','/rooms')).rooms.find((r) => r.title === '登录失效');
  const created = await api('lin','/rooms/' + target.id);
  assert.equal(created.participants.length, 1);
  assert.equal(created.participants[0].kind, 'human');
  for (const key of ['messages','contexts','checkpoints','decisions']) assert.deepEqual(created[key], []);
  assert.equal((await api('lin', path)).participants.length, 2);
});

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

test('smart L0 summary stays zero-token on selection, mounts v1 immediately, and upgrades to v2 in background', async (t) => {
  const { login } = await workspace(t);
  const page = await login('lin');
  await page.evaluate(() => {
    const sessions = [
      {
        adapter_kind: 'codex',
        session_id: 'smart-1',
        workspace_path: '/work/Server',
        title: '分页接口对齐',
        name: '分页接口对齐',
        preview: 'SECRET_PREVIEW_NEVER_LEAK sk-proj-secret12345678901234567890',
        surface: 'cli',
        updated_at: new Date(Date.UTC(2026, 11, 1)).toISOString(),
        supported_attach_modes: ['fork_new_session'],
        recommended_attach_mode: 'fork_new_session',
      },
    ];
    window.extractCalls = [];
    window.publishedContexts = [];
    let releaseBgSummary;
    window.finishBackgroundSummary = () => releaseBgSummary?.();
    const mountedParticipantId = '00000000-0000-4000-8000-000000000099';
    window.__TAURI_INTERNALS__ = {
      async invoke(command, args) {
        if (command === 'discover_local_sessions') return sessions;
        if (command === 'get_adapter_cli_statuses') return [];
        if (command === 'check_room_context_staleness') return {};
        if (command === 'extract_l0_draft') {
          window.extractCalls.push(args);
          if (args.mode === 'agent_summary') {
            await new Promise((resolve) => {
              releaseBgSummary = resolve;
            });
            return {
              session_id: 'smart-1',
              goal: '稳定游标分页契约',
              summary: '后台自总结完成：后端游标分页已通过压测，待确认末页 null 约定',
              findings: ['已建 (created_at, id) 组合索引'],
              contracts: ['GET /feed -> { next_cursor }'],
              rejected_options: ['Offset 分页 — 插入重复'],
              open_questions: ['末页 next_cursor 返回 null 吗？'],
              assumptions: [],
              files: ['src/feed.rs'],
              tool_name: 'codex',
              branch_name: 'feat/cursor',
              summary_source: 'agent_self_summary',
              redactions: [],
            };
          }
          return {
            session_id: 'smart-1',
            goal: '分页接口对齐',
            summary: '基础脱敏摘要 v1',
            findings: [],
            contracts: [],
            rejected_options: [],
            open_questions: [],
            assumptions: [],
            files: ['src/feed.rs'],
            tool_name: 'codex',
            branch_name: 'feat/cursor',
            summary_source: 'rule_based',
            redactions: [],
          };
        }
        if (command === 'mount_local_session') {
          return {
            participant: {
              id: mountedParticipantId,
              room_id: args.args.room_id,
              kind: 'agent',
              display_name: args.args.display_name,
              owner_user_id: '00000000-0000-4000-8000-000000000001',
              device_id: '00000000-0000-4000-8000-000000000002',
              adapter_kind: args.args.adapter_kind,
              capability_mode: 'active',
              attach_mode: 'fork_new_session',
              local_session_ref: args.args.local_session_ref,
              role_tag: args.args.role_tag,
              model: null,
              reasoning_effort: null,
              status: 'live',
              has_approved_context: true,
            },
            context: {
              id: '00000000-0000-4000-8000-000000000101',
              room_id: args.args.room_id,
              participant_id: mountedParticipantId,
              version: 1,
              summary: args.args.summary,
              goal: args.args.goal,
              findings: args.args.findings,
              contracts: args.args.contracts,
              rejected_options: args.args.rejected_options ?? [],
              open_questions: args.args.open_questions ?? [],
              assumptions: args.args.assumptions,
              files: args.args.files,
              tool_name: 'codex',
              branch_name: args.args.branch_name ?? null,
              repo_identifier: null,
              head_commit: null,
              dirty_files: [],
              local_session_ref: args.args.local_session_ref,
              source_session_updated_at: null,
              last_handoff_at: null,
              test_status: null,
              build_status: null,
              captured_at: new Date().toISOString(),
              approved_at: new Date().toISOString(),
            },
          };
        }
        if (command === 'publish_context') {
          window.publishedContexts.push(args.request);
          return {
            id: '00000000-0000-4000-8000-000000000102',
            room_id: args.roomId,
            participant_id: args.request.participant_id,
            version: 2,
            summary: args.request.summary,
            goal: args.request.goal,
            findings: args.request.findings,
            contracts: args.request.contracts,
            rejected_options: args.request.rejected_options ?? [],
            open_questions: args.request.open_questions ?? [],
            assumptions: args.request.assumptions,
            files: args.request.files,
            tool_name: 'codex',
            branch_name: args.request.branch_name ?? null,
            repo_identifier: null,
            head_commit: null,
            dirty_files: [],
            local_session_ref: args.request.local_session_ref ?? 'smart-1',
            source_session_updated_at: null,
            last_handoff_at: null,
            test_status: null,
            build_status: null,
            captured_at: new Date().toISOString(),
            approved_at: new Date().toISOString(),
          };
        }
        throw new Error('Unexpected local command ' + command);
      },
    };
  });

  await button(page, '接入 Agent').first().click();
  const picker = page.getByRole('dialog');
  await picker.getByText('分页接口对齐', { exact: true }).click();
  await picker.getByText('基础脱敏摘要 v1').waitFor();
  assert.equal(await picker.getByText(/SECRET_PREVIEW_NEVER_LEAK/).count(), 0);
  // Selection must NOT invoke agent_summary; only zero-token quick extraction runs.
  assert.deepEqual(await page.evaluate(() => window.extractCalls), [
    { adapterKind: 'codex', sessionId: 'smart-1' },
  ]);

  // Clicking Invite mounts immediately with v1, closes modal, and starts background summary.
  await picker.locator('button[type="submit"]').click();
  await picker.waitFor({ state: 'detached' });
  const bgButton = page.getByRole('button', { name: /后台总结 L0 \(1\)/ });
  await bgButton.waitFor();
  await bgButton.click();
  await page.getByText('后台总结中…').waitFor();

  // Finish the background summary and verify v2 context is published into the room.
  await page.evaluate(() => window.finishBackgroundSummary());
  await page.getByText('v2', { exact: true }).waitFor();
  await page.locator('.context-detail summary').filter({ hasText: '分页接口对齐' }).click();
  await page.getByText(/后台自总结完成/).waitFor();
  await page.getByText(/Offset 分页 — 插入重复/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.extractCalls), [
    { adapterKind: 'codex', sessionId: 'smart-1' },
    { adapterKind: 'codex', sessionId: 'smart-1', mode: 'agent_summary' },
  ]);
});
