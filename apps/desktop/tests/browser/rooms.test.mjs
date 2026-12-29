import assert from 'node:assert/strict';
import test from 'node:test';
import { button, workspace } from './workspace.mjs';

test('the Veon mark aligns with search and clears native window controls', async t => {
  const { login } = await workspace(t);
  const page = await login('zhou');
  for (const mac of [false, true]) {
    await page.locator('.workspace-shell').evaluate((el, enabled) => el.classList.toggle('mac-overlay', enabled), mac);
    for (const width of [960, 1280]) {
      await page.setViewportSize({ width, height: 640 });
      const mark = await page.locator('.room-list-title-wrap img').boundingBox();
      const search = await page.locator('.room-list-search > :first-child').boundingBox();
      const label = await page.locator('.room-list-heading').boundingBox();
      const write = await button(page, '找人聊聊').boundingBox();
      assert.equal(mark.x, search.x);
      assert.ok(mark.x <= 20 && label.x + label.width < write.x);
      assert.ok(!mac || (mark.y >= 28 && write.y >= 28));
      assert.ok(write.y + write.height <= search.y);
    }
  }
});

test('recent teammates can receive, decline and accept a separate invitation without a transferable code', async (t) => {
  const { login, path, api } = await workspace(t);
  const lin = await login('lin');
  const zhou = await login('zhou');
  let codeRequests = 0;
  lin.on('request', (r) => { if (r.url().endsWith('/invites')) codeRequests++; });
  await zhou.getByLabel('群聊消息', {exact:true}).fill('原讨论草稿');
  await button(lin, '创建或加入群聊').click();
  await lin.getByRole('menuitem', {name:'创建新群聊'}).click();
  await lin.locator('#roomTitle').fill('登录失效');
  await button(lin, '创建').click();
  await lin.locator('.room-header h2').filter({hasText:'登录失效'}).waitFor();
  await button(lin, '邀请队友').click();
  const send = button(lin, '邀请 周明');
  const withdraw = button(lin, '撤回邀请 周明');
  const notice = zhou.getByRole('button', {name:/邀请你加入群聊/});
  const accept = zhou.getByRole('region', {name:'邀请预览'});
  await send.click();
  await notice.waitFor();
  assert.equal((await api('zhou','/rooms')).rooms.length, 1);
  await withdraw.click();
  await notice.waitFor({state:'hidden'});
  await send.click();
  await notice.click();
  await button(accept,'不参与').click();
  await button(accept,'确认不参与').click();
  await notice.waitFor({state:'hidden'});
  await send.click();
  await notice.click();
  await accept.getByText('登录失效', {exact:true}).waitFor();
  assert.equal(codeRequests, 0);
  // Simulate an accepted invitation whose HTTP response was lost.
  let count = 0;
  await zhou.route('**/invitations/*/accept', async (route) => {
    count++;
    await route.fetch();
    await route.abort();
  });
  await button(accept,'先加入看看').click();
  await zhou.locator('.room-header h2').filter({hasText:'登录失效'}).waitFor();
  assert.equal(count, 1);
  assert.equal(await zhou.getByLabel('群聊消息', {exact:true}).inputValue(), '');
  await notice.waitFor({state:'detached'});
  const target = (await api('zhou','/rooms')).rooms.find((r)=>r.title === '登录失效');
  const joined = await api('zhou','/rooms/' + target.id);
  assert.equal(joined.participants.length, 2);
  assert.ok(joined.participants.every((p) => p.kind === 'human'));
  for (const key of ['messages','contexts','checkpoints','decisions']) assert.deepEqual(joined[key], []);
  await zhou.locator('#room-item-' + path.split('/').at(-1)).click();
  assert.equal(await zhou.getByLabel('群聊消息', {exact:true}).inputValue(), '原讨论草稿');
  await button(lin, '查看邀请码').click();
  const original = await lin.getByLabel('群聊邀请码').inputValue();
  await button(lin, '更换邀请码').click();
  await button(lin, '确认更换').click();
  await lin.getByText(/已更换，旧码已失效/).waitFor();
  assert.notEqual(await lin.getByLabel('群聊邀请码').inputValue(), original);
  assert.equal(codeRequests, 2);
});

test('archiving or joining with a code clears personal invitations on another device', async (t) => {
  const { login, path, api, snapshot } = await workspace(t);
  const page = await login('zhou');
  const input = page.getByLabel('群聊消息', {exact:true});
  await input.fill('当前问题还没打完');
  const source = await snapshot();
  const recipient_id = source.participants.find((p) => p.display_name === '周明').owner_user_id;
  const shared_room_id = path.split('/').at(-1);
  const {room} = await api('lin','/rooms',{title:'另一个问题'});
  const dest = '/rooms/' + room.id;
  const notify = () => api('lin',dest + '/invitations',{shared_room_id,recipient_id});
  const badge = page.getByRole('button', {name:/邀请你加入群聊/});
  await notify();
  await badge.waitFor();
  await api('lin',dest + '/archive',{});
  await badge.waitFor({state:'detached'});
  await api('lin',dest + '/unarchive',{});
  await notify();
  await badge.click();
  const dialog = page.getByRole('region',{name:'邀请预览'});
  await dialog.waitFor();
  const {invite_token} = await api('lin',dest + '/invites',{});
  await api('zhou','/rooms/join',{invite_token});
  await dialog.waitFor({state:'detached'});
  await badge.waitFor({state:'detached'});
  await page.locator('#room-item-' + room.id).waitFor();
  await page.locator('.room-header h2').filter({hasText:'分页讨论'}).waitFor();
  assert.equal(await input.inputValue(), '当前问题还没打完');
});

test('archiving and opening a new issue preserves the old scope without inheriting it', async (t) => {
  const { login, snapshot, path, api } = await workspace(t);
  const page = await login('lin');
  const input = page.getByLabel('群聊消息', {exact:true});
  await input.fill('保留分页讨论');
  await input.press('Enter');
  await page.getByRole('log').getByText('保留分页讨论').waitFor();
  const more = button(page, '更多群聊操作');
  await more.click();
  await page.getByRole('menuitem', {name:'归档群聊'}).click();
  await button(page.locator('.room-header'), '取消归档').waitFor();
  await more.click();
  assert.equal(await page.getByRole('menuitem', {name:'邀请队友'}).count(), 0);
  await page.getByRole('menuitem', {name:'为新问题建群'}).click();
  const create = page.getByRole('dialog', {name:'新建群聊'});
  await create.getByText(/新群从空白开始/).waitFor();
  assert.equal(await create.locator('#roomTitle').inputValue(), '');
  await create.locator('#roomTitle').fill('登录失效');
  await button(create, '创建').click();
  await page.locator('.room-header h2').filter({hasText:'登录失效'}).waitFor();
  assert.equal(await input.inputValue(), '');
  const target = (await api('lin','/rooms')).rooms.find((r) => r.title === '登录失效');
  const created = await api('lin','/rooms/' + target.id);
  assert.equal(created.participants.length, 1);
  assert.equal('project_id' in created.room, false);
  assert.equal('work_item_id' in created.room, false);
  assert.deepEqual(created.messages, []);
  assert.equal((await snapshot()).room.state, 'archived');
  await page.getByLabel('搜索群聊').fill('分页');
  await page.locator('#room-item-' + path.split('/').at(-1)).click();
  await page.getByRole('log').getByText('保留分页讨论').waitFor();
  await button(page.locator('.room-header'), '取消归档').click();
  await input.waitFor();
  assert.notEqual((await snapshot()).room.state, 'archived');
});

test('chat and settings preserve drafts without calling or linking project management', async (t) => {
  const requests = [];
  const { login } = await workspace(t, {
    beforeLogin: async (page) => {
      page.on('request', request => {
        if (new URL(request.url()).pathname.startsWith('/api/v1/projects')) requests.push(request.url());
      });
    },
  });
  const page = await login('lin');
  const input = page.getByLabel('群聊消息', { exact: true });
  await input.fill('保留我的草稿');
  assert.equal(await page.locator('.left-rail').count(), 0);
  assert.equal(await page.locator('.room-header .room-project-trigger').count(), 0);
  await button(page, '设置').click();
  await button(page, '返回群聊').waitFor();
  assert.equal(await button(page, '查看已有项目').count(), 0);
  await button(page, '返回群聊').click();
  assert.equal(await input.inputValue(), '保留我的草稿');
  await button(page, '创建或加入群聊').click();
  await page.getByRole('menuitem', { name: '创建新群聊' }).click();
  const create = page.getByRole('dialog', { name: '新建群聊' });
  await create.locator('#roomTitle').fill('登录失效');
  assert.equal(await create.locator('#roomProject').count(), 0);
  await button(create, '创建').click();
  await page.locator('.room-header h2').filter({ hasText: '登录失效' }).waitFor();
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.locator('.room-header .room-project-trigger').count(), 0);
  assert.equal(await page.locator('.room-list-section').count(), 1);
  await page.getByLabel('搜索群聊').fill('分页');
  await page.getByLabel('搜索群聊').press('Enter');
  await page.locator('.room-header h2').filter({ hasText: '分页讨论' }).waitFor();
  assert.deepEqual(requests, []);
  assert.equal(await input.inputValue(), '保留我的草稿');
});
