import assert from 'node:assert/strict';
import test from 'node:test';
import { button, workspace } from './workspace.mjs';

async function twoRooms(t) {
  const { api, path, login, reconnect } = await workspace(t);
  const { room } = await api('zhou', '/rooms', { title: '另一个讨论' });
  const page = await login('zhou');
  const input = page.getByLabel('群聊消息', { exact: true });
  const row = page.locator('#room-item-' + path.split('/').at(-1));
  const badge = row.getByText('草稿', { exact: true });
  async function leave() {
    await page.locator('#room-item-' + room.id).click();
    await page.locator('.room-header h2').filter({ hasText: room.title }).waitFor();
  }
  return { page, input, row, badge, leave, login, reconnect };
}

test('a local draft follows its room through search, without hiding unread mentions or showing text', async t => {
  const { page, input, row, badge, leave, login } = await twoRooms(t);
  await input.fill('  \n　');
  await leave();
  assert.equal(await badge.count(), 0);
  await row.click();
  await input.fill('还没公开的想法');
  assert.equal(await badge.count(), 0);
  await leave();
  await badge.waitFor();
  const peer = await login('lin');
  const message = peer.getByLabel('群聊消息', { exact: true });
  await message.fill('@周明 请确认这个版本可以吗？');
  await message.press('Control+Enter');
  await row.getByText('等你回答').waitFor();
  await row.locator('.unread-pill').waitFor();
  await page.getByLabel('搜索群聊').fill('分页');
  await badge.waitFor();
  assert.doesNotMatch(await row.innerHTML(), /还没公开的想法/);
  assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.getByLabel('搜索群聊').press('Enter');
  await badge.waitFor({ state: 'detached' });
  assert.equal(await input.inputValue(), '还没公开的想法');
  await button(page, '清空搜索').click();
  await input.press('Enter');
  await page.getByRole('log').getByText('还没公开的想法', { exact: true }).waitFor();
  await leave();
  assert.equal(await badge.count(), 0);
});

test('unsent quotes and images are local drafts until cancelled, removed or the account changes', async t => {
  const { page, input, row, badge, leave, reconnect } = await twoRooms(t);
  await input.fill('引用这一条');
  await input.press('Enter');
  const source = page.getByRole('article').filter({ hasText: '引用这一条' });
  await source.hover();
  await button(source, '引用回复').click();
  await leave();
  await badge.waitFor();
  await row.click();
  await button(page, '取消关联回复').click();
  await leave();
  assert.equal(await badge.count(), 0);

  await row.click();
  await page.locator('.composer-box input[type=file]').setInputFiles({
    name: '未公开截图.gif', mimeType: 'image/gif',
    buffer: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=', 'base64'),
  });
  const remove = button(page, '移除 未公开截图.gif');
  await remove.waitFor();
  await leave();
  await badge.waitFor();
  assert.doesNotMatch(await row.innerHTML(), /未公开截图/);
  await row.click();
  await remove.click();
  await leave();
  assert.equal(await badge.count(), 0);

  await row.click();
  await input.fill('个人备注');
  await leave();
  await badge.waitFor();
  await reconnect(page, 'lin');
  await row.waitFor();
  assert.equal(await badge.count(), 0);
  await row.click();
  assert.equal(await input.inputValue(), '');
});
