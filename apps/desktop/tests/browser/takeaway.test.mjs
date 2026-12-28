import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { button, workspace } from './workspace.mjs';

async function mockLocal(page, outcomes) {
  await page.evaluate((outcomes) => {
    const receipts = new Map();
    window.localSends = [];
    window.__TAURI_INTERNALS__ = {
      async invoke(command, args) {
        if (command === 'check_room_context_staleness') return {};
        if (command === 'discover_local_sessions' || command === 'get_adapter_cli_statuses') return [];
        const key = JSON.stringify(args?.preview);
        if (command === 'local_handoff_receipt') return receipts.get(key) ?? null;
        if (command === 'send_local_handoff') {
          window.localSends.push(args);
          const status = outcomes.shift();
          if (status === 'delivered' || status === 'unconfirmed') receipts.set(key, {request_id: args.requestId, status});
          return status;
        }
        throw new Error(command);
      },
    };
  }, outcomes);
}

async function attach(api, path, page, user, name, kind, ref) {
  const agent = await api(user, path + '/participants', {
    display_name: name, adapter_kind: kind, device_id: await page.evaluate(() => window.testDeviceId),
    local_session_ref: ref, attach_mode: 'continue_in_place', capability_mode: 'active', status: 'live',
  });
  await api(user, path + '/context', {participant_id: agent.id, summary: '正在调整分页', goal: '确认末页约定'});
  return agent;
}

// Each stand-in subscribes with its owner's device and answers only its own turns.
async function bridge(t, { apiUrl, path }, page, token, agent) {
  const room_id = path.split('/').at(-1);
  const device_id = await page.evaluate(() => window.testDeviceId);
  const ws = new WebSocket(apiUrl.replace('http:', 'ws:') + '/ws');
  t.after(() => ws.close());
  const send = (type, payload) => ws.send(JSON.stringify({ v: 1, id: crypto.randomUUID(), type, payload }));
  const turns = [];
  ws.onmessage = ({ data }) => {
    const { type, payload } = JSON.parse(data);
    if (type === 'turn_start' && payload.participant_id === agent.id) turns.push(payload);
  };
  await once(ws, 'open');
  send('hello', { token, device_id, hostname: 'test', os: 'macos', capabilities: ['client', 'bridge'] });
  await once(ws, 'message');
  send('room_subscribe', { room_id, last_seq: null });
  await once(ws, 'message');
  return async (content) => {
    for (let i = 0; i < 100 && !turns.length; i++) await wait(50);
    const turn = turns.shift();
    assert.ok(turn, 'Missing turn for ' + agent.display_name);
    send('turn_done', { room_id, turn_run_id: turn.turn_run_id, participant_id: agent.id,
      content, referenced_files: [], mentions: [] });
    return turn;
  };
}

test('two teammates’ agents exchange context, pause for a choice and return the agreed scope privately', async (t) => {
  const room = await workspace(t);
  const { api, path, login, snapshot } = room;
  const [lin, zhou] = await Promise.all([login('lin'), login('zhou')]);
  const backend = await attach(api, path, lin, 'lin', '后端', 'codex', 'server');
  const client = await attach(api, path, zhou, 'zhou', '客户端', 'claude_code', 'app');
  const answerBackend = await bridge(t, room, lin, 'dev:lin:林夕', backend);
  const answerClient = await bridge(t, room, zhou, 'dev:zhou:周明', client);
  await lin.locator('.room-header').getByText(/2 个 Agent/).waitFor();
  const input = lin.getByLabel('群聊消息', { exact: true });
  await input.fill('@后端 看一下最后一页返回的游标。');
  await input.press('Enter');
  const observation = '末页返回的是空字符串。@客户端 现在用什么条件停止翻页？';
  await answerBackend(observation);
  const question = '只在游标为 null 时停止。@周明 哪些端需要兼容空字符串（可多选）？\nA. iOS\nB. 网页\nC. Android';
  const first = await answerClient(question);
  assert.ok(first.discussion_messages.some((m) => m.content === observation));
  await zhou.getByTitle('展开我的待办').click();
  assert.equal((await snapshot()).active_turn, null);
  await zhou.locator('.activity-inbox-main').filter({ hasText: '哪些端' }).click();
  await button(zhou, 'A · iOS').click();
  await button(zhou, 'C · Android').click();
  await button(zhou, '发送回复').click();
  const terms = '末页统一返回 null。过渡期 iOS 和 Android 兼容空字符串。';
  const next = await answerClient(terms);
  assert.deepEqual(next.quoted_messages.map((m) => m.content), [question]);
  assert.ok(next.discussion_messages.some((m) => m.content.includes('A（iOS）、C（Android）')));
  await lin.getByRole('log').getByText(terms).waitFor();
  await button(lin, '整理讨论').click();
  await button(lin, '手动起草').click();
  const draft = lin.getByRole('dialog');
  await draft.getByLabel('标题', { exact: true }).fill('分页约定');
  await draft.getByLabel('结论', { exact: true }).fill(terms);
  await button(draft, '确认结论').click();
  await draft.waitFor({ state: 'hidden' });
  const serverNote = '核对契约测试';
  const clientNote = '检查移动端重试';
  for (const [page, target, note] of [[lin, 'server', serverNote], [zhou, 'app', clientNote]]) {
    await mockLocal(page, ['delivered']);
    await button(page, '带回我的 Agent').click();
    await page.getByLabel('我的下一步').fill(note);
    await button(page, '发送到会话').click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    const sends = await page.evaluate(() => window.localSends);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].preview.expected_session_id, target);
    assert.ok(sends[0].preview.text.includes(terms));
    assert.ok(sends[0].preview.text.includes(note));
    assert.ok(!sends[0].preview.text.includes(page === lin ? clientNote : serverNote));
  }
  assert.doesNotMatch(JSON.stringify(await snapshot()), /核对契约测试|检查移动端重试/);
});

test('two people take the same agreement to separate original sessions with private next steps', async (t) => {
  const { login, snapshot, api, path } = await workspace(t);
  const [lin, zhou] = await Promise.all([login('lin'), login('zhou')]);
  const backend = await attach(api, path, lin, 'lin', '后端', 'codex', 'server');
  const other = await attach(api, path, lin, 'lin', '文档', 'codex', 'docs');
  const client = await attach(api, path, zhou, 'zhou', '客户端', 'claude_code', 'app');
  await lin.locator('.room-header').getByText(/3 个 Agent/).waitFor();
  await lin.getByTitle('整理小结、提炼结论与查看草案').click();
  await button(lin, '手动起草').click();
  const draft = lin.getByRole('dialog');
  await draft.getByLabel('标题', { exact: true }).fill('分页约定');
  await draft.getByLabel('结论', { exact: true }).fill('采用游标分页。');
  await button(draft, '确认结论').click();
  for (const page of [lin, zhou]) await page.locator('.feishu-decision-card').waitFor();
  await mockLocal(lin, ['busy', 'delivered']);
  await mockLocal(zhou, ['unconfirmed', 'delivered']);
  for (const page of [lin, zhou]) {
    const mine = page === lin;
    const note = mine ? '检查返回值和契约测试' : '检查停止条件和重复请求';
    const open = button(page.locator('.feishu-decision-card'), '带回我的 Agent');
    await open.click();
    const dialog = page.getByRole('dialog', { name: '带回我的 Agent' });
    const target = dialog.getByLabel('目标会话');
    const next = dialog.getByLabel('我的下一步');
    const send = button(dialog, '发送到会话');
    assert.match(await dialog.locator('.takeaway-sources').innerText(), /已确认[\s\S]*采用游标分页/);
    assert.equal(await target.locator('option').count(), mine ? 3 : 2);
    if (mine) {
      assert.ok(await send.isDisabled());
      await target.selectOption(backend.id);
      await next.fill(note);
      await target.selectOption(other.id);
      assert.equal(await next.inputValue(), '');
      await next.fill('文档会话独有的说明');
      await target.selectOption(backend.id);
      assert.equal(await next.inputValue(), note);
    } else {
      assert.equal(await target.inputValue(), client.id);
      await next.fill(note);
    }
    await button(dialog, '查看完整发送内容').click();
    const text = await dialog.getByLabel('完整发送内容', {exact: true}).inputValue();
    assert.match(text, /采用游标分页[\s\S]*复述已确认[\s\S]*只读讨论/);
    assert.ok(text.includes(note));
    assert.doesNotMatch(text, /文档会话独有/);
    await send.click();
    if (mine) await button(dialog, '重试原会话').click();
    else {
      await button(dialog, '已核对，未收到').click();
      assert.equal(await page.evaluate(() => window.localSends.length), 1);
      await button(dialog, '确认重发').click();
    }
    await dialog.waitFor({state:'hidden'});
    const calls = await page.evaluate(() => window.localSends);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].requestId === calls[1].requestId, mine);
    for (const call of calls) {
      assert.equal(call.preview.text, text);
      assert.equal(call.preview.expected_session_id, mine ? 'server' : 'app');
      assert.equal(call.preview.participant_id, mine ? backend.id : client.id);
    }
    await open.click();
    if (mine) await target.selectOption(backend.id);
    await next.fill(note);
    await button(dialog, '完成').click();
    assert.equal(await page.evaluate(() => window.localSends.length), 2);
  }
  const state = await snapshot();
  assert.doesNotMatch(JSON.stringify(state), /契约测试|停止条件|文档会话独有/);
  assert.deepEqual(state.decisions[0].acks, []);
});

test('copying a private selection keeps only the reviewed quotes and does not imply agreement', async (t) => {
  const { login, snapshot } = await workspace(t);
  const page = await login('lin');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async (text) => { window.copiedText = text; } },
  }));
  const input = page.getByLabel('群聊消息', {exact:true});
  for (const text of ['先考虑游标分页。', '这句不用带回。', '兼容问题还没定。']) {
    await input.fill(text);
    await input.press('Enter');
    await page.getByRole('log').getByText(text).waitFor();
  }
  await input.fill('未发送的草稿');
  await page.getByRole('log').getByText('先考虑游标分页。').hover();
  await page.locator('.message-more').first().click();
  await button(page, '多选').click();
  for (const checkbox of await page.getByLabel(/选择消息 #/).all()) await checkbox.check();
  await button(page, '带回我的 Agent').click();
  const dialog = page.getByRole('dialog', {name:'带回我的 Agent'});
  await dialog.locator('.takeaway-source').filter({hasText:'这句不用带回'}).getByRole('button').click();
  await dialog.getByLabel('我的下一步').fill('比较两种思路');
  assert.equal(await button(dialog, '发送到会话').count(), 0);
  await button(dialog, '复制内容').click();
  const text = await page.evaluate(() => window.copiedText);
  assert.match(text, /先考虑游标分页[\s\S]+兼容问题还没定[\s\S]+比较两种思路[\s\S]+区分事实、建议和分歧/);
  assert.doesNotMatch(text, /这句不用带回|复述已确认|未发送的草稿/);
  assert.equal(await input.inputValue(), '未发送的草稿');
  assert.doesNotMatch(JSON.stringify(await snapshot()), /比较两种思路/);
});
