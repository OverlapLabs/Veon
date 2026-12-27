import test from 'node:test';
import assert from 'node:assert/strict';
import { currentQueue, preserveRoundActivity, queueAfterCheckpoint } from '../src/utils/round.ts';
import { activePin, checkpointReview, mergeCheckpoints, canResumeDiscussion, discussionForDraft, discussionPosition, discussionUpdates, draftHistory, roomHistory, unreadMentionsMe } from '../src/utils/round.ts';

const old = { id: 'old', kind: 'chat', content: 'text', seq: 1 };
const last = { id: 'last', boundary_seq: 1, round_id: 2, resets_context: true };
const checkpoints = [
  last,
  { ...last, id: 'earlier', round_id: 1 },
  { ...last, id: 'pin', boundary_seq: 3, resets_context: false },
];

const paused = {
  room: { id: 'r', state: 'awaiting_human' }, checkpoints: [], queued_turns: [],
  participants: [{ id: 'me', kind: 'human', owner_user_id: 'u', room_id: 'r', status: 'live' }],
  messages: [{ ...old, sender_participant_id: 'agent', mentions: ['me'], turn_run_id: 'turn' }],
};

test('draft review notices messages after the captured input without widening a selection', () => {
  const position = discussionPosition(paused);
  assert.deepEqual(position, { round_id: 0, through_seq: 1 });
  const image = { ...old, seq: 2, id: 'img', content: '', attachments: [{}] };
  const objection = { ...old, seq: 3, id: 'objection' };
  const changed = { ...paused, messages: [old, image, objection,
    { ...old, seq: 4, kind: 'system' }, { ...old, seq: 5, is_interrupted: true }] };
  assert.deepEqual(discussionUpdates(changed, position).messages, [image, objection]);
  assert.deepEqual(discussionForDraft(changed, [old]).messages, [old]);
  assert.equal(discussionUpdates(changed, discussionPosition(changed)).pending, false);
  assert.equal(discussionUpdates(changed, { round_id: 0, through_seq: 3 }).pending, false);
});

test('a new round with the same last message requires review and keeps sealed history hidden', () => {
  const position = discussionPosition(paused);
  const changed = discussionUpdates({ ...paused, checkpoints }, position);
  assert.equal(changed.changed, true);
  assert.equal(changed.pending, true);
  assert.deepEqual(changed.messages, []);
  assert.equal(changed.boundary, last);
});

test('only unread, unsealed mentions of the current person deserve an @ badge', () => {
  const unread = new Set(['old']);
  assert.equal(unreadMentionsMe(paused, unread, 'u'), true);
  assert.equal(unreadMentionsMe(paused, undefined, 'u'), false);
  assert.equal(unreadMentionsMe(paused, unread, 'other'), false);
  assert.equal(unreadMentionsMe({ ...paused, checkpoints }, unread, 'u'), false);
  const newer = { ...paused, messages: [...paused.messages, { ...old, id: 'new', seq: 2, mentions: [] }] };
  assert.equal(unreadMentionsMe(newer, new Set(['new']), 'u'), false);
  assert.equal(unreadMentionsMe(newer, unread, 'u'), true);
  for (const patch of [{ is_interrupted: true }, { sender_participant_id: 'me' }, { kind: 'decision' }]) {
    assert.equal(unreadMentionsMe({ ...paused, messages: [{ ...paused.messages[0], ...patch }] }, unread, 'u'), false);
  }
});

test('a paused human chat or closed round starts fresh and a deferred queue can resume', () => {
  assert.equal(canResumeDiscussion(paused), true);
  assert.equal(canResumeDiscussion({ ...paused, messages: [old] }), false);
  assert.equal(canResumeDiscussion({ ...paused, checkpoints }), false);
  assert.equal(canResumeDiscussion({ ...paused, messages: [], queued_turns: [{ state: 'deferred', trigger_seq: 1 }] }), true);
});

test('only a new seal cancels unanchored work and history cannot restore a previous trigger', () => {
  const oldTurn = { state: 'deferred', trigger_seq: 1 };
  const manual = { state: 'deferred', trigger_seq: null };
  const newer = { state: 'queued', trigger_seq: 2 };
  const queued = { ...paused, queued_turns: [oldTurn, manual, newer] };
  assert.deepEqual(queueAfterCheckpoint(queued, last), [newer]);
  assert.equal(queueAfterCheckpoint(queued, checkpoints[2]), queued.queued_turns);
  const sealed = { ...paused, checkpoints, queued_turns: [manual, newer] };
  assert.equal(queueAfterCheckpoint(sealed, last), sealed.queued_turns);
  assert.equal(queueAfterCheckpoint(sealed, checkpoints[1]), sealed.queued_turns);
  assert.deepEqual(currentQueue(queued.queued_turns, last), [manual, newer]);
  assert.equal(canResumeDiscussion(sealed), true);
  assert.equal(canResumeDiscussion({ ...sealed, queued_turns: [oldTurn] }), false);
});

test('a snapshot from an older round cannot revive deferred work or stop current activity', () => {
  const live = { ...paused, checkpoints, active_turns: [{ id: 'new' }], room: { ...paused.room, state: 'agent_speaking' } };
  const delayed = { ...paused, queued_turns: [{ state: 'deferred', trigger_seq: null }], active_turns: [], inherited_decisions: [] };
  const next = preserveRoundActivity(live, delayed);
  assert.deepEqual(next.queued_turns, []);
  assert.equal(next.active_turns, live.active_turns);
  assert.equal(next.room.state, 'agent_speaking');
  assert.equal(next.inherited_decisions, delayed.inherited_decisions);
  assert.equal(preserveRoundActivity(delayed, live), live);
});

test('an empty round never falls back to sealed history or decision messages', () => {
  const messages = [old, { kind: 'decision', seq: 2 }];
  assert.deepEqual(discussionForDraft({ messages, checkpoints }), {
    messages: [], source_checkpoint_id: 'last',
  });
});

test('a pin does not cut the round and an explicit historical anchor is isolated', () => {
  const fresh = { id: 'fresh', kind: 'chat', content: 'text', seq: 3 };
  const room = { checkpoints, messages: [old, fresh] };
  assert.deepEqual(discussionForDraft(room).messages, [fresh]);
  assert.deepEqual(discussionForDraft(room, old), { messages: [old], source_checkpoint_id: null });
  assert.deepEqual(discussionForDraft(room, { ...old, id: 'missing' }).messages, []);
});

test('history counts only the selected timeline and hides everything through the seal', () => {
  const decision = { id: 'next', kind: 'decision', seq: 9 };
  const middle = { id: 'middle', kind: 'chat', content: 'text', seq: 5 };
  const seal = { ...last, boundary_seq: 5 };
  assert.deepEqual(roomHistory([old, middle, decision], seal), { count: 2, current: [decision] });
  assert.deepEqual(roomHistory([middle], seal), { count: 1, current: [] });
  assert.deepEqual(roomHistory([decision], seal), { count: 0, current: [decision] });
  assert.deepEqual(roomHistory([old], null), { count: 0, current: [old] });
});

test('interrupted drafts at a seal stay hidden unless created after the seal', () => {
  const seal = { boundary_seq: 3, created_at: '2026-04-30T10:00:00Z' };
  const old = { after_seq: 3, created_at: '2026-04-30T09:59:59Z' };
  const fresh = { after_seq: 3, created_at: '2026-04-30T10:00:01Z' };
  assert.deepEqual(draftHistory([old, fresh, { ...old, after_seq: 2 }], seal),
    { count: 2, current: [fresh] });
  assert.deepEqual(draftHistory([old], null), { count: 0, current: [old] });
});

test('a multi-message draft cannot include adjacent history, duplicate anchors or new arrivals', () => {
  const later = { id: 'later', seq: 4, kind: 'chat', content: 'text' };
  const messages = [old, { id: 'between', seq: 3, kind: 'chat', content: 'text' }, later, { id: 'new', seq: 5, kind: 'chat', content: 'text' }];
  const room = { messages, checkpoints };
  assert.deepEqual(discussionForDraft(room, [later, old, later]), {
    messages: [old, later], source_checkpoint_id: null,
  });
  assert.deepEqual(discussionForDraft(room, [later]), {
    messages: [later], source_checkpoint_id: 'last',
  });
  assert.deepEqual(discussionForDraft(room, []).messages, []);
});

test('interrupted turns and image-only messages do not qualify as draft text', () => {
  const messages = [{ ...old, is_interrupted: true }, { ...old, id: 'media', content: '  ' }];
  for (const anchors of [undefined, messages]) {
    assert.deepEqual(discussionForDraft({ messages, checkpoints: [] }, anchors).messages, []);
  }
});

test('open blockers cross seals while artifacts only stay pinned for their own round', () => {
  const blocker = { id: 'first', kind: 'blocked', round_id: 1, resets_context: false };
  const artifact = { ...blocker, id: 'doc', kind: 'artifact' };
  for (const cp of [blocker, artifact]) {
    assert.equal(activePin(cp, 0), false);
    assert.equal(activePin(cp, 1), true);
    assert.equal(activePin({ ...cp, resolved_at: 'today' }, 1), false);
  }
  assert.equal(activePin(artifact, 2), false);
  assert.equal(activePin(blocker, 4), true);
  assert.equal(activePin(last, last.round_id), false);
});

test('late checkpoint events cannot revive a resolved blocker or remove a newer seal', () => {
  const blocker = { id: 'first', kind: 'blocked', round_id: 1, resets_context: false };
  const resolved = { ...blocker, resolved_at: 'today' };
  const completed = mergeCheckpoints([blocker, last], [resolved]);
  assert.deepEqual(completed, [resolved, last]);
  assert.deepEqual(mergeCheckpoints(completed, [blocker]), completed);
});

test('pins can be posted mid-answer while sealing waits for review and a finished turn', () => {
  const position = discussionPosition(paused);
  const live = { ...paused, active_turns: [{ id: 't' }], messages: [old, { ...old, seq: 2, id: 'later' }] };
  for (const kind of ['manual_checkpoint', 'handoff', 'scope_change']) {
    const review = checkpointReview(live, position, kind);
    assert.ok(review.answering && review.needsReview);
    assert.equal(checkpointReview(live, discussionPosition(live), kind).needsReview, false);
  }
  for (const kind of ['blocked', 'artifact']) {
    const review = checkpointReview(live, position, kind);
    assert.ok(review.pin && !review.needsReview && !review.answering);
    assert.ok(checkpointReview({ ...live, checkpoints }, position, kind).needsReview);
  }
});
