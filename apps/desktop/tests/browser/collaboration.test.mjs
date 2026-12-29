import assert from 'node:assert/strict';
import test from 'node:test';
import { button, workspace } from './workspace.mjs';

async function startDraft(page) {
  await page.getByTitle('整理小结、提炼结论与查看草案').click();
  await button(page, '手动起草').click();
  const draft = page.getByRole('dialog');
  await draft.getByLabel('标题', { exact: true }).fill('分页约定');
  await draft.getByLabel('结论', { exact: true }).fill('采用游标分页。');
  return draft;
}

test('a discussion can end privately without a decision, checkpoint or project', async (t) => {
  const { login, reconnect, snapshot } = await workspace(t);
  const page = await login('zhou');
  await page.getByLabel('群聊消息', { exact: true }).fill('先讨论可行性。');
  await button(page, '发送消息').click();
  await page.getByRole('log').getByText('先讨论可行性。').waitFor();
  await page.getByTitle('整理小结、提炼结论与查看草案').click();
  await button(page, '整理小结').click();
  const summary = page.getByRole('dialog', { name: '讨论小结' });
  await button(summary, '编辑').click();
  await summary.getByLabel('编辑小结').fill('未定案的个人想法');
  await button(summary, '仅带回自己').click();
  const take = page.getByRole('dialog', { name: '带回我的 Agent' });
  await take.getByLabel('我的下一步').fill('仅在这里分析');
  await reconnect(page, 'zhou');
  assert.equal(await take.getByLabel('我的下一步').inputValue(), '仅在这里分析');
  await button(take, '取消').click();
  assert.equal(await summary.getByLabel('编辑小结').inputValue(), '未定案的个人想法');
  await button(summary, '取消').click();
  await button(summary, '放弃修改').click();
  await summary.waitFor({ state: 'hidden' });

  const state = await snapshot();
  assert.equal('project_id' in state.room, false);
  assert.equal('inherited_decisions' in state, false);
  assert.equal('upstream_evidences' in state, false);
  assert.equal(state.decisions.length, 0);
  assert.equal(state.checkpoints.length, 0);
  assert.doesNotMatch(JSON.stringify(state.messages), /未定案的个人想法|仅在这里分析/);
});

test('a room conclusion is directly available to both people without creating work', async (t) => {
  const { login, snapshot } = await workspace(t);
  const [lin, zhou] = await Promise.all([login('lin'), login('zhou')]);
  const draft = await startDraft(lin);
  assert.equal(await button(draft, '添加分工').count(), 0);
  assert.doesNotMatch(await draft.innerText(), /工单|会签|验收|项目|分工/);
  await button(draft,'确认结论').click();
  for (const page of [lin, zhou]) {
    const card = page.locator('.feishu-decision-card');
    await card.getByText('分页约定', {exact:true}).waitFor();
    await button(card, '带回我的 Agent').click();
    const take = page.getByRole('dialog', { name: '带回我的 Agent' });
    await button(take, '取消').click();
    assert.equal(await page.locator('.turn-activity-pill').count(), 0);
  }
  const state = await snapshot();
  assert.deepEqual(state.decisions[0].agent_actions, []);
  assert.deepEqual(state.decisions[0].acks, []);
  assert.notEqual(state.room.state, 'archived');
});

test('a delayed draft save cannot publish after reconnect or escape to another login', { timeout: 30000 }, async (t) => {
  const { login, reconnect, snapshot } = await workspace(t);
  const page = await login('lin');
  let saves = 0;
  let publications = 0;
  page.on('request', (req) => {
    if (req.url().endsWith('/decisions/draft')) saves++;
    if (req.url().endsWith('/confirm')) publications++;
  });
  const captured = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/decisions/draft', async (route) => {
    const response = await route.fetch();
    captured.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  const draft = await startDraft(page);
  await button(draft, '确认结论').click();
  await captured.promise;
  try {
    await reconnect(page, 'lin');
    assert.equal(await draft.getByLabel('结论', { exact: true }).inputValue(), '采用游标分页。');
  } finally {
    release.resolve();
  }
  await draft.getByText(/连接已变化.*再次确认/).waitFor();
  assert.equal(publications, 0);
  assert.equal((await snapshot()).decisions[0].status, 'draft');
  await button(draft, '确认结论').click();
  await draft.waitFor({ state: 'hidden' });
  assert.equal(publications, 1);
  assert.equal(saves, 1);
  const state = await snapshot();
  assert.equal(state.checkpoints.length, 1);
  assert.deepEqual(state.decisions[0].acks, []);
  await startDraft(page);
  await reconnect(page, 'zhou');
  assert.equal(await page.locator('dialog, #decContent').count(), 0);
  assert.equal((await snapshot()).decisions.length, 1);
});

test('a lost publication response, personal adoption and verification never duplicate invitations or reminders', async (t) => {
  const { api, login, path, snapshot } = await workspace(t);
  const assignments = [
    ['lin', '后端分页'], ['lin', '后端测试'], ['zhou', '前端分页'], ['zhou', '界面评审'],
  ];
  const agents = [];
  for (const [user, name] of assignments) {
    agents.push(await api(user, path + '/participants', {
      display_name: name, adapter_kind: 'codex', capability_mode: 'active',
      device_id: crypto.randomUUID(), status: 'offline',
    }));
  }
  const [author, peer] = await Promise.all([login('lin'), login('zhou')]);
  const draft = await startDraft(author);
  await draft.locator('.draft-extra > summary').click();
  for (const [index, agent] of agents.entries()) {
    await button(draft, '添加分工').click();
    await draft.getByLabel('分工 ' + (index + 1) + ' 负责人').selectOption(agent.id);
    await draft.getByLabel('分工 ' + (index + 1) + ' 任务').fill(agent.display_name);
    if (index === 0) await draft.getByRole('checkbox', { name: /后端分页/ }).check();
  }
  assert.equal(await draft.locator('.draft-invites input:checked').count(), 0);
  for (const agent of agents.slice(0, 3)) {
    await draft.getByRole('checkbox', { name: new RegExp(agent.display_name) }).check();
  }
  const loseResponse = (url) => author.route(url, async (route) => {
    await route.fetch();
    await route.abort('failed');
  }, { times: 1 });
  let publications = 0;
  author.on('request', (req) => { if (req.url().endsWith('/confirm')) publications++; });
  await loseResponse('**/decisions/draft');
  await button(draft, '确认并邀请 3 个会话').click();
  await draft.getByText(/草案已保存.*再次确认/).waitFor();
  assert.equal(publications, 0);
  assert.deepEqual((await snapshot()).decisions[0].acks, []);

  await loseResponse('**/confirm');
  await button(draft, '确认并邀请 3 个会话').click();
  await draft.waitFor({ state: 'hidden' });
  const { decisions, checkpoints } = await snapshot();
  assert.equal(publications, 1);
  assert.equal(decisions.length, 1);
  assert.equal(checkpoints.length, 1);
  assert.deepEqual(new Set(decisions[0].acks.map((a) => a.participant_id)), new Set(agents.slice(0, 3).map((p) => p.id)));

  const pill = (p) => p.getByTitle('展开我的待办');
  const card = (p) => p.locator('#decision-' + decisions[0].id);
  const work = (p) => p.getByRole('region', { name: '我的分工' });
  for (const p of [author, peer]) {
    assert.equal(await pill(p).innerText(), '待签收');
    await pill(p).click();
    await p.locator('.activity-inbox-main').filter({ hasText: '分页约定' }).click();
    await work(p).waitFor();
  }
  await author.getByLabel('选择我的分工').selectOption(agents[1].id);
  await loseResponse('**/handoff-ack');
  await button(work(author), '采纳').click();
  await card(peer).getByText('1/2 人已签收', { exact: true }).first().waitFor();
  await pill(author).waitFor({ state: 'hidden' });
  assert.equal(await pill(peer).count(), 1);
  await author.getByLabel('选择我的分工').selectOption(agents[0].id);
  assert.equal(await button(work(author), '采纳').count(), 0);

  for (const task of decisions[0].agent_actions) {
    await button(card(author), '更多').click();
    await button(card(author), '验收').click();
    await card(author).getByLabel('验收分工范围').selectOption(task.id);
    await card(author).getByLabel('验收说明').fill('双方确认接口一致。');
    await button(card(author), '记录验收结果').click();
    await card(author).getByLabel('验收说明').waitFor({ state: 'hidden' });
  }
  for (const p of [author, peer]) {
    await card(p).getByText('验收通过', { exact: true }).first().waitFor();
    await work(p).waitFor({ state: 'hidden' });
    assert.equal(await pill(p).count(), 0);
  }
  const receipts = (await snapshot()).decisions[0].acks;
  assert.deepEqual(receipts.filter((a) => a.status === 'adopted').map((a) => a.participant_id), [agents[1].id]);
  assert.equal(receipts.filter((a) => a.status === 'pending').length, 2);
});

test('a reviewer can recover a lost signature without saving over the author', async (t) => {
  const { login, path, snapshot } = await workspace(t);
  const [author, peer] = await Promise.all([login('lin'), login('zhou')]);
  for (const page of [author, peer]) {
    await button(page, '查看群信息').click();
    await page.getByTitle('结论与草案').click();
  }
  await button(author, '起草结论').click();
  const editing = author.getByRole('dialog');
  await editing.getByLabel('结论', { exact: true }).fill('确认游标类型');
  await editing.locator('.draft-extra > summary').click();
  await editing.locator('summary').filter({ hasText: '会签设置' }).click();
  await button(editing, '周明').click();
  await button(editing, '保存草案').click();
  await editing.waitFor({ state: 'hidden' });

  const decision = (await snapshot()).decisions[0];
  assert.equal(await author.getByTitle('展开我的待办').count(), 0);
  await button(author, '收起群信息').click();
  await peer.getByTitle('展开我的待办').click();
  await peer.locator('.activity-inbox-main').filter({ hasText: '等你会签' }).click();
  const review = peer.getByRole('dialog');
  const writes = [];
  for (const page of [author, peer]) {
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/decisions/')) writes.push(req.url().split('/').pop());
    });
  }
  await peer.route('**/approve', async (route) => {
    await route.fetch();
    await route.abort('failed');
  }, { times: 1 });
  await peer.route('**/api/v1' + path, (route) => route.abort('failed'), { times: 1 });
  await button(review, '会签同意').click();
  await button(review, '核对会签结果').click();
  await review.getByText('已核对，会签已记录。').waitFor();
  assert.equal(await button(review, '保存草案').count(), 0);
  await button(review, '完成').click();
  await author.getByTitle('展开我的待办').click();
  await author.locator('.activity-inbox-main').filter({hasText:'会签已齐'}).click();
  assert.equal((await snapshot()).decisions[0].status, 'draft');
  await button(editing, '确认结论').click();
  await editing.waitFor({ state: 'hidden' });
  await author.getByTitle('展开我的待办').waitFor({state:'detached'});
  assert.deepEqual(writes, ['approve', 'confirm']);
  const confirmed = (await snapshot()).decisions[0];
  assert.equal(confirmed.status, 'confirmed');
  assert.ok(confirmed.approved_by_user_ids.includes(decision.required_approver_user_ids[0]));
});

async function assignedPair(t) {
  const { login, snapshot } = await workspace(t);
  const [a, p] = await Promise.all([login('lin'), login('zhou')]);
  const d = await startDraft(a);
  await d.locator('.draft-extra > summary').click();
  for (const [i, title] of ['后端分页', '前端验证'].entries()) {
    await button(d, '添加分工').click();
    await d.getByLabel('分工 ' + (i + 1) + ' 负责人').selectOption({ label: '周明' });
    await d.getByLabel('分工 ' + (i + 1) + ' 任务').fill(title);
  }
  await button(d, '确认结论').click();
  await d.waitFor({state:'hidden'});
  const record = (await snapshot()).decisions[0];
  const [api, web] = record.agent_actions;
  const work = p.getByRole('region', { name: '我的分工' });
  return {a, p, api, web, record, work, snapshot};
}

test('the feed, personal reminder and drawer all lead to the outstanding second task', async (t) => {
  const {a, p, api, web, work, snapshot} = await assignedPair(t);
  const summary = p.locator('.assignment-summary');
  const dialog = p.getByRole('dialog', {name:'更新分工'});
  const choice = dialog.getByLabel('选择要更新的分工');
  await button(summary, '更新分工').click();
  assert.equal(await choice.inputValue(), api.id);
  await button(dialog, '提交结果').click();
  await dialog.getByLabel('提交结果说明').fill('接口完成');
  await dialog.getByLabel('验证引用').fill('test-api');
  await button(dialog, '提交并请验收').click();
  await dialog.waitFor({state:'hidden'});
  await summary.getByText(/前端验证/).waitFor();
  await button(summary, '更新分工').click();
  assert.equal(await choice.inputValue(), web.id);
  await button(dialog, '取消').click();
  await p.getByTitle('展开我的待办').click();
  await p.locator('.activity-inbox-main').filter({hasText:'前端验证'}).click();
  await button(work, '更新分工').click();
  assert.equal(await choice.inputValue(), web.id);
  await button(dialog,'提交结果').click();
  await dialog.getByLabel('提交结果说明').fill('客户端通过');
  await dialog.getByLabel('验证引用').fill('test-web');
  await button(dialog, '提交并请验收').click();
  await dialog.waitFor({state:'hidden'});
  const evidence = (await snapshot()).decisions[0].evidences;
  assert.deepEqual(evidence.map((e) => [e.assignment_id,e.summary]), [[api.id,'接口完成'],[web.id,'客户端通过']]);
  await a.getByTitle('展开我的待办').click();
  await a.locator('.activity-inbox-main').filter({hasText:'待验收'}).click();
  assert.equal(await a.getByLabel('验收分工范围').inputValue(),api.id);
});

test('a scoped blocker and two reviews stay attached to the selected human tasks', async (t) => {
  const {a, p, api, web, record, work, snapshot} = await assignedPair(t);
  await button(p.locator('.feishu-decision-card'), '详情').click();
  const dialog = p.getByRole('dialog', { name: '更新分工' });
  await button(work, '更新分工').click();
  await dialog.getByLabel('分享进展说明').fill('确认末页');
  await dialog.getByLabel('选择要更新的分工').selectOption(web.id);
  assert.equal(await dialog.getByLabel('分享进展说明').inputValue(), '');
  await button(dialog, '报告阻塞').click();
  await dialog.getByLabel('阻塞标题').fill('等待环境 DEMO_PASSWORD="examplevalue"');
  await dialog.getByLabel('报告阻塞说明').fill('暂时无法联调');
  const loseResponse = (url) => p.route(url, async (route) => {
    assert.ok((await route.fetch()).ok());
    await route.abort('failed');
  }, { times: 1 });
  await loseResponse('**/checkpoints');
  await button(dialog, '置顶阻塞').click();
  await dialog.waitFor({ state: 'hidden' });
  const pin = (await snapshot()).checkpoints.find((cp) => cp.kind === 'blocked');
  assert.equal(pin.assignment.assignment_id, web.id);
  assert.doesNotMatch(pin.title, /examplevalue/);
  await button(work, '更新分工').click();
  assert.equal(await dialog.getByLabel('选择要更新的分工').inputValue(), api.id);
  await button(dialog, '提交结果').click();
  await dialog.getByLabel('提交结果说明').fill('接口通过回归测试');
  await dialog.getByLabel('验证引用').fill('cargo test');
  await loseResponse('**/verify');
  await p.route(/\/api\/v1\/rooms\/[^/]+\?limit=0$/, (route) => route.abort('failed'), { times: 1 });
  await button(dialog, '提交并请验收').click();
  await button(dialog, '核对提交结果').click();
  await dialog.waitFor({ state: 'hidden' });
  const decision = async () => (await snapshot()).decisions[0];
  assert.equal((await decision()).evidences.length, 1);
  assert.equal((await decision()).evidences[0].assignment_id, api.id);
  assert.equal((await decision()).verification_status, 'pending');
  await a.getByTitle('展开我的待办').click();
  await a.locator('.activity-inbox-main').filter({ hasText: '待验收' }).click();
  const scope = a.getByLabel('验收分工范围');
  assert.equal(await scope.inputValue(), api.id);
  await a.getByText('验收 · 周明', { exact: true }).waitFor();
  await scope.selectOption(web.id);
  await a.getByLabel('验收说明').fill('还有阻塞');
  assert.ok(await button(a, '记录验收结果').isDisabled());
  await scope.selectOption(api.id);
  assert.equal(await a.getByLabel('验收说明').inputValue(), '');
  await a.getByLabel('验收说明').fill('接口正常');
  await scope.selectOption(web.id);
  assert.equal(await a.getByLabel('验收说明').inputValue(), '还有阻塞');
  await scope.selectOption(api.id);
  assert.equal(await a.getByLabel('验收说明').inputValue(), '接口正常');
  await button(a, '记录验收结果').click();
  await scope.waitFor({state:'hidden'});
  assert.equal((await decision()).verification_status, 'pending');
  await a.locator('.pinned-signals-toggle').click();
  await button(a, '标记已解除').click();
  await a.locator('.pinned-signals-toggle').waitFor({state:'hidden'});
  const card = a.locator('#decision-' + record.id);
  await button(card, '更多').click();
  await button(card, '验收').click();
  assert.equal(await scope.inputValue(), web.id);
  await a.getByLabel('验收说明').fill('前端也完成');
  await button(a, '记录验收结果').click();
  await work.waitFor({state:'hidden'});
  assert.equal((await decision()).verification_status, 'verified');
});

test('adopt and deliver keeps a single original-session receipt after reopening', async (t) => {
  const { login, snapshot, api, path } = await workspace(t);
  const p = await login('zhou');
  const ag = await api('zhou', path + '/participants', {
    display_name: '后端', adapter_kind: 'codex', device_id: await p.evaluate(() => window.testDeviceId),
    local_session_ref: 'demo-local', attach_mode: 'continue_in_place', capability_mode: 'active', status: 'live',
  });
  await api('zhou', path + '/context', { participant_id: ag.id, summary:'使用 cursor', goal:'确认分页协议' });
  await p.locator('.room-header').getByText(/1 个 Agent/).waitFor();
  const a = await login('lin');
  const d = await startDraft(a);
  await d.locator('.draft-extra > summary').click();
  await button(d, '添加分工').click();
  await d.getByLabel('分工 1 负责人').selectOption(ag.id);
  await d.getByLabel('分工 1 任务').fill('确认末页返回值');
  await d.locator('.draft-invites input').check();
  await p.exposeFunction('relayReceipt', ({ decisionId, request }) =>
    api('zhou', path + '/decisions/' + decisionId + '/handoff-ack', request));
  await p.evaluate(() => {
    window.traceCalls = [];
    window.__TAURI_INTERNALS__ = {
      async invoke(command, args) {
        window.traceCalls.push(command);
        if (command === 'apply_local_decision_writeback') return { resume_instruction: '恢复' };
        if (command === 'local_handoff_receipt') return null;
        if (command === 'send_local_handoff') return 'delivered';
        if (command === 'report_handoff_ack') return window.relayReceipt(args);
        if (command === 'check_room_context_staleness') return {};
        if (command === 'discover_local_sessions' || command === 'get_adapter_cli_statuses') return [];
        throw new Error(command);
      },
    };
  });
  await button(d, '确认并邀请 1 个会话').click();
  const view = button(p.locator('.feishu-decision-card'), '详情');
  await view.click();
  const work = p.getByRole('region', {name:'我的分工'});
  const checkActionRow = async () => {
    const row = work.locator('.handoff-actions').first();
    await row.waitFor();
    const tops = await row.locator('button').evaluateAll((buttons) =>
      buttons.map((button) => Math.round(button.getBoundingClientRect().top + button.offsetHeight / 2)));
    assert.equal(tops.length, 3);
    assert.equal(new Set(tops).size, 1, 'the compact drawer must keep the icon and both actions on one line');
  };
  await checkActionRow();
  await button(work, '采纳并带回').click();
  await work.getByText('原会话已接收', {exact:true}).waitFor();
  const ack = (await snapshot()).decisions[0].acks[0];
  assert.equal(ack.status, 'adopted');
  assert.equal(ack.delivery.detail, 'veon:original');
  await button(p, '收起群信息').click();
  await view.click();
  await work.getByText('原会话已接收', {exact:true}).waitFor();
  await checkActionRow();
  assert.equal(await button(work, '采纳并带回').count(), 0);
  assert.equal(await p.evaluate(() => window.traceCalls.filter((c) => c === 'send_local_handoff').length), 1);
});

test('personal work can stay in the room without a roadmap item or an agent invitation', async (t) => {
  const { login, snapshot } = await workspace(t);
  const page = await login('lin');
  const d = await startDraft(page);
  await d.locator('.draft-extra > summary').click();
  await button(d, '添加分工').click();
  await d.getByLabel('分工 1 负责人').selectOption({label:'我本人 · 林夕'});
  await d.getByLabel('分工 1 任务').fill('手动核对');
  const terms = d.locator('.assignment-terms summary');
  await terms.click();
  await d.getByLabel('分工 1 改动边界').fill('仅核对第一页');
  assert.equal(await d.getByRole('checkbox', { name: /生成路线图/ }).count(), 0);
  await terms.click();
  await terms.getByText(/仅核对第一页/).waitFor();
  assert.doesNotMatch(await terms.innerText(), /工单/);
  await button(d, '确认结论').click();
  await d.waitFor({state:'hidden'});
  await page.getByTitle('展开我的待办').filter({hasText:'我的分工'}).waitFor();
  const { decisions, room } = await snapshot();
  const task = decisions[0].agent_actions[0];
  assert.equal(task.owner_user_id, room.created_by);
  assert.equal(task.participant_id, null);
  assert.equal('track_in_roadmap' in task, false);
  assert.deepEqual(decisions[0].acks, []);
  await button(page.locator('.assignment-summary'), '更新分工').click();
  await page.getByLabel('分享进展说明').fill('已核对第一页');
  await button(page, '发到群聊').click();
  await page.getByText(/已核对第一页/).first().waitFor();
  const { messages } = await snapshot();
  assert.equal(messages.at(-1).reply_to_seq, messages.find((m) => m.kind === 'decision').seq);

  const summary = page.locator('.assignment-summary');
  await button(summary, '更新分工').click();
  await button(page, '提交结果').click();
  await page.getByLabel('提交结果说明').fill('完成核对');
  await page.getByLabel('验证引用').fill('检查记录');
  await button(page, '提交并请验收').click();
  await button(summary, '验收分工').click();
  const review = page.getByRole('region', { name: '决策验收' });
  await review.getByText('边界 · 仅核对第一页', { exact: true }).waitFor();
  assert.equal(await review.getByLabel('验收分工范围').count(), 0);
  assert.equal(await page.getByRole('region', { name: '我的分工' }).count(), 0);
  await review.getByLabel('验收说明').fill('已核对');
  await button(page.locator('.feishu-decision-card'), '详情').click();
  await button(page, '继续验收').click();
  assert.equal(await review.getByLabel('验收说明').inputValue(), '已核对');
  await button(review, '记录验收结果').click();
  await review.waitFor({ state: 'hidden' });
  assert.equal((await snapshot()).decisions[0].verification_status, 'verified');
});
