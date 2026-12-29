import assert from 'node:assert/strict';
import test from 'node:test';
import { button, workspace } from './workspace.mjs';

test('teammates can dispatch a Veon Call, preview a request, reply once on admission and resume a snoozed draft', async (t) => {
  const { login, api, reconnect } = await workspace(t);
  const lin = await login('lin');
  const zhou = await login('zhou');

  // 1. Lin opens the Call Dispatch Card and calls Zhou directly without needing a shared room picker.
  await button(lin, '呼叫队友').click();
  const dispatch = lin.getByRole('dialog', { name: '发起呼叫' });
  await dispatch.waitFor();
  await dispatch.getByRole('radio', { name: /周明/ }).click();
  await dispatch.getByLabel('群名').fill('末页分页对齐');
  const search = dispatch.getByPlaceholder('搜索队友或别名');
  await search.fill('周');
  await dispatch.getByRole('radio', { name: /周明/ }).waitFor();
  assert.equal(await dispatch.getByRole('radio', { checked: true }).count(), 0);
  await search.fill('@zhou');
  await dispatch.getByRole('radio', { checked: true, name: /@zhou/ }).waitFor();
  await dispatch.getByLabel('开场问题').fill('后端末页返空串，客户端只在 null 停止吗？');
  await button(dispatch, /发出/).click();
  await dispatch.waitFor({ state: 'detached' });

  // Lin sees the new room with the OpeningCardMessage and an outgoing call row.
  await lin.locator('.room-header h2').filter({ hasText: '末页分页对齐' }).waitFor();
  await lin.locator('.opening-brief-card').getByText('后端末页返空串，客户端只在 null 停止吗？').waitFor();
  await lin.locator('.outgoing-call-row').filter({ hasText: '末页分页对齐' }).waitFor();

  const callCard = zhou.getByRole('button', { name: /林夕.*末页分页对齐/ });
  await callCard.click();
  const preview = zhou.getByRole('region', { name: '邀请预览' });
  await preview.getByText('后端末页返空串，客户端只在 null 停止吗？').waitFor();
  await preview.getByText('群内 · 林夕').waitFor();
  await preview.getByText('受邀 · 你').waitFor();
  assert.equal((await api('zhou', '/rooms')).rooms.length, 1);
  assert.equal((await api('lin', '/invitations'))[0].state, 'ringing');
  const draft = preview.getByLabel('邀请回复');
  await draft.fill('sk-abcdefghijklmnopqrstuvwxyz');
  await button(preview, '回复并加入').click();
  await preview.getByText(/已遮盖敏感信息/).waitFor();
  assert.equal(await draft.inputValue(), '[REDACTED_API_KEY]');
  assert.equal((await api('zhou', '/rooms')).rooms.length, 1);
  let attempts = 0;
  await zhou.route('**/invitations/*/reply', async route => {
    attempts++;
    await route.fetch();
    await route.abort();
  });
  await draft.fill('旧版只认 null，我去确认一下版本。');
  await button(preview, '回复并加入').click();
  await zhou.locator('.room-header h2').filter({ hasText: '末页分页对齐' }).waitFor();
  await zhou.locator('.opening-brief-card').getByText('后端末页返空串，客户端只在 null 停止吗？').waitFor();
  await callCard.waitFor({ state: 'detached' });
  await lin.locator('.outgoing-call-row').waitFor({ state: 'detached' });

  // Standalone room right drawer omits heavy project governance panel, and dark theme renders cleanly.
  await button(zhou, '查看群信息').click();
  assert.equal(await zhou.locator('.governance-panel').count(), 0);
  await button(zhou, '收起群信息').click();
  const beforeTheme = await zhou.evaluate(() => document.documentElement.dataset.theme || 'light');
  await button(zhou, '切换主题').click();
  const afterTheme = await zhou.evaluate(() => document.documentElement.dataset.theme || 'light');
  assert.notEqual(afterTheme, beforeTheme);

  // 4. Outcome API reflects joined state for Lin.
  const outcome = await api('lin', '/calls/latest/outcome');
  assert.equal(outcome.state, 'joined');
  assert.equal(outcome.room_title, '末页分页对齐');
  await lin.getByRole('log').getByText('旧版只认 null，我去确认一下版本。', { exact: true }).waitFor();
  assert.equal(attempts, 1);
  assert.equal(outcome.replies.length, 1);
  assert.equal(outcome.replies[0].author, '周明');
  assert.equal(outcome.replies[0].kind, 'human');
  assert.equal(outcome.replies[0].reply_to_seq, 1);

  // 5. Lin calls Zhou on a second issue; Snoozing preserves the invitation. Declining remains a separate decision.
  await button(lin, '呼叫队友').click();
  const second = lin.getByRole('dialog', { name: '发起呼叫' });
  await second.waitFor();
  await second.getByRole('radio', { name: /周明/ }).click();
  await second.getByLabel('群名').fill('登录态过期');
  await second.getByLabel('开场问题').fill('刷新 token 失败是否要清本地会话？');
  await button(second, /发出/).click();
  await second.waitFor({ state: 'detached' });

  const secondCard = zhou.getByRole('button', { name: /登录态过期/ });
  await secondCard.click();
  await draft.fill('本机草稿，仅周明可见');
  await button(preview, '稍后').click();
  await secondCard.getByText('继续回复').waitFor();
  assert.equal((await api('zhou', '/invitations'))[0].state, 'waiting');
  assert.equal((await api('lin', '/invitations'))[0].state, 'ringing');
  await reconnect(zhou, 'zhou');
  await secondCard.click();
  assert.equal(await draft.inputValue(), '本机草稿，仅周明可见');
  await button(preview, '不参与').click();
  await preview.getByPlaceholder('说明（可选）').fill('正在发版');
  await button(preview, '确认不参与').click();
  await secondCard.waitFor({ state: 'detached' });

  // Calling Zhou again within the cooldown window shows the rate-limit error inside the dispatch card.
  await button(lin, '呼叫队友').click();
  const third = lin.getByRole('dialog', { name: '发起呼叫' });
  await third.waitFor();
  await third.getByRole('radio', { name: /周明/ }).click();
  await third.getByLabel('群名').fill('第三次呼叫');
  await third.getByLabel('开场问题').fill('应该被限频拦截');
  await button(third, /发出/).click();
  await third.locator('.form-error').filter({ hasText: /暂缓呼叫/ }).waitFor();
  await button(third, /取消/).click();
  await third.waitFor({ state: 'detached' });
});
