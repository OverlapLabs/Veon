import assert from 'node:assert/strict';
import test from 'node:test';
import { button, workspace } from './workspace.mjs';

async function beforeLogin(page) {
  await page.evaluate(async () => {
    const { veonClient } = await import('/src/api/veonClient.ts');
    window.receipts = [];
    veonClient.listenStagedCall = async (start, end) => {
      window.review = { start, end };
      return () => { if (start === window.review?.start) delete window.review; };
    };
    veonClient.resolveStagedCall = async (id, reply) => {
      window.receipts.push({ id, ...reply });
    };
  });
}

function stage(page, apiUrl, userId, review, id = 'example') {
  return page.evaluate(payload => window.review.start(payload), {
    server_url: apiUrl, user_id: userId, expires_at: new Date(Date.now() + 120000).toISOString(),
    stage_id: id, review,
  });
}

test('a staged group request cannot replace another editor, expire into a send or cross accounts', async t => {
  const { apiUrl, login, api, snapshot } = await workspace(t, { beforeLogin });
  const lin = await login('lin');
  await api('chen', '/rooms');
  const me = (await snapshot()).room.created_by;
  const review = { action: 'new', request: {
    to: '@zhou', also: ['@chen'], title: '群聊确认', question: '哪版有重试上限？', evidence: [], ask: [],
  } };
  const card = lin.getByRole('dialog', { name: '发起群聊' });
  await stage(lin, apiUrl, 'wrong', review, 'wrong');
  assert.equal(await card.count(), 0);
  await button(lin, '找人聊聊').click();
  await card.getByLabel('开场问题').fill('正在编辑的草稿');
  await stage(lin, apiUrl, me, review, 'conflict');
  assert.equal(await card.getByLabel('开场问题').inputValue(), '正在编辑的草稿');
  await button(card, '关闭').click();
  await stage(lin, apiUrl, me, review, 'timeout');
  await card.getByText('同一群聊 · 2 份独立邀请').waitFor();
  await lin.evaluate(() => window.review.end('timeout'));
  await card.waitFor({ state: 'hidden' });
  assert.deepEqual(await api('lin', '/invitations'), []);
  await stage(lin, apiUrl, me, review, 'cancel');
  await card.waitFor();
  await lin.keyboard.press('Escape');
  await card.waitFor({ state: 'hidden' });
  // A desktop attachment failure must not turn an already delivered invitation into a retry.
  await lin.evaluate(async () => {
    const { veonClient } = await import('/src/api/veonClient.ts');
    const send = veonClient.createCall;
    veonClient.createCall = async (...args) => ({
      ...await send(...args), agent_warning: 'Agent 未连接，请在群内重新接入',
    });
  });
  await stage(lin, apiUrl, me, review, 'approved');
  await button(card, /发给 2 人/).click();
  await card.waitFor({ state: 'hidden' });
  await lin.getByText('邀请已发出。Agent 未连接，请在群内重新接入').waitFor();
  const results = await lin.evaluate(() => window.receipts);
  assert.match(results.at(-1).message, /已邀请.*Agent 未连接/);
  assert.deepEqual(results.map(r => [r.id, r.status]), [
    ['wrong', 'cancelled'], ['conflict', 'busy'], ['cancel', 'cancelled'], ['approved', 'sent'],
  ]);
  const sent = results.at(-1);
  const offers = await api('lin', '/invitations');
  assert.equal(offers.length, 2);
  assert.ok(offers.every(i => sent.room_id === i.room_id &&
    sent.invitations.some(r => r.call_id === i.id && r.recipient_id === i.recipient_id)));
  const ids = await lin.evaluate(async offers => {
    const { veonClient } = await import('/src/api/veonClient.ts');
    return Promise.all([undefined, 'latest', ...offers.map(i => i.id)].map(id =>
      veonClient.getCallOutcome(id).then(result => result.call_id, error => error.message)));
  }, offers);
  assert.deepEqual(ids, ['请提供明确的邀请 ID', '请提供明确的邀请 ID', ...offers.map(i => i.id)]);
});

test('a staged first reply preserves a local draft, can wait and returns its exact message only on approval', async t => {
  const { apiUrl, login, api, snapshot } = await workspace(t, { beforeLogin });
  const zhou = await login('zhou');
  const me = (await snapshot()).participants.find(p => p.display_name === '周明').owner_user_id;
  const send = async title => (await api('lin', '/calls', {
    title, recipient_id: me, opening_brief: { question: '是否重试？' },
  })).call;
  const invitation = await send('首答测试');
  const next = await send('只加入测试');
  const withdrawn = await send('撤回测试');
  const proposal = (item, content, id) => stage(zhou, apiUrl, me, { action: 'reply', invitation: item, content }, id);
  const preview = zhou.getByRole('region', { name: '邀请预览' });
  const draft = preview.getByLabel('邀请回复');
  const card = zhou.getByRole('button', { name: /首答测试/ });
  await card.click();
  await draft.fill('我自己写的。');
  await button(preview, '收起邀请').click();
  await proposal(invitation, '原会话的建议。', 'first');
  await preview.getByText('原会话的建议。').waitFor();
  assert.equal(await draft.inputValue(), '我自己写的。');
  await button(preview, '追加到草稿').click();
  await button(preview, '稍后').click();
  await preview.waitFor({ state: 'hidden' });
  assert.equal((await api('zhou', '/rooms')).rooms.length, 1);
  await proposal(invitation, '原会话的建议。', 'resumed');
  await draft.waitFor();
  assert.equal(await draft.inputValue(), '我自己写的。\n原会话的建议。');
  await draft.fill('只在旧版重试。');
  await button(preview, '回复并加入').click();
  await zhou.getByRole('log').getByText('只在旧版重试。').waitFor();
  const room = await api('lin', '/rooms/' + invitation.room_id);
  assert.deepEqual(room.messages.map(m => m.kind), ['opening_card','chat']);
  assert.equal(room.messages[1].reply_to_seq, 1);
  await proposal(next, '仍未发出的想法', 'join');
  await button(preview, '先加入看看').click();
  await preview.waitFor({ state: 'hidden' });
  assert.equal((await api('lin','/rooms/' + next.room_id)).messages.length, 1);
  await proposal(withdrawn, '这条不要发', 'withdraw');
  await preview.waitFor();
  await zhou.waitForFunction(() => window.receipts.length === 3);
  const lin = await login('lin');
  await lin.locator('#room-item-' + withdrawn.room_id).click();
  await lin.locator('.pending-invitations summary').click();
  await button(lin, '撤回对 周明 的邀请').click();
  await preview.waitFor({ state: 'hidden' });
  const results = await zhou.evaluate(() => window.receipts);
  assert.deepEqual(results.map(r => [r.id, r.status]), [
    ['first','waiting'], ['resumed','sent'], ['join','joined'], ['withdraw','unavailable'],
  ]);
  assert.equal(results[1].message_seq, room.messages[1].seq);
  assert.equal(results[1].room_id, invitation.room_id);
  assert.equal(results[2].message_seq, undefined);
});

test('continuing a room verifies the audience, keeps the composer and retries a dropped response only once', async t => {
  const { apiUrl, login, api, snapshot, path } = await workspace(t, { beforeLogin });
  const lin = await login('lin');
  const input = lin.getByLabel('群聊消息', { exact: true });
  await input.fill('旧版问题');
  await input.press('Enter');
  await lin.getByRole('article').filter({ hasText: '旧版问题' }).waitFor();
  await input.fill('留在输入框中的草稿');
  const { room, messages } = await snapshot();
  const user = room.created_by;
  const source = messages.at(-1);
  const id = await lin.evaluate(() => crypto.randomUUID());
  await stage(lin, apiUrl, user, { action: 'continue', room, source, content: '再核对一下' }, id);
  const card = lin.getByRole('dialog', { name: '继续群聊' });
  await card.getByText('旧版问题').waitFor();
  await card.getByText(/群内 · /).waitFor();
  const { invite_token } = await api('lin', path + '/invites', {});
  await api('chen', '/rooms/join', { invite_token });
  const send = button(card, '发送到原群');
  await send.click();
  await card.getByText(/群聊成员已变更/).waitFor();
  await card.getByText(/群内 · .*陈晨/).waitFor();
  assert.equal((await snapshot()).messages.at(-1).id, source.id);
  await card.getByLabel('续聊消息').fill('@Codex 核对上限');
  await lin.route('**/reviewed-replies/*', async route => {
    await route.fetch();
    await route.abort();
  });
  await send.click();
  await card.waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '留在输入框中的草稿');
  const after = await snapshot();
  const sent = after.messages.at(-1);
  assert.equal(after.messages.length, messages.length + 1);
  assert.equal(sent.reply_to_seq, source.seq);
  assert.equal(sent.id, id);
  assert.deepEqual(sent.mentions, []);
  const receipts = await lin.evaluate(() => window.receipts);
  assert.equal(receipts[0].message_seq, sent.seq);
  assert.equal(receipts[0].room_id, room.id);
});

test('inviting from an agent can leave history behind or share the exact reviewed original room', async t => {
  const { apiUrl, login, api, snapshot } = await workspace(t, { beforeLogin });
  const lin = await login('lin');
  await api('chen','/rooms');
  const input = lin.getByLabel('群聊消息', { exact:true });
  await input.fill('内部讨论的原文');
  await input.press('Enter');
  await lin.getByRole('article').filter({ hasText: '内部讨论的原文' }).waitFor();
  const { room, messages } = await snapshot();
  const source = messages.at(-1);
  const review = { action:'invite', room, source, to:'@chen', question:'请核对一下末页返回值' };
  const card = lin.getByRole('dialog', { name:'带问题邀请' });
  await stage(lin, apiUrl, room.created_by, review, 'separate');
  await card.getByRole('radio',{ name:/@chen/,checked:true }).waitFor();
  await button(card,'只带问题另开小群').click();
  const fresh = lin.getByRole('dialog',{ name:'发起群聊' });
  assert.equal(await fresh.getByLabel('开场问题').inputValue(),'请核对一下末页返回值');
  await button(fresh,'关闭').click();
  assert.deepEqual(await api('chen','/invitations'),[]);
  await stage(lin, apiUrl, room.created_by, review, 'existing');
  await card.getByText(/加入后可查看本群全部历史/).waitFor();
  await button(card,'邀请到本群').click();
  await card.waitFor({state:'hidden'});
  const [offer] = await api('chen','/invitations');
  assert.equal(offer.room_id, room.id);
  assert.equal(offer.source_seq,source.seq);
  assert.equal(offer.opening_brief.question,review.question);
  assert.doesNotMatch(JSON.stringify(offer), /内部讨论的原文/);
  const results = await lin.evaluate(() => window.receipts);
  assert.deepEqual(results.map(r => [r.id,r.status]),[['separate','redirected'],['existing','sent']]);
  assert.equal(results[1].call_id, offer.id);
});
