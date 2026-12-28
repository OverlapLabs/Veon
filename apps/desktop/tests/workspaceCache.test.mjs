import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pruneWorkspaceCache,
  sanitizeRoomSnapshotForCache,
} from '../src/utils/workspaceCache.ts';

function makeMessage(seq, withImage = false) {
  return {
    id: `m-${seq}`,
    room_id: 'r1',
    seq,
    sender_participant_id: 'p1',
    kind: 'chat',
    content: `msg-${seq}`,
    attachments: withImage
      ? [
          {
            file_name: 'img.png',
            mime_type: 'image/png',
            data_base64: 'AQIDBA==',
            size_bytes: 4,
            width: 10,
            height: 10,
          },
        ]
      : [],
    referenced_files: [],
    mentions: [],
    turn_run_id: null,
    reply_to_seq: null,
    turn_input_seq: null,
    decision_id: null,
    is_interrupted: false,
    abort_reason: null,
    created_at: `2026-12-28T00:00:${String(seq).padStart(2, '0')}Z`,
  };
}

function makeRoomSnapshot(seqs) {
  return {
    room: {
      id: 'r1',
      title: 'Room 1',
      mode: 'standalone',
      state: 'idle',
      default_turn_limit: 2,
      created_by: 'u1',
      dri_user_id: 'u1',
      governance_policy: {},
      project_id: null,
      work_item_id: null,
      created_at: '2026-12-28T00:00:00Z',
      updated_at: '2026-12-28T00:00:00Z',
    },
    participants: [],
    contexts: [],
    messages: seqs.map((s) => makeMessage(s, s === seqs[seqs.length - 1])),
    has_more_messages: false,
    earliest_seq: seqs[0] ?? null,
    latest_seq: seqs[seqs.length - 1] ?? null,
    active_turn: { id: 't1' },
    active_turns: [{ turn: { id: 't1' } }],
    queued_turns: [{ participant_id: 'a1' }],
    decisions: [],
    checkpoints: [],
    inherited_decisions: [],
    upstream_evidences: [],
  };
}

test('sanitizeRoomSnapshotForCache strips base64, caps tail messages, updates has_more_messages, and clears active turns', () => {
  const snap = makeRoomSnapshot([1, 2, 3, 4, 5]);
  const sanitized = sanitizeRoomSnapshotForCache(snap, 2);
  assert.deepEqual(
    sanitized.messages.map((m) => m.seq),
    [4, 5],
  );
  assert.equal(sanitized.messages[1].attachments[0].data_base64, '');
  assert.equal(sanitized.messages[1].attachments[0].file_name, 'img.png');
  assert.equal(sanitized.has_more_messages, true);
  assert.equal(sanitized.earliest_seq, 1);
  assert.equal(sanitized.latest_seq, 5);
  assert.equal(sanitized.active_turn, null);
  assert.deepEqual(sanitized.active_turns, []);
  assert.deepEqual(sanitized.queued_turns, []);
});

test('pruneWorkspaceCache evicts unlisted rooms/projects and keeps only newest LRU entries', () => {
  const record = {
    version: 1,
    updatedAt: 500,
    rooms: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }],
    projects: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
    roomSnapshots: {
      r1: { snapshot: makeRoomSnapshot([1]), historyLoaded: true, cachedAt: 10 },
      r2: { snapshot: makeRoomSnapshot([1]), historyLoaded: true, cachedAt: 30 },
      r3: { snapshot: makeRoomSnapshot([1]), historyLoaded: true, cachedAt: 20 },
      revoked: { snapshot: makeRoomSnapshot([1]), historyLoaded: true, cachedAt: 999 },
    },
    projectSnapshots: {
      p1: { snapshot: { project: { id: 'p1' } }, cachedAt: 5 },
      p2: { snapshot: { project: { id: 'p2' } }, cachedAt: 25 },
      p3: { snapshot: { project: { id: 'p3' } }, cachedAt: 15 },
      gone: { snapshot: { project: { id: 'gone' } }, cachedAt: 999 },
    },
  };

  const pruned = pruneWorkspaceCache(record, 2, 2);
  assert.deepEqual(Object.keys(pruned.roomSnapshots).sort(), ['r2', 'r3']);
  assert.deepEqual(Object.keys(pruned.projectSnapshots).sort(), ['p2', 'p3']);
});
