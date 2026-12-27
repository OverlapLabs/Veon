import test from 'node:test';
import assert from 'node:assert/strict';
import { localTargets, messageSources, takeawayText, decisionSourceText } from '../src/utils/takeaway.ts';

const mine = {
  id: 'mine', kind: 'agent', room_id: 'here', display_name: 'A', owner_user_id: 'me', device_id: 'mac',
  adapter_kind: 'codex', capability_mode: 'active', local_session_ref: 'original', status: 'live',
};
test('only owned live original sessions on this device are selectable for direct delivery', () => {
  const other = [
    { owner_user_id: 'friend' }, { device_id: 'desktop' }, { kind: 'human' }, { room_id: 'there' },
    { capability_mode: 'passive' }, { status: 'dormant' }, { status: 'detached' }, { status: 'offline' },
    { local_session_ref: '  ' }, { adapter_kind: 'antigravity' },
  ].map((change) => ({ ...mine, ...change }));
  assert.deepEqual(localTargets([mine, ...other], 'here', 'me', 'mac'), [mine]);
  assert.deepEqual(localTargets([mine], 'here', 'me', null), []);
  assert.equal(localTargets([{ ...mine, adapter_kind: 'claude_code' }], 'here', 'me', 'mac').length, 1);
});

test('one-off text preserves order, quotes every line and excludes unrelated context', () => {
  const message = { id: 'm', room_id: 'here', seq: 2, sender_participant_id: 'mine', kind: 'chat',
    content: 'idea\n# arbitrary quote', attachments: [{ data: 'private' }], referenced_files: ['private'] };
  const sources = messageSources([
    message, { ...message, id: 'first', seq: 1, content: 'first' },
    { ...message, room_id: 'there', content: 'private' },
    { ...message, kind: 'system', content: 'private' },
    { ...message, is_interrupted: true, content: 'private' },
  ], [mine], 'here');
  assert.deepEqual(sources.map((s) => s.id), ['first', 'm']);
  const text = takeawayText(sources, 'my note');
  assert.match(text, /> #2 · A\n> idea\n> # arbitrary quote\n\n我的要求\nmy note/);
  assert.doesNotMatch(text, /private|original/);
  assert.doesNotMatch(takeawayText(sources.slice(1), ''), /first/);
  assert.equal(takeawayText([], 'note'), '');
});

test('taking a draft or superseded decision preserves its status and omits recorded context', () => {
  const decision = { id: 'id', title: 'Proposal', version: 3, content: 'change', status: 'draft',
    rejected_options: [{ option: 'offset', reason: 'drift' }], discussion_summary: 'private',
    referenced_files: ['private'], agent_actions: [{ title: 'private' }] };
  const draft = decisionSourceText(decision);
  assert.match(draft.label, /v3.*尚未确认/);
  assert.match(draft.content, /offset.*drift/);
  assert.doesNotMatch(JSON.stringify(draft), /private/);
  assert.match(decisionSourceText({ ...decision, status: 'superseded' }).label, /已替代/);
});
