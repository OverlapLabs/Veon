import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { button, workspace } from './workspace.mjs';

async function seedHistory({ apiUrl, api, path }, withReply = false) {
  const room_id = path.split('/').at(-1);
  const ws = new WebSocket(apiUrl.replace('http:', 'ws:') + '/ws');
  const send = (type, payload) => ws.send(JSON.stringify({ v: 1, id: crypto.randomUUID(), type, payload }));
  await once(ws, 'open');
  try {
    send('hello', { token: 'dev:lin:林夕', device_id:crypto.randomUUID(), hostname:'test', os:'macos', capabilities:['client'] });
    await once(ws, 'message');
    send('room_subscribe', { room_id, last_seq:null });
    await once(ws, 'message');
    for (let i=1; i<=86; i++) {
      const content = i === 3 ? '旧版只在末页收到 null 时停止。' : '客户端记录 ' + i;
      send('message_send', {room_id, content, mentions:[], attachments:[],
        reply_to_seq: withReply && i === 86 ? 3 : null });
    }
    await waitForLast();
  } finally {
    ws.close();
  }
  async function waitForLast() {
    for (let i=0; i<100; i++) {
      if ((await api('lin', path + '?limit=1')).messages[0]?.content === '客户端记录 86') return;
      await wait(40);
    }
    assert.fail('room history incomplete');
  }
  if (withReply) return;
  const draft = await api('lin', path + '/decisions/draft', {title:'分页约定',content:'末页统一返回 null，过渡期客户端兼容空字符串。'});
  const decision = await api('lin', path + '/decisions/' + draft.id + '/confirm', {});
  await api('lin', path + '/archive', {});
  return decision;
}

test('history search finds folded older messages, with keyboard navigation, pagination and draft isolation', async (t) => {
  const env = await workspace(t);
  await seedHistory(env);
  const { room } = await env.api('zhou', '/rooms', {title:'登录失效'});
  const page = await env.login('zhou', room);
  const input = page.getByLabel('群聊消息',{exact:true});
  await input.fill('我的登录问题草稿');
  const query = page.getByLabel('搜索群聊');
  const hits = page.locator('.room-history-hit');
  await query.fill('旧版');
  await query.press('Enter');
  await hits.filter({hasText:'已归档'}).waitFor();
  await query.press('ArrowDown');
  await page.keyboard.press('Enter');
  const row = page.getByRole('log').getByText('旧版只在末页收到 null 时停止。',{exact:true});
  await row.waitFor();
  await page.waitForFunction(() => {
    const log = document.querySelector('[role="log"]').getBoundingClientRect();
    const node = [...document.querySelectorAll('[data-timeline-key]')].find((el) => el.textContent.includes('旧版只在'));
    const item = node.getBoundingClientRect();
    return item.top >= log.top && item.bottom <= log.bottom;
  });
  await query.fill('客户端记录');
  await button(page, '查看更多').click();
  await hits.nth(39).waitFor();
  assert.equal(await hits.count(), 40);
  await query.fill('分页约定');
  await button(page,'结论').click();
  await hits.filter({hasText:'分页约定'}).click();
  const card = page.locator('.feishu-decision-card');
  await card.getByText('分页约定', {exact:true}).waitFor();
  await button(card, '详情').click();
  await button(page, '复制结论').click();
  const copy = page.getByRole('dialog', {name:'复制结论'});
  const text = await copy.getByLabel('结论引用原文').inputValue();
  assert.equal(text, '> 已确认结论「分页约定」 · v1\n> 末页统一返回 null，过渡期客户端兼容空字符串。');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async (value) => { window.quote = value; } },
  }));
  await button(copy, '确认复制').click();
  await copy.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(() => window.quote), text);
  await button(page, '收起群信息').click();
  await button(page, '清空搜索').click();
  await page.locator('.room-item').filter({hasText:'登录失效'}).click();
  assert.equal(await input.inputValue(), '我的登录问题草稿');
  assert.deepEqual((await env.api('zhou','/rooms/' + room.id)).messages, []);
});

test('a copied message citation opens exactly the original without exposing it to a nonmember', async t => {
  const { login, api, snapshot } = await workspace(t);
  const lin = await login('lin');
  const input = page => page.getByLabel('群聊消息', { exact: true });
  await input(lin).fill('旧版只认 null。');
  await input(lin).press('Enter');
  const row = lin.getByRole('article').filter({ hasText: '旧版只认 null。' });
  await row.waitFor();
  const message = (await snapshot()).messages.at(-1);
  await lin.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async value => { window.citation = value; } },
  }));
  await row.hover();
  await row.getByRole('button', { name: /更多操作/ }).click();
  await button(row, '复制消息链接').click();
  await row.getByText('已复制，粘贴到搜索').waitFor();
  const uri = await lin.evaluate(() => window.citation);
  assert.equal(uri, `veon://rooms/${message.room_id}/messages/${message.seq}`);

  const own = await api('chen', '/rooms', { title: '私人计划' });
  const chen = await login('chen', own.room);
  await chen.getByLabel('搜索群聊').fill(uri);
  await chen.getByText(/当前账号无法查看此群/).waitFor();
  assert.equal(await chen.getByText(message.content).count(), 0);
  const other = await api('zhou','/rooms',{ title:'保留我的草稿' });
  const zhou = await login('zhou', other.room);
  await input(zhou).fill('未发的草稿');
  const query = zhou.getByLabel('搜索群聊');
  await query.fill(uri + '?token=123');
  await zhou.getByText(/消息链接无效/).waitFor();
  await query.fill(uri + '9');
  await query.press('Enter');
  await zhou.getByText(/原消息已变化/).waitFor();
  await query.fill(uri);
  await zhou.getByText('查看原文').click();
  await zhou.getByRole('log').getByText(message.content, { exact:true }).waitFor();
  await button(zhou, '清空搜索').click();
  await zhou.locator('#room-item-' + other.room.id).click();
  assert.equal(await input(zhou).inputValue(), '未发的草稿');
  assert.equal((await snapshot()).messages.length, 1);
});

test('an outdated conclusion cannot be copied as a current agreement', async (t) => {
  const {login, path, api, snapshot} = await workspace(t);
  const draft = await api('lin', path + '/decisions/draft', {
    title:'已审核', content:'第一行\n@周明 原文', rejected_options:[{option:'私下选项',reason:'内部原因'}],
  });
  const decision = await api('lin', path + '/decisions/' + draft.id + '/confirm', {});
  const page = await login('lin');
  await button(page.locator('.feishu-decision-card'), '详情').click();
  await button(page.locator('#decision-' + decision.id), '更多').click();
  await button(page, '复制结论').click();
  const copy = page.getByRole('dialog', {name:'复制结论'});
  const text = await copy.getByLabel('结论引用原文').inputValue();
  assert.equal(text, '> 已确认结论「已审核」 · v1\n> 第一行\n> @周明 原文');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async (value) => { window.quote = value; } },
  }));
  await page.route('**' + path + '?limit=0*', (route) => route.abort(), {times:1});
  await button(copy, '确认复制').click();
  await button(copy, '重新核对').waitFor();
  const latest = await snapshot();
  latest.decisions[0].status = 'superseded';
  await page.route('**' + path + '?limit=0*', (route) => route.fulfill({json:latest}), {times:1});
  await button(copy, '重新核对').click();
  await copy.getByText(/结论已变化/).waitFor();
  assert.equal(await page.evaluate(() => window.quote), undefined);
});

test('history search is optional and stale responses cannot navigate the user', async (t) => {
  const env = await workspace(t);
  const page = await env.login('lin');
  const query = page.getByLabel('搜索群聊');
  let requests = 0;
  page.on('request', (r) => { if (r.url().endsWith('/rooms/search')) requests++; });
  await page.getByLabel('群聊消息', {exact:true}).fill('末页旧版');
  await button(page, '发送消息').click();
  await page.getByRole('log').getByText('末页旧版').waitFor();
  await query.fill('末页');
  await page.getByText('没有匹配的群聊').waitFor();
  assert.equal(requests,0);
  await page.route('**/rooms/search', (route) => route.abort(), {times:1});
  await button(page, '聊天记录').click();
  await button(page.locator('.room-history-list'), '重试').click();
  await page.locator('.room-history-hit').waitFor();
  let finishRead;
  const blocked = new Promise((resolve) => { finishRead = resolve; });
  const lookup = '**' + env.path + '?after_seq=*';
  await page.route(lookup, async (route) => {
    const response = await route.fetch();
    await blocked;
    await route.fulfill({response});
  }, {times:1});
  await page.locator('.room-history-hit').click();
  await page.getByText('正在定位…').waitFor();
  await button(page, '清空搜索').click();
  const completed = page.waitForResponse(lookup);
  finishRead();
  await completed;
  await query.fill('末页');
  await button(page, '聊天记录').click();
  await page.locator('.room-history-hit').waitFor();
  assert.equal(await page.evaluate(() => document.getAnimations().filter((a) => a.id === 'search-hit').length), 0);
  let release;
  const delayed = new Promise((resolve) => { release = resolve; });
  await page.route('**/rooms/search', async (route) => {
    const response = await route.fetch();
    await delayed;
    await route.fulfill({response});
  }, {times:1});
  await query.fill('旧版');
  await page.waitForRequest('**/rooms/search');
  await query.fill('找不到的结论');
  await page.getByText('没有匹配的聊天记录').waitFor();
  release();
  await page.waitForResponse('**/rooms/search');
  assert.equal(await page.locator('.room-history-hit').count(), 0);
  await query.press('Escape');
  assert.equal(await query.inputValue(),'');
  await page.getByRole('log').getByText('末页旧版').waitFor();
});

test('a reply to an older page can retry, reveal its exact source and return to the latest messages', async t => {
  const env = await workspace(t);
  await seedHistory(env, true);
  const page = await env.login('zhou');
  const log = page.getByRole('log');
  const jump = log.getByRole('button', { name: /查看原消息 #3 ·/ });
  await jump.waitFor();
  const original = log.getByText('旧版只在末页收到 null 时停止。', { exact: true });
  assert.equal(await original.count(), 0);
  await page.route('**' + env.path + '?**', route => route.abort(), { times: 1 });
  await jump.click();
  await button(log, '重试查看原消息 #3').click();
  await original.waitFor();
  await page.waitForFunction(() => document.getAnimations().some(a => a.id === 'search-hit'
    && a.effect.target.textContent.includes('旧版只在末页收到 null 时停止。')));
  await button(page, '回到底部').click();
  await page.waitForFunction(() => {
    const log = document.querySelector('[role=log]');
    return log.scrollHeight - log.scrollTop - log.clientHeight < 3;
  });
  const texts = await log.locator('.msg-text').allTextContents();
  assert.equal(texts.at(-1), '客户端记录 86');
  assert.equal(texts.length, 86);
});

test('switching chats cancels an outstanding reference jump without moving the new draft', async t => {
  const env = await workspace(t);
  await seedHistory(env, true);
  const { room } = await env.api('zhou', '/rooms', { title: '另一个问题' });
  const page = await env.login('zhou');
  const jump = page.getByRole('log').getByRole('button', { name: /查看原消息 #3 ·/ });
  await jump.waitFor();
  const { promise, resolve } = Promise.withResolvers();
  await page.route('**' + env.path + '?**', route => resolve(route), { times: 1 });
  await jump.click();
  const request = await promise;
  await page.locator('#room-item-' + room.id).click();
  const title = page.locator('.room-header h2');
  await title.filter({ hasText: room.title }).waitFor();
  const input = page.getByLabel('群聊消息', { exact: true });
  await input.fill('只留在新群');
  const done = page.waitForEvent('requestfinished', r => r === request.request());
  await request.continue();
  await done;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await title.innerText(), room.title);
  assert.equal(await input.inputValue(), '只留在新群');
});
