import assert from 'node:assert/strict';
import test from 'node:test';
import { editMentionDraft, selectedMentionIds } from '../src/utils/draftMentions.ts';

const first = { id: 'a', room_id: 'r', display_name: '分页', status: 'live' };
const second = { ...first, id: 'b' };
const numbered = { ...second, display_name: '分页#2' };
function select(...people) {
  const text = people.map((p) => '@' + p.display_name).join(' ') + ' ';
  return editMentionDraft({ text: '', explicitMentions: [] }, text, text.length, { start: 0, people });
}

test('two identical labels retain different IDs through insertion and deletion', () => {
  const ids = draft => selectedMentionIds(draft, [first, second], 'r');
  const both = select(first, second);
  assert.deepEqual(ids(both), ['a', 'b']);
  const prefixed = editMentionDraft(both, '请 ' + both.text, 2);
  assert.deepEqual(ids(prefixed), ['a', 'b']);
  assert.deepEqual(ids(editMentionDraft(prefixed, '请 @分页 ', 2)), ['b']);
  assert.deepEqual(ids(editMentionDraft(both, '@分页 ', 4)), ['a']);
  assert.deepEqual(ids(editMentionDraft(both, '', 0)), []);
});

test('quoting an explicitly selected label retires only its own routing', () => {
  const draft = select(first);
  const edited = editMentionDraft(draft, '> 👋 ' + draft.text, 5);
  assert.equal(edited.explicitMentions.length, 1);
  assert.deepEqual(selectedMentionIds(edited,[first,second],'r'), []);
  const text = edited.text + '\r\n@分页 ';
  const next = editMentionDraft(edited, text, text.length, { start: edited.text.length + 2, people: [second] });
  assert.deepEqual(selectedMentionIds(next,[first,second],'r'), ['b']);
});

test('only complete selected names count, including numbered and nested names', () => {
  const group = [first, numbered];
  const remaining = editMentionDraft(select(first, numbered), '@分页#2 ', 0);
  assert.deepEqual(selectedMentionIds(remaining, group, 'r'), ['b']);
  const extended = editMentionDraft(select(first), '@分页#2 ', 5);
  assert.deepEqual(selectedMentionIds(extended, group, 'r'), []);
  const title = { ...second, display_name: '测试 [工作区] @分页' };
  assert.deepEqual(selectedMentionIds(select(title), [first, title], 'r'), ['b']);
});

test('renamed, removed and cross-room selections cannot fall through to a namesake', () => {
  const draft = select(second);
  for (const patch of [{ status: 'detached' }, { room_id: 'elsewhere' }, { display_name: '接口' }]) {
    assert.throws(() => selectedMentionIds(draft, [first, { ...second, ...patch }], 'r'), /重新选择/);
  }
});
