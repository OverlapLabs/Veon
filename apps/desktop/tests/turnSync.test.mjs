import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyLiveTurnPreservation,
  inspectTurnContextFreshness,
  recordLiveTurnEvent,
  shouldPreserveLiveTurnState,
} from '../src/utils/turnSync.ts';

function makeSnapshot(overrides = {}) {
  return {
    room: {
      id: 'room-1',
      title: 'Test',
      mode: 'standalone',
      state: 'agent_speaking',
      default_turn_limit: 2,
      created_by: 'u1',
      created_at: '2026-12-28T01:00:00Z',
      updated_at: '2026-12-28T01:00:00Z',
    },
    participants: [],
    contexts: [],
    messages: [],
    has_more_messages: false,
    earliest_seq: 1,
    latest_seq: 5,
    active_turn: { id: 'turn-1', participant_id: 'agent-1', status: 'streaming' },
    active_turns: [{ turn: { id: 'turn-1', participant_id: 'agent-1', status: 'streaming' } }],
    queued_turns: [],
    decisions: [],
    checkpoints: [],
    inherited_decisions: [],
    upstream_evidences: [],
    state_version: 10,
    ...overrides,
  };
}

test('delayed older HTTP snapshot cannot overwrite live streaming agent state', () => {
  const current = makeSnapshot({ state_version: 10 });
  const staleIncoming = makeSnapshot({
    room: { ...current.room, state: 'awaiting_human' },
    active_turn: null,
    active_turns: [],
    state_version: 8,
  });
  const tracker = recordLiveTurnEvent(undefined, 2000, 10);

  const preserve = shouldPreserveLiveTurnState({
    current,
    incoming: staleIncoming,
    hasLiveStreaming: true,
    tracker,
    requestStartedAt: 1500,
  });
  assert.equal(preserve, true);

  const merged = applyLiveTurnPreservation(current, staleIncoming, preserve);
  assert.equal(merged.room.state, 'agent_speaking');
  assert.equal(merged.active_turns.length, 1);
  assert.equal(merged.state_version, 10);
});

test('in-flight snapshot started before live WS turn event preserves live state even without state_version', () => {
  const current = makeSnapshot({ state_version: undefined });
  const delayedIncoming = makeSnapshot({
    room: { ...current.room, state: 'idle' },
    active_turn: null,
    active_turns: [],
    state_version: undefined,
  });
  const tracker = recordLiveTurnEvent(undefined, 2500);

  assert.equal(
    shouldPreserveLiveTurnState({
      current,
      incoming: delayedIncoming,
      hasLiveStreaming: true,
      tracker,
      requestStartedAt: 2000,
    }),
    true,
  );
});

test('newer authoritative snapshot is accepted when no live turn occurred after request start', () => {
  const current = makeSnapshot({ state_version: 10 });
  const freshIncoming = makeSnapshot({
    room: { ...current.room, state: 'awaiting_human' },
    active_turn: null,
    active_turns: [],
    state_version: 12,
  });
  const tracker = recordLiveTurnEvent(undefined, 1000, 10);

  assert.equal(
    shouldPreserveLiveTurnState({
      current,
      incoming: freshIncoming,
      hasLiveStreaming: true,
      tracker,
      requestStartedAt: 1500,
    }),
    false,
  );
});

test('inspectTurnContextFreshness flags upgraded L0 versions, local staleness, and superseded decisions', () => {
  const result = inspectTurnContextFreshness(
    {
      contexts: [{ participant_id: 'a1', display_name: 'Codex', version: 1 }],
      decisions: [{ decision_id: 'd1', title: '分页约定', version: 1 }],
      checkpoint_round: 1,
    },
    [{ participant_id: 'a1', version: 2 }],
    [{ id: 'd1', status: 'superseded', version: 1 }],
    {},
  );
  assert.equal(result.hasStaleInfo, true);
  assert.deepEqual(result.staleContextNames, ['Codex v1']);
  assert.deepEqual(result.staleDecisionTitles, ['分页约定 v1']);
});
