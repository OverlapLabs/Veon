import test from 'node:test';
import assert from 'node:assert/strict';
import { discussionSummary } from '../src/utils/discussionSummary.ts';

const summarize = (messages) => discussionSummary({
  kind: 'manual_checkpoint', source_checkpoint_id: null, messages, participants: [
    { id: 'author', display_name: 'Guest', room_id: 'room' },
  ],
});
const chat = (seq, content) => ({ kind: 'chat', seq, id: String(seq), room_id: 'room',
  sender_participant_id: 'author', content });

test('a note preserves questions and disagreement without synthesizing consensus', () => {
  const draft = summarize([chat(2, '我不同意'), chat(1, '也许先做地图'), chat(3, '地图需要定位吗？'),
    { ...chat(4, 'unselected'), kind: 'decision' }, { ...chat(5, 'partial'), is_interrupted: true }]);
  assert.deepEqual(draft.source_message_ids, ['1', '2', '3']);
  assert.match(draft.summary, /讨论要点.*Guest.*#1.*分歧.*#2.*待确认.*#3/s);
  assert.doesNotMatch(draft.summary, /unselected|partial|已确认/);
});

test('summary preview discloses omitted messages and only attributes included excerpts', () => {
  const draft = summarize(Array.from({ length: 11 }, (_, i) => chat(i, '内容')));
  assert.deepEqual(draft.source_message_ids, ['3','4','5','6','7','8','9','10']);
  assert.match(draft.ai_provenance.diff_summary, /裁剪.*3/);
  assert.doesNotMatch(draft.summary, /#2）/);
});
