import assert from 'node:assert/strict';
import test from 'node:test';
import { beginReply, cancelReply, replyOptions } from '../src/utils/reply.ts';
import { originalQuestion } from '../src/utils/replyInbox.ts';

test('a transfer resolves an older source, while ordinary quotes and forged references stay with their sender', () => {
  const q = { id:'q', room_id:'r', seq:2, sender_participant_id:'a', kind:'chat', content:'可以吗？', mentions:['z'] };
  const via = { id:'t', room_id:'r', seq:4, sender_participant_id:'z', kind:'chat', mentions:['h'],
    content:'@林夕 请协助确认消息 #2 中的问题。', reply_to_seq:2 };
  const snapshot = {room:{id:'r'}, participants:[{id:'z',kind:'human'}], messages:[], reply_inbox:{quoted:[q],pending:[via]}};
  assert.equal(originalQuestion(snapshot,via),q);
  const draft = beginReply({text:'',attachments:[],explicitMentions:[]},via,{id:'a',display_name:'后端'},q);
  assert.equal(draft.replyTarget.seq,4);
  assert.equal(draft.replyTarget.question.seq,2);
  assert.equal(draft.text,'@后端 ');
  const other = {...via, content:'@林夕 你觉得呢？'};
  assert.equal(originalQuestion(snapshot,other),other);
  q.mentions = ['another'];
  assert.equal(originalQuestion(snapshot,via),via);
});

test('only explicit short questions get suggestions and option text never injects a mention', () => {
  const options = (s) => replyOptions(s).map((o) => o.text);
  assert.deepEqual(options('@周明 末页返回 null 可以吗？'), ['可以。', '需要调整。']);
  assert.deepEqual(options('是否需要保留兼容层？'), ['需要。', '不需要。']);
  assert.deepEqual(options('选哪个？\nA. @人名\nB. 方案二'), ['我选 A。', '我选 B。']);
  assert.deepEqual(options('请选择一个\nA. 游标\nB. 页码'), ['我选 A（游标）。', '我选 B（页码）。']);
  assert.deepEqual(options('选哪个？\n1. iOS\n2. Web'), ['我选 1（iOS）。', '我选 2（Web）。']);
  assert.deepEqual(options('用「游标」还是「页码」？'), ['选「游标」。', '选「页码」。']);
  for (const s of ['是否需要缓存？谁负责？', '这是什么？',
    '如何处理？', '说明\nA. 日志\nB. 版本', '> 可以吗？', '选哪个？\nA. first\nC. gap']) {
    assert.deepEqual(options(s), []);
  }
});

test('a reply isolates the existing draft, attachments and mentions, and cancel restores them unchanged', () => {
  const draft = { text:'@小周 计划', attachments:[{file_name:'plan.png'}], explicitMentions:[{id:'z',label:'@小周',start:0}] };
  const msg = { id:'m', seq:4, sender_participant_id:'a', content:'需要确认' };
  const sender = { id:'a', display_name:'后端' };
  const reply = beginReply(draft, msg, sender);
  assert.equal(reply.text, '@后端 ');
  assert.deepEqual(reply.attachments, []);
  assert.deepEqual(reply.explicitMentions, [{id:'a',label:'@后端',start:0}]);
  assert.deepEqual(cancelReply(reply), draft);
  assert.equal(beginReply(reply, {...msg,seq:5},sender), reply);
  const empty = {text:'',attachments:[],explicitMentions:[]};
  assert.equal(cancelReply(beginReply(empty, msg, sender)).text, '');
});

test('a neutral quote references the exact opening without inserting a mention or private draft', () => {
  const original = {text:'次要问题', attachments:[], explicitMentions:[]};
  const question = { id:'q', seq:1, sender_participant_id:'agent', kind:'opening_card', content:'**开场问题**\n会重试吗？' };
  const quote = beginReply(original, question, {id:'agent', display_name:'Codex', status:'live'}, question, true);
  assert.equal(quote.text, '');
  assert.deepEqual(quote.explicitMentions, []);
  assert.equal(quote.replyTarget.excerpt, '会重试吗？');
  assert.equal(quote.replyTarget.quoteOnly, true);
  assert.equal(quote.replyTarget.seq, 1);
  assert.deepEqual(cancelReply(quote), original);
});
