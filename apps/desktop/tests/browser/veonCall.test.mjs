import assert from 'node:assert/strict';
import test from 'node:test';
import { button, workspace } from './workspace.mjs';

test('a disabled directory still allows a reviewed question for a recent teammate', async t => {
  const { login, api } = await workspace(t, { allowDirectoryLookup: false });
  const { room } = await api('lin', '/rooms', { title: '联调' });
  const lin = await login('lin');
  await button(lin, '找人聊聊').click();
  const card = lin.getByRole('dialog', { name: '发起群聊' });
  await card.getByText(/服务器已关闭通讯录/).waitFor();
  assert.equal(await card.getByPlaceholder('搜索队友或别名').isEnabled(), false);
  await card.getByLabel('开场问题').fill('想找周明核对一下。');
  assert.equal(await button(card, /发送邀请/).isEnabled(), false);
  await button(card, '关闭').click();
  await lin.locator('#room-item-' + room.id).click();
  await lin.locator('.room-header h2').filter({ hasText: room.title }).waitFor();
  await button(lin, '邀请入群').click();
  const add = lin.getByRole('dialog', { name: '带问题邀请' });
  await add.getByText(/服务器已关闭通讯录/).waitFor();
  await add.getByText('从最近合作中选择').click();
  await button(add, /周明.*分页讨论/).click();
  await add.getByLabel('对方加入前能看到的问题').fill('一起核对下旧版？');
  await button(add, '邀请到本群').click();
  await add.waitFor({ state: 'hidden' });
  const [invitation] = await api('zhou', '/invitations');
  assert.equal(invitation.room_id, room.id);
  assert.equal(invitation.opening_brief.question, '一起核对下旧版？');
});

test('teammates can dispatch a Veon Call, preview a request, reply once on admission and resume a snoozed draft', async (t) => {
  const { login, api, reconnect } = await workspace(t);
  const lin = await login('lin');
  const zhou = await login('zhou');

  // 1. Lin opens the Call Dispatch Card and calls Zhou directly without needing a shared room picker.
  await button(lin, '找人聊聊').click();
  const dispatch = lin.getByRole('dialog', { name: '发起群聊' });
  await dispatch.waitFor();
  await dispatch.getByRole('radio', { name: /周明/ }).click();
  assert.ok(await dispatch.getByLabel('开场问题').evaluate(el => el.matches(':focus')));
  await dispatch.getByText('发给 @zhou', { exact: true }).waitFor();
  await dispatch.getByLabel('群名').fill('末页分页对齐');
  const search = dispatch.getByPlaceholder('搜索队友或别名');
  await search.fill('周');
  await dispatch.getByRole('radio', { name: /周明/ }).waitFor();
  assert.equal(await dispatch.getByRole('radio', { checked: true }).count(), 0);
  assert.equal(await dispatch.getByText('发给 @zhou', { exact: true }).count(), 0);
  await search.fill('@zhou');
  await dispatch.getByRole('radio', { checked: true, name: /@zhou/ }).waitFor();
  await dispatch.getByLabel('开场问题').fill('后端末页返空串，客户端只在 null 停止吗？');
  await button(dispatch, /发送邀请/).click();
  await dispatch.waitFor({ state: 'detached' });

  // Lin sees the new room with the OpeningCardMessage and an outgoing call row.
  await lin.locator('.room-header h2').filter({ hasText: '末页分页对齐' }).waitFor();
  await lin.locator('.opening-brief-card').getByText('后端末页返空串，客户端只在 null 停止吗？').waitFor();
  await lin.locator('.room-item').filter({ hasText: '末页分页对齐' }).getByText('等回复 · 1 人').waitFor();
  await lin.locator('.pending-invitations').getByText('等回复 · 周明').waitFor();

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
  await lin.locator('.pending-invitations').waitFor({ state: 'detached' });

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
  await button(lin, '找人聊聊').click();
  const second = lin.getByRole('dialog', { name: '发起群聊' });
  await second.waitFor();
  await second.getByRole('radio', { name: /周明/ }).click();
  await second.getByLabel('群名').fill('登录态过期');
  await second.getByLabel('开场问题').fill('刷新 token 失败是否要清本地会话？');
  await button(second, /发送邀请/).click();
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
  await button(lin, '找人聊聊').click();
  const third = lin.getByRole('dialog', { name: '发起群聊' });
  await third.waitFor();
  await third.getByRole('radio', { name: /周明/ }).click();
  await third.getByLabel('群名').fill('第三次呼叫');
  await third.getByLabel('开场问题').fill('应该被限频拦截');
  await button(third, /发送邀请/).click();
  await third.locator('.form-error').filter({ hasText: /邀请频率过高/ }).waitFor();
  await button(third, /取消/).click();
  await third.waitFor({ state: 'detached' });
});

test('accepting elsewhere keeps this device’s unsent reply in the exact room', async t => {
  const { login, api, snapshot } = await workspace(t);
  const first = await login('zhou');
  const second = await login('zhou');
  const recipient_id = (await snapshot()).participants.find(p => p.display_name === '周明').owner_user_id;
  const { call } = await api('lin', '/calls', {
    title: '两台设备', recipient_id, opening_brief: { question: '客户端如何判断？' },
  });
  for (const device of [first, second]) {
    await device.getByRole('button', { name: /两台设备/ }).click();
    await device.getByLabel('邀请回复').fill(device === first ? '我还在查。' : '旧版看 null。');
  }
  await button(second, '回复并加入').click();
  await first.locator('.room-header h2').filter({ hasText: '两台设备' }).waitFor();
  await first.getByRole('log').getByText('旧版看 null。', { exact:true }).waitFor();
  assert.equal(await first.getByLabel('群聊消息', { exact:true }).inputValue(), '我还在查。');
  const confirmed = await api('lin', '/rooms/' + call.room_id);
  assert.deepEqual(confirmed.messages.filter(m => m.kind === 'chat').map(m => m.content), ['旧版看 null。']);
});

test('a failed membership lookup after remote admission preserves the draft until a read-only retry', async t => {
  const { login, api, snapshot } = await workspace(t);
  const page = await login('zhou');
  const recipient_id = (await snapshot()).participants.find(p => p.display_name === '周明').owner_user_id;
  const { call } = await api('lin', '/calls', {
    title: '核对入群状态', recipient_id, opening_brief: { question: '哪些版本？' },
  });
  await page.getByRole('button', { name: /核对入群状态/ }).click();
  await page.getByLabel('邀请回复').fill('还在检查。');
  const route = '**/rooms/' + call.room_id + '?omit_attachment_data=true';
  await page.route(route, request => request.abort());
  await api('zhou', '/invitations/' + call.id + '/answer', {});
  await page.getByText(/暂时无法确认入群状态/).waitFor();
  assert.equal(await page.getByLabel('本人回复草稿').inputValue(), '还在检查。');
  await page.unroute(route);
  await button(page, '重新核对入群状态').click();
  await page.locator('.room-header h2').filter({ hasText: '核对入群状态' }).waitFor();
  assert.equal(await page.getByLabel('群聊消息', { exact:true }).inputValue(), '还在检查。');
  assert.deepEqual((await api('lin', '/rooms/' + call.room_id)).messages.map(m => m.kind), ['opening_card']);
});

test('a remote admission keeps an Agent draft private and separate from human text', async t => {
  const { installLocalCheck } = await import('./privateCheck.mjs');
  const { login, api, snapshot } = await workspace(t);
  const page = await login('zhou');
  const recipient_id = (await snapshot()).participants.find(p => p.display_name === '周明').owner_user_id;
  const { call } = await api('lin', '/calls', {
    title: '另一台设备已加入', recipient_id, opening_brief: { question: '哪个版本？' },
  });
  await page.getByRole('button', { name: /另一台设备已加入/ }).click();
  const preview = page.getByRole('region', { name: '邀请预览' });
  await preview.getByText('群内 · 林夕').waitFor();
  await installLocalCheck(page, api, 'zhou');
  await preview.getByLabel('邀请回复').fill('我来确认版本。');
  await button(preview, '让我的 Agent 查一下').click();
  await button(preview, '只读核对一次').click();
  await page.evaluate(() => window.completeDraft('Agent 私下查到的版本'));
  await preview.getByLabel('Agent 回复草稿').waitFor();
  await page.evaluate(() => { delete window.__TAURI_INTERNALS__; });
  await api('zhou', '/invitations/' + call.id + '/answer', {});
  assert.equal(await preview.getByLabel('未发送的 Agent 草稿').inputValue(), 'Agent 私下查到的版本');
  await button(preview, '进入群聊').click();
  await page.locator('.room-header h2').filter({ hasText: '另一台设备已加入' }).waitFor();
  assert.equal(await page.getByLabel('群聊消息', { exact:true }).inputValue(), '我来确认版本。');
  const remote = await api('lin', '/rooms/' + call.room_id);
  assert.deepEqual(remote.messages.map(m => m.kind), ['opening_card']);
  assert.doesNotMatch(JSON.stringify(remote), /私下查到|我来确认/);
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

test('a lost group dispatch reuses a single opening, and either teammate can answer independently', async t => {
  const { login, api, path } = await workspace(t);
  const { invite_token } = await api('lin', path + '/invites', {});
  await api('chen', '/rooms/join', { invite_token });
  const lin = await login('lin');
  const zhou = await login('zhou');
  const chen = await login('chen');
  // A LAN preview over HTTP has getRandomValues but may not have randomUUID.
  await lin.evaluate(() => { Object.defineProperty(crypto, 'randomUUID', { value: undefined }); });
  await button(lin, '找人聊聊').click();
  const dispatch = lin.getByRole('dialog', { name: '发起群聊' });
  await dispatch.getByRole('radio', { name: /周明/ }).click();
  await button(dispatch, '再加一人').click();
  await dispatch.getByRole('radio', { name: /周明/ }).click();
  await dispatch.getByText('已选择过这位队友').waitFor();
  await dispatch.getByRole('radio', { name: /陈晨/ }).click();
  await dispatch.getByText('同一群聊 · 2 份独立邀请').waitFor();
  await dispatch.getByLabel('群名').fill('同题一次讨论');
  await dispatch.getByLabel('开场问题').fill('末页返回值怎么处理？');
  const keys = [];
  await lin.route('**/api/v1/calls', async route => {
    keys.push(route.request().postDataJSON().creation_id);
    if (keys.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  const reads = [];
  await lin.route('**/api/v1/calls/creations/*', async route => {
    reads.push([route.request().method(), route.request().url().split('/').at(-1)]);
    await route.continue();
  });
  await button(dispatch, /发给 2 人/).click();
  await dispatch.waitFor({ state: 'hidden' });
  assert.match(keys[0], /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(keys.length, 1);
  assert.deepEqual(reads, [['GET', keys[0]]]);
  const rooms = (await api('lin', '/rooms')).rooms.filter(r => r.title === '同题一次讨论');
  assert.equal(rooms.length, 1);
  const row = lin.locator('.room-item').filter({ hasText: '同题一次讨论' });
  await row.getByText('等回复 · 2 人').waitFor();
  assert.equal(await row.count(), 1);
  await lin.locator('.pending-invitations summary').click();
  await button(lin, '撤回对 周明 的邀请').waitFor();
  await button(lin, '撤回对 陈晨 的邀请').waitFor();
  const inbox = await api('lin', '/invitations');
  assert.equal(inbox.length, 2);
  assert.ok(inbox.every(i => i.room_id === rooms[0].id));
  const open = async page => {
    await page.getByRole('button', { name: /同题一次讨论/ }).click();
    const preview = page.getByRole('region', { name: '邀请预览' });
    await preview.getByText(/受邀 · /).waitFor();
    return preview;
  };
  const z = await open(zhou);
  const c = await open(chen);
  await z.getByLabel('邀请回复').fill('旧版还会继续请求');
  await button(c, '先加入看看').click();
  await c.waitFor({ state: 'detached' });
  await button(z, '回复并加入').click();
  await z.waitFor({ state: 'detached' });
  await chen.getByRole('log').getByText('旧版还会继续请求').waitFor();
  const snap = await api('lin', '/rooms/' + rooms[0].id);
  assert.equal(snap.participants.length, 3);
  assert.deepEqual(snap.messages.map(m => m.kind), ['opening_card', 'chat']);
  assert.equal(snap.messages[1].reply_to_seq, 1);
});

test('a reviewed invitation can quote one message or start fresh without the old history', async t => {
  const { login, api, path, snapshot } = await workspace(t);
  const lin = await login('lin');
  const own = await api('chen', '/rooms', { title: '计划' });
  const chen = await login('chen', own.room);
  const input = lin.getByLabel('群聊消息', { exact: true });
  await input.fill('已有群内细节，原样不要发');
  await input.press('Enter');
  const row = lin.getByRole('article').filter({ hasText: '已有群内细节' });
  await row.waitFor();
  const source = (await snapshot()).messages.at(-1);
  await input.fill('这个后续不转发');
  await input.press('Enter');
  await lin.getByRole('article').filter({ hasText: '这个后续不转发' }).waitFor();
  await row.hover();
  await row.getByRole('button', { name: /更多操作/ }).click();
  await button(row, '请其他人一起聊').click();
  const dialog = lin.getByRole('dialog', { name: '带问题邀请' });
  const question = dialog.getByLabel('对方加入前能看到的问题');
  assert.equal(await question.inputValue(), source.content);
  assert.ok(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth));
  await dialog.getByRole('radio', { name: /周明/ }).click();
  await dialog.getByText('这位队友已在群里').waitFor();
  assert.equal(await button(dialog, '邀请到本群').isEnabled(), false);
  await dialog.getByRole('radio', { name: /陈晨/ }).click();
  await question.fill('哪些版本有重试上限？');
  await dialog.getByText(/加入后可查看本群全部历史/).waitFor();
  await button(dialog, '邀请到本群').click();
  await dialog.waitFor({ state: 'detached' });
  await chen.getByRole('button', { name: /林夕.*分页讨论/ }).click();
  const preview = chen.getByRole('region', { name: '邀请预览' });
  await preview.getByText('哪些版本有重试上限？').waitFor();
  assert.doesNotMatch(await preview.innerText(), /已有群内细节|这个后续/);
  const [offer] = await api('chen', '/invitations');
  assert.equal(offer.source_seq, source.seq);
  assert.equal('/rooms/' + offer.room_id, path);
  await preview.getByLabel('邀请回复').fill('只有上一版');
  await button(preview, '回复并加入').click();
  await chen.getByRole('log').getByText('这个后续不转发').waitFor();
  await lin.getByRole('log').getByText('只有上一版').waitFor();
  assert.equal((await snapshot()).messages.at(-1).reply_to_seq, source.seq);

  await button(lin, '更多群聊操作').click();
  await lin.getByRole('menuitem', { name: '邀请队友' }).click();
  await button(lin, '带问题邀请').click();
  await dialog.getByRole('radio', { name: /陈晨/ }).click();
  await question.fill('再单独聊下重试上限');
  await button(dialog, '只带问题另开小群').click();
  const fresh = lin.getByRole('dialog', { name: '发起群聊' });
  await fresh.getByRole('radio', { checked: true, name: /陈晨/ }).waitFor();
  assert.equal(await fresh.getByLabel('开场问题').inputValue(), '再单独聊下重试上限');
  await button(fresh, /发送邀请/).click();
  await fresh.waitFor({ state: 'detached' });
  const [next] = await api('chen', '/invitations');
  assert.notEqual(next.room_id, offer.room_id);
  const created = await api('lin', '/rooms/' + next.room_id);
  assert.deepEqual(created.messages.map(m => m.kind), ['opening_card']);
  assert.deepEqual(created.contexts, []);
  assert.doesNotMatch(JSON.stringify(created), /已有群内细节|这个后续/);
});

test('starting a group only needs a question and never copies a partial secret into the automatic title', async t => {
  const { login, api } = await workspace(t);
  const lin = await login('lin');
  await button(lin,'邀请入群').click();
  const add = lin.getByRole('dialog',{name:'带问题邀请'});
  await add.getByText(/邀请到「分页讨论」/).waitFor();
  await button(add,'关闭').click();
  await button(lin,'找人聊聊').click();
  const card = lin.getByRole('dialog',{name:'发起群聊'});
  const search = card.getByPlaceholder('搜索队友或别名');
  await search.waitFor();
  assert.ok(await search.evaluate(el => el.matches(':focus')));
  await search.fill('@zhou');
  await card.getByRole('radio',{checked:true,name:/周明/}).waitFor();
  await search.press('Enter');
  const question = card.getByLabel('开场问题');
  assert.ok(await question.evaluate(el => el.matches(':focus')));
  const mod = await lin.evaluate(() => /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent)
    ? 'Meta' : 'Control');
  const send = button(card, /发送邀请/);
  assert.equal(await send.locator('kbd').innerText(), mod === 'Meta' ? '⌘↵' : 'Ctrl+↵');
  const more = button(card, /更多选项/);
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  await question.press(mod + '+e');
  await card.getByLabel('证据（每行一条）').waitFor();
  await question.press(mod + '+e');
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  await question.fill('sk-abcdefghijklmnopqrstuvwxyz 还有几次重试？');
  await button(card,/发送邀请/).click();
  await card.getByText(/已遮盖敏感信息/).waitFor();
  assert.doesNotMatch(await card.getByLabel('群名').getAttribute('placeholder'), /sk-abc/);
  assert.deepEqual(await api('zhou','/invitations'),[]);
  await question.fill('还有几次重试？');
  assert.equal(await card.getByLabel('群名').getAttribute('placeholder'), '还有几次重试？');
  await question.press('Enter');
  assert.equal(await question.inputValue(), '还有几次重试？\n');
  await question.press(mod + '+Enter');
  await card.waitFor({state:'hidden'});
  const [offer] = await api('zhou','/invitations');
  assert.equal(offer.room_title,'还有几次重试？');
  assert.equal(offer.opening_brief.question,offer.room_title);
  assert.doesNotMatch(JSON.stringify(offer), /sk-abc/);
});
