import assert from 'node:assert/strict';
import test from 'node:test';

import { computeComposerIntent } from '../src/utils/composerIntent.ts';

function makeSnapshot(overrides = {}) {
  return {
    room: {
      id: 'room-1',
      title: 'Pagination',
      mode: 'standalone',
      state: 'idle',
      default_turn_limit: 2,
      created_by: 'u1',
      created_at: '2026-12-28T01:00:00Z',
      updated_at: '2026-12-28T01:00:00Z',
    },
    participants: [
      { id: 'h1', room_id: 'room-1', kind: 'human', display_name: 'Lin', owner_user_id: 'u1', status: 'live' },
      { id: 'h2', room_id: 'room-1', kind: 'human', display_name: 'Chen', owner_user_id: 'u2', status: 'live' },
      { id: 'a1', room_id: 'room-1', kind: 'agent', display_name: 'Codex', owner_user_id: 'u1', capability_mode: 'active', status: 'live' },
      { id: 'a2', room_id: 'room-1', kind: 'agent', display_name: 'Claude', owner_user_id: 'u2', capability_mode: 'active', status: 'live' },
    ],
    contexts: [],
    messages: [],
    active_turn: null,
    active_turns: [],
    queued_turns: [],
    decisions: [],
    checkpoints: [],
    inherited_decisions: [],
    upstream_evidences: [],
    ...overrides,
  };
}

test('draft without mentions defaults to send_and_discuss with plain send secondary', () => {
  const plan = computeComposerIntent(
    makeSnapshot(),
    { text: '请帮我核对分页接口兼容性', explicitMentions: [], attachments: [] },
    null,
  );
  assert.equal(plan.primary.kind, 'send_and_discuss');
  assert.equal(plan.primary.label, '发送并讨论');
  assert.equal(plan.showSecondaryPlainSend, true);
});

test('empty draft offers start or continue discussion dynamically', () => {
  const fresh = computeComposerIntent(
    makeSnapshot(),
    { text: '', explicitMentions: [], attachments: [] },
    null,
  );
  assert.equal(fresh.primary.kind, 'discuss');
  assert.equal(fresh.primary.label, '发起讨论');

  const resume = computeComposerIntent(
    makeSnapshot({
      room: { ...makeSnapshot().room, state: 'awaiting_human' },
      messages: [{ id: 'm1', seq: 1, kind: 'chat', turn_run_id: 't1', content: 'done' }],
    }),
    { text: '', explicitMentions: [], attachments: [] },
    null,
  );
  assert.equal(resume.primary.kind, 'discuss');
  assert.equal(resume.primary.label, '继续讨论');
});

test('mentioning two agents exposes exact left-to-right speaking order', () => {
  const plan = computeComposerIntent(
    makeSnapshot(),
    { text: '@Claude 先看前端，再让 @Codex 确认后端', explicitMentions: [], attachments: [] },
    null,
  );
  assert.equal(plan.primary.kind, 'send_mentions');
  assert.equal(plan.primary.label, '发送并依次回答');
  assert.deepEqual(plan.speakerOrderNames, ['Claude', 'Codex']);
});

test('mentioning only a human teammate defaults to plain send without waking agents', () => {
  const plan = computeComposerIntent(
    makeSnapshot(),
    { text: '@Chen 你看下这个方案', explicitMentions: [], attachments: [] },
    null,
  );
  assert.equal(plan.primary.kind, 'send_only');
  assert.equal(plan.showSecondaryDiscussSend, true);
});

test('during speaking, distinguishes supplement, interrupt_and_ask, and handoff to next speaker', () => {
  const speakingSnap = makeSnapshot({
    room: { ...makeSnapshot().room, state: 'agent_speaking' },
  });
  const streaming = {
    turn_run_id: 't1',
    room_id: 'room-1',
    participant_id: 'a1',
    round_index: 1,
    round_limit: 2,
    status_text: 'reading',
    active_file: null,
    activity_log: [],
    delta_text: 'partial',
  };
  const plan = computeComposerIntent(
    speakingSnap,
    { text: '补充一下，还要兼容旧客户端', explicitMentions: [], attachments: [] },
    streaming,
  );
  assert.equal(plan.primary.kind, 'supplement');
  assert.equal(plan.primary.label, '补充信息');
  assert.equal(plan.showInterruptAndAsk, true);
  assert.equal(plan.canHandOffToNext, true);
  assert.equal(plan.nextSpeakerName, 'Claude');
});

test('mentioning an unavailable agent does not wake the rest of the room', () => {
  for (const change of [{status:'offline'}, {capability_mode:'dormant'}]) {
    const snap = makeSnapshot();
    Object.assign(snap.participants[2], change);
    const plan = computeComposerIntent(snap, {text:'@Codex 请确认',explicitMentions:[],attachments:[]}, null);
    assert.equal(plan.primary.kind, 'send_only');
    assert.equal(plan.showSecondaryDiscussSend, false);
  }
});
