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

test('a stopped private check never joins, and approval sends only the edited one-time answer', async (t) => {
  const { installLocalCheck } = await import('./privateCheck.mjs');
  const { login, api, snapshot } = await workspace(t);
  const page = await login('zhou');
  const recipient_id = (await snapshot()).participants.find(p => p.display_name === '周明').owner_user_id;
  const request = { title: '末页核对', recipient_id,
    opening_brief: { question: '末页返回空串会重试吗？', evidence: ['附加证据'], ask: [] } };
  const created = await api('lin', '/calls', request);
  await page.getByRole('button', { name: /末页核对/ }).click();
  const preview = page.getByRole('region', { name: '邀请预览' });
  await preview.getByText('群内 · 林夕').waitFor();
  await installLocalCheck(page, api, 'zhou');
  const mine = preview.getByLabel('邀请回复');
  await mine.fill('手写草稿保留');
  await button(preview, '让我的 Agent 查一下').click();
  const check = button(preview, '只读核对一次');
  await check.waitFor();
  assert.equal(await page.evaluate(() => window.localChecks.length), 0);
  await check.click();
  await button(preview, '停止核对').click();
  await page.evaluate(() => window.completeDraft('迟到的回答'));
  assert.equal(await preview.getByLabel('Agent 回复草稿').count(), 0);
  const [args] = await page.evaluate(() => window.localChecks);
  assert.equal(args.question, request.opening_brief.question);
  assert.equal(args.sessionId, 'private-id');
  assert.deepEqual(await page.evaluate(() => window.stopped), [args.id]);
  await check.click();
  const draft = preview.getByLabel('Agent 回复草稿');
  assert.equal(await draft.inputValue(), '草稿，尚待确认');
  assert.equal((await api('zhou', '/rooms')).rooms.length, 1);
  assert.equal((await api('lin', '/calls/' + created.call.id + '/outcome')).replies.length, 0);
  await draft.fill('旧版只认 null，空串会重试。');
  await button(preview, '改为本人回复').click();
  assert.equal(await mine.inputValue(), '手写草稿保留');
  await button(preview, '查看 Agent 草稿').click();
  await button(preview, '以周明的 Claude Code 身份回复并加入').click();
  await page.locator('.room-header h2').filter({ hasText: '末页核对' }).waitFor();
  assert.equal(await page.getByLabel('群聊消息', { exact: true }).inputValue(), '手写草稿保留');
  const submitted = await page.evaluate(() => window.reviewed);
  assert.equal(submitted.content, '旧版只认 null，空串会重试。');
  assert.doesNotMatch(JSON.stringify(submitted), /private|手写草稿|尚待确认|迟到/);
  const joined = await api('zhou', '/rooms/' + created.call.room_id);
  const author = joined.participants.find(p => p.kind === 'agent');
  assert.equal(author.display_name, '周明的 Claude Code');
  assert.equal(author.status, 'detached');
  assert.equal(joined.messages.at(-1).sender_participant_id, author.id);
  assert.deepEqual(joined.messages.at(-1).mentions, []);

  const input = page.getByLabel('群聊消息', { exact: true });
  for (const [source, text] of [[1, '还有另一个判断。'], [2, '补充核对重试上限。']]) {
    const row = page.getByRole('article').filter({ hasText: source === 1 ? '末页返回空串会重试吗？' : '旧版只认 null' });
    await row.hover();
    await button(row, '引用回复').click();
    assert.equal(await input.inputValue(), '');
    await input.fill(text);
    await input.press('Enter');
    await page.getByRole('log').getByText(text, { exact: true }).waitFor();
    const updated = await api('zhou', '/rooms/' + created.call.room_id);
    assert.equal(updated.messages.at(-1).reply_to_seq, source);
    assert.deepEqual(updated.messages.at(-1).mentions, []);
    assert.equal(updated.active_turn, null);
    assert.equal(await input.inputValue(), '手写草稿保留');
  }
});

test('an in-room private check answers only the selected message and preserves the main draft', async t => {
  const { installLocalCheck } = await import('./privateCheck.mjs');
  const { login, api, snapshot } = await workspace(t);
  const lin = await login('lin');
  const zhou = await login('zhou');
  const input = lin.getByLabel('群聊消息', { exact: true });
  await input.fill('客户端会重试吗？');
  await input.press('Enter');
  const row = zhou.getByRole('article').filter({ hasText: '客户端会重试吗？' });
  await row.waitFor();
  await input.fill('无关的下一条消息');
  await input.press('Enter');
  await zhou.getByRole('article').filter({ hasText: '无关的下一条消息' }).waitFor();
  await zhou.getByLabel('群聊消息', { exact: true }).fill('我自己的草稿');
  await installLocalCheck(zhou, api, 'zhou');
  await row.hover();
  await row.getByRole('button', { name: /更多操作/ }).click();
  await button(row, '让我的 Agent 核对一次').click();
  const dialog = zhou.getByRole('dialog', { name: '核对群消息' });
  await button(dialog, '只读核对一次').click();
  const question = await zhou.evaluate(() => {
    window.completeDraft('上限是 3 次。');
    return window.localChecks[0].question;
  });
  assert.equal(question, '客户端会重试吗？');
  await button(dialog, '以周明的 Claude Code 身份回复').click();
  await dialog.waitFor({ state: 'detached' });
  await lin.getByRole('log').getByText('上限是 3 次。').waitFor();
  assert.equal(await zhou.getByLabel('群聊消息', { exact: true }).inputValue(), '我自己的草稿');
  const result = await snapshot();
  const last = result.messages.at(-1);
  assert.equal(last.reply_to_seq, result.messages[0].seq);
  assert.equal(last.content, '上限是 3 次。');
  assert.equal(result.active_turn, null);
});
