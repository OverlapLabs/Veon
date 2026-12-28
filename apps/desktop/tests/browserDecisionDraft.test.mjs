import test from 'node:test';
import assert from 'node:assert/strict';
import { browserDecisionDraft } from '../src/utils/browserDecisionDraft.ts';
import { discussionSummary } from '../src/utils/discussionSummary.ts';

const chat = (seq, content) => ({ id: String(seq), kind: 'chat', seq, content });
const draft = (messages, anchors = []) => browserDecisionDraft({ messages, anchor_message_ids: anchors, room_title: '旅行' });

test('a published note keeps its disagreements and loses only the generated wrapper', () => {
  const body = '### 讨论要点\n- **小林**（#1） 先测试收藏\n\n### 待确认\n地图还是时间线？';
  const wrapped = `**讨论小结**\n\n${body}\n\n来源消息 · #1、#7`;
  const result = draft([chat(9, wrapped)]);
  assert.equal(result.title, '先测试收藏');
  assert.equal(result.content, body);
  assert.deepEqual(result.source_message_ids, ['9']);
  assert.equal(draft([chat(9, wrapped + 'abc')]).content, wrapped + 'abc');
  assert.deepEqual(result.agent_actions, []);
});

test('mixed selections unwrap each note without losing its source or the adjacent message', () => {
  const body = '### 讨论要点\n- **林夕**（#5） 试做地图\n\n### 分歧\n- **周明**（#7） 不同意';
  const note = chat(8, '**讨论小结**\n\n' + body + '\n\n来源消息 · #5、#7');
  const idea = chat(3, '先看两个原型');
  const result = draft([note, idea]);
  assert.equal(result.title, idea.content);
  assert.equal(result.content, idea.content + '\n\n' + body);
  assert.deepEqual(result.source_message_ids, ['3', '8']);
  assert.equal(draft([]).title, '旅行 决策草案');
  assert.equal(draft([note, chat(9, '待定')]).title, '试做地图');
  assert.equal(discussionSummary({ participants: [], messages: [note] }).summary, body);
  const mixed = discussionSummary({ participants: [], messages: [note, idea] });
  assert.match(mixed.summary, /先看两个原型.*#8.*试做地图/s);
  assert.doesNotMatch(mixed.summary, /讨论小结|来源消息/);
});

test('the fallback retains explicit selections in order and discloses clipping', () => {
  const result = draft([chat(4, '四'), chat(2, '二'), chat(1, '一'), chat(3, '三'), chat(5, '无关')],
    ['4','3','2','1']);
  assert.equal(result.content, '一\n\n二\n\n三\n\n四');
  const limited = draft(Array.from({ length: 97 }, (_, i) => chat(i, String(i))));
  assert.equal(limited.source_message_ids.length, 96);
  assert.equal(limited.source_message_ids[0], '1');
  assert.match(limited.ai_provenance.diff_summary, /裁剪/);
  const long = draft([chat(1, '🎨'.repeat(24001))]);
  assert.equal(Array.from(long.content).length, 24000);
  assert.match(long.ai_provenance.diff_summary, /#1 已裁剪/);
});

test('quoted markup in a preview stays literal', () => {
  const result = discussionSummary({ participants: [], messages: [chat(1, '[未定](example) **不是结论**')] });
  assert.ok(result.summary.includes('\\[未定\\](example) \\*\\*不是结论\\*\\*'));
});
