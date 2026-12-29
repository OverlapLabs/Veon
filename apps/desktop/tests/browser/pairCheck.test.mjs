import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { button, workspace } from './workspace.mjs';

async function attach(t, ws, handle, name) {
  const { api, apiUrl, path } = ws;
  const room_id = path.split('/').at(-1);
  const device_id = crypto.randomUUID();
  const participant = await api(handle, path + '/participants', {
    display_name: name, adapter_kind: 'codex', device_id, capability_mode: 'active', status: 'live',
  });
  const socket = new WebSocket(apiUrl.replace('http:', 'ws:') + '/ws');
  t.after(() => socket.close());
  const seen = [];
  socket.onmessage = ({ data }) => {
    const e = JSON.parse(data);
    if (e.type === 'turn_start' && e.payload.participant_id === participant.id) seen.push(e.payload);
  };
  const send = (type, payload) => socket.send(JSON.stringify({ v: 1, id: crypto.randomUUID(), type, payload }));
  await once(socket, 'open');
  send('hello', {
    token: 'dev:' + handle + ':' + (handle === 'lin' ? '林夕' : '周明'), device_id,
    hostname: 'test', os: 'macos', capabilities: ['client', 'bridge'],
  });
  await once(socket, 'message');
  send('room_subscribe', { room_id, last_seq: null });
  await once(socket, 'message');
  return {
    seen, id: participant.id,
    async next() {
      for (let i = 0; i < 100 && !seen.length; i++) await wait(40);
      const turn = seen.shift();
      assert.ok(turn, name + ' did not receive a turn');
      assert.equal(turn.read_only, true);
      assert.equal(turn.pair_check, true);
      assert.equal(turn.round_limit, 2);
      assert.equal(turn.trigger_seq, 1);
      assert.ok([...turn.discussion_messages, ...turn.quoted_messages].some(m => m.seq === 1));
      return content => send('turn_done', {
        room_id, turn_run_id: turn.turn_run_id, participant_id: participant.id, content, referenced_files: [], mentions: [],
      });
    },
  };
}

test('the same question receives two bounded checks and human interruption pauses the second', async t => {
  const ws = await workspace(t);
  const mine = await attach(t, ws, 'lin', '后端');
  const peer = await attach(t, ws, 'zhou', '前端');
  const page = await ws.login('lin');
  const input = page.getByLabel('群聊消息', { exact: true });
  await input.fill('旧版对空串的处理？');
  await input.press('Enter');
  const question = page.getByRole('article').filter({ hasText: '旧版对空串的处理？' });
  await question.waitFor();
  assert.equal((await ws.snapshot()).active_turn, null);
  async function start() {
    await question.hover();
    await button(question, '消息 #1 更多操作').click();
    await button(question, '让双方核对一次').click();
    const dialog = page.getByRole('dialog', { name: '让双方核对一次' });
    await button(dialog, '在群里核对一次').click();
    await dialog.waitFor({ state: 'detached' });
  }
  await start();
  (await mine.next())('后端返回空串。@前端');
  (await peer.next())('旧版仍会请求。@后端');
  await page.getByRole('article').filter({ hasText: '旧版仍会请求' }).waitFor();
  const completed = await ws.snapshot();
  assert.equal(completed.active_turn, null);
  assert.deepEqual(completed.messages.slice(-2).map(m => m.reply_to_seq), [1,1]);
  assert.deepEqual(completed.messages.slice(-2).map(m => m.sender_participant_id), [mine.id,peer.id]);
  await start();
  const finish = await mine.next();
  await input.fill('先等等，还有一处判断。');
  await input.press('Enter');
  await page.getByRole('article').filter({ hasText: '先等等，还有一处判断。' }).waitFor();
  finish('已补查。');
  await page.getByRole('article').filter({ hasText: '已补查。' }).waitFor();
  const paused = await ws.snapshot();
  assert.equal(paused.active_turn, null);
  assert.equal(paused.queued_turns[0].state, 'deferred');
  assert.equal(peer.seen.length, 0);
});
