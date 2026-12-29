import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { button, workspace } from './workspace.mjs';

// A disposable bridge drives the real room actor without launching a local tool.
async function discussion(t, withPeer = false) {
  const { api, apiUrl, path, snapshot, login } = await workspace(t);
  const room_id = path.split('/').at(-1);
  const device_id = crypto.randomUUID();
  if (withPeer) {
    const peer = await api('lin', path + '/participants', {
      display_name: '后端', adapter_kind: 'codex', device_id, capability_mode: 'active', status: 'live',
    });
    await api('lin', path + '/context', { participant_id: peer.id, summary: '后端服务', goal: '确认分页协议' });
  }
  const agent = await api('lin', path + '/participants', {
    display_name: '前端', adapter_kind: 'codex', device_id, capability_mode: 'active', status: 'live',
  });
  await api('lin', path + '/context', { participant_id: agent.id, summary: '使用 cursor', goal: '确认分页协议' });
  const ws = new WebSocket(apiUrl.replace('http:', 'ws:') + '/ws');
  t.after(() => ws.close());
  const turns = [];
  ws.onmessage = ({ data }) => {
    const event = JSON.parse(data);
    if (event.type === 'turn_start') turns.push(event.payload);
  };
  const send = (type, payload) => ws.send(JSON.stringify({ v: 1, id: crypto.randomUUID(), type, payload }));
  await once(ws, 'open');
  send('hello', { token: 'dev:lin:林夕', device_id, hostname: 'test', os: 'macos', capabilities: ['client', 'bridge'] });
  await once(ws, 'message');
  send('room_subscribe', { room_id, last_seq: null });
  await once(ws, 'message');
  const page = await login('zhou');
  const input = page.getByLabel('群聊消息', { exact: true });
  const ask = async () => {
    await input.fill('@前端 请检查接口。');
    await input.press('Control+Enter');
    for (let i = 0; i < 100 && !turns.length; i++) await wait(50);
    const turn = turns.shift();
    assert.ok(turn);
    return (content) => send('turn_done', {
      room_id, turn_run_id: turn.turn_run_id, participant_id: agent.id, content, referenced_files: [], mentions: [],
    });
  };
  return { page, input, ask, snapshot, login, api, path, send, room_id, turns };
}

test('quoted names stay inert until the sender mentions someone outside the quote', async (t) => {
  const { page, input, turns, snapshot } = await discussion(t, true);
  const quote = '> 上一组的约定\n> @林夕 末页为 null\n> @前端';
  await input.fill(quote);
  await button(page, '发送消息').click();
  await page.getByRole('log').getByText(/上一组的约定/).waitFor();
  assert.deepEqual((await snapshot()).messages.at(-1).mentions, []);
  assert.equal(turns.length, 0);
  await input.fill(quote + '\n@前端 请检查客户端兼容性。');
  await input.press('Control+Enter');
  for (let i = 0; i < 100 && !turns.length; i++) await wait(40);
  assert.equal(turns.length, 1);
  assert.deepEqual((await snapshot()).messages.at(-1).mentions, [turns[0].participant_id]);
});

test('a fresh short answer quotes the sole latest question without waking the agent', async (t) => {
  const { page, ask, input, turns, snapshot } = await discussion(t, true);
  const finish = await ask();
  await input.fill('可以。');
  finish('@周明 末页返回 null 可以吗？');
  await page.getByTitle('展开我的待办').waitFor();
  assert.equal(await page.locator('.composer-reply-banner').count(), 0, 'existing drafts stay ordinary');
  await input.fill('');
  await input.fill('可以。');
  await page.locator('.composer-reply-banner').filter({hasText:'引用 前端'}).waitFor();
  await button(page, '取消关联回复').click();
  assert.equal(await input.inputValue(), '可以。');
  await button(page, '发送消息').waitFor();
  await input.fill('');
  await input.fill('我先查日志');
  assert.equal(await page.locator('.composer-reply-banner').count(), 0);
  await input.fill('可以。');
  await button(page, '发送回复').waitFor();
  assert.equal(await page.locator('.turn-activity-pill').count(), 0);
  const question = (await snapshot()).messages.at(-1);
  await input.press('Enter');
  await page.getByRole('article').getByText('可以。', {exact:true}).waitFor();
  const result = await snapshot();
  assert.deepEqual(result.messages.at(-1).mentions, []);
  assert.equal(result.messages.at(-1).reply_to_seq, question.seq);
  assert.equal(result.active_turn, null);
  assert.deepEqual(turns, []);
});

test('explicitly following up on a short answer targets only the asking agent', async t => {
  const { page, ask, input, turns, snapshot } = await discussion(t, true);
  const finish = await ask();
  finish('@周明 末页返回 null 可以吗？');
  await page.getByTitle('展开我的待办').waitFor();
  const question = (await snapshot()).messages.at(-1);
  await input.fill('可以。');
  await button(page, '更多发送方式').click();
  await button(page, '回复并请 @前端 继续').click();
  for (let i=0; i<100 && !turns.length; i++) await wait(40);
  assert.equal(turns.length, 1);
  const next = turns[0];
  assert.equal(next.participant_id, question.sender_participant_id);
  assert.equal(next.discussion_messages.at(-1).reply_to_seq, question.seq);
  assert.equal(next.quoted_messages[0].content, question.content);
});

test('an ordinary message stays in chat with live agents, while discussion is explicit', async (t) => {
  const { page, input, turns, snapshot } = await discussion(t, true);
  await input.fill('大家好');
  await input.press('Enter');
  await page.getByRole('article').filter({hasText:'大家好'}).waitFor();
  assert.equal((await snapshot()).active_turn, null);
  await input.fill('一起看一下');
  await button(page, '更多发送方式').click();
  await button(page, '发送并讨论').click();
  for (let i=0; i<100 && !turns.length; i++) await wait(40);
  assert.equal(turns.length, 1);
});

test('a fresh login can answer a question outside the loaded page and it stays answered', async (t) => {
  const { page, ask, login, api, path, send, room_id } = await discussion(t);
  const finish = await ask();
  finish('@周明 需要兼容旧版吗？');
  await page.getByTitle('展开我的待办').waitFor();
  await page.close();
  for (let i=1; i<=82; i++) {
    send('message_send', {room_id, content:'补充说明 ' + i, mentions:[], attachments:[]});
  }
  for (let i=0; i<100; i++) {
    if ((await api('lin', path + '?limit=1')).messages[0]?.content === '补充说明 82') break;
    await wait(40);
  }
  const metadata = await api('zhou', path + '?limit=0');
  assert.equal(metadata.messages.length, 0);
  assert.deepEqual(metadata.reply_inbox.pending.map((m) => m.content), ['@周明 需要兼容旧版吗？']);
  assert.deepEqual((await api('lin', path)).reply_inbox.pending, []);
  const p = await login('zhou');
  await button(p, '加载更早消息').waitFor();
  assert.equal(await p.getByText('提到你', {exact:true}).count(), 0);
  await p.getByTitle('展开我的待办').click();
  await p.locator('.activity-inbox-main').filter({hasText:'需要兼容'}).click();
  await p.locator('.composer-reply-banner').filter({hasText:'需要兼容'}).waitFor();
  const input = p.getByLabel('群聊消息', {exact:true});
  await input.press('End');
  await p.keyboard.insertText('需要。');
  await input.press('Control+Enter');
  await p.locator('.composer-reply-banner').waitFor({state:'hidden'});
  await button(p, '加载更早消息').click();
  await p.getByRole('article').filter({hasText:'需要兼容旧版'}).first().waitFor();
  assert.deepEqual((await api('zhou', path + '?limit=0')).reply_inbox.pending, []);
  assert.equal(await p.getByTitle('展开我的待办').count(), 0);
});

test('transfer keeps the draft private and only the recipient’s answer wakes the original agent', async (t) => {
  const { page, input, ask, snapshot, login, turns, api, path, send, room_id } = await discussion(t);
  await page.setViewportSize({ width: 710, height: 510 });
  const finish = await ask();
  finish('@周明 末页返回 null 可以吗？');
  await page.getByText('提到你', { exact: true }).waitFor();
  await input.fill('只写了一半的草稿');
  const pill = page.getByTitle('展开我的待办');
  await pill.click();
  await button(page, '转交给成员').click();
  await page.keyboard.press('Escape');
  assert.equal(await input.inputValue(), '只写了一半的草稿');
  await pill.click();
  await button(page, '转交给成员').click();
  await button(page, '发到群聊').click();
  await pill.waitFor({ state: 'detached' });
  await page.getByText(/请协助确认消息/).first().waitFor();
  assert.equal(await input.inputValue(), '只写了一半的草稿');
  const state = await snapshot();
  const [question, transfer] = state.messages.slice(-2);
  assert.equal(transfer.reply_to_seq, question.seq);
  assert.deepEqual(transfer.mentions, [state.participants.find((p) => p.display_name === '林夕').id]);
  assert.doesNotMatch(transfer.content, /@前端|@周明|草稿/);
  assert.equal(state.active_turn, null);
  assert.equal(turns.length, 0);
  assert.deepEqual((await api('zhou', path + '?limit=0')).reply_inbox.pending, []);
  for (let i=1; i<=82; i++) {
    send('message_send', {room_id, content:'正常聊天 ' + i, mentions:[], attachments:[]});
  }
  for (let i=0; i<100; i++) {
    if ((await api('lin', path + '?limit=1')).messages[0]?.content === '正常聊天 82') break;
    await wait(40);
  }
  const recipient = await login('lin');
  await button(recipient, '加载更早消息').waitFor();
  assert.equal(await recipient.getByText('提到你', {exact:true}).count(), 0);
  await recipient.getByTitle('展开我的待办').click();
  await recipient.locator('.activity-inbox-main').filter({hasText:'周明 转交'}).filter({hasText:'返回 null'}).click();
  await recipient.locator('.composer-reply-banner').filter({hasText:'回复 @前端'}).waitFor();
  await button(recipient, '可以').click();
  const answer = recipient.getByLabel('群聊消息', {exact:true});
  assert.equal(await answer.inputValue(), '@前端 可以。');
  await answer.press('Control+Enter');
  for (let i=0; i<100 && !turns.length; i++) await wait(40);
  assert.equal(turns.length, 1);
  const turn = turns[0];
  assert.equal(turn.participant_id, question.sender_participant_id);
  const sent = turn.discussion_messages.at(-1);
  assert.equal(sent.reply_to_seq, transfer.seq);
  assert.deepEqual(sent.mentions, [question.sender_participant_id]);
  assert.deepEqual(turn.quoted_messages.map((m) => m.content), [question.content]);
  assert.deepEqual((await snapshot()).reply_inbox.pending, []);
  await recipient.getByTitle('展开我的待办').waitFor({state:'hidden'});
});

test('narrow rooms combine progress and questions, a reply resolves just its source', async (t) => {
  const { page, input, ask, snapshot } = await discussion(t);
  await page.setViewportSize({ width: 610, height: 520 });
  const first = await ask();
  first('@周明 需要兼容旧版吗？');
  const pill = page.getByTitle('展开我的待办');
  await pill.waitFor();
  const second = await ask();
  const merged = page.getByTitle('展开讨论进度与待办');
  await merged.click();
  assert.equal(await page.locator('.turn-activity-pill').count(), 1);
  await page.keyboard.press('Escape');
  second('@周明 末页如何处理？');
  await pill.filter({hasText:'等你回答 · 2'}).waitFor();
  await input.fill('先同步计划');
  await button(page, '发送消息').click();
  await pill.click();
  await page.locator('.activity-inbox-main').filter({ hasText: '兼容旧版' }).click();
  await page.locator('.composer-reply-banner').waitFor();
  await input.press('End');
  await page.keyboard.insertText('兼容。');
  await input.press('Control+Enter');
  await page.getByTitle('展开讨论进度与待办').click();
  const remaining = page.locator('.activity-inbox-main');
  await remaining.filter({hasText:'末页如何处理'}).waitFor();
  assert.equal(await remaining.count(), 1);
  const { messages } = await snapshot();
  assert.equal(messages.at(-1).reply_to_seq, messages.find((m) => m.content.includes('兼容旧版')).seq);
});

test('a mention keeps the reply and sources together without selecting the message', async (t) => {
  const { page, ask } = await discussion(t);
  await page.setViewportSize({ width: 688, height: 520 });
  const finish = await ask();
  finish('@周明 末页返回 null 可以吗？');
  const row = page.getByRole('article').filter({ hasText: '提到你' });
  await row.getByText('林夕的 Codex', { exact: true }).waitFor();
  assert.equal(await row.evaluate((node) => getComputedStyle(node).boxShadow), 'none');
  const reply = button(row, '回复');
  const summary = row.locator('summary').filter({ hasText: '本轮依据' });
  const [action, sources] = await Promise.all([reply.boundingBox(), summary.boundingBox()]);
  assert.ok(Math.abs(action.y - sources.y) < 2);
  await reply.focus();
  await page.keyboard.press('Tab');
  assert.ok(await summary.evaluate((node) => node === document.activeElement));
  await page.keyboard.press('Enter');
  const inspect = button(row, '查看当前上下文');
  await inspect.waitFor();
  await page.waitForFunction(() => {
    const details = document.querySelector('.turn-context-meta[open]');
    const pill = document.querySelector('.turn-activity-pill');
    return details && pill && details.getBoundingClientRect().bottom <= pill.getBoundingClientRect().top;
  });
  await page.keyboard.press('Enter');
  await inspect.waitFor({ state: 'hidden' });
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await button(row, '多选').waitFor();
  await page.keyboard.press('Escape');
  await button(row, '多选').waitFor({ state: 'hidden' });
});

test('multiple choices toggle within a draft, respect manual edits and preserve the full question', async (t) => {
  const { page, input, ask, snapshot } = await discussion(t);
  await page.setViewportSize({width:620, height:554});
  const finish = await ask();
  finish('@周明 哪些端需要兼容（可多选）？\nA. iOS\nB. 网页\nC. Android');
  await button(page.getByRole('log'), '回复').click();
  await button(page, '查看原问题 · 前端').click();
  await page.locator('.reply-original').filter({hasText:'C. Android'}).waitFor();
  await button(page, '收起原问题 · 前端').click();
  const web = button(page, 'B · 网页');
  await web.click();
  await button(page, 'A · iOS').click();
  assert.equal(await web.getAttribute('aria-pressed'), 'true');
  assert.equal(await input.inputValue(), '@前端 我选 A（iOS）、B（网页）。');
  await web.click();
  assert.equal(await input.inputValue(), '@前端 我选 A（iOS）。');
  await input.press('End');
  await page.keyboard.insertText('只针对旧版。');
  await web.waitFor({state:'hidden'});
  assert.equal((await snapshot()).active_turn, null);
  await input.press('Enter');
  await page.getByRole('article').filter({hasText:'只针对旧版。'}).waitFor();
  assert.equal((await snapshot()).messages.at(-1).content, '@前端 我选 A（iOS）。只针对旧版。');
});

test('a suggested answer only fills a reply and restores the original draft after sending', async (t) => {
  const { page, input, ask, snapshot } = await discussion(t);
  const finish = await ask();
  finish('@周明 末页返回 null 可以吗？');
  await page.getByText('提到你', {exact:true}).waitFor();
  await input.fill('准备另开话题');
  await button(page.getByRole('log'), '回复').click();
  await button(page, '可以').click();
  assert.equal(await page.locator('.turn-activity-pill').count(), 0);
  assert.equal(await input.inputValue(), '@前端 可以。');
  assert.ok(!(await snapshot()).messages.at(-1).content.includes('可以。'));
  await input.press('Control+Enter');
  await page.getByText('可以。', { exact:false }).first().waitFor();
  assert.equal(await input.inputValue(), '准备另开话题');
  await page.getByText('提到你', { exact: true }).waitFor({ state: 'hidden' });
  const { messages } = await snapshot();
  assert.equal(messages.at(-1).content, '@前端 可以。');
  assert.equal(messages.at(-1).reply_to_seq, messages.at(-2).seq);
});
