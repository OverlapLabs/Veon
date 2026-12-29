import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace } from './workspace.mjs';

const right = { button: 'right' };
const item = (menu, name) => menu.getByRole('menuitem', { name, exact: true });
const input = page => page.getByLabel('群聊消息', { exact: true });
const capture = page => page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
  value: { writeText: async value => { window.copied = value; } },
}));

test('message context menu follows the target, preserves native selection and stays in the viewport', async t => {
  const { login, snapshot } = await workspace(t);
  const page = await login('zhou');
  await capture(page);
  for (const text of ['旧版只认 null', '第二页还有数据']) {
    await input(page).fill(text);
    await input(page).press('Enter');
    await page.getByRole('article').filter({ hasText: text }).waitFor();
  }
  const row = page.getByRole('article').filter({ hasText: '第二页还有数据' });
  const content = row.locator('.msg-text').first();
  const menu = page.getByRole('menu', { name: '消息操作' });
  await content.click(right);
  await item(menu, '复制消息').click();
  assert.equal(await page.evaluate(() => window.copied), '第二页还有数据');
  await menu.waitFor({ state: 'detached' });
  await content.evaluate(el => el.dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, cancelable: true, clientX: 969, clientY: 755,
  })));
  await menu.waitFor();
  const box = await menu.boundingBox();
  assert.ok(box.x + box.width <= 974 && box.y + box.height <= 764);
  await page.keyboard.press('End');
  assert.ok(await menu.locator('button:last-child:focus').count());
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  await row.getByRole('button', { name: /更多操作/ }).press('Shift+F10');
  await item(menu, '引用回复').click();
  await input(page).fill('确认');
  await input(page).press('Enter');
  await page.getByRole('article').filter({ hasText: '确认' }).waitFor();
  const { messages } = await snapshot();
  assert.equal(messages.at(-1).reply_to_seq, messages.find(m => m.content === '第二页还有数据').seq);
  assert.equal(await content.evaluate(el => {
    const selection = window.getSelection();
    selection.selectAllChildren(el);
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 }));
    const native = el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    selection.removeAllRanges();
    return native;
  }), true);
  assert.equal(await menu.count(), 0);
  // macOS WKWebView auto-selects the clicked word between right mousedown and contextmenu.
  // When no selection existed on mousedown, the custom menu still opens and clears the transient highlight.
  const transientState = await content.evaluate(el => {
    const selection = window.getSelection();
    selection.removeAllRanges();
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 }));
    selection.selectAllChildren(el);
    const notPrevented = el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: 240, clientY: 220,
    }));
    return { notPrevented, collapsed: selection.isCollapsed };
  });
  assert.deepEqual(transientState, { notPrevented: false, collapsed: true });
  await menu.waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
});

test('room context actions do not switch rooms on right click and only creators see archive', async t => {
  const { login, api, path } = await workspace(t);
  const second = await api('lin','/rooms',{ title: '不应自动打开' });
  const page = await login('lin');
  await capture(page);
  const menu = page.getByRole('menu', { name: '群聊操作' });
  const row = page.locator('#room-item-' + second.room.id);
  await input(page).fill('留在本群');
  await row.click(right);
  await item(menu, '复制群名').click();
  assert.equal(await page.evaluate(() => window.copied), '不应自动打开');
  assert.equal(await input(page).inputValue(), '留在本群');
  await row.click(right);
  await item(menu, '归档群聊').click();
  await item(menu, '确认归档此群').waitFor();
  await page.keyboard.press('Escape');
  assert.notEqual((await api('lin', '/rooms/' + second.room.id)).room.state, 'archived');
  await row.click(right);
  await item(menu, '归档群聊').click();
  await item(menu, '确认归档此群').click();
  await page.getByLabel('搜索群聊').fill('不应自动打开');
  await page.locator('.room-item.archived').waitFor();
  await row.click(right);
  await item(menu, '取消归档').click();
  await page.locator('.room-item:not(.archived)').waitFor();
  assert.equal((await api('lin', '/rooms/' + second.room.id)).room.state, 'idle');
  const peer = await login('zhou');
  await peer.locator('#room-item-' + path.split('/').at(-1)).click(right);
  await peer.getByRole('menu', { name: '群聊操作' }).waitFor();
  assert.equal(await peer.getByRole('menuitem', { name: '归档群聊' }).count(), 0);
  await input(peer).click();
  assert.equal(await peer.getByRole('menu', { name: '群聊操作' }).count(), 0);
});
