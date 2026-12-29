import assert from 'node:assert/strict';
import test from 'node:test';
import { button, workspace } from './workspace.mjs';

const input = page => page.getByLabel('群聊消息', { exact: true });
const focused = field => field.evaluate(el => el === document.activeElement);

test('start from an empty account and keep typing through the first reply without an Agent', async t => {
  const { login, api } = await workspace(t);
  const first = await login('chen', null);
  const peer = await login('zhou');
  await button(first, '找队友聊聊').click();
  const card = first.getByRole('dialog', { name: '发起群聊' });
  await card.getByRole('radio', { name: /周明/ }).click();
  const question = '空串会触发重复翻页吗？';
  await first.keyboard.insertText(question);
  await button(card, /发送邀请/).click();
  await input(first).waitFor();
  assert.ok(await focused(input(first)));
  await first.keyboard.insertText('日志里出现了两次请求。');
  await button(first, '发送消息').click();
  assert.ok(await focused(input(first)));
  await first.getByRole('log').getByText('日志里出现了两次请求。').waitFor();

  const invitation = peer.getByRole('button', { name: /陈晨.*空串会触发/ });
  assert.equal((await invitation.innerText()).split(question).length, 2);
  await invitation.click();
  const answer = peer.getByLabel('邀请回复');
  await answer.fill('旧版只认 null。');
  await answer.press('Enter');
  assert.equal(await answer.inputValue(), '旧版只认 null。\n');
  assert.equal((await api('zhou', '/rooms')).rooms.length, 1);
  await button(peer, '回复并加入').click();
  await peer.locator('.room-header h2').filter({ hasText: question }).waitFor();
  assert.ok(await focused(input(peer)));
  await peer.keyboard.insertText('我再确认一下版本。');
  await peer.keyboard.press('Enter');
  for (const page of [first, peer]) {
    const log = page.getByRole('log');
    await log.getByText('我再确认一下版本。', { exact: true }).waitFor();
    assert.deepEqual(await log.locator('.msg-text').allTextContents(), [
      question, '日志里出现了两次请求。', '旧版只认 null。', '我再确认一下版本。',
    ]);
    const quote = button(log, '查看原消息 #1 · 陈晨');
    assert.match(await quote.innerText(), /空串会触发重复翻页吗/);
    await quote.click();
    await page.waitForFunction(() => document.getAnimations().some(a => a.id === 'search-hit'
      && a.effect.target.querySelector('.opening-brief-card')));
  }
});

test('a first-time recipient can preview from the empty state and snooze without joining', async t => {
  const { login, api } = await workspace(t);
  const peer = await login('chen', null);
  const first = await login('lin');
  await button(first, '找人聊聊').click();
  const card = first.getByRole('dialog', { name: '发起群聊' });
  await card.getByRole('radio', { name: /陈晨/ }).click();
  await card.getByLabel('开场问题').fill('可以帮我复现吗？');
  await button(card, /发送邀请/).click();
  await button(peer, '查看邀请').click();
  await peer.getByLabel('邀请回复').fill('稍晚告诉你');
  await button(peer, '稍后').click();
  await peer.getByText('继续回复').waitFor();
  assert.equal(await button(peer, '查看邀请').count(), 0);
  assert.equal((await api('chen', '/rooms')).rooms.length, 0);
  await peer.getByRole('button', { name: /林夕.*继续回复/ }).click();
  assert.equal(await peer.getByLabel('邀请回复').inputValue(), '稍晚告诉你');
});
