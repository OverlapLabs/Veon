import assert from 'node:assert/strict';
import test from 'node:test';
import { button, workspace } from './workspace.mjs';

test('teammates can dispatch a Veon Call, dock inline from the sidebar, view the opening card, and enforce decline cooldown', async (t) => {
  const { login, api } = await workspace(t);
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

  // 2. Zhou sees the inline IncomingCallCard under 待接入 without opening a separate modal.
  const callCard = zhou.getByRole('region', { name: '呼叫：末页分页对齐' });
  await callCard.waitFor();
  await callCard.getByText('后端末页返空串，客户端只在 null 停止吗？').waitFor();

  // 3. Zhou clicks 进群 and docks straight into the room with the opening brief visible.
  await button(callCard, '进群').click();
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

  // 5. Lin calls Zhou on a second issue; Snoozing preserves the invitation. Declining remains a separate decision.
  await button(lin, '呼叫队友').click();
  const second = lin.getByRole('dialog', { name: '发起呼叫' });
  await second.waitFor();
  await second.getByRole('radio', { name: /周明/ }).click();
  await second.getByLabel('群名').fill('登录态过期');
  await second.getByLabel('开场问题').fill('刷新 token 失败是否要清本地会话？');
  await button(second, /发出/).click();
  await second.waitFor({ state: 'detached' });

  const secondCard = zhou.getByRole('region', { name: '呼叫：登录态过期' });
  await secondCard.waitFor();
  await button(secondCard, '稍后').click();
  await button(secondCard, '继续回复').waitFor();
  assert.equal((await api('zhou', '/invitations'))[0].state, 'waiting');
  assert.equal((await api('lin', '/invitations'))[0].state, 'ringing');
  await button(secondCard, '继续回复').click();
  await button(secondCard, '不参与').click();
  await secondCard.getByPlaceholder('说明（可选）').fill('正在发版');
  await button(secondCard, '确定').click();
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
